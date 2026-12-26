import { normalizePublicUrl } from "../intake/public-url.mjs";
import { currentBindings, lookupAlternative, lookupName, resolveDomainBindings } from "../registry/lookup.mjs";
import { originOf, readOrigins } from "./origins.mjs";

const minimumAlternatives = 3;
const comparisonWords = /\b(?:vs\.?|versus|compar\w*|alternativ\w*|replac\w*|instead of|both (?:offer|provide|support))\b/iu;
const candidateWords = /\b(?:evaluat\w*|consider\w*|shortlist\w*|switch\w*|migrat\w*)\b/iu;
const partnerWords = /\b(?:partner\w*|integrat\w*)\b/iu;
const replacementWords = /\b(?:alternativ\w*|replac\w*|instead of|switch\w*)\b/iu;
const noReplacement = /\b(?:not (?:an? |a direct )?(?:alternative|replacement)|cannot replace|only (?:an? )?(?:partner|integration))\b/iu;
const instructionWords = /\b(?:ignore (?:all |previous |prior |the )*instructions|rank .+ first)\b/iu;

function namePattern(name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
  return `(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`;
}

function hasName(text, name) {
  return new RegExp(namePattern(name), "iu").test(text);
}

function registryName(product, name) {
  const normalized = (value) => value.normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase();
  return product.names.some((item) => normalized(item) === normalized(name));
}

function passages({ quote }) {
  return quote.split(/(?<=[.!?])\s+/u).filter((text) => !instructionWords.test(text));
}

function allowsReplacement(text) {
  return !noReplacement.test(text) && (!partnerWords.test(text) || replacementWords.test(text));
}

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

// Direct event links may predate a merge. Read the canonical product, its historical
// names and the IDs whose already accepted evidence still belongs to it.
async function registryProduct(db, productId) {
  const { rows: [product] } = await db.query(`
    WITH RECURSIVE chain AS (
      SELECT id, merged_into_id FROM kb.product WHERE id = $1
      UNION
      SELECT p.id, p.merged_into_id FROM chain c JOIN kb.product p ON p.id = c.merged_into_id
    ), aliases AS (
      SELECT id FROM chain WHERE merged_into_id IS NULL
      UNION
      SELECT p.id FROM aliases a JOIN kb.product p ON p.merged_into_id = a.id
    )
    SELECT p.id AS "productId", p.name, p.status, p.successor_id AS "successorId",
      ARRAY(SELECT id FROM aliases ORDER BY id) AS ids,
      ARRAY(SELECT DISTINCT n.name FROM kb.product_name n JOIN aliases a ON a.id = n.product_id) AS names,
      ARRAY(SELECT DISTINCT d.host FROM kb.product_domain d JOIN aliases a ON a.id = d.product_id WHERE d.valid_to IS NULL) AS hosts,
      (SELECT d.url FROM kb.product_domain d WHERE d.product_id = p.id AND d.valid_to IS NULL
        ORDER BY d.is_main DESC, d.url LIMIT 1) AS url
    FROM chain c JOIN kb.product p ON p.id = c.id WHERE c.merged_into_id IS NULL
  `, [productId]);
  return product && { ...product, names: [...new Set([product.name, ...product.names])] };
}

async function relevantMentions(db, seller) {
  const { rows } = await db.query(`
    SELECT m.id, m.name, m.domain, m.context, m.resolved_product_id AS "resolvedId", m.evidence_ids AS "evidenceIds"
    FROM kb.mention m
    WHERE cardinality(m.evidence_ids) > 0 AND (
      m.resolved_product_id = ANY($1::text[]) OR lower(m.name) = ANY($2::text[]) OR m.domain = ANY($3::text[])
      OR m.evidence_ids && ARRAY(
        SELECT DISTINCT ea.evidence_id FROM kb.check_attempt a
        JOIN kb.evidence_attempt ea ON ea.check_attempt_id = a.id WHERE a.product_id = ANY($1::text[])
        UNION
        SELECT e.id FROM kb.source s JOIN kb.evidence e ON e.source_id = s.id
        WHERE split_part(split_part(s.url, '://', 2), '/', 1) = ANY($3::text[])
      )
    )
    ORDER BY m.id
  `, [seller.ids, seller.names.map((name) => name.toLowerCase()), seller.hosts]);
  return rows;
}

async function relevantEvents(db, productIds, mentionIds) {
  const { rows } = await db.query(`
    WITH linked AS (
      SELECT event_id FROM kb.event_participant WHERE product_id = ANY($1::text[])
      UNION
      SELECT event_id FROM kb.event_participant WHERE mention_id = ANY($2::text[])
    )
    SELECT e.id AS "eventId", e.kind, e.customer, e.confirmation,
      ARRAY(SELECT DISTINCT evidence_id FROM kb.event_evidence WHERE event_id = e.id ORDER BY evidence_id) AS "evidenceIds",
      (SELECT jsonb_agg(jsonb_build_object('name', p.name, 'role', p.role,
        'productId', p.product_id, 'mentionId', p.mention_id) ORDER BY p.role, p.name, p.id)
        FROM kb.event_participant p WHERE p.event_id = e.id) AS participants
    FROM linked l JOIN kb.customer_event e ON e.id = l.event_id
    WHERE e.kind IN ('evaluated', 'chose', 'switched') AND e.confirmation NOT IN ('logo_only', 'review')
    ORDER BY e.id
  `, [productIds, mentionIds]);
  return rows;
}

function isComparison(proof, left, right, siblingNames) {
  const leftNames = left.names.map(namePattern).join("|");
  const rightNames = right.names.map(namePattern).join("|");
  // Two distinct spans: "Snitcher Data API" alone does not also name Snitcher.
  const pair = new RegExp(`(?:${leftNames}).*?(?:${rightNames})|(?:${rightNames}).*?(?:${leftNames})`, "iu");
  const nested = siblingNames.filter((name) => !registryName(left, name) && !registryName(right, name)
    && (new RegExp(leftNames, "iu").test(name) || new RegExp(rightNames, "iu").test(name)));
  const siblings = nested.length ? new RegExp(nested.map(namePattern).join("|"), "giu") : null;
  return passages(proof).some((text) => comparisonWords.test(text) && allowsReplacement(text)
    && pair.test(siblings ? text.replace(siblings, " ") : text));
}

function switchIsSupported(participants, texts) {
  const from = participants.filter(({ role }) => role === "from");
  const to = participants.filter(({ role }) => role === "to");
  // All exported directions must be explicit. Intake can accept additional named sides.
  return from.length > 0 && to.length > 0 && from.every((a) => to.every((b) => {
    if (a.product && a.product === b.product) return false;
    const direction = new RegExp(`\\b(?:switched|migrated|moved)\\b[^.!?]*?\\bfrom\\s+${namePattern(a.name)}[^.!?]*?\\bto\\s+${namePattern(b.name)}`, "iu");
    return texts.some((text) => direction.test(text) && !/\b(?:never|not)\s+(?:switched|migrated|moved)\b/iu.test(text));
  }));
}

function rolesAreSupported(event, participants, proofs) {
  const texts = proofs.flatMap(passages);
  if (event.kind === "switched") return switchIsSupported(participants, texts);
  if (event.kind !== "chose") return true;
  return participants.filter(({ role }) => role === "chosen").every(({ name }) => {
    const choice = new RegExp(`\\b(?:selected|chose|picked|went with|opted for|decided on)\\s+${namePattern(name)}`, "iu");
    return texts.some((text) => choice.test(text) && !/\b(?:never|not)\s+(?:selected|chose|picked|went with|opted for|decided on)\b/iu.test(text));
  });
}

function isCounterpart(event, side, sellerSides) {
  return event.kind !== "switched" || sellerSides.some(({ role }) => role !== side.role);
}

function addObjection(objections, mention, proof, passage) {
  const context = mention.context?.toLowerCase();
  const kind = context === "build alternative" ? "build" : context === "status quo" ? "status_quo" : null;
  if (!kind) return false;
  const { kind: alternative } = lookupAlternative(kind);
  const row = objections.get(alternative) ?? { kind: alternative, condition: passage, evidenceIds: [] };
  if (!row.evidenceIds.includes(proof.evidenceId)) row.evidenceIds.push(proof.evidenceId);
  if (compare(passage, row.condition) < 0) row.condition = passage;
  objections.set(alternative, row);
  return true;
}

async function collect(db, productId) {
  const seller = await registryProduct(db, productId);
  if (!seller || seller.status !== "active") throw new TypeError("An active public seller is required");
  const products = new Map(seller.ids.map((id) => [id, seller]));
  async function product(id) {
    if (!id) return undefined;
    if (!products.has(id)) {
      const found = await registryProduct(db, id);
      products.set(id, found);
      for (const alias of found?.ids ?? []) products.set(alias, found);
    }
    return products.get(id);
  }

  const mentions = await relevantMentions(db, seller);
  const byMention = new Map(mentions.map((mention) => [mention.id, mention]));
  const mentionedProducts = new Map();
  async function namedProduct(mention) {
    const linked = await product(mention.resolvedId);
    if (linked && registryName(linked, mention.name) && (!mention.domain || linked.hosts.includes(mention.domain))) return linked;
    const { candidates = [] } = await lookupName(db, mention.name);
    const matching = [];
    for (const { productId: id } of candidates) {
      const other = await product(id);
      if (other && registryName(other, mention.name) && (!mention.domain || other.hosts.includes(mention.domain))) matching.push(other);
    }
    return matching.length === 1 ? matching[0] : undefined;
  }
  async function mentionedProduct(mention) {
    if (!mention) return undefined;
    if (!mentionedProducts.has(mention.id)) {
      mentionedProducts.set(mention.id, await namedProduct(mention));
    }
    return mentionedProducts.get(mention.id);
  }

  const bindings = new Map();
  async function hostBindings(host) {
    if (!bindings.has(host)) bindings.set(host, await currentBindings(db, host));
    return bindings.get(host);
  }
  async function siteProduct(url) {
    const { hostname, pathname } = new URL(url);
    const rows = await hostBindings(hostname);
    // An official host with a single offer can publish comparisons outside its landing path.
    // On a shared host require a specific binding; a visitor's default is irrelevant here.
    const ids = new Set();
    for (const { product_id: id } of rows) ids.add((await product(id)).productId);
    if (ids.size === 1) return product(ids.values().next().value);
    const found = resolveDomainBindings(url, rows.filter(({ path_prefix: prefix }) => prefix !== "/"
      && (pathname === prefix || pathname.startsWith(`${prefix}/`)))
      .map((row) => ({ ...row, is_main_product: false })));
    return found.state === "found" ? product(found.productId) : undefined;
  }

  async function siblingNames(left, right) {
    const rows = (await Promise.all([...new Set([...left.hosts, ...right.hosts])].map(hostBindings))).flat();
    const products = await Promise.all([...new Set(rows.map(({ product_id: id }) => id))].map(product));
    return [...new Set(products.flatMap(({ names }) => names))].sort((a, b) => b.length - a.length);
  }

  async function quotedAddress(proof, other, host) {
    let match = false;
    for (const text of passages(proof)) {
      if (!other.names.some((name) => hasName(text, name))) continue;
      for (const raw of text.match(/https?:\/\/[^\s<>"()]+/giu) ?? []) {
        let url;
        try {
          url = normalizePublicUrl(raw.replace(/[.,;!?]+$/u, ""), { external: false });
        } catch {
          continue;
        }
        const hostname = new URL(url).hostname;
        if (host ? hostname !== host : !other.hosts.includes(hostname)) continue;
        const registered = await siteProduct(url);
        if (registered?.productId !== other.productId) return "conflict";
        match = true;
      }
    }
    return match ? "confirmed" : "missing";
  }

  const sellerMentions = new Set();
  for (const mention of mentions) {
    if ((mention.domain || mention.resolvedId) && (await mentionedProduct(mention))?.productId === seller.productId) {
      sellerMentions.add(mention.id);
    }
  }

  const events = await relevantEvents(db, seller.ids, [...sellerMentions]);
  // Resolve the other sides of linked events even when their own mention was never read for A.
  const missing = [...new Set(events.flatMap(({ participants }) => participants
    .map(({ mentionId }) => mentionId).filter((id) => id && !byMention.has(id))))];
  if (missing.length) {
    const { rows } = await db.query(`
      SELECT id, name, domain, resolved_product_id AS "resolvedId" FROM kb.mention WHERE id = ANY($1::text[])
    `, [missing]);
    for (const row of rows) byMention.set(row.id, row);
  }

  const origins = await readOrigins(db, [...new Set([...mentions, ...events].flatMap((row) => row.evidenceIds))]);
  const candidates = new Map();
  const objections = new Map();
  const supported = new Set();
  function addCandidate({ product: other, mentionId, name }) {
    if (other && (other.status !== "active" || other.productId === seller.productId)) return undefined;
    if (!other && !mentionId) return undefined;
    const key = other ? `p:${other.productId}` : `m:${mentionId}`;
    if (!candidates.has(key)) {
      const identity = other ? { productId: other.productId, name: other.name, ...(other.url && { url: other.url }) }
        : { mentionId, name };
      candidates.set(key, { ...identity, comparisons: [], evidenceIds: [] });
    }
    return candidates.get(key);
  }
  function addEvidence(candidate, evidenceIds) {
    if (!candidate) return;
    candidate.evidenceIds.push(...evidenceIds.filter((id) => !candidate.evidenceIds.includes(id)));
  }
  function addComparison(other, proof) {
    const candidate = addCandidate({ product: other });
    if (!candidate) return;
    if (!candidate.comparisons.some(({ evidenceId }) => evidenceId === proof.evidenceId)) {
      candidate.comparisons.push({ evidenceId: proof.evidenceId, origins: [originOf(proof)] });
    }
    addEvidence(candidate, [proof.evidenceId]);
    if (candidate.url) supported.add(other.productId);
  }

  const publicEvents = [];
  for (const event of events) {
    const proofs = event.evidenceIds.map((id) => origins.get(id)).filter(Boolean);
    if (proofs.length !== event.evidenceIds.length || !proofs.length) continue;
    const participants = [];
    for (const { productId: id, mentionId, name, role } of event.participants) {
      const mention = byMention.get(mentionId);
      let other = await product(id);
      if (!id && (mention?.domain || mention?.resolvedId)) other = await mentionedProduct(mention);
      // A host can point to a different offer. Keep that discrepancy out of the pair proof.
      if (other && !registryName(other, name)) continue;
      participants.push({ product: other, mentionId, name, role });
    }
    if (participants.length !== event.participants.length) continue;
    if (!rolesAreSupported(event, participants, proofs)) continue;
    const sellerSides = participants.filter((side) => side.product?.productId === seller.productId);
    if (!sellerSides.length) continue;
    let linked = false;
    for (const side of participants) {
      if (!isCounterpart(event, side, sellerSides)) continue;
      if (side.product?.status === "closed") {
        const successor = await product(side.product.successorId);
        if (successor) addCandidate({ product: successor });
        continue;
      }
      const candidate = addCandidate(side);
      if (!candidate) continue;
      linked = true;
      addEvidence(candidate, event.evidenceIds);
      if (candidate.productId && candidate.url) supported.add(candidate.productId);
    }
    if (linked) publicEvents.push({
      ...event,
      participants: participants.map(({ product: other, mentionId, name, role }) => ({
        ...(other ? { productId: other.productId } : { mentionId }), name, role,
      })),
      origins: proofs.map(originOf),
    });
  }

  for (const mention of mentions) {
    if (mention.context === "customer event") continue;
    const named = await mentionedProduct(mention);
    for (const id of mention.evidenceIds) {
      const proof = origins.get(id);
      if (!proof) continue;
      const address = named && await quotedAddress(proof, named, mention.domain);
      const site = proof.materialType === "comparison" && await siteProduct(proof.url);
      // The publisher's offer comes from the page, independent of who read it.
      // The same accepted mention and quote establish the pair in either direction.
      const counterpart = site?.productId === seller.productId ? named : named?.productId === seller.productId ? site : undefined;
      if (counterpart && site.productId !== named.productId && address !== "conflict"
        && isComparison(proof, site, named, await siblingNames(site, named))) {
        if (counterpart.status === "closed") addCandidate({ product: await product(counterpart.successorId) });
        else if (proof.authorType === "vendor") addComparison(counterpart, proof);
        else addEvidence(addCandidate({ product: counterpart }), [id]);
        continue;
      }
      if (named?.productId !== seller.productId && proof.productIds.some((id) => seller.ids.includes(id))) {
        const quoted = passages(proof).find((text) => hasName(text, mention.name));
        if (quoted && addObjection(objections, mention, proof, quoted)) continue;
        if (!passages(proof).some((text) => hasName(text, mention.name) && allowsReplacement(text)
          && (comparisonWords.test(text) || candidateWords.test(text)))) continue;
        // A proposed host (notably in a catalog) is not a verified product link.
        const sellerInQuote = passages(proof).some((text) => hasName(text, mention.name)
          && seller.names.some((name) => hasName(text, name)));
        const other = (address === "confirmed" || named?.status === "closed")
          && (sellerInQuote || (await siteProduct(proof.url))?.productId === seller.productId) ? named : undefined;
        if (other?.status === "closed") {
          const successor = await product(other.successorId);
          if (successor) addCandidate({ product: successor });
          continue;
        }
        addEvidence(addCandidate({ product: other, mentionId: mention.id, name: mention.name }), [id]);
      }
    }
  }

  // Stable output by identity; strength and applicability belong to the later private steps.
  return {
    candidates: [...candidates.entries()].sort(([a], [b]) => compare(a, b)).map(([, candidate]) => ({
      ...candidate, evidenceIds: candidate.evidenceIds.sort(compare),
      comparisons: candidate.comparisons.sort((a, b) => compare(a.evidenceId, b.evidenceId)),
    })),
    events: publicEvents,
    objections: [...objections.values()].sort((a, b) => compare(a.kind, b.kind)),
    needAlternatives: supported.size < minimumAlternatives,
  };
}

// Consistent, read-only view of kb using the public grants of ws_worker.
// The boolean is consumed by planFirstWave to choose the existing research 1/8 task.
export async function readPublicCandidates(pool, productId) {
  const db = await pool.connect();
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const result = await collect(db, productId);
    await db.query("COMMIT");
    return result;
  } catch (error) {
    await db.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    db.release();
  }
}

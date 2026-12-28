import { createHash, randomUUID } from "node:crypto";
import { normalizePublicUrl } from "./public-url.mjs";
import { recordChange } from "./changes.mjs";
import {
  isAbsoluteAddress, linkLabels, recordMentionAddress, resolvedMentionAddress, storedMentionUrls,
} from "./mention-address.mjs";

const requiredRoles = {
  evaluated: [["considered"]],
  chose: [["chosen"]],
  switched: [["from"], ["to"]],
  uses: [["used"]],
  left: [["from"]],
};
const allowedRoles = {
  evaluated: new Set(["considered"]),
  chose: new Set(["chosen", "considered"]),
  switched: new Set(["from", "to"]),
  uses: new Set(["used"]),
  left: new Set(["from"]),
};
// The quote must say what happened; a bare mention or a logo does not.
const kindWords = {
  evaluated: /\b(?:evaluat\w*|consider\w*|compar\w*|trial\w*|tested|shortlist\w*)\b/iu,
  chose: /\b(?:select\w*|chose|choos\w*|picked|went with|opted for|decided on)\b/iu,
  switched: /\b(?:switch\w*|migrat\w*|moved|replac\w*)\b/iu,
  uses: /\b(?:use[sd]?|using|customer of|runs on|relies on)\b/iu,
  left: /\b(?:left|stopped using|cancel\w*|churn\w*|dropped)\b/iu,
};
const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
// Function words that a paraphrase may add; every other word of a reason or outcome must be quoted.
const stopWords = new Set(["the", "and", "for", "with", "its", "their", "our", "his", "her", "that", "this", "was", "were", "has", "had", "have", "are"]);
const eventLockNamespace = 1_945_319_406;

function cleanName(name) {
  return name.normalize("NFKC").replace(/\s+/gu, " ").trim();
}

function normalizeName(name) {
  return cleanName(name).toLowerCase();
}

function escaped(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
}

function names(text, name) {
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name.trim())}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

function hostOf(input) {
  if (!input) return null;
  try {
    return new URL(normalizePublicUrl(input, { external: false })).hostname.replace(/^www\./u, "");
  } catch {
    return null;
  }
}

function checkEvent(event, quotes, ownSides = new Set()) {
  for (const group of requiredRoles[event.kind]) {
    if (!event.participants.some(({ role }) => group.includes(role))) return "missing_role";
  }
  if (event.participants.some(({ role }) => !allowedRoles[event.kind].has(role))) return "unexpected_role";
  if (event.kind === "switched") {
    const from = event.participants.filter(({ role }) => role === "from").map(({ name }) => normalizeName(name));
    const to = event.participants.filter(({ role }) => role === "to").map(({ name }) => normalizeName(name));
    if (from.some((name) => to.includes(name))) return "same_direction";
  }
  // A logo shows a link at most: never a choice, a switch or its direction.
  if (event.confirmation === "logo_only" && event.kind !== "uses") return "logo_cannot_prove";
  const text = quotes.join("\n");
  if (!names(text, event.customer.name)) return "customer_not_supported";
  // On the vendor's own customer page a logo names the customer; the page owner is the user.
  if (event.participants.some(({ name }) => !names(text, name) && !(event.confirmation === "logo_only" && ownSides.has(name)))) {
    return "participant_not_supported";
  }
  if (event.confirmation !== "logo_only" && !kindWords[event.kind].test(text)) return "kind_not_supported";
  if (event.kind === "switched") {
    // The direction is explicit in one quote: "from X ... to Y".
    const from = event.participants.find(({ role }) => role === "from").name;
    const to = event.participants.find(({ role }) => role === "to").name;
    const direction = new RegExp(`\\bfrom\\s+${escaped(from)}\\b[^.]*?\\bto\\s+${escaped(to)}\\b`, "iu");
    if (!quotes.some((quote) => direction.test(quote))) return "direction_not_supported";
  }
  return null;
}

function supportsRole(event, side, prefix) {
  const clause = linkLabels(prefix).split(/[.!?]\s+/u).at(-1);
  const customer = new RegExp(`(?<![\\p{L}\\p{N}])${escaped(event.customer.name)}(?![\\p{L}\\p{N}])`, "iu").exec(clause);
  if (!customer) return false;
  const action = clause.slice(customer.index + customer[0].length);
  if (/\b(?:not|never)\b|n['’]t\b/iu.test(action)) return false;
  if (event.kind === "switched") {
    return kindWords.switched.test(action) && new RegExp(`\\b${side.role}\\s+$`, "iu").test(action);
  }
  const cue = { chosen: kindWords.chose, considered: kindWords.evaluated, used: kindWords.uses, from: kindWords.left }[side.role];
  const match = [...action.matchAll(new RegExp(cue, "giu"))].at(-1);
  if (!match) return false;
  const tail = action.slice(match.index + match[0].length);
  if (side.role !== "considered") return /^\s+$/u.test(tail);
  const namesInList = event.participants.filter(({ role }) => role === "considered")
    .sort((a, b) => b.name.length - a.name.length)
    .map(({ name }) => escaped(name)).join("|");
  return new RegExp(`^(?:\\s+(?:${namesInList})\\s*(?:,\\s*(?:and\\b)?|and\\b))*\\s*$`, "iu").test(tail);
}

function tokens(text) {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

// A reason or an outcome is kept when the event's own quotes contain all its words and numbers.
function wordsQuoted(value, text) {
  const quoted = new Set(tokens(text));
  const words = tokens(value).filter((word) => /\p{N}/u.test(word) || (word.length >= 3 && !stopWords.has(word)));
  return words.length > 0 && words.every((word) => quoted.has(word));
}

// "2026-02" needs "February 2026" (or "2026-02") in a quote, "2026" needs the year; other forms are quoted literally.
function periodQuoted(period, text) {
  const date = /^(\d{4})(?:-(\d{2}))?$/u.exec(period);
  if (!date) return names(text, period);
  const [, year, month] = date;
  if (!month) return new RegExp(`\\b${year}\\b`, "u").test(text);
  const name = months[Number(month) - 1];
  if (!name) return false;
  return new RegExp(`\\b(?:${name}|${name.slice(0, 3)}\\.?)\\s+(?:\\d{1,2},?\\s+)?${year}\\b|\\b${year}-${month}\\b`, "iu").test(text);
}

function quotedDetails(event, quotes) {
  const text = quotes.join("\n");
  const details = { period: null, reason: null, outcome: null };
  const unsupported = [];
  for (const field of ["period", "reason", "outcome"]) {
    if (!event[field]) continue;
    const quoted = field === "period" ? periodQuoted(event[field], text) : wordsQuoted(event[field], text);
    if (quoted) details[field] = event[field];
    else unsupported.push(field);
  }
  return { details, unsupported };
}

// Active products with this exact current or former name.
async function productsNamed(tx, name) {
  const { rows } = await tx.query(`
    SELECT DISTINCT p.id FROM kb.product p LEFT JOIN kb.product_name n ON n.product_id = p.id
    WHERE p.status <> 'merged' AND (lower(p.name) = $1 OR lower(n.name) = $1)
    ORDER BY p.id
  `, [normalizeName(name)]);
  return rows.map(({ id }) => id);
}

// Registry link for one side: a confirmed address or the single product with this exact name.
// Namesakes stay a mention, unless the delivering product's vendor names its own product on its own pages.
async function linkParticipant(tx, participant, ownProductId, proof) {
  if (isAbsoluteAddress(participant.domain)) {
    return resolvedMentionAddress(tx, participant.name, proof ? [proof.url] : []);
  }
  const host = hostOf(participant.domain);
  if (host) {
    const { rows } = await tx.query(`
      SELECT DISTINCT product_id FROM kb.product_domain WHERE host = $1 AND path_prefix = '/' AND valid_to IS NULL
    `, [host]);
    if (rows.length === 1) return rows[0].product_id;
  }
  const ids = await productsNamed(tx, participant.name);
  if (ownProductId && ids.includes(ownProductId)) return ownProductId;
  return ids.length === 1 ? ids[0] : null;
}

function participantKey({ role, productId, name }) {
  return `${role}:${productId ? `p:${productId}` : `n:${normalizeName(name)}`}`;
}

function dedupKey(customer, kind, participants, period) {
  const identity = [customer, kind, participants.map(participantKey).sort(), period ?? null];
  return createHash("sha256").update(JSON.stringify(identity)).digest("hex");
}

function sameSide(left, right) {
  if (left.role !== right.role) return false;
  if (left.productId && right.productId) return left.productId === right.productId;
  return normalizeName(left.name) === normalizeName(right.name);
}

function covers(outer, inner) {
  return inner.every((side) => outer.some((other) => sameSide(side, other)));
}

// One case: the same chosen, used, from and to sides. Candidates are context; for "evaluated" they must overlap.
function sameCaseSides(left, right) {
  const core = (sides) => sides.filter(({ role }) => role !== "considered");
  const considered = (sides) => sides.filter(({ role }) => role === "considered");
  const [coreLeft, coreRight] = [core(left), core(right)];
  if (!covers(coreLeft, coreRight) || !covers(coreRight, coreLeft)) return false;
  if (coreLeft.length) return true;
  return considered(left).some((side) => considered(right).some((other) => sameSide(side, other)));
}

async function storedParticipants(tx, eventId, { lock = false } = {}) {
  const { rows } = await tx.query(`
    SELECT ep.id, ep.role, ep.name, ep.product_id AS "productId", ep.mention_id AS "mentionId"
    FROM kb.event_participant ep WHERE ep.event_id = $1 ORDER BY ep.id ${lock ? "FOR UPDATE OF ep" : ""}
  `, [eventId]);
  return rows;
}

// Known cases of this customer (by name or domain) with the same kind and sides.
// A known period wins; an unknown period on either side matches. Several matches stay undecided.
async function sameCases(tx, customer, kind, period, sides) {
  const { rows } = await tx.query(`
    SELECT id, period, confirmation FROM kb.customer_event
    WHERE kind = $1 AND (lower(customer) = $2 OR customer_domain = $3)
    ORDER BY id
  `, [kind, customer.name, customer.host]);
  const matches = [];
  for (const event of rows) {
    const stored = await storedParticipants(tx, event.id, { lock: true });
    if (sameCaseSides(sides, stored)) matches.push({ ...event, participants: stored });
  }
  if (!period) return matches;
  const exact = matches.filter((event) => event.period === period);
  return exact.length ? exact : matches.filter((event) => !event.period);
}

async function saveMention(tx, participant, evidenceIds, createId) {
  const id = createId();
  await tx.query(`
    INSERT INTO kb.mention (id, name, domain, context, evidence_ids) VALUES ($1, $2, $3, 'customer event', $4)
  `, [id, cleanName(participant.name), hostOf(participant.domain), evidenceIds]);
  return id;
}

async function saveParticipant(tx, eventId, side, evidenceIds, recorded, recordedAt, createId) {
  const mentionId = side.productId ? null : await saveMention(tx, side, evidenceIds, createId);
  await tx.query(`
    INSERT INTO kb.event_participant (id, event_id, product_id, mention_id, name, role, recorded_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7)
  `, [createId(), eventId, side.productId, mentionId, cleanName(side.name), side.role, recordedAt]);
  if (mentionId) await recordMentionAddress(tx, mentionId, side.proof, recorded);
}

async function resolveSide(tx, side, productId) {
  const { rowCount } = await tx.query(`
    UPDATE kb.event_participant p SET product_id = $2, mention_id = NULL
    WHERE p.id = $1 AND p.mention_id = $3 AND NOT EXISTS (
      SELECT 1 FROM kb.event_participant other
      WHERE other.event_id = p.event_id AND other.role = p.role AND other.product_id = $2
    )
  `, [side.id, productId, side.mentionId]);
  if (rowCount) await tx.query("UPDATE kb.mention SET status = 'resolved', resolved_product_id = $2 WHERE id = $1", [side.mentionId, productId]);
  return rowCount > 0;
}

async function signalCase(tx, kind, productIds, detectedAt, createId) {
  const changes = [];
  for (const productId of [...new Set(productIds)].sort()) {
    changes.push(await recordChange(tx, {
      kind: "new", productId, section: 8, predicate: `customer.${kind}`, detectedAt,
    }, { createId }));
  }
  return changes;
}

// Every customer of a batch, by name and by domain, locked in one global order: no lock cycles between batches.
async function lockCustomers(tx, events) {
  const keys = [...new Set(events.flatMap(({ customer }) => [
    `name:${normalizeName(customer.name)}`, ...(hostOf(customer.domain) ? [`host:${hostOf(customer.domain)}`] : []),
  ]))];
  const { rows } = await tx.query(
    "SELECT DISTINCT pg_catalog.hashtext(key) AS hash FROM unnest($1::text[]) AS key ORDER BY hash",
    [keys],
  );
  for (const { hash } of rows) await tx.query("SELECT pg_catalog.pg_advisory_xact_lock($1, $2)", [eventLockNamespace, hash]);
}

// Customer events of one batch -> events with roles, links, evidence and "new case" signals.
export async function recordEvents(tx, batch, recorded, {
  productId = batch.productId, recordedAt = new Date(), createId = randomUUID, addressProofs = new Map(), publicProduct,
} = {}) {
  const accepted = [];
  const rejected = [];
  const changes = [];
  await lockCustomers(tx, batch.events);
  for (const event of batch.events) {
    const evidence = event.evidenceKeys.map((key) => recorded.evidence.get(key));
    if (!evidence.length || evidence.some((item) => !item)) {
      rejected.push({ key: event.key, reason: "rejected_dependency" });
      continue;
    }
    const quotes = evidence.map(({ quote }) => linkLabels(quote));
    const evidenceIds = evidence.map(({ id }) => id);
    const vendorOnly = evidence.every(({ authorType }) => authorType === "vendor");
    const byRead = Map.groupBy(evidence, ({ attemptId }) => attemptId);
    const linkedReads = new Set([...byRead].filter(([, items]) => (
      !checkEvent(event, items.map(({ quote }) => linkLabels(quote)))
    )).map(([attemptId]) => attemptId));
    const sides = [];
    for (const participant of event.participants) {
      const uniqueName = event.participants.filter(({ name }) => normalizeName(name) === normalizeName(participant.name)).length === 1;
      const candidate = uniqueName ? addressProofs.get(participant) : undefined;
      // This exact link must occur in the clause proving the side of this case.
      const keys = candidate?.keys.filter((key) => linkedReads.has(recorded.evidence.get(key)?.attemptId)
        && candidate.prefixes.get(key).some((prefix) => supportsRole(event, participant, prefix)));
      const proof = keys?.length ? { url: candidate.url, keys } : undefined;
      sides.push({ ...participant, proof, productId: await linkParticipant(tx, participant, vendorOnly ? productId : null, proof) });
    }
    const ownSides = new Set(vendorOnly ? sides.filter((side) => side.productId && side.productId === productId).map(({ name }) => name) : []);
    const reason = checkEvent(event, quotes, ownSides);
    if (reason) {
      rejected.push({ key: event.key, reason });
      continue;
    }
    const sharedReads = new Set(evidence.filter((item) => {
      const scope = publicProduct?.pageScope(item);
      return scope === "shared" || (scope === "own" && [...publicProduct.namedProducts(item.quote)].some((id) => id !== productId));
    }).map(({ attemptId }) => attemptId));
    const ownCaseSides = sharedReads.size ? sides.filter((side) => {
      if (side.productId !== productId) return false;
      const products = publicProduct.namedProducts(side.name);
      return side.proof || (products.size === 1 && products.has(productId));
    }) : [];
    if ([...sharedReads].some((attemptId) => {
      const local = evidence.filter((item) => item.attemptId === attemptId).map(({ quote }) => linkLabels(quote));
      return checkEvent(event, local) || !ownCaseSides.some((side) => {
        const label = new RegExp(`(?<![\\p{L}\\p{M}\\p{N}_])${escaped(side.name)}(?![\\p{L}\\p{M}\\p{N}_])`, "giu");
        return local.some((quote) => [...quote.matchAll(label)].some((match) => supportsRole(event, side, quote.slice(0, match.index))));
      });
    })) {
      rejected.push({ key: event.key, reason: "product_not_supported" });
      continue;
    }
    const { details, unsupported } = quotedDetails(event, quotes);
    const customer = { name: normalizeName(event.customer.name), host: hostOf(event.customer.domain) };
    const known = await sameCases(tx, customer, event.kind, details.period, sides);
    if (known.length > 1) {
      // Not enough to tell a repeat from another episode: the evidence is kept, the case is not counted.
      rejected.push({ key: event.key, reason: "ambiguous_case" });
      continue;
    }
    const confirmed = event.confirmation !== "logo_only";
    const detectedAt = new Date(evidence.map(({ observedAt }) => observedAt).sort().at(-1)).toISOString();
    let eventId;
    if (known.length) {
      const [stored] = known;
      eventId = stored.id;
      const signalledBefore = stored.confirmation === "logo_only" ? [] : stored.participants.map((side) => side.productId);
      for (const side of sides) {
        const same = stored.participants.find((other) => sameSide(side, other));
        const ownProof = vendorOnly && productId && side.productId === productId
          && !isAbsoluteAddress(side.domain) && linkedReads.size > 0;
        if (!same) {
          await saveParticipant(tx, eventId, side, evidenceIds, recorded, recordedAt, createId);
        } else if (same.mentionId && (side.proof || ownProof)) {
          await recordMentionAddress(tx, same.mentionId, side.proof, recorded);
          const urls = await storedMentionUrls(tx, same.mentionId);
          const target = urls.length ? await resolvedMentionAddress(tx, same.name, urls) : ownProof ? productId : null;
          if (target) await resolveSide(tx, same, target);
        }
      }
      // A logo link becomes a confirmed case once a case confirms it.
      await tx.query(`
        UPDATE kb.customer_event SET period = coalesce(period, $2), reason = coalesce(reason, $3), outcome = coalesce(outcome, $4),
          customer_domain = coalesce(customer_domain, $5),
          confirmation = CASE WHEN confirmation = 'logo_only' THEN $6 ELSE confirmation END
        WHERE id = $1
      `, [eventId, details.period, details.reason, details.outcome, customer.host, event.confirmation]);
      await refreshKey(tx, eventId);
      if (confirmed || stored.confirmation !== "logo_only") {
        const now = (await storedParticipants(tx, eventId)).map((side) => side.productId);
        const added = now.filter((id) => id && !signalledBefore.includes(id));
        changes.push(...await signalCase(tx, event.kind, added, detectedAt, createId));
      }
    } else {
      eventId = createId();
      await tx.query(`
        INSERT INTO kb.customer_event (id, customer, customer_domain, kind, period, reason, outcome, confirmation, dedup_key, recorded_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      `, [
        eventId, cleanName(event.customer.name), customer.host, event.kind, details.period,
        details.reason, details.outcome, event.confirmation,
        dedupKey(customer.host ?? customer.name, event.kind, sides, details.period), recordedAt,
      ]);
      for (const side of sides) await saveParticipant(tx, eventId, side, evidenceIds, recorded, recordedAt, createId);
      if (confirmed) {
        changes.push(...await signalCase(tx, event.kind, sides.map(({ productId: id }) => id).filter(Boolean), detectedAt, createId));
      }
    }
    for (const item of evidence) {
      await tx.query(`
        INSERT INTO kb.event_evidence (event_id, evidence_id, check_attempt_id, recorded_at) VALUES ($1, $2, $3, $4)
        ON CONFLICT DO NOTHING
      `, [eventId, item.id, item.attemptId, recordedAt]);
    }
    accepted.push({ key: event.key, eventId, created: !known.length, unsupported });
  }
  return { accepted, rejected, changes };
}

async function refreshKey(tx, eventId) {
  const { rows: [event] } = await tx.query("SELECT customer, customer_domain, kind, period FROM kb.customer_event WHERE id = $1", [eventId]);
  const sides = await storedParticipants(tx, eventId);
  const customer = event.customer_domain ?? normalizeName(event.customer);
  await tx.query("UPDATE kb.customer_event SET dedup_key = $2 WHERE id = $1", [eventId, dedupKey(customer, event.kind, sides, event.period)]);
}

// A new registry binding can resolve a side only through its own previously recorded address.
export async function linkEventMentions(tx, productId) {
  const { rows } = await tx.query(`
    SELECT ep.id, ep.event_id AS "eventId", ep.name, ep.mention_id AS "mentionId"
    FROM kb.event_participant ep JOIN kb.product p ON p.id = $1
    WHERE ep.mention_id IS NOT NULL
      AND EXISTS (SELECT 1 FROM kb.mention_address WHERE mention_id = ep.mention_id)
      AND (lower(ep.name) = lower(p.name) OR EXISTS (
        SELECT 1 FROM kb.product_name n WHERE n.product_id = p.id AND lower(n.name) = lower(ep.name)
      ))
    ORDER BY ep.event_id, ep.id FOR UPDATE OF ep
  `, [productId]);
  const events = new Set();
  const mentions = [];
  for (const side of rows) {
    if (await resolvedMentionAddress(tx, side.name, await storedMentionUrls(tx, side.mentionId)) !== productId) continue;
    if (!await resolveSide(tx, side, productId)) continue;
    events.add(side.eventId);
    mentions.push(side.mentionId);
  }
  for (const event of events) await refreshKey(tx, event);
  return mentions;
}

// Independent confirmations of one event: reprints and mirrors share an origin and count once.
// Quotes from one page are one case; a reprint shares its origin with the original page.
export async function independentCases(db, eventId) {
  const { rows } = await db.query(`
    SELECT DISTINCT e.source_id, e.origin_key FROM kb.event_evidence x JOIN kb.evidence e ON e.id = x.evidence_id
    WHERE x.event_id = $1
  `, [eventId]);
  const parent = new Map();
  const find = (node) => {
    while (parent.get(node) !== node) node = parent.get(node);
    return node;
  };
  const join = (left, right) => parent.set(find(left), find(right));
  for (const { source_id: source, origin_key: origin } of rows) {
    for (const node of [`s:${source}`, `o:${origin}`]) if (!parent.has(node)) parent.set(node, node);
    join(`s:${source}`, `o:${origin}`);
  }
  return new Set([...parent.keys()].filter((node) => node.startsWith("s:")).map(find)).size;
}

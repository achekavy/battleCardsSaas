import { randomUUID } from "node:crypto";
import { recordMentionAddress } from "../intake/mention-address.mjs";
import { normalizePublicUrl } from "../intake/public-url.mjs";
import { createInitialQuestions } from "../intake/questions.mjs";
import { bindAddress, IdentityDecisionError, renameProduct } from "./history.mjs";
import { lockHosts, lookupName } from "./lookup.mjs";

function normalizeName(name) {
  return name.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
}

// The quote names the product as whole words: "Relay" is not named by "Relayer".
function names(quote, name) {
  const text = normalizeName(quote);
  const wanted = normalizeName(name);
  if (!wanted) return false;
  const wordChar = /[\p{L}\p{N}]/u;
  for (let at = text.indexOf(wanted); at !== -1; at = text.indexOf(wanted, at + 1)) {
    const before = text[at - 1];
    const after = text[at + wanted.length];
    if ((!before || !wordChar.test(before)) && (!after || !wordChar.test(after))) return true;
  }
  return false;
}

function hostOf(url) {
  return new URL(url).hostname;
}

function onSite(host, siteHost) {
  const base = siteHost.replace(/^www\./u, "");
  const bare = host.replace(/^www\./u, "");
  return bare === base || bare.endsWith(`.${base}`);
}

function pathPrefix(url) {
  const { pathname } = new URL(url);
  return pathname === "/" ? "/" : pathname.replace(/\/+$/u, "");
}

function safeUrl(input) {
  try {
    return normalizePublicUrl(input, { external: false });
  } catch {
    return null;
  }
}

// Outcome when the collector could not name a product: taken from the real attempts.
function outcomeWithoutIdentity(batch) {
  const outcomes = batch.attempts.map(({ outcome }) => outcome);
  return outcomes.length && outcomes.every((outcome) => !["read", "partial"].includes(outcome))
    ? "unreachable"
    : "unknown";
}

function checkVerdict({ verdict, products }) {
  if (verdict === "one_product") return products.length === 1;
  if (verdict === "several_products") {
    return products.length >= 2 && products.filter(({ isMain }) => isMain).length <= 1;
  }
  return true;
}

async function saveMention(tx, { name, domain = null, context, evidenceIds, candidateIds = [] }, createId) {
  const id = createId();
  await tx.query(`
    INSERT INTO kb.mention (id, name, domain, context, evidence_ids, candidate_ids)
    VALUES ($1, $2, $3, $4, $5, $6)
  `, [id, name, domain, context, evidenceIds, candidateIds]);
  return id;
}

async function existingProduct(tx, binding, name) {
  // Re-check under the host lock: a repeated identify finds the product registered first.
  const { rows } = await tx.query(`
    SELECT d.product_id FROM kb.product_domain d JOIN kb.product p ON p.id = d.product_id
    WHERE d.host = $1 AND d.path_prefix = $2 AND d.valid_to IS NULL AND lower(p.name) = lower($3)
    ORDER BY d.product_id
  `, [binding.host, binding.pathPrefix, name]);
  return rows[0]?.product_id;
}

async function vendorId(tx, vendor, createId) {
  const { rows } = await tx.query(
    "SELECT id FROM kb.vendor WHERE main_domain = $1 AND lower(name) = lower($2) ORDER BY id LIMIT 1",
    [vendor.domain, vendor.name],
  );
  if (rows[0]) return rows[0].id;
  const id = createId();
  await tx.query("INSERT INTO kb.vendor (id, name, main_domain) VALUES ($1, $2, $3)", [id, vendor.name, vendor.domain]);
  return id;
}

function sectionOneCandidates(product, vendor, proofKeys) {
  // Candidates only: claim intake (task 12) decides whether a quote supports each of them.
  const text = (key, predicate, value) => ({
    key: `identity:${key}`, section: 1, predicate, subject: {}, conditions: {},
    value: { type: "text", text: value }, vendorWording: value, kind: "vendor_claim", evidenceKeys: proofKeys,
  });
  return [
    text("vendor", "product.vendor", vendor.name),
    text("name", "product.name", product.name),
    ...(product.buyer.trim() ? [text("buyer", "product.buyer", product.buyer)] : []),
    ...(product.job.trim() ? [text("job", "product.job", product.job)] : []),
  ];
}

// Identity of an identify batch -> vendor, products with their own questions and section 1
// claim candidates, and mentions. recorded is the result of recordEvidence for the same batch
// in the same transaction; prepareEvidence must get the vendor hosts from the task address.
export async function applyIdentity(tx, batch, recorded, { createId = randomUUID } = {}) {
  const result = { state: "unknown", products: [], mentions: [], rejected: [], changes: [] };
  const { identity } = batch;
  if (!identity) {
    result.state = outcomeWithoutIdentity(batch);
    return result;
  }
  if (identity.verdict === "not_a_product" || identity.verdict === "unreachable") {
    result.state = identity.verdict;
    return result;
  }

  const proofs = identity.evidenceKeys.map((key) => recorded.evidence.get(key)).filter(Boolean);
  const readUrls = new Set([...recorded.attempts.values()].filter(({ page }) => page).map(({ url }) => url));
  const vendorUrl = safeUrl(identity.vendor.domain);
  const vendor = vendorUrl && { name: identity.vendor.name.trim(), domain: hostOf(vendorUrl).replace(/^www\./u, "") };
  const vendorRead = vendor && [...readUrls].some((url) => onSite(hostOf(url), vendor.domain));
  if (!checkVerdict(identity) || !vendorRead) {
    result.rejected.push({ key: "identity", reason: vendorRead === false ? "vendor_site_not_read" : "invalid_identity" });
  }

  const established = [];
  for (const product of identity.products) {
    const name = product.name.trim();
    const listed = !result.rejected.length
      ? [...new Set(product.urls.map(safeUrl).filter((url) => url && readUrls.has(url) && onSite(hostOf(url), vendor.domain)))]
      : [];
    // A product exists only if a vendor quote on one of its own official pages names it, and
    // each address is bound only by such a quote on that very page. Vendor authorship is
    // accepted only on the task's vendor hosts (task 9), so bindings never leave them.
    const own = proofs.filter((item) => item.authorType === "vendor" && listed.includes(item.url) && names(item.quote, name));
    const urls = listed.filter((url) => own.some((item) => item.url === url));
    const proof = own[0];
    if (!proof) {
      const evidenceIds = proofs.filter((item) => names(item.quote, name)).map(({ id }) => id);
      if (evidenceIds.length) {
        const candidates = await lookupName(tx, name);
        result.mentions.push(await saveMention(tx, {
          name, domain: vendor?.domain ?? null, context: "identify: product not established", evidenceIds,
          candidateIds: candidates.candidates?.map(({ productId }) => productId) ?? [],
        }, createId));
      }
      continue;
    }
    established.push({ product, name, urls, proof });
  }
  if (!established.length) return result;

  const bindings = established.flatMap(({ urls }) => urls.map((url) => ({ host: hostOf(url), pathPrefix: pathPrefix(url) })));
  await lockHosts(tx, bindings.map(({ host }) => host));
  let vendorKey;

  for (const { product, name, urls, proof } of established) {
    const own = urls.map((url) => ({ url, host: hostOf(url), pathPrefix: pathPrefix(url) }));
    let productId;
    for (const binding of own) productId ??= await existingProduct(tx, binding, name);
    productId ??= await continuedProduct(tx, { product, name, own, proofs, vendor, runId: batch.runId, decidedAt: proof.observedAt, createId }, result.changes);
    const created = !productId;
    if (created) {
      productId = createId();
      vendorKey ??= await vendorId(tx, vendor, createId);
      await tx.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ($1, $2, $3)", [productId, vendorKey, name]);
      await tx.query(`
        INSERT INTO kb.product_name (product_id, name, valid_from, evidence_id) VALUES ($1, $2, $3, $4)
      `, [productId, name, proof.observedAt, proof.id]);
      await createInitialQuestions(tx, productId, { createId });
      await tx.query(`
        INSERT INTO kb.identity_decision (id, kind, product_ids, evidence_ids, run_id, reason, new_binding)
        VALUES ($1, 'register', $2, $3, $4, 'identify', $5)
      `, [createId(), [productId], [proof.id], batch.runId, { vendorId: vendorKey, name, urls }]);
    }
    for (const [position, binding] of own.entries()) {
      await tx.query(`
        INSERT INTO kb.product_domain
          (host, path_prefix, product_id, url, evidence_id, valid_from, is_main, is_main_product)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (host, path_prefix, product_id) DO NOTHING
      `, [binding.host, binding.pathPrefix, productId, binding.url, proof.id, proof.observedAt,
        created && position === 0, product.isMain]);
    }
    // Former names are mentions until the history of identity (task 11) confirms them.
    // A former name without a quote naming it is not kept: it would become a search candidate.
    for (const former of product.formerNames) {
      const evidenceIds = proofs.filter((item) => names(item.quote, former)).map(({ id }) => id);
      if (!evidenceIds.length) continue;
      result.mentions.push(await saveMention(tx, {
        name: former.trim(), domain: vendor.domain, context: `identify: former name of ${name}`,
        evidenceIds, candidateIds: [productId],
      }, createId));
    }
    // Only this product's own quotes back its section 1 candidates; shared text is not spread.
    // Claim intake (task 12) checks them per product, so they travel with the product ID.
    const proofKeys = proofs.filter((item) => urls.includes(item.url)).map(({ key }) => key);
    result.products.push({ productId, created, claims: sectionOneCandidates(product, vendor, proofKeys) });
  }
  result.state = "registered";
  return result;
}

// ProductMention entries of any batch -> unresolved mentions with registry candidates.
export async function saveMentions(tx, batch, recorded, { createId = randomUUID, addressProofs = new Map() } = {}) {
  const ids = [];
  const rejected = [];
  for (const mention of batch.mentions) {
    const evidenceIds = mention.evidenceKeys.map((key) => recorded.evidence.get(key)?.id);
    if (!evidenceIds.length || evidenceIds.some((id) => !id)) {
      rejected.push({ key: mention.key, reason: "rejected_dependency" });
      continue;
    }
    const domainUrl = mention.domain === undefined ? null : safeUrl(mention.domain);
    const candidates = await lookupName(tx, mention.name);
    const mentionId = await saveMention(tx, {
      name: mention.name.trim(), domain: domainUrl && hostOf(domainUrl), context: mention.context, evidenceIds,
      candidateIds: candidates.candidates?.map(({ productId }) => productId) ?? [],
    }, createId);
    await recordMentionAddress(tx, mentionId, addressProofs.get(mention), recorded);
    ids.push(mentionId);
  }
  return { ids, rejected };
}

// Before creating a product: is this an already known one under a new name or a second address?
// Only the explicit vendor statements accepted by the registry history (task 11) count.
async function continuedProduct(tx, { product, name, own, proofs, vendor, runId, decidedAt, createId }, changes) {
  for (const former of product.formerNames) {
    for (const binding of own) {
      const existing = await existingProduct(tx, binding, former);
      if (!existing) continue;
      try {
        const decision = await renameProduct(tx, {
          productId: existing, formerName: former, newName: name, evidence: proofs, runId, decidedAt, createId,
        });
        changes.push(...decision.changes);
        return existing;
      } catch (error) {
        if (!(error instanceof IdentityDecisionError)) throw error;
      }
    }
  }
  const { rows: namesakes } = await tx.query(`
    SELECT p.id FROM kb.product p JOIN kb.vendor v ON v.id = p.vendor_id
    WHERE lower(p.name) = lower($1) AND lower(v.name) = lower($2) AND p.status <> 'merged' ORDER BY p.id
  `, [name, vendor.name]);
  for (const { id } of namesakes) {
    for (const { url } of own) {
      try {
        const decision = await bindAddress(tx, { productId: id, url, evidence: proofs, runId, decidedAt, createId });
        changes.push(...decision.changes);
        return id;
      } catch (error) {
        if (!(error instanceof IdentityDecisionError)) throw error;
      }
    }
  }
  return undefined;
}

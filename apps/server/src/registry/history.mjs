import { randomUUID } from "node:crypto";
import { recordChange } from "../intake/changes.mjs";
import { normalizePublicUrl } from "../intake/public-url.mjs";

// Word lists are deliberately narrow: a missed decision stays a mention or a separate product,
// a wrong one glues two offers together.
const sameOfferWords = /\b(?:same (?:product|platform|offer|service)|(?:second|another|other) official (?:site|page|domain|address)|official (?:pages?|sites?|domains?|address(?:es)?) (?:is|are|include))\b/iu;
// A confirmed duplicate, not a bundle ("is now part of") or a consolidation (closure with a successor).
const mergeWords = /\bsame (?:product|offer|platform|service) as\b/iu;
const separateWords = /\b(?:separate (?:\w+ )?(?:product|offer)|incorrectly linked|not the same|is distinct)\b/iu;
const denialWords = /\b(?:not|never|isn't|aren't|incorrectly)\b/iu;
// "close" alone is everyday sales wording ("close deals"), so it is not a closure word.
const closureWords = /\b(?:discontinu(?:e|es|ed|ing)|retir(?:e|es|ed|ing|ement)|stop(?:s|ped)? selling|sunset(?:s|ting)?|end[\s-]of[\s-]life|shut(?:s|ting)? down|no longer (?:sold|offered|available))\b/iu;
const closureDenial = /\b(?:not|never|no plans? to)\s+(?:\w+\s+){0,2}(?:discontinu|retir|sunset|shut|stop)/iu;

export class IdentityDecisionError extends Error {
  constructor(code) {
    super(`Identity decision refused (${code})`);
    this.name = "IdentityDecisionError";
    this.code = code;
  }
}

function escaped(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replace(/\s+/gu, "\\s+");
}

function namePattern(name) {
  return `(?<![\\p{L}\\p{N}])${escaped(name.trim())}(?![\\p{L}\\p{N}])`;
}

function names(text, name) {
  return new RegExp(namePattern(name), "iu").test(text);
}

function anyPattern(text, sources) {
  return sources.some((source) => new RegExp(source, "iu").test(text));
}

// "A renamed to B", "renamed A to B", "B, formerly A", "A is now called B": the direction matters,
// otherwise the vendor's own rename quote would undo the rename.
function renamed(quote, from, to) {
  const [a, b] = [namePattern(from), namePattern(to)];
  return anyPattern(quote, [
    `${a}\\s+(?:(?:has|have)\\s+been\\s+|was\\s+|is\\s+|will\\s+be\\s+)?(?:renamed|rebranded)\\s+(?:to|as)\\s+${b}`,
    `(?:renamed|rebranded|renaming|rebranding)\\s+${a}\\s+(?:to|as)\\s+${b}`,
    `${b}\\s*[,(]?\\s*(?:formerly|previously)(?:\\s+(?:called|named|known\\s+as))?\\s+${a}`,
    `${a}\\s*,?\\s*(?:is\\s+)?now\\s+(?:called|named|known\\s+as)\\s+${b}`,
    `${a}\\s+is\\s+now\\s+${b}`,
    `${b}\\s+is\\s+the\\s+new\\s+name\\s+(?:of|for)\\s+${a}`,
  ]);
}

// "Its successor is B", "replaced by B", "B replaces A"; not "A is the successor to B".
function succeeded(quote, closed, next) {
  const [a, b] = [namePattern(closed), namePattern(next)];
  return anyPattern(quote, [
    `(?:successor|replacement)\\s+(?:is|will\\s+be)\\s+${b}`,
    `(?:replaced|succeeded)\\s+by\\s+${b}`,
    `${b}\\s+(?:is|will\\s+be)\\s+(?:the|its)\\s+(?:successor|replacement)`,
    `${b}\\s+(?:replaces|will\\s+replace)\\s+${a}`,
  ]);
}

// The quote names this exact address, not a longer one: ".../relay" is not ".../relay-old".
function mentionsUrl(quote, url) {
  return new RegExp(`${escaped(url.replace(/\/$/u, ""))}/?(?![\\w/-]|\\.\\w)`, "iu").test(quote);
}

function onBinding(url, bindings) {
  const { hostname, pathname } = new URL(url);
  return bindings.some(({ host, path_prefix: prefix }) => host === hostname
    && (prefix === "/" || pathname === prefix || pathname.startsWith(`${prefix}/`)));
}

function day(value) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function startOf(date) {
  return `${day(date)}T00:00:00Z`;
}

async function product(tx, productId) {
  const { rows } = await tx.query("SELECT * FROM kb.product WHERE id = $1 FOR UPDATE", [productId]);
  if (!rows[0]) throw new IdentityDecisionError("unknown_product");
  return rows[0];
}

// What an identity decision touches: the product's claims, versions and events, for later correction.
async function affectedIds(tx, productIds) {
  const { rows: claims } = await tx.query("SELECT id FROM kb.claim WHERE product_id = ANY($1) ORDER BY id", [productIds]);
  const { rows: versions } = await tx.query(`
    SELECT v.id FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id WHERE c.product_id = ANY($1) ORDER BY v.id
  `, [productIds]);
  const { rows: events } = await tx.query(
    "SELECT DISTINCT event_id AS id FROM kb.event_participant WHERE product_id = ANY($1) ORDER BY event_id",
    [productIds],
  );
  return {
    productIds: [...productIds].sort(), claimIds: claims.map(({ id }) => id),
    versionIds: versions.map(({ id }) => id), eventIds: events.map(({ id }) => id),
  };
}

async function decide(tx, { kind, productIds, evidence, runId, reason, previous, next, decidedAt, createId }) {
  const affected = await affectedIds(tx, productIds);
  await tx.query(`
    INSERT INTO kb.identity_decision (id, kind, product_ids, evidence_ids, decided_at, run_id, reason, previous_binding, new_binding)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
  `, [createId(), kind, productIds, evidence.map(({ id }) => id), decidedAt, runId, reason, previous, { ...next, affected }]);
  const changes = [];
  for (const productId of [...new Set(productIds)].sort()) {
    changes.push(await recordChange(tx, {
      kind: "identity_changed", productId, detectedAt: new Date(decidedAt).toISOString(),
    }, { createId }));
  }
  return { repeated: false, affected, changes };
}

const repeated = { repeated: true, changes: [] };

function quoteWith(evidence, test) {
  return evidence.find((item) => item.authorType === "vendor" && test(item.quote));
}

// "X renamed to Y": the same product continues; the former name stays searchable with its interval.
export async function renameProduct(tx, { productId, formerName, newName, effectiveFrom, evidence, runId, decidedAt, createId = randomUUID }) {
  const current = await product(tx, productId);
  const proof = quoteWith(evidence, (quote) => renamed(quote, formerName, newName));
  if (!proof) throw new IdentityDecisionError("rename_not_supported");
  if (current.name.toLowerCase() === newName.trim().toLowerCase()) return repeated;
  if (current.name.toLowerCase() !== formerName.trim().toLowerCase()) throw new IdentityDecisionError("former_name_mismatch");
  const boundary = startOf(effectiveFrom ?? proof.observedAt);
  await tx.query(`
    UPDATE kb.product_name SET valid_to = $3, is_current = false
    WHERE product_id = $1 AND lower(name) = lower($2) AND valid_to IS NULL AND valid_from < $3
  `, [productId, formerName, boundary]);
  await tx.query(`
    INSERT INTO kb.product_name (product_id, name, valid_from, evidence_id) VALUES ($1, $2, $3, $4)
  `, [productId, newName.trim(), boundary, proof.id]);
  await tx.query("UPDATE kb.product SET name = $2 WHERE id = $1", [productId, newName.trim()]);
  // Mentions of the former name now point to this product.
  await tx.query(`
    UPDATE kb.mention SET status = 'resolved', resolved_product_id = $1
    WHERE lower(name) = lower($2) AND $1 = ANY(candidate_ids) AND status = 'unresolved'
  `, [productId, formerName]);
  return decide(tx, {
    kind: "rename", productIds: [productId], evidence: [proof], runId, reason: "vendor_rename", decidedAt,
    previous: { name: formerName }, next: { name: newName.trim(), effectiveFrom: day(boundary) }, createId,
  });
}

// A second official address: a vendor quote on one of the product's known official addresses
// names the product and the new address as its official page or the same offer. The new site's
// own claim is not enough: any site, partner or look-alike could declare itself official.
export async function bindAddress(tx, { productId, url, evidence, runId, decidedAt, createId = randomUUID }) {
  const current = await product(tx, productId);
  const address = normalizePublicUrl(url, { external: false });
  const { rows: known } = await tx.query(
    "SELECT host, path_prefix FROM kb.product_domain WHERE product_id = $1 AND valid_to IS NULL",
    [productId],
  );
  const proof = evidence.find((item) => item.authorType === "vendor" && onBinding(item.url, known)
    && names(item.quote, current.name) && sameOfferWords.test(item.quote) && mentionsUrl(item.quote, address));
  if (!proof) throw new IdentityDecisionError("address_not_supported");
  const { hostname, pathname } = new URL(address);
  const prefix = pathname === "/" ? "/" : pathname.replace(/\/+$/u, "");
  const { rowCount } = await tx.query(`
    INSERT INTO kb.product_domain (host, path_prefix, product_id, url, evidence_id, valid_from)
    VALUES ($1, $2, $3, $4, $5, $6)
    ON CONFLICT (host, path_prefix, product_id) DO NOTHING
  `, [hostname, prefix, productId, address, proof.id, proof.observedAt]);
  if (!rowCount) return repeated;
  return decide(tx, {
    kind: "bind_address", productIds: [productId], evidence: [proof], runId, reason: "vendor_same_offer", decidedAt,
    previous: null, next: { url: address }, createId,
  });
}

// Closure with the vendor's own date; a confirmed successor is linked, its terms are not copied.
export async function closeProduct(tx, { productId, effectiveFrom, successorId, evidence, runId, decidedAt, createId = randomUUID }) {
  const current = await product(tx, productId);
  const proof = quoteWith(evidence, (quote) => names(quote, current.name)
    && closureWords.test(quote) && !closureDenial.test(quote));
  if (!proof) throw new IdentityDecisionError("closure_not_supported");
  let successor = null;
  if (successorId) {
    const next = await product(tx, successorId);
    if (successorId === productId) throw new IdentityDecisionError("successor_is_self");
    // The vendor names the successor on the closure page or next to the closed product's name.
    if (!evidence.some((item) => item.authorType === "vendor" && succeeded(item.quote, current.name, next.name)
      && (item.url === proof.url || names(item.quote, current.name)))) {
      throw new IdentityDecisionError("successor_not_supported");
    }
    successor = successorId;
  }
  const closedAt = effectiveFrom ? day(effectiveFrom) : null;
  if (current.status === "closed" && (current.closed_at ?? null) === closedAt && (current.successor_id ?? null) === successor) return repeated;
  await tx.query("UPDATE kb.product SET status = 'closed', closed_at = $2, successor_id = $3 WHERE id = $1", [productId, closedAt, successor]);
  return decide(tx, {
    kind: "close", productIds: successor ? [productId, successor] : [productId], evidence: [proof], runId,
    reason: closedAt ? "vendor_closure" : "vendor_closure_date_unknown", decidedAt,
    previous: { status: current.status, closedAt: current.closed_at, successorId: current.successor_id },
    next: { status: "closed", closedAt, successorId: successor }, createId,
  });
}

async function mergeTarget(tx, productId) {
  const seen = new Set();
  let id = productId;
  for (;;) {
    if (seen.has(id)) throw new IdentityDecisionError("merge_cycle");
    seen.add(id);
    const { rows } = await tx.query("SELECT merged_into_id FROM kb.product WHERE id = $1", [id]);
    if (!rows[0]?.merged_into_id) return id;
    id = rows[0].merged_into_id;
  }
}

// A confirmed duplicate: the source points to the target; history and bindings stay where they were.
export async function mergeProducts(tx, { sourceId, targetId, evidence, runId, decidedAt, createId = randomUUID }) {
  const [source, target] = [await product(tx, sourceId), await product(tx, targetId)];
  if (sourceId === targetId) throw new IdentityDecisionError("merge_cycle");
  if (source.merged_into_id === targetId) return repeated;
  // Re-pointing needs the reverse decision first, so the journal keeps each binding it replaced.
  if (source.merged_into_id) throw new IdentityDecisionError("already_merged");
  if (await mergeTarget(tx, targetId) === sourceId) throw new IdentityDecisionError("merge_cycle");
  const proof = quoteWith(evidence, (quote) => names(quote, source.name) && names(quote, target.name)
    && mergeWords.test(quote) && !denialWords.test(quote) && !separateWords.test(quote));
  if (!proof) throw new IdentityDecisionError("merge_not_supported");
  await tx.query("UPDATE kb.product SET status = 'merged', merged_into_id = $2 WHERE id = $1", [sourceId, targetId]);
  return decide(tx, {
    kind: "merge", productIds: [sourceId, targetId], evidence: [proof], runId, reason: "vendor_same_product", decidedAt,
    previous: { status: source.status, mergedIntoId: null }, next: { mergedIntoId: targetId }, createId,
  });
}

// The reverse decision of a mistaken merge, with the explicit list of what to restore.
export async function unmergeProducts(tx, { sourceId, targetId, evidence, runId, decidedAt, createId = randomUUID }) {
  const source = await product(tx, sourceId);
  const target = await product(tx, targetId);
  if (source.merged_into_id !== targetId) return repeated;
  const proof = quoteWith(evidence, (quote) => names(quote, source.name) && names(quote, target.name) && separateWords.test(quote));
  if (!proof) throw new IdentityDecisionError("separation_not_supported");
  const { rows: [merge] } = await tx.query(`
    SELECT previous_binding FROM kb.identity_decision
    WHERE kind = 'merge' AND product_ids = $1 ORDER BY decided_at DESC LIMIT 1
  `, [[sourceId, targetId]]);
  const status = merge?.previous_binding?.status ?? "active";
  await tx.query("UPDATE kb.product SET status = $2, merged_into_id = NULL WHERE id = $1", [sourceId, status]);
  return decide(tx, {
    kind: "unmerge", productIds: [sourceId, targetId], evidence: [proof], runId, reason: "vendor_correction", decidedAt,
    previous: { mergedIntoId: targetId }, next: { status, mergedIntoId: null }, createId,
  });
}

// Registry state of a product at a moment: name, former names and the product a merge points to.
export async function identityAt(db, productId, at) {
  const moment = new Date(at).toISOString();
  const { rows: namesAt } = await db.query(`
    SELECT name, valid_from, valid_to FROM kb.product_name
    WHERE product_id = $1 AND valid_from <= $2 ORDER BY valid_from
  `, [productId, moment]);
  const current = namesAt.find(({ valid_to: to }) => !to || to > new Date(moment));
  const { rows: merges } = await db.query(`
    SELECT kind, product_ids, decided_at FROM kb.identity_decision
    WHERE kind IN ('merge', 'unmerge') AND product_ids[1] = $1 AND decided_at <= $2 ORDER BY decided_at
  `, [productId, moment]);
  const last = merges.at(-1);
  return {
    productId,
    name: current?.name ?? null,
    formerNames: namesAt.filter((row) => row !== current && row.valid_to && row.valid_to <= new Date(moment)).map(({ name }) => name),
    mergedInto: last?.kind === "merge" ? last.product_ids[1] : null,
  };
}

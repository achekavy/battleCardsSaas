import { createHash, randomUUID } from "node:crypto";
import { validateIntakeResult } from "../contracts/validate.mjs";
import { withTransaction } from "../db/pool.mjs";
import { closeProduct, IdentityDecisionError } from "../registry/history.mjs";
import { applyIdentity, saveMentions } from "../registry/identify.mjs";
import { lockHosts, lookupName } from "../registry/lookup.mjs";
import { lockProductFacts } from "./changes.mjs";
import { checkMissingQuotes } from "./conflicts.mjs";
import { linkEventMentions, recordEvents } from "./events.mjs";
import { prepareEvidence, recordEvidence, verifyBatchRun } from "./evidence.mjs";
import { recordGaps } from "./gaps.mjs";
import { prepareMentionAddresses } from "./mention-address.mjs";
import { checkObservations, publicProductContext } from "./observations.mjs";
import { normalizePublicUrl } from "./public-url.mjs";
import { markAnswered } from "./questions.mjs";
import { applyObservations } from "./versions.mjs";

export class BatchConflictError extends Error {
  constructor() {
    super("Batch ID was already used for different content");
    this.name = "BatchConflictError";
    this.code = "batch_id_conflict";
  }
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().filter((key) => value[key] !== undefined)
      .map((key) => [key, canonical(value[key])]));
  }
  return value;
}

export function batchFingerprint(batch) {
  return createHash("sha256").update(JSON.stringify(canonical(batch))).digest("hex");
}

async function receipt(db, batchId) {
  const { rows } = await db.query("SELECT payload_hash, result FROM kb.batch_receipt WHERE batch_id = $1", [batchId]);
  return rows[0];
}

function stored(row, hash) {
  if (row.payload_hash !== hash) throw new BatchConflictError();
  return { result: row.result, repeated: true };
}

// Vendor hosts for quote authorship: for identify, the address of the task; otherwise the
// registry's hosts of the product, the vendor's main domain first.
async function vendorHostsFor(db, task) {
  if (task.mode === "identify") return [new URL(normalizePublicUrl(task.target.url, { external: false })).hostname];
  const { rows } = await db.query(`
    SELECT v.main_domain AS host, 0 AS rank FROM kb.product p JOIN kb.vendor v ON v.id = p.vendor_id WHERE p.id = $1
    UNION SELECT DISTINCT d.host, 1 AS rank FROM kb.product_domain d WHERE d.product_id = $1 AND d.valid_to IS NULL
    ORDER BY rank, host
  `, [task.productId]);
  return [...new Set(rows.map(({ host }) => host))];
}

// What a task lets intake change: whole sections, the areas of its questions, and for recheck
// the claims and events its sources support. A page read or a predicate elsewhere widens nothing.
async function taskAreas(tx, task) {
  if (task.mode === "identify") return [{ section: 1 }];
  const areas = (task.sections ?? []).map((section) => ({ section }));
  if (task.questionIds?.length) {
    const { rows } = await tx.query(
      "SELECT section, predicate, subject, conditions FROM kb.question WHERE id = ANY($1) AND product_id = $2",
      [task.questionIds, task.productId],
    );
    areas.push(...rows);
  }
  if (task.mode === "recheck") {
    const sourceIds = task.sources.map(({ sourceId }) => sourceId);
    const { rows } = await tx.query(`
      SELECT DISTINCT c.section, c.predicate, c.identity_key AS "identityKey"
      FROM kb.claim c JOIN kb.observation o ON o.claim_id = c.id JOIN kb.evidence e ON e.id = o.evidence_id
      WHERE c.product_id = $1 AND e.source_id = ANY($2)
      UNION
      SELECT DISTINCT 8, 'customer.' || ce.kind, NULL
      FROM kb.customer_event ce JOIN kb.event_participant p ON p.event_id = ce.id
      JOIN kb.event_evidence ee ON ee.event_id = ce.id JOIN kb.evidence e ON e.id = ee.evidence_id
      WHERE p.product_id = $1 AND e.source_id = ANY($2)
    `, [task.productId, sourceIds]);
    areas.push(...rows.map((row) => ({ ...row, sourceIds })));
  }
  return areas;
}

const contains = (whole, part = {}) => Object.entries(part ?? {}).every(([field, value]) => whole?.[field] === value);
const inArea = (area, section, predicate) => area.section === section && (!area.predicate || area.predicate === predicate);
const inAreas = (areas, section, predicate) => areas.some((area) => inArea(area, section, predicate));

// A claim is in the task when one area takes its predicate, subject, conditions and sources.
function claimInAreas(areas) {
  return (observation, normalized, evidence) => areas.some((area) => inArea(area, observation.section, observation.predicate)
    && contains(normalized.subject, area.subject) && contains(normalized.conditions, area.conditions)
    && (!area.identityKey || area.identityKey === normalized.identityKey)
    && (!area.sourceIds || evidence.every(({ sourceId }) => area.sourceIds.includes(sourceId))));
}

// Attempt scopes cut to the task's sections and predicates: a pricing task never reopens a
// support question because its page lost a support quote.
function boundedAttempts(recorded, areas) {
  const sections = [...new Set(areas.map(({ section }) => String(section)))];
  const predicates = areas.every(({ predicate }) => predicate) ? [...new Set(areas.map(({ predicate }) => predicate))] : [];
  const cut = (own, bound) => (!own.length ? bound : !bound.length ? own : own.filter((item) => bound.includes(item)));
  const attempts = new Map([...recorded.attempts].map(([key, attempt]) => {
    const own = attempt.scope ?? [];
    const ownSections = cut(own.filter((item) => /^[1-9]$/u.test(item)), sections);
    const ownPredicates = cut(own.filter((item) => !/^[1-9]$/u.test(item)), predicates);
    const empty = !areas.length || !ownSections.length
      || (own.some((item) => !/^[1-9]$/u.test(item)) && predicates.length && !ownPredicates.length);
    return [key, { ...attempt, scope: empty ? ["none"] : [...ownSections, ...ownPredicates] }];
  }));
  return { ...recorded, attempts };
}

// Events and gaps outside the task are refused like out-of-scope claims.
function within(items, areas, place, rejected) {
  return items.filter((item) => {
    const [section, predicate] = place(item);
    if (inAreas(areas, section, predicate)) return true;
    rejected.push({ key: item.key, reason: "out_of_scope" });
    return false;
  });
}

// Products in ID order, after the pages: deliveries for one product queue up here instead of
// deadlocking on its questions, claims and events.
async function lockProducts(tx, productIds) {
  await tx.query("SELECT id FROM kb.product WHERE id = ANY($1) ORDER BY id FOR NO KEY UPDATE", [[...new Set(productIds)]]);
}

// The single path of facts into kb: one FindingBatch from a confirmed run, one transaction.
// A repeated delivery returns the stored result and its change IDs without touching anything.
export async function acceptBatch(kbWriter, batch, run, { lookup, now = () => new Date(), createId = randomUUID, failAfterVersions } = {}) {
  verifyBatchRun(batch, run);
  const hash = batchFingerprint(batch);
  const known = await receipt(kbWriter, batch.batchId);
  if (known?.result) return stored(known, hash);

  const vendorHosts = await vendorHostsFor(kbWriter, run.task);
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts });
  const addressProofs = await prepareMentionAddresses(prepared, { lookup });

  return withTransaction(kbWriter, async (tx) => {
    // Order address intake and registration on the same host before either locks a source.
    const hosts = [...addressProofs.values()].map(({ url }) => new URL(url).hostname);
    if (run.task.mode === "identify") {
      for (const { url, page } of prepared.attempts.values()) {
        if (page) hosts.push(new URL(url).hostname);
      }
    }
    await lockHosts(tx, hosts);
    if (batch.productId) await lockProductFacts(tx, [batch.productId]);
    const reserved = await tx.query(`
      INSERT INTO kb.batch_receipt (batch_id, payload_hash, run_id) VALUES ($1, $2, $3)
      ON CONFLICT (batch_id) DO NOTHING RETURNING batch_id
    `, [batch.batchId, hash, batch.runId]);
    if (!reserved.rowCount) {
      // Another delivery of this batch committed first: return what it stored.
      const other = await tx.query("SELECT payload_hash, result FROM kb.batch_receipt WHERE batch_id = $1 FOR UPDATE", [batch.batchId]);
      return stored(other.rows[0], hash);
    }
    const recordedAt = now();
    const recorded = await recordEvidence(tx, prepared, { createId });
    if (batch.productId) await lockProducts(tx, [batch.productId]);
    const publicProduct = ["research", "question"].includes(run.task.mode)
      ? await publicProductContext(tx, batch.productId) : null;
    const areas = await taskAreas(tx, run.task);
    const scope = claimInAreas(areas);
    const rejected = [...recorded.rejected];
    const changes = [];
    let observations = 0;
    const claimIds = [];
    const acceptedKeys = new Set();

    const applyClaims = async (productId, claims, claimScope) => {
      const checked = await checkObservations(tx, productId, claims, recorded, { createId, allowedScope: claimScope, publicProduct });
      rejected.push(...checked.rejected);
      const applied = await applyObservations(tx, checked.accepted, { recordedAt, createId });
      for (const { key } of checked.accepted) acceptedKeys.add(key);
      observations += applied.observations;
      changes.push(...applied.changes);
      claimIds.push(...applied.claimIds);
    };

    let registry;
    if (run.task.mode === "identify") {
      registry = await applyIdentity(tx, batch, recorded, { createId });
      rejected.push(...registry.rejected);
      changes.push(...(registry.changes ?? []));
      await lockProducts(tx, registry.products.map(({ productId }) => productId));
      for (const product of registry.products) {
        await linkEventMentions(tx, product.productId);
        await applyClaims(product.productId, product.claims, scope);
      }
    } else {
      await applyClaims(batch.productId, batch.claims, scope);
      changes.push(...await registryFromClaims(tx, batch, recorded, acceptedKeys, rejected, { recordedAt, createId }));
    }
    if (failAfterVersions) await failAfterVersions();
    const mentions = await saveMentions(tx, batch, recorded, { createId, addressProofs });
    rejected.push(...mentions.rejected);
    if (batch.productId) await checkMissingQuotes(tx, boundedAttempts(recorded, areas), { productId: batch.productId, recordedAt, createId });
    const scoped = {
      ...batch,
      events: within(batch.events, areas, ({ kind }) => [8, `customer.${kind}`], rejected),
      gaps: within(batch.gaps, areas, ({ section, predicate }) => [section, predicate], rejected),
    };
    const events = await recordEvents(tx, scoped, recorded, { recordedAt, createId, addressProofs, publicProduct });
    rejected.push(...events.rejected);
    changes.push(...events.changes);
    const gaps = batch.productId ? await recordGaps(tx, scoped, recorded, { recordedAt, createId }) : { accepted: [], rejected: [] };
    rejected.push(...gaps.rejected);
    changes.push(...await markAnswered(tx, claimIds, changes, { recordedAt, createId }));

    const result = validateIntakeResult({
      batchId: batch.batchId,
      accepted: {
        evidence: [...recorded.evidence.values()].filter(({ created }) => created).length,
        observations,
        events: events.accepted.filter(({ created }) => created).length,
        gaps: gaps.accepted.length,
      },
      rejected,
      changes,
    });
    await tx.query("UPDATE kb.batch_receipt SET result = $2 WHERE batch_id = $1", [batch.batchId, result]);
    return { result, repeated: false, registry };
  });
}

const closedWords = /\b(?:closed|discontinu\w*|retir\w*|end[- ]of[- ]life|no longer sold|sunset\w*)\b/iu;

// Registry decisions a batch states explicitly: a proven closure with its date and successor.
// Merges and splits have no input in FindingBatch; they are not inferred here.
async function registryFromClaims(tx, batch, recorded, acceptedKeys, rejected, { recordedAt, createId }) {
  const status = batch.claims.find((claim) => acceptedKeys.has(claim.key) && claim.predicate === "product.status"
    && claim.value.type === "text" && closedWords.test(claim.value.text));
  if (!status) return [];
  const successorClaim = batch.claims.find((claim) => acceptedKeys.has(claim.key) && claim.predicate === "product.successor"
    && claim.value.type === "text");
  let successorId;
  if (successorClaim) {
    const found = await lookupName(tx, successorClaim.value.text);
    if (found.candidates?.length === 1) successorId = found.candidates[0].productId;
  }
  const keys = [...status.evidenceKeys, ...(successorClaim?.evidenceKeys ?? [])];
  const evidence = keys.map((key) => recorded.evidence.get(key)).filter(Boolean);
  try {
    const decision = await closeProduct(tx, {
      productId: batch.productId, effectiveFrom: status.effectiveFrom, successorId, evidence,
      runId: batch.runId, decidedAt: recordedAt, createId,
    });
    return decision.changes;
  } catch (error) {
    if (!(error instanceof IdentityDecisionError)) throw error;
    rejected.push({ key: status.key, reason: error.code });
    return [];
  }
}

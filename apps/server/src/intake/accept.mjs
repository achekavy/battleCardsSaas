import { createHash, randomUUID } from "node:crypto";
import { validateIntakeResult } from "../contracts/validate.mjs";
import { withTransaction } from "../db/pool.mjs";
import { closeProduct, IdentityDecisionError } from "../registry/history.mjs";
import { applyIdentity, saveMentions } from "../registry/identify.mjs";
import { lookupName } from "../registry/lookup.mjs";
import { lockProductFacts } from "./changes.mjs";
import { checkMissingQuotes } from "./conflicts.mjs";
import { linkEventMentions, recordEvents } from "./events.mjs";
import { prepareEvidence, recordEvidence, verifyBatchRun } from "./evidence.mjs";
import { recordGaps } from "./gaps.mjs";
import { checkObservations } from "./observations.mjs";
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

// The sections and predicates a task allows intake to change.
async function allowedScope(db, task) {
  if (task.mode === "identify") return ["1"];
  if (task.mode === "question" || (task.questionIds?.length && !task.sections?.length)) {
    const { rows } = await db.query(
      "SELECT DISTINCT section, predicate FROM kb.question WHERE id = ANY($1) AND product_id = $2",
      [task.questionIds ?? [], task.productId],
    );
    const scope = rows.flatMap(({ section, predicate }) => (predicate ? [String(section), predicate] : [String(section)]));
    return scope.length ? [...new Set(scope)] : ["none"];
  }
  if (task.sections?.length) return task.sections.map(String);
  return undefined;
}

// The single path of facts into kb: one FindingBatch from a confirmed run, one transaction.
// A repeated delivery returns the stored result and its change IDs without touching anything.
export async function acceptBatch(kbWriter, batch, run, { lookup, now = () => new Date(), createId = randomUUID, failAfterVersions } = {}) {
  verifyBatchRun(batch, run);
  const hash = batchFingerprint(batch);
  const known = await receipt(kbWriter, batch.batchId);
  if (known?.result) return stored(known, hash);

  const vendorHosts = await vendorHostsFor(kbWriter, run.task);
  const scope = await allowedScope(kbWriter, run.task);
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts });

  return withTransaction(kbWriter, async (tx) => {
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
    const rejected = [...recorded.rejected];
    const changes = [];
    let observations = 0;
    const claimIds = [];
    const acceptedKeys = new Set();

    const applyClaims = async (productId, claims, claimScope) => {
      const checked = await checkObservations(tx, productId, claims, recorded, { createId, allowedScope: claimScope });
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
      for (const product of registry.products) {
        if (product.created) await linkEventMentions(tx, product.productId);
        await applyClaims(product.productId, product.claims, ["1"]);
      }
    } else {
      await applyClaims(batch.productId, batch.claims, scope);
      changes.push(...await registryFromClaims(tx, batch, recorded, acceptedKeys, rejected, { recordedAt, createId }));
    }
    if (failAfterVersions) await failAfterVersions();
    const mentions = await saveMentions(tx, batch, recorded, { createId });
    rejected.push(...mentions.rejected);
    if (batch.productId) await checkMissingQuotes(tx, recorded, { productId: batch.productId, recordedAt, createId });
    const events = await recordEvents(tx, batch, recorded, { recordedAt, createId });
    rejected.push(...events.rejected);
    changes.push(...events.changes);
    const gaps = batch.productId ? await recordGaps(tx, batch, recorded, { recordedAt, createId }) : { accepted: [], rejected: [] };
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

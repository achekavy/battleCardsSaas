import { randomUUID } from "node:crypto";
import { validateFactChanged } from "../contracts/validate.mjs";

// Both intake and publication take these locks in product-ID order and
// release them at commit. No network call holds a public product lock.
export async function lockProductFacts(client, productIds) {
  for (const productId of [...new Set(productIds.filter(Boolean))].sort()) {
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 623))", [productId]);
  }
}

function iso(value) {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function day(value) {
  if (!value) return undefined;
  return value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
}

export function factChangedMessage(row) {
  const message = {
    changeId: row.id,
    kind: row.kind,
    productId: row.product_id,
    ...(row.claim_id && { claimId: row.claim_id }),
    ...(row.prev_version_id && { previousVersionId: row.prev_version_id }),
    ...(row.new_version_id && { currentVersionId: row.new_version_id }),
    ...(row.section && { section: row.section }),
    ...(row.predicate && { predicate: row.predicate }),
    ...(row.subject_terms && { subjectTerms: row.subject_terms }),
    detectedAt: iso(row.detected_at),
    ...(row.effective_from && { effectiveFrom: day(row.effective_from) }),
  };
  return validateFactChanged(message);
}

// One row of the change journal, written in the intake transaction. Returns the FactChanged message.
export async function recordChange(tx, change, { createId = randomUUID } = {}) {
  const { rows: [row] } = await tx.query(`
    INSERT INTO kb.fact_change
      (id, kind, product_id, claim_id, prev_version_id, new_version_id, detected_at, effective_from,
       section, predicate, subject_terms)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
    RETURNING *
  `, [
    createId(), change.kind, change.productId, change.claimId ?? null, change.previousVersionId ?? null,
    change.currentVersionId ?? null, change.detectedAt, change.effectiveFrom ?? null,
    change.section ?? null, change.predicate ?? null, change.subjectTerms ?? null,
  ]);
  return factChangedMessage(row);
}

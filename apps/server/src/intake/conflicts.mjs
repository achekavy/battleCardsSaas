import { randomUUID } from "node:crypto";
import { recordChange } from "./changes.mjs";
import { claimQuestion } from "./questions.mjs";

// How far a source may go (design "Что даёт право на ответ"); weaker ones never outweigh stronger ones.
export const strength = { rule: 3, vendor_claim: 2, customer_experience: 1, opinion: 1 };

function normalizeText(text) {
  return (text ?? "").replace(/\s+/gu, " ").trim();
}

function day(value) {
  if (!value) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
}

function startDay(version) {
  return day(version.effective_from) ?? day(version.first_confirmed_at);
}

export async function openConflict(tx, claimId) {
  const { rows } = await tx.query(
    "SELECT * FROM kb.conflict WHERE claim_id = $1 AND resolved_at IS NULL FOR UPDATE",
    [claimId],
  );
  return rows[0];
}

// Quotes behind a version, with the latest known text of each page and the strength of each reading.
async function supportOf(tx, versionId) {
  const { rows } = await tx.query(`
    SELECT DISTINCT e.id AS evidence_id, e.quote, s.id AS source_id, s.last_text, o.kind
    FROM kb.observation o JOIN kb.evidence e ON e.id = o.evidence_id JOIN kb.source s ON s.id = e.source_id
    WHERE o.version_id = $1
  `, [versionId]);
  return rows;
}

// A page still supports a quote when its latest successful text contains it.
function stillShown({ quote, last_text: text }) {
  return normalizeText(text).includes(normalizeText(quote));
}

// Pages that still show a version and are at least as strong as the new reading. The new reading's
// own page counts too: a page that shows both values at once contradicts itself.
async function stillShowing(tx, versionId, row) {
  return (await supportOf(tx, versionId)).filter((item) => strength[item.kind] >= strength[row.kind] && stillShown(item));
}

async function sourceOf(tx, evidenceId) {
  const { rows } = await tx.query("SELECT source_id FROM kb.evidence WHERE id = $1", [evidenceId]);
  return rows[0].source_id;
}

// Opens (or reopens) the public question about one claim and records why.
export async function openClaimQuestion(tx, claim, history, { createId = randomUUID, recordedAt = new Date() } = {}) {
  const questionId = await claimQuestion(tx, claim, { createId, createdAt: recordedAt });
  await tx.query("UPDATE kb.question SET status = 'open' WHERE id = $1", [questionId]);
  await tx.query(`
    INSERT INTO kb.question_history (id, question_id, recorded_at, status, kind, text, checked, check_attempt_id, evidence_ids)
    VALUES ($1, $2, $3, 'open', $4, $5, $6, $7, $8)
  `, [
    createId(), questionId, recordedAt, history.kind, history.text, history.checked ?? [],
    history.attemptId ?? null, history.evidenceIds ?? [],
  ]);
  return questionId;
}

async function claimRow(tx, claimId) {
  const { rows: [row] } = await tx.query("SELECT * FROM kb.claim WHERE id = $1", [claimId]);
  return {
    productId: row.product_id, section: row.section, predicate: row.predicate,
    subject: row.subject, conditions: row.conditions,
  };
}

async function insertVersion(tx, claimId, row, { status, previous, recordedAt, createId }) {
  const { rows: [version] } = await tx.query(`
    INSERT INTO kb.claim_version
      (id, claim_id, value, vendor_wording, kind, effective_from, effective_to, first_confirmed_at,
       last_confirmed_at, change_detected_at, status, prev_version_id, recorded_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $8, $9, $10, $11)
    RETURNING *
  `, [
    createId(), claimId, row.value, row.vendorWording, row.kind, row.effectiveFrom, row.effectiveTo,
    row.observedAt, status, previous?.id ?? null, recordedAt,
  ]);
  return version;
}

function changeOf(claim, claimId, kind, row, previous, current) {
  return {
    kind, productId: claim.productId, claimId, previousVersionId: previous?.id, currentVersionId: current?.id,
    section: claim.section, predicate: claim.predicate, subjectTerms: claim.subjectTerms,
    detectedAt: new Date(row.observedAt).toISOString(),
  };
}

// A newer, different value for a claim with a version in force: replace, dispute or refute.
// pending holds the FactChanged messages of this claim written earlier in the same intake.
export async function decideNewValue(tx, { claimId, claim, current, row, pending = [], recordedAt, createId = randomUUID }) {
  const conflict = await openConflict(tx, claimId);

  // An explicit cancellation of a known claim, backed by its own quote.
  if (!conflict && row.claimId === claimId && row.value.type === "availability" && row.value.state === "excluded"
      && current.value.type === "availability" && current.value.state !== "excluded") {
    const version = await insertVersion(tx, claimId, row, { status: "active", previous: current, recordedAt, createId });
    await tx.query(`
      UPDATE kb.claim_version SET status = 'refuted', replacement_from = $2, replacement_recorded_at = $3 WHERE id = $1
    `, [current.id, day(row.effectiveFrom) ?? day(row.observedAt), recordedAt]);
    return {
      versionId: version.id,
      changes: [await recordChange(tx, changeOf(claim, claimId, "refuted", row, current, version), { createId })],
    };
  }

  const others = await stillShowing(tx, current.id, row);
  // No page of equal or greater strength still shows the old value: a replacement.
  if (!conflict && !others.length) return "replace";

  const version = await insertVersion(tx, claimId, row, { status: "disputed", previous: current, recordedAt, createId });
  if (conflict) {
    await tx.query("UPDATE kb.conflict SET version_ids = array_append(version_ids, $2) WHERE id = $1", [conflict.id, version.id]);
    return { versionId: version.id, changes: [] };
  }
  await tx.query("UPDATE kb.claim_version SET status = 'disputed' WHERE id = $1", [current.id]);
  await tx.query(`
    INSERT INTO kb.conflict (id, claim_id, version_ids, opened_at) VALUES ($1, $2, $3, $4)
  `, [createId(), claimId, [current.id, version.id], row.observedAt]);
  // A version created in this same intake was never available: drop its "new" signal.
  for (const change of pending.filter((item) => item.kind === "new" && item.currentVersionId === current.id)) {
    await tx.query("DELETE FROM kb.fact_change WHERE id = $1", [change.changeId]);
    pending.splice(pending.indexOf(change), 1);
  }
  await openClaimQuestion(tx, claim, {
    kind: "conflict", text: "Current sources give different values for the same conditions.",
    evidenceIds: [...others.map(({ evidence_id: id }) => id), row.evidenceId],
  }, { createId, recordedAt });
  return {
    versionId: version.id,
    changes: [await recordChange(tx, changeOf(claim, claimId, "conflict_opened", row, current, version), { createId })],
  };
}

// A disputed version was confirmed again. If no other disputed version is still shown by any
// page, the dispute is resolved in its favour. Another plain reload resolves nothing.
export async function resolveOnConfirm(tx, { claimId, claim, version, row, recordedAt, createId = randomUUID }) {
  const conflict = await openConflict(tx, claimId);
  if (!conflict) return [];
  const rowSource = await sourceOf(tx, row.evidenceId);
  const losers = [];
  for (const id of conflict.version_ids.filter((item) => item !== version.id)) {
    if ((await stillShowing(tx, id, row)).length) return [];
    const support = await supportOf(tx, id);
    losers.push({ id, corrected: support.some(({ source_id: source }) => source === rowSource) });
  }
  const status = day(version.effective_from) && day(version.effective_from) > day(row.observedAt) ? "scheduled" : "active";
  await tx.query("UPDATE kb.claim_version SET status = $2 WHERE id = $1", [version.id, status]);
  const { rows: loserRows } = await tx.query("SELECT * FROM kb.claim_version WHERE id = ANY($1)", [losers.map(({ id }) => id)]);
  for (const loser of loserRows) {
    // A loser that was in force before the winner started ends when the winner starts. One that
    // started with or after it never applies: a direct correction on its own page refutes it.
    const boundary = [startDay(loser), startDay(version)].sort().at(-1);
    const corrected = losers.find(({ id }) => id === loser.id).corrected && startDay(loser) >= startDay(version);
    await tx.query(`
      UPDATE kb.claim_version SET status = $2,
        replacement_recorded_at = CASE WHEN replacement_from <= $3 THEN replacement_recorded_at ELSE $4 END,
        replacement_from = CASE WHEN replacement_from <= $3 THEN replacement_from ELSE $3 END
      WHERE id = $1
    `, [loser.id, corrected ? "refuted" : "superseded", boundary, recordedAt]);
  }
  await tx.query(`
    UPDATE kb.conflict SET resolved_at = $2, resolution = 'corrected_by_source', resolution_evidence_ids = $3 WHERE id = $1
  `, [conflict.id, row.observedAt, [row.evidenceId]]);
  return [await recordChange(tx, changeOf(claim, claimId, "conflict_resolved", row, { id: losers[0]?.id }, version), { createId })];
}

// After a batch: claims whose conditions differed all along resolve a dispute on the broader key.
// Each disputed value must now be proven under its own narrower conditions.
export async function resolveSplits(tx, claimIds, { recordedAt, createId = randomUUID } = {}) {
  const changes = [];
  const { rows: narrow } = await tx.query(`
    SELECT c.id, c.product_id, c.predicate, c.subject, c.conditions, v.value, v.id AS version_id
    FROM kb.claim c JOIN kb.claim_version v ON v.claim_id = c.id AND v.status = 'active'
    WHERE c.id = ANY($1)
  `, [claimIds]);
  const { rows: broad } = await tx.query(`
    SELECT DISTINCT c.*, f.id AS conflict_id, f.version_ids
    FROM kb.claim c JOIN kb.conflict f ON f.claim_id = c.id AND f.resolved_at IS NULL
    JOIN (SELECT unnest($1::text[]) AS id) n ON true
    JOIN kb.claim nc ON nc.id = n.id
    WHERE c.product_id = nc.product_id AND c.predicate = nc.predicate AND c.subject = nc.subject
      AND nc.conditions @> c.conditions AND nc.conditions <> c.conditions
  `, [claimIds]);
  // The narrow claim keeps every condition of the broad one and adds at least one more.
  const narrower = (item, claim) => Object.keys(item.conditions).length > Object.keys(claim.conditions).length
    && Object.entries(claim.conditions).every(([field, value]) => JSON.stringify(item.conditions[field]) === JSON.stringify(value));
  for (const claim of broad) {
    const { rows: disputed } = await tx.query("SELECT id, value FROM kb.claim_version WHERE id = ANY($1)", [claim.version_ids]);
    const proofs = disputed.map((version) => narrow.find((item) => item.product_id === claim.product_id
      && item.predicate === claim.predicate && JSON.stringify(item.subject) === JSON.stringify(claim.subject)
      && narrower(item, claim) && JSON.stringify(item.value) === JSON.stringify(version.value)));
    if (proofs.some((proof) => !proof) || new Set(proofs.map(({ id }) => id)).size !== proofs.length) continue;
    // The broad key never held as such: its versions end on their own first day.
    await tx.query(`
      UPDATE kb.claim_version SET status = 'superseded',
        replacement_recorded_at = CASE
          WHEN replacement_from <= COALESCE(effective_from, (first_confirmed_at AT TIME ZONE 'UTC')::date)
          THEN replacement_recorded_at ELSE $2 END,
        replacement_from = LEAST(replacement_from, COALESCE(effective_from, (first_confirmed_at AT TIME ZONE 'UTC')::date))
      WHERE id = ANY($1)
    `, [claim.version_ids, recordedAt]);
    await tx.query(`
      UPDATE kb.conflict SET resolved_at = $2, resolution = $3 WHERE id = $1
    `, [claim.conflict_id, recordedAt, `split_conditions:${proofs.map(({ id }) => id).sort().join(",")}`]);
    const full = await claimRow(tx, claim.id);
    changes.push(await recordChange(tx, {
      kind: "conflict_resolved", productId: full.productId, claimId: claim.id, section: full.section,
      predicate: full.predicate, detectedAt: new Date(recordedAt).toISOString(),
    }, { createId }));
  }
  return changes;
}

// A successful full read of a page that no longer shows a quote behind a version in force:
// open a question about a new source. Dates and values stay as they were.
export async function checkMissingQuotes(tx, recorded, { productId, recordedAt = new Date(), createId = randomUUID } = {}) {
  const opened = [];
  for (const attempt of recorded.attempts.values()) {
    if (attempt.outcome !== "read" || !attempt.page || !attempt.sourceId) continue;
    // A late delivery of an older read says nothing about what the page shows now.
    const { rows: [source] } = await tx.query("SELECT last_read_at FROM kb.source WHERE id = $1", [attempt.sourceId]);
    if (source.last_read_at && source.last_read_at.getTime() > Date.parse(attempt.page.readAt)) continue;
    const text = normalizeText(attempt.page.text);
    const { rows } = await tx.query(`
      SELECT v.id AS version_id, v.claim_id, array_agg(DISTINCT e.quote) AS quotes, array_agg(DISTINCT e.id) AS evidence_ids
      FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id
      JOIN kb.observation o ON o.version_id = v.id JOIN kb.evidence e ON e.id = o.evidence_id
      WHERE c.product_id = $1 AND e.source_id = $2 AND v.status IN ('active', 'scheduled')
        AND NOT EXISTS (SELECT 1 FROM kb.observation x WHERE x.version_id = v.id AND x.check_attempt_id = $3)
      GROUP BY v.id, v.claim_id
    `, [productId, attempt.sourceId, attempt.id]);
    for (const row of rows) {
      if (row.quotes.some((quote) => text.includes(normalizeText(quote)))) continue;
      const claim = await claimRow(tx, row.claim_id);
      const scope = attempt.scope ?? [];
      const sections = scope.filter((item) => /^[1-9]$/u.test(item));
      const predicates = scope.filter((item) => !/^[1-9]$/u.test(item));
      if ((sections.length && !sections.includes(String(claim.section))) || (predicates.length && !predicates.includes(claim.predicate))) continue;
      opened.push(await openClaimQuestion(tx, claim, {
        kind: "not_found", text: "The earlier quote is no longer on this page; another source is needed.",
        checked: [attempt.url], attemptId: attempt.id, evidenceIds: row.evidence_ids,
      }, { createId, recordedAt }));
    }
  }
  return opened;
}

import { randomUUID } from "node:crypto";
import { recordChange } from "./changes.mjs";
import { ensureClaim, insertObservation } from "./observations.mjs";

function time(value) {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

function day(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString().slice(0, 10) : value.slice(0, 10);
}

// Snapshot helper: does a version apply on calendar day asOf, given what was known at knowledgeAt?
export function versionAppliesOn(version, asOf, knowledgeAt) {
  const knownAt = time(knowledgeAt);
  if (time(version.recordedAt) > knownAt) return false;

  const startsOn = day(version.effectiveFrom ?? version.firstConfirmedAt);
  if (asOf < startsOn) return false;
  if (version.effectiveTo && asOf > day(version.effectiveTo)) return false;

  return !(
    version.replacementFrom
    && time(version.replacementRecordedAt) <= knownAt
    && asOf >= day(version.replacementFrom)
  );
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

const strength = { rule: 3, vendor_claim: 2, customer_experience: 1, opinion: 1 };

// The same meaning: value with its units and period, and the vendor's own dates.
// Wording, address and layout do not matter.
export function sameMeaning(version, row) {
  return JSON.stringify(canonical(version.value)) === JSON.stringify(canonical(row.value))
    && day(version.effective_from) === day(row.effectiveFrom)
    && day(version.effective_to) === day(row.effectiveTo);
}

async function claimVersions(tx, claimId) {
  const { rows } = await tx.query(
    "SELECT * FROM kb.claim_version WHERE claim_id = $1 ORDER BY first_confirmed_at, recorded_at, id FOR UPDATE",
    [claimId],
  );
  return rows;
}

// The version in force on a day: an announced version whose date has come wins over the active one.
function currentVersion(versions, onDay) {
  const due = versions
    .filter((version) => version.status === "scheduled" && day(version.effective_from) <= onDay)
    .sort((left, right) => day(right.effective_from).localeCompare(day(left.effective_from)));
  return due[0] ?? versions.find((version) => version.status === "active");
}

function lastConfirmed(versions) {
  const confirmed = versions.filter((version) => version.status !== "scheduled").map(({ last_confirmed_at: at }) => time(at));
  return confirmed.length ? Math.max(...confirmed) : null;
}

async function createVersion(tx, claimId, row, { status, previous, changeDetectedAt, recordedAt, createId }) {
  const { rows: [version] } = await tx.query(`
    INSERT INTO kb.claim_version
      (id, claim_id, value, vendor_wording, kind, effective_from, effective_to, first_confirmed_at,
       last_confirmed_at, change_detected_at, status, prev_version_id, recorded_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8, $9, $10, $11, $12)
    RETURNING *
  `, [
    createId(), claimId, row.value, row.vendorWording, row.kind, row.effectiveFrom, row.effectiveTo,
    row.observedAt, changeDetectedAt, status, previous?.id ?? null, recordedAt,
  ]);
  return version;
}

function changeFor(claim, claimId, kind, row, previous, current) {
  return {
    kind, productId: claim.productId, claimId, previousVersionId: previous?.id, currentVersionId: current?.id,
    section: claim.section, predicate: claim.predicate, subjectTerms: claim.subjectTerms,
    detectedAt: new Date(row.observedAt).toISOString(), effectiveFrom: day(row.effectiveFrom) ?? undefined,
  };
}

// Default decision for a newer different value; task 14 decides when it is a dispute instead.
async function replaceVersion() {
  return "replace";
}

// One claim key with its checked observations -> versions, observations and FactChanged.
async function applyClaim(tx, claim, rows, options) {
  const { recordedAt, createId, decideNewValue = replaceVersion } = options;
  const claimId = await ensureClaim(tx, claim, { createId });
  // Serialize deliveries of one claim: version decisions read and then change its versions.
  await tx.query("SELECT 1 FROM kb.claim WHERE id = $1 FOR UPDATE", [claimId]);
  const changes = [];
  let added = 0;
  const ordered = [...rows].sort((left, right) => time(left.observedAt) - time(right.observedAt)
    || String(left.evidenceId).localeCompare(String(right.evidenceId)));

  for (const row of ordered) {
    const versions = await claimVersions(tx, claimId);
    const observedDay = day(row.observedAt);
    const current = currentVersion(versions, observedDay);
    const latest = lastConfirmed(versions);
    const open = versions.filter(({ status }) => ["active", "scheduled", "disputed"].includes(status));
    const match = open.find((version) => sameMeaning(version, row));

    // An older reading than the latest confirmation is history only; no date moves.
    if (latest !== null && time(row.observedAt) < latest) {
      const earlier = match ?? versions.find((version) => version.status === "superseded" && sameMeaning(version, row));
      if (await insertObservation(tx, claimId, row, earlier?.id ?? null, { createId, recordedAt })) added += 1;
      continue;
    }
    if (match) {
      await tx.query(`
        UPDATE kb.claim_version SET last_confirmed_at = $2 WHERE id = $1 AND last_confirmed_at < $2
      `, [match.id, row.observedAt]);
      if (await insertObservation(tx, claimId, row, match.id, { createId, recordedAt })) added += 1;
      continue;
    }
    // A proven rule is not replaced by weaker advertising; keep the reading in history.
    if (current && strength[row.kind] < strength[current.kind]) {
      if (await insertObservation(tx, claimId, row, null, { createId, recordedAt })) added += 1;
      continue;
    }

    if (row.effectiveFrom && day(row.effectiveFrom) > observedDay) {
      // A future value waits for its date; the version in force keeps its dates and gets a boundary.
      for (const stale of versions.filter((version) => version.status === "scheduled")) {
        await tx.query("UPDATE kb.claim_version SET status = 'superseded' WHERE id = $1", [stale.id]);
      }
      const scheduled = await createVersion(tx, claimId, row, {
        status: "scheduled", previous: current, changeDetectedAt: null, recordedAt, createId,
      });
      if (current) {
        await tx.query(`
          UPDATE kb.claim_version SET replacement_from = $2, replacement_recorded_at = $3 WHERE id = $1
        `, [current.id, day(row.effectiveFrom), recordedAt]);
      }
      if (await insertObservation(tx, claimId, row, scheduled.id, { createId, recordedAt })) added += 1;
      continue;
    }

    const decision = current ? await decideNewValue(tx, { claimId, claim, current, row, versions }) : "replace";
    if (decision !== "replace") {
      changes.push(...(decision.changes ?? []));
      if (await insertObservation(tx, claimId, row, decision.versionId ?? null, { createId, recordedAt })) added += 1;
      continue;
    }
    const expired = row.effectiveTo && day(row.effectiveTo) < observedDay;
    const version = await createVersion(tx, claimId, row, {
      status: expired ? "expired" : "active", previous: current,
      changeDetectedAt: current ? row.observedAt : null, recordedAt, createId,
    });
    if (current) {
      await tx.query(`
        UPDATE kb.claim_version
        SET status = 'superseded', replacement_from = $2, replacement_recorded_at = $3
        WHERE id = $1
      `, [current.id, observedDay, recordedAt]);
    }
    if (await insertObservation(tx, claimId, row, version.id, { createId, recordedAt })) added += 1;
    if (!expired) {
      changes.push(await recordChange(tx, changeFor(claim, claimId, current ? "changed" : "new", row, current, version), { createId }));
    }
  }
  return { claimId, added, changes };
}

// Checked claims of one batch (task 12) -> versions and FactChanged in the intake transaction.
export async function applyObservations(tx, accepted, { recordedAt = new Date(), createId = randomUUID, decideNewValue } = {}) {
  const byKey = new Map();
  for (const { claim, observations } of accepted) {
    const entry = byKey.get(claim.identityKey) ?? { claim, rows: [] };
    entry.rows.push(...observations);
    byKey.set(claim.identityKey, entry);
  }
  const results = [];
  // Lock claims in a fixed order to avoid deadlocks between concurrent deliveries.
  for (const key of [...byKey.keys()].sort()) {
    const { claim, rows } = byKey.get(key);
    results.push(await applyClaim(tx, claim, rows, { recordedAt, createId, decideNewValue }));
  }
  return {
    observations: results.reduce((sum, { added }) => sum + added, 0),
    changes: results.flatMap(({ changes }) => changes),
    claimIds: results.map(({ claimId }) => claimId),
  };
}

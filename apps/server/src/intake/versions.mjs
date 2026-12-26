import { randomUUID } from "node:crypto";
import { recordChange } from "./changes.mjs";
import { decideNewValue as decideDispute, resolveOnConfirm, resolveSplits } from "./conflicts.mjs";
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
// Wording, address and layout do not matter. A reading without a start date on or after
// a version's announced start confirms that version.
export function sameMeaning(version, row, observedDay) {
  const startsMatch = day(version.effective_from) === day(row.effectiveFrom)
    || (!row.effectiveFrom && observedDay !== undefined && day(version.effective_from) <= observedDay);
  return JSON.stringify(canonical(version.value)) === JSON.stringify(canonical(row.value))
    && startsMatch
    && day(version.effective_to) === day(row.effectiveTo);
}

async function claimVersions(tx, claimId) {
  const { rows } = await tx.query(
    "SELECT * FROM kb.claim_version WHERE claim_id = $1 ORDER BY first_confirmed_at, recorded_at, id FOR UPDATE",
    [claimId],
  );
  return rows;
}

function startDay(version) {
  return day(version.effective_from) ?? day(version.first_confirmed_at);
}

// Active or announced, already started and not yet replaced on that day. Status alone is not
// enough: until the calendar runs, a replaced version stays "active" and a due one "scheduled".
function inForce(version, onDay) {
  return ["active", "scheduled"].includes(version.status)
    && startDay(version) <= onDay
    && !(version.replacement_from && day(version.replacement_from) <= onDay);
}

function pending(version, onDay) {
  return version.status === "scheduled" && day(version.effective_from) > onDay;
}

// The version in force on a day: the latest started one that nothing has replaced yet.
function currentVersion(versions, onDay) {
  // During a dispute the disputed versions are what a new value is compared with.
  const disputed = versions.filter((version) => version.status === "disputed");
  if (disputed.length) return disputed.at(-1);
  return versions.filter((version) => inForce(version, onDay))
    .sort((left, right) => startDay(right).localeCompare(startDay(left))
      || time(right.first_confirmed_at) - time(left.first_confirmed_at))[0];
}

// The version in force at a past reading: the latest one confirmed by then.
function versionAt(versions, observedAt, observedDay) {
  return versions
    .filter((version) => time(version.first_confirmed_at) <= time(observedAt)
      && !(version.effective_from && day(version.effective_from) > observedDay))
    .sort((left, right) => time(right.first_confirmed_at) - time(left.first_confirmed_at))[0];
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

// One claim key with its checked observations -> versions, observations and FactChanged.
async function applyClaim(tx, claim, rows, options) {
  const { recordedAt, createId, decideNewValue = decideDispute } = options;
  const claimId = await ensureClaim(tx, claim, { createId });
  // Serialize deliveries of one claim: version decisions read and then change its versions.
  await tx.query("SELECT 1 FROM kb.claim WHERE id = $1 FOR UPDATE", [claimId]);
  const changes = [];
  let added = 0;
  const ordered = [...rows].sort((left, right) => time(left.observedAt) - time(right.observedAt)
    || JSON.stringify(canonical(left.value)).localeCompare(JSON.stringify(canonical(right.value)))
    || String(left.evidenceId).localeCompare(String(right.evidenceId)));

  for (const row of ordered) {
    const versions = await claimVersions(tx, claimId);
    const observedDay = day(row.observedAt);
    const current = currentVersion(versions, observedDay);
    const latest = lastConfirmed(versions);
    const upcoming = versions.find((version) => pending(version, observedDay));

    // An older reading than the latest confirmation is history only; no date moves. It is kept
    // with the version in force at that moment, not with a later one of the same value.
    if (latest !== null && time(row.observedAt) < latest) {
      const then = versionAt(versions, row.observedAt, observedDay);
      const earlier = [then, upcoming].find((version) => version && sameMeaning(version, row, observedDay));
      if (await insertObservation(tx, claimId, row, earlier?.id ?? null, { createId, recordedAt })) added += 1;
      continue;
    }
    // Only a version in force, an announced one or a disputed one can be confirmed again.
    const match = versions.find((version) => (inForce(version, observedDay) || version === upcoming || version.status === "disputed")
      && sameMeaning(version, row, observedDay));
    if (match) {
      // Weaker sources keep their reading with the version but do not refresh a stronger one.
      if (strength[row.kind] >= strength[match.kind]) {
        await tx.query(`
          UPDATE kb.claim_version SET last_confirmed_at = $2 WHERE id = $1 AND last_confirmed_at < $2
        `, [match.id, row.observedAt]);
      }
      if (await insertObservation(tx, claimId, row, match.id, { createId, recordedAt })) added += 1;
      if (match.status === "disputed") {
        changes.push(...await resolveOnConfirm(tx, { claimId, claim, version: match, row, recordedAt, createId }));
      }
      continue;
    }
    // A value that had already ended when read, or weaker advertising against a proven rule,
    // is history only. A version recorded after its end would never apply on any snapshot.
    if ((row.effectiveTo && day(row.effectiveTo) < observedDay) || (current && strength[row.kind] < strength[current.kind])) {
      if (await insertObservation(tx, claimId, row, null, { createId, recordedAt })) added += 1;
      continue;
    }

    if (row.effectiveFrom && day(row.effectiveFrom) > observedDay) {
      // A future value waits for its date; the version in force keeps its dates and gets a boundary.
      // A newer announcement replaces the pending one, which then never takes effect.
      if (upcoming) {
        await tx.query(`
          UPDATE kb.claim_version SET status = 'superseded', replacement_from = effective_from, replacement_recorded_at = $2
          WHERE id = $1
        `, [upcoming.id, recordedAt]);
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

    const decision = current ? await decideNewValue(tx, { claimId, claim, current, row, versions, pending: changes, recordedAt, createId }) : "replace";
    if (decision !== "replace") {
      changes.push(...(decision.changes ?? []));
      if (await insertObservation(tx, claimId, row, decision.versionId ?? null, { createId, recordedAt })) added += 1;
      continue;
    }
    const version = await createVersion(tx, claimId, row, {
      status: "active", previous: current, changeDetectedAt: current ? row.observedAt : null, recordedAt, createId,
    });
    if (current) {
      // The vendor's own start date is the boundary when it is given; otherwise the day of the reading.
      await tx.query(`
        UPDATE kb.claim_version
        SET status = 'superseded', replacement_from = $2, replacement_recorded_at = $3
        WHERE id = $1
      `, [current.id, day(row.effectiveFrom) ?? observedDay, recordedAt]);
    }
    if (upcoming) {
      // An announced value still replaces whatever is in force on its date.
      await tx.query(`
        UPDATE kb.claim_version SET replacement_from = $2, replacement_recorded_at = $3 WHERE id = $1
      `, [version.id, day(upcoming.effective_from), recordedAt]);
      await tx.query("UPDATE kb.claim_version SET prev_version_id = $2 WHERE id = $1", [upcoming.id, version.id]);
    }
    if (await insertObservation(tx, claimId, row, version.id, { createId, recordedAt })) added += 1;
    changes.push(await recordChange(tx, changeFor(claim, claimId, current ? "changed" : "new", row, current, version), { createId }));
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
  const splits = await resolveSplits(tx, results.map(({ claimId }) => claimId), { recordedAt, createId });
  return {
    observations: results.reduce((sum, { added }) => sum + added, 0),
    changes: [...results.flatMap(({ changes }) => changes), ...splits],
    claimIds: results.map(({ claimId }) => claimId),
  };
}

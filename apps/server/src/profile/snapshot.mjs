import { validateProfileSnapshot } from "../contracts/validate.mjs";
import { versionAppliesOn } from "../intake/versions.mjs";
import { sectionCoverage } from "./coverage.mjs";

const strength = { rule: 3, vendor_claim: 2, customer_experience: 1, opinion: 1 };
// After a confirmed closure the old offer is history, not a current offer.
const offerSections = new Set([2, 3, 4, 5, 6, 7]);

export class SnapshotError extends Error {
  constructor(code) {
    super(`Snapshot unavailable (${code})`);
    this.name = "SnapshotError";
    this.code = code;
  }
}

function iso(value) {
  return new Date(value).toISOString();
}

function compare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0;
}

// Knowledge for a past day ends with that day in UTC; for today and later it is the transaction start.
function knowledgeBoundary(asOf, startedAt) {
  const today = iso(startedAt).slice(0, 10);
  return asOf < today ? `${asOf}T23:59:59.999Z` : iso(startedAt);
}

// Name on the day: the registered name, then each rename the registry had decided by the boundary
// and whose own date has come. The name rows alone carry the vendor's date, not when the base learned it.
async function namesAt(db, productId, asOf, knownAt) {
  const { rows: [registered] } = await db.query(`
    SELECT n.name, n.valid_from FROM kb.product_name n
    LEFT JOIN kb.identity_decision d ON d.kind = 'register' AND d.product_ids[1] = n.product_id AND d.evidence_ids[1] = n.evidence_id
    WHERE n.product_id = $1 ORDER BY (d.id IS NULL), n.valid_from, n.name LIMIT 1
  `, [productId]);
  // Before the product was established there is no profile.
  if (!registered || iso(registered.valid_from) > knownAt) throw new SnapshotError("not_established");
  const { rows: renames } = await db.query(`
    SELECT previous_binding ->> 'name' AS former, new_binding ->> 'name' AS name, new_binding ->> 'effectiveFrom' AS starts
    FROM kb.identity_decision WHERE kind = 'rename' AND product_ids[1] = $1 AND decided_at <= $2
    ORDER BY new_binding ->> 'effectiveFrom', decided_at, id
  `, [productId, knownAt]);
  let name = registered.name;
  const former = new Set();
  for (const rename of renames.filter(({ starts }) => starts <= asOf)) {
    former.add(rename.former);
    name = rename.name;
  }
  former.delete(name);
  return { name, formerNames: [...former].sort() };
}

async function identity(db, productId, asOf, knownAt) {
  const { rows: [product] } = await db.query(`
    SELECT p.*, v.name AS vendor_name FROM kb.product p JOIN kb.vendor v ON v.id = p.vendor_id WHERE p.id = $1
  `, [productId]);
  if (!product) throw new SnapshotError("unknown_product");
  const { name, formerNames } = await namesAt(db, productId, asOf, knownAt);
  const { rows: domains } = await db.query(`
    SELECT DISTINCT url FROM kb.product_domain
    WHERE product_id = $1 AND valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2) ORDER BY url
  `, [productId, knownAt]);
  const { rows: closures } = await db.query(`
    SELECT new_binding, decided_at FROM kb.identity_decision
    WHERE kind = 'close' AND product_ids[1] = $1 AND decided_at <= $2 ORDER BY decided_at DESC LIMIT 1
  `, [productId, knownAt]);
  // Without the vendor's date a closure ends the offer from the day the registry decided it.
  const closure = closures[0];
  return {
    name, formerNames, vendor: { id: product.vendor_id, name: product.vendor_name },
    domains: domains.map(({ url }) => url),
    closedAt: closure ? closure.new_binding?.closedAt ?? iso(closure.decided_at).slice(0, 10) : null,
  };
}

// opened_at and resolved_at are reading times. The base learned of the dispute when the second disputed
// version was recorded, and of the resolution when the resolving reading was recorded.
async function openConflicts(db, productId, knownAt) {
  const { rows } = await db.query(`
    SELECT claim_id, version_ids FROM (
      SELECT f.claim_id,
        ARRAY(SELECT v.id FROM kb.claim_version v WHERE v.id = ANY(f.version_ids) AND v.recorded_at <= $2 ORDER BY v.id) AS version_ids,
        GREATEST(f.opened_at, (SELECT max(v.recorded_at) FROM kb.claim_version v WHERE v.id = ANY(f.version_ids[1:2]))) AS opened_known,
        GREATEST(f.resolved_at, (SELECT min(o.recorded_at) FROM kb.observation o WHERE o.claim_id = f.claim_id
          AND o.evidence_id = ANY(f.resolution_evidence_ids) AND o.observed_at = f.resolved_at)) AS resolved_known
      FROM kb.conflict f JOIN kb.claim c ON c.id = f.claim_id WHERE c.product_id = $1
    ) f
    WHERE opened_known <= $2 AND (resolved_known IS NULL OR resolved_known > $2)
    ORDER BY claim_id
  `, [productId, knownAt]);
  return rows.map(({ claim_id: claimId, version_ids: versionIds }) => ({ claimId, versionIds }));
}

// Versions known at the boundary that apply on the day, outside disputes and with public evidence.
async function factsAt(db, productId, asOf, knownAt, conflicts, closedAt) {
  const disputedClaims = new Set(conflicts.map(({ claimId }) => claimId));
  const { rows: versions } = await db.query(`
    SELECT c.id AS claim_id, c.section, c.predicate, c.subject, c.conditions, v.*
    FROM kb.claim c JOIN kb.claim_version v ON v.claim_id = c.id
    WHERE c.product_id = $1 AND v.recorded_at <= $2
    ORDER BY c.section, c.predicate, c.id, v.first_confirmed_at, v.id
  `, [productId, knownAt]);
  const chosen = new Map();
  for (const version of versions) {
    if (disputedClaims.has(version.claim_id)) continue;
    // Intake always gives a refuted version its boundary, so dates decide. One without a boundary
    // (written outside intake) has no date to keep and never applies.
    if (version.status === "refuted" && !version.replacement_from) continue;
    if (closedAt && asOf >= closedAt && offerSections.has(version.section)) continue;
    const applies = versionAppliesOn({
      recordedAt: version.recorded_at, effectiveFrom: version.effective_from, effectiveTo: version.effective_to,
      firstConfirmedAt: version.first_confirmed_at, replacementFrom: version.replacement_from,
      replacementRecordedAt: version.replacement_recorded_at,
    }, asOf, knownAt);
    if (applies) chosen.set(version.claim_id, version);
  }
  const facts = [];
  for (const version of chosen.values()) {
    const { rows: support } = await db.query(`
      SELECT o.evidence_id, o.observed_at, o.kind, o.limitations, e.quote, e.author_type, e.material_type, s.url
      FROM kb.observation o JOIN kb.evidence e ON e.id = o.evidence_id JOIN kb.source s ON s.id = e.source_id
      WHERE o.version_id = $1 AND o.recorded_at <= $2
      ORDER BY o.observed_at, o.evidence_id
    `, [version.id, knownAt]);
    if (!support.length) continue;
    const strong = support.filter(({ kind }) => strength[kind] >= strength[version.kind]);
    const times = (strong.length ? strong : support).map(({ observed_at: at }) => iso(at)).sort();
    const evidence = [];
    for (const item of support) {
      if (evidence.some(({ evidenceId }) => evidenceId === item.evidence_id)) continue;
      evidence.push({
        evidenceId: item.evidence_id, url: item.url, quote: item.quote, authorType: item.author_type, materialType: item.material_type,
      });
    }
    facts.push({
      section: version.section,
      claimId: version.claim_id, versionId: version.id, predicate: version.predicate,
      subject: version.subject, conditions: version.conditions, value: version.value,
      vendorWording: version.vendor_wording, kind: version.kind,
      ...(version.effective_from && { effectiveFrom: version.effective_from }),
      ...(version.effective_to && { effectiveTo: version.effective_to }),
      firstConfirmedAt: times[0], lastConfirmedAt: times.at(-1),
      ...(version.change_detected_at && iso(version.change_detected_at) <= knownAt && { changeDetectedAt: iso(version.change_detected_at) }),
      evidence,
      limitations: support.map(({ limitations }) => limitations).find(Boolean) ?? null,
    });
  }
  return facts.sort((left, right) => left.section - right.section || compare(left.predicate, right.predicate)
    || compare(left.claimId, right.claimId));
}

// Customer events known at the boundary; a logo alone is not an event in the output.
async function eventsAt(db, productId, knownAt) {
  const { rows } = await db.query(`
    SELECT e.id, e.kind, e.customer, e.confirmation FROM kb.customer_event e
    WHERE e.recorded_at <= $2 AND e.confirmation <> 'logo_only'
      AND EXISTS (SELECT 1 FROM kb.event_participant p WHERE p.event_id = e.id AND p.product_id = $1 AND p.recorded_at <= $2)
    ORDER BY e.id
  `, [productId, knownAt]);
  const events = [];
  for (const event of rows) {
    const { rows: sides } = await db.query(`
      SELECT product_id, name, role FROM kb.event_participant WHERE event_id = $1 AND recorded_at <= $2 ORDER BY role, name, id
    `, [event.id, knownAt]);
    const { rows: proofs } = await db.query(`
      SELECT DISTINCT evidence_id FROM kb.event_evidence WHERE event_id = $1 AND recorded_at <= $2 ORDER BY evidence_id
    `, [event.id, knownAt]);
    events.push({
      eventId: event.id, kind: event.kind, customer: event.customer, confirmation: event.confirmation,
      evidenceIds: proofs.map(({ evidence_id: id }) => id),
      participants: sides.map(({ product_id: id, name, role }) => ({ ...(id && { productId: id }), name, role })),
    });
  }
  return events;
}

// The caller owns a REPEATABLE READ transaction. Several snapshots use its
// single knowledge boundary, so a change cannot appear on just one side.
export async function readProfileSnapshot(client, productId, asOf, { knownAt: at } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(asOf)) throw new TypeError("asOf must be YYYY-MM-DD");
  const { rows: [{ started }] } = await client.query("SELECT transaction_timestamp() AS started");
  const boundary = knowledgeBoundary(asOf, started);
  const knownAt = at ? [iso(at), boundary].sort()[0] : boundary;
  const who = await identity(client, productId, asOf, knownAt);
  const conflicts = await openConflicts(client, productId, knownAt);
  const facts = await factsAt(client, productId, asOf, knownAt, conflicts, who.closedAt);
  const events = await eventsAt(client, productId, knownAt);
  const coverage = await sectionCoverage(client, productId, { knowledgeAt: knownAt, identity: who, facts, conflicts, events });
  return validateProfileSnapshot({
    productId, name: who.name, formerNames: who.formerNames, vendor: who.vendor, domains: who.domains, asOf,
    sections: coverage.map(({ n, status, gaps, conflicts: open }) => ({
      n, status, gaps, conflicts: open,
      facts: facts.filter((fact) => fact.section === n)
        .map(({ section: _section, limitations: _limitations, ...fact }) => fact),
    })),
    events,
  });
}

// Product ID and calendar day -> ProfileSnapshot. Reads only kb, never the network, writes nothing.
export async function profileSnapshot(pool, productId, asOf) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = await readProfileSnapshot(client, productId, asOf);
    await client.query("COMMIT");
    return snapshot;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

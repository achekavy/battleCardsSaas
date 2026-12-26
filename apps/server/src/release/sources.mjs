// Sources of released text, computed from the confirmation history, never from
// the time of generation. One function serves the preliminary sources before
// verification and the final ones at release, and replays an old release by date.
//
// For every used URL and every basis linked through it, take the last successful
// confirmation of that basis by that very URL known at the release moment; checkedAt
// of the URL is the earliest of those. Another page, a neighbouring plan, a failed
// attempt, weaker wording or a reread without the story never refreshes a date.

export class SourceError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "SourceError";
    this.code = code;
    Object.assign(this, details);
  }
}

// asOf: the release moment (ISO time, e.g. Release.createdAt) or a whole UTC day
// (YYYY-MM-DD). Returns the first instant that is no longer known.
function cutoff(asOf) {
  const limit = /^\d{4}-\d{2}-\d{2}$/.test(asOf ?? "")
    ? Date.parse(`${asOf}T00:00:00Z`) + 86_400_000
    : Date.parse(asOf) + 1;
  if (!Number.isFinite(limit)) throw new SourceError("bad_as_of", { asOf });
  return limit;
}

// Same order as the profile intake (versions.mjs): advertising or an opinion keeps its
// reading with a stronger version but does not confirm it again.
const STRENGTH = "CASE %s WHEN 'rule' THEN 3 WHEN 'vendor_claim' THEN 2 ELSE 1 END";

// Confirmations of claim versions (observations at least as strong as the version) and
// of customer stories (the successful attempt that linked the story to its evidence),
// each with its URL, reading time and record time.
export async function loadSourceHistory(client, { versionIds = [], eventIds = [] }) {
  const { rows: versions } = await client.query(`
    SELECT o.version_id AS basis, o.evidence_id AS "evidenceId", s.url, e.material_type AS "materialType",
      o.observed_at AS at, o.recorded_at AS "recordedAt"
    FROM kb.observation o
    JOIN kb.claim_version v ON v.id = o.version_id
    JOIN kb.evidence e ON e.id = o.evidence_id
    JOIN kb.source s ON s.id = e.source_id
    WHERE o.version_id = ANY($1::text[]) AND ${STRENGTH.replace("%s", "o.kind")} >= ${STRENGTH.replace("%s", "v.kind")}
  `, [versionIds]);
  const { rows: events } = await client.query(`
    SELECT ee.event_id AS basis, ee.evidence_id AS "evidenceId", s.url, e.material_type AS "materialType",
      ca.read_at AS at, ee.recorded_at AS "recordedAt"
    FROM kb.event_evidence ee
    JOIN kb.evidence e ON e.id = ee.evidence_id
    JOIN kb.source s ON s.id = e.source_id
    JOIN kb.check_attempt ca ON ca.id = ee.check_attempt_id
    WHERE ee.event_id = ANY($1::text[]) AND ca.outcome IN ('read', 'partial') AND ca.read_at IS NOT NULL
  `, [eventIds]);
  return [...versions, ...events].map((row) => ({ ...row, at: new Date(row.at).toISOString(), recordedAt: new Date(row.recordedAt).toISOString() }));
}

function lastConfirmation(history, basis, url, limit) {
  let last = null;
  for (const row of history) {
    if (row.basis !== basis || row.url !== url) continue;
    const at = Date.parse(row.at);
    if (at >= limit || Date.parse(row.recordedAt) >= limit) continue;
    if (last === null || at > last) last = at;
  }
  return last;
}

// links: ThesisLink[] of one material; chosen: [{ materialKey, locator, evidenceIds }];
// history: rows of loadSourceHistory; asOf: the release moment (see cutoff).
export function sourceEntries({ links, chosen, history, day, asOf = day }) {
  const limit = cutoff(asOf);
  const evidenceUrl = new Map(history.map(({ evidenceId, url, materialType }) => [evidenceId, { url, materialType }]));
  const choice = new Map(chosen.map(({ materialKey, locator, evidenceIds }) => [`${materialKey}|${locator}`, evidenceIds]));
  const pairs = new Map();
  for (const link of links) {
    const bases = [...link.claimVersionIds, ...(link.eventIds ?? [])];
    for (const evidenceId of choice.get(`${link.materialKey}|${link.locator}`) ?? []) {
      const source = evidenceUrl.get(evidenceId);
      if (!source) throw new SourceError("unknown_evidence", { evidenceId });
      // Each basis of the link that this evidence page confirms.
      const matching = history.filter((row) => bases.includes(row.basis) && row.evidenceId === evidenceId);
      if (!matching.length) throw new SourceError("evidence_not_for_link", { evidenceId });
      const confirmed = matching.filter(({ at, recordedAt }) => Date.parse(at) < limit && Date.parse(recordedAt) < limit)
        .map(({ basis }) => basis);
      if (!confirmed.length) throw new SourceError("unconfirmed_on_day", { url: source.url });
      for (const basis of confirmed) pairs.set(`${source.url}|${basis}`, { url: source.url, basis, materialType: source.materialType });
    }
  }
  const byUrl = new Map();
  for (const { url, basis, materialType } of pairs.values()) {
    const at = lastConfirmation(history, basis, url, limit);
    if (at === null) throw new SourceError("unconfirmed_on_day", { url });
    const checkedAt = new Date(at).toISOString().slice(0, 10);
    const current = byUrl.get(url);
    if (!current || checkedAt < current.checkedAt) byUrl.set(url, { url, checkedAt, materialType, bases: [...(current?.bases ?? []), basis] });
    else current.bases.push(basis);
  }
  return [...byUrl.values()].sort((a, b) => (a.url < b.url ? -1 : a.url > b.url ? 1 : 0));
}

// The card field format: one public entry per URL.
export function cardSources(args) {
  const entries = sourceEntries(args);
  if (entries.length === 0) throw new SourceError("no_sources");
  return entries.map(({ url, checkedAt }) => ({ url, checkedAt, kind: "public" }));
}

// Labels like [S1] and [L2]: the initial of the side's product and a number per side
// in order of first appearance. sides: Map basis → "seller" | "competitor".
export function labelSources({ markdown, history, sides, names }) {
  const initials = { seller: names.seller[0].toUpperCase(), competitor: names.competitor?.[0]?.toUpperCase() ?? "C" };
  if (initials.seller === initials.competitor) Object.assign(initials, { seller: "A", competitor: "B" });
  const evidenceUrl = new Map(history.map(({ evidenceId, url }) => [evidenceId, url]));
  const sideOfEvidence = new Map(history.filter(({ basis }) => sides.has(basis)).map(({ evidenceId, basis }) => [evidenceId, sides.get(basis)]));
  const labels = new Map();
  const counters = { seller: 0, competitor: 0 };
  const text = markdown.replace(/\[\[e:([^\]]+)\]\]/g, (_, evidenceId) => {
    const url = evidenceUrl.get(evidenceId);
    const side = sideOfEvidence.get(evidenceId);
    if (!url || !side) throw new SourceError("unknown_evidence", { evidenceId });
    if (!labels.has(url)) {
      counters[side] += 1;
      labels.set(url, { label: `${initials[side]}${counters[side]}`, url, side });
    }
    return `[${labels.get(url).label}]`;
  });
  return { markdown: text, labels: [...labels.values()] };
}

// Section 9: every used direct link of both sides with its kind and check date.
export function sourcesSection(labels, entries) {
  const dated = new Map(entries.map((entry) => [entry.url, entry]));
  return labels.map(({ label, url }) => {
    const entry = dated.get(url);
    if (!entry) throw new SourceError("undated_label", { url });
    return `- [${label}] ${url} — ${entry.materialType}, public, checked ${entry.checkedAt}`;
  }).join("\n");
}

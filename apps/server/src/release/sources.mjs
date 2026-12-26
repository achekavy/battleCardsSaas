// Sources of released text, computed from the confirmation history, never from
// the time of generation. One function serves the preliminary sources before
// verification and the final ones at release, and replays an old release by date.
//
// For every used URL and every basis linked through it, take the last successful
// confirmation of that basis by that very URL known on the day; checkedAt of the
// URL is the earliest of those. Another page, a neighbouring plan or a failed
// attempt never refreshes a date.

export class SourceError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "SourceError";
    this.code = code;
    Object.assign(this, details);
  }
}

const endOfDay = (day) => Date.parse(`${day}T00:00:00Z`) + 86_400_000;

// Confirmations of claim versions (observations) and of customer stories
// (successful reads of their evidence), each with its URL and record time.
export async function loadSourceHistory(client, { versionIds = [], eventIds = [] }) {
  const { rows: versions } = await client.query(`
    SELECT o.version_id AS basis, o.evidence_id AS "evidenceId", s.url, e.material_type AS "materialType",
      o.observed_at AS at, o.recorded_at AS "recordedAt"
    FROM kb.observation o
    JOIN kb.evidence e ON e.id = o.evidence_id
    JOIN kb.source s ON s.id = e.source_id
    WHERE o.version_id = ANY($1::text[])
  `, [versionIds]);
  const { rows: events } = await client.query(`
    SELECT ee.event_id AS basis, ee.evidence_id AS "evidenceId", s.url, e.material_type AS "materialType",
      ca.read_at AS at, ca.received_at AS "recordedAt"
    FROM kb.event_evidence ee
    JOIN kb.evidence e ON e.id = ee.evidence_id
    JOIN kb.source s ON s.id = e.source_id
    JOIN kb.evidence_attempt ea ON ea.evidence_id = e.id
    JOIN kb.check_attempt ca ON ca.id = ea.check_attempt_id
    WHERE ee.event_id = ANY($1::text[]) AND ca.outcome IN ('read', 'partial') AND ca.read_at IS NOT NULL
  `, [eventIds]);
  return [...versions, ...events].map((row) => ({ ...row, at: new Date(row.at).toISOString(), recordedAt: new Date(row.recordedAt).toISOString() }));
}

function lastConfirmation(history, basis, url, day) {
  const limit = endOfDay(day);
  let last = null;
  for (const row of history) {
    if (row.basis !== basis || row.url !== url) continue;
    if (Date.parse(row.at) >= limit || Date.parse(row.recordedAt) >= limit) continue;
    if (!last || row.at > last) last = row.at;
  }
  return last;
}

// links: ThesisLink[] of one material; chosen: [{ materialKey, locator, evidenceIds }];
// history: rows of loadSourceHistory; day: the release day (UTC, YYYY-MM-DD).
export function sourceEntries({ links, chosen, history, day }) {
  const evidenceUrl = new Map(history.map(({ evidenceId, url, materialType }) => [evidenceId, { url, materialType }]));
  const choice = new Map(chosen.map(({ materialKey, locator, evidenceIds }) => [`${materialKey}|${locator}`, evidenceIds]));
  const pairs = new Map();
  for (const link of links) {
    const bases = [...link.claimVersionIds, ...(link.eventIds ?? [])];
    for (const evidenceId of choice.get(`${link.materialKey}|${link.locator}`) ?? []) {
      const source = evidenceUrl.get(evidenceId);
      if (!source) throw new SourceError("unknown_evidence", { evidenceId });
      // Each basis of the link that this evidence page confirms.
      const confirmed = bases.filter((basis) => history.some((row) => row.basis === basis && row.evidenceId === evidenceId));
      if (confirmed.length === 0) throw new SourceError("evidence_not_for_link", { evidenceId });
      for (const basis of confirmed) pairs.set(`${source.url}|${basis}`, { url: source.url, basis, materialType: source.materialType });
    }
  }
  const byUrl = new Map();
  for (const { url, basis, materialType } of pairs.values()) {
    const at = lastConfirmation(history, basis, url, day);
    if (!at) throw new SourceError("unconfirmed_on_day", { url });
    const checkedAt = at.slice(0, 10);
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
  const sideOfEvidence = new Map(history.map(({ evidenceId, basis }) => [evidenceId, sides.get(basis)]));
  const labels = new Map();
  const counters = { seller: 0, competitor: 0 };
  const text = markdown.replace(/\[\[e:([^\]]+)\]\]/g, (_, evidenceId) => {
    const url = evidenceUrl.get(evidenceId);
    const side = sideOfEvidence.get(evidenceId);
    if (!url || !side) throw new SourceError("unknown_evidence", { evidenceId });
    const key = `${side}|${url}`;
    if (!labels.has(key)) {
      counters[side] += 1;
      labels.set(key, { label: `${initials[side]}${counters[side]}`, url, side });
    }
    return `[${labels.get(key).label}]`;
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

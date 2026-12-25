import { validatePairContract } from "../contracts/pair.mjs";
import { escapeMarkdown } from "../materials/fragments.mjs";
import { linkField } from "../materials/links.mjs";
import { factsOf, rowKey } from "./conditions.mjs";

// One seller brief per workspace, built from the seller snapshot only: no
// competitor, market of a pair or sales manager text ever enters its input.
// The model writes rows of sections 1–8; structure, labels and section 9 are code.

export const BRIEF_SECTIONS = {
  1: "Snapshot",
  2: "Pricing and terms",
  3: "Features and limits",
  4: "Integrations",
  5: "Security",
  6: "Implementation",
  7: "Support",
  8: "Customers",
  9: "Sources and verification",
};

export class BriefError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "BriefError";
    this.code = code;
    Object.assign(this, details);
  }
}

// Row address inside a section: "s4.row:hubspot:company:send-to".
export function rowSlug(key) {
  return key.split(/[/@]/).filter((part) => part !== "-" && part !== "").join(":").toLowerCase();
}
const rowLocator = (section, key) => `s${section}.row:${rowSlug(key)}`;

const EVENTS_ROW = "s8.row:events";
const isExclusion = (value) => value?.type === "availability" && value.state === "excluded";

// Seller rows from the snapshot: each fact is one server-issued support.
export function briefRows(snapshot) {
  const rows = new Map();
  for (const fact of factsOf(snapshot)) {
    if (fact.section > 8) continue;
    const key = rowKey(fact);
    const id = `${fact.section}|${key}`;
    if (!rows.has(id)) rows.set(id, { section: fact.section, key, locator: rowLocator(fact.section, key), facts: [] });
    rows.get(id).facts.push(fact);
  }
  for (const row of rows.values()) row.versionIds = row.facts.map(({ versionId }) => versionId).sort();
  // Customer stories of the seller form one row of section 8; their IDs mark changes.
  if (snapshot.events.length > 0) {
    const eventIds = snapshot.events.map(({ eventId }) => eventId).sort();
    rows.set("8|events", { section: 8, key: "events", locator: EVENTS_ROW, facts: [], eventIds, versionIds: eventIds });
  }
  return [...rows.values()].sort((a, b) => a.section - b.section || (a.locator < b.locator ? -1 : a.locator > b.locator ? 1 : 0));
}

// Which rows must be written again: new, changed or removed bases. Unchanged rows keep their text.
export function planBriefUpdate(current, rows) {
  if (!current) return { changed: rows.map(({ locator }) => locator), removed: [] };
  const before = new Map(current.rows.map((row) => [row.locator, row.versionIds.join(" ")]));
  const after = new Map(rows.map((row) => [row.locator, row.versionIds.join(" ")]));
  const changed = rows.filter((row) => before.get(row.locator) !== after.get(row.locator)).map(({ locator }) => locator);
  const removed = [...before.keys()].filter((locator) => !after.has(locator));
  return { changed, removed };
}

// Model input for the requested rows. Returns the input, the keys the model may
// use and the context for links. Events of the seller are supports of section 8.
export function briefInput(snapshot, locators) {
  const all = briefRows(snapshot);
  const wanted = new Set(locators ?? all.map(({ locator }) => locator));
  const rows = all.filter(({ locator }) => wanted.has(locator) && locator !== EVENTS_ROW);
  const supports = new Map();
  const inputRows = rows.map((row) => ({
    key: row.locator,
    section: row.section,
    supports: row.facts.map((fact) => {
      const key = `k${supports.size + 1}`;
      supports.set(key, { side: "seller", versionIds: [fact.versionId], evidenceIds: (fact.evidence ?? []).map(({ evidenceId }) => evidenceId) });
      return {
        key,
        predicate: fact.predicate,
        subject: fact.subject,
        conditions: fact.conditions,
        value: fact.value,
        vendorWording: fact.vendorWording,
        kind: fact.kind,
        quotes: (fact.evidence ?? []).map(({ quote }) => quote),
      };
    }),
  }));
  const events = wanted.has(EVENTS_ROW) ? snapshot.events : [];
  const inputEvents = events.map((event) => {
    const key = `k${supports.size + 1}`;
    supports.set(key, { side: "seller", versionIds: [], eventIds: [event.eventId], evidenceIds: event.evidenceIds });
    return { key, kind: event.kind, customer: event.customer, confirmation: event.confirmation, participants: event.participants.map(({ name, role }) => ({ name, role })) };
  });
  // Open public questions of the snapshot are the only missing conditions the model may cite.
  // A partial update only reconsiders the sections of the changed rows.
  const sectionsInScope = new Set(locators ? all.filter(({ locator }) => wanted.has(locator)).map(({ section }) => section) : [1, 2, 3, 4, 5, 6, 7, 8]);
  const conditions = snapshot.sections.filter(({ n }) => sectionsInScope.has(n)).flatMap(({ n, gaps }) => gaps.map((gap, index) => ({ key: `q${n}.${index + 1}`, section: n, text: gap.text, questionId: gap.questionId })));
  const input = {
    stage: "brief",
    product: { name: snapshot.name, vendor: snapshot.vendor.name },
    asOf: snapshot.asOf,
    sections: [1, 2, 3, 4, 5, 6, 7, 8],
    rows: inputRows,
    events: inputEvents,
    conditions: conditions.map(({ key, section, text }) => ({ key, section, text })),
  };
  const allowed = {
    supportKeys: [...supports.keys()],
    rowKeys: [...inputRows.map(({ key }) => key), ...(inputEvents.length > 0 ? [EVENTS_ROW] : [])],
    conditionKeys: conditions.map(({ key }) => key),
    calculationKeys: [],
    assumptionKeys: [],
    scenarioKeys: [],
    situations: [],
    addresses: [],
  };
  const context = {
    supports,
    requires: new Map(),
    calculations: new Map(),
    assumptions: new Map(),
    allowed: {
      seller: new Set(factsOf(snapshot).map(({ versionId }) => versionId)),
      competitor: new Set(),
      events: new Set(snapshot.events.map(({ eventId }) => eventId)),
    },
  };
  return { input, allowed, context, conditions };
}

function sectionMarkdown(section, rows, gaps) {
  const lines = [];
  const exclusions = section === 3 ? rows.filter((row) => row.exclusion) : [];
  for (const row of rows) if (!exclusions.includes(row)) lines.push(`- ${row.markdown}`);
  if (exclusions.length > 0) {
    lines.push("", "Confirmed exclusions and limits:");
    for (const row of exclusions) lines.push(`- ${row.markdown}`);
  }
  for (const gap of gaps) lines.push(`${lines.length > 0 ? "\n" : ""}Gap: ${escapeMarkdown(gap.explanation)}`);
  return lines.join("\n").trim();
}

// snapshot: ProfileSnapshot of the seller. current: { versionId, rows, gaps } of
// the workspace's own brief, if any. call: ({ stage, input, allowed }) → model value.
export async function buildBrief({ snapshot, sellerProductId, current, call, draftId, workspaceId }) {
  if (snapshot?.productId !== sellerProductId) throw new BriefError("foreign_product");
  const rows = briefRows(snapshot);
  const plan = planBriefUpdate(current, rows);
  if (plan.changed.length === 0 && plan.removed.length === 0) return { unchanged: true };

  const { input, allowed, context, conditions } = briefInput(snapshot, current ? plan.changed : undefined);
  const value = await call({ stage: "brief", input, allowed });

  const facts = new Map(rows.map((row) => [row.locator, row]));
  const written = value.rows.map((row) => {
    const locator = row.key;
    const linked = linkField({ materialKey: "brief", base: locator, parts: row.parts, context });
    const basis = facts.get(locator);
    return {
      section: row.section,
      locator,
      markdown: linked.markdown,
      links: linked.links,
      evidence: linked.evidence,
      versionIds: basis?.versionIds ?? [],
      exclusion: (basis?.facts ?? []).some(({ value: factValue }) => isExclusion(factValue)),
    };
  });
  for (const row of written) {
    const offered = facts.get(row.locator);
    if (offered && offered.section !== row.section) throw new BriefError("wrong_section", { locator: row.locator });
  }

  // Unchanged rows keep their verified text; removed rows disappear.
  const removed = new Set(plan.removed);
  const rewritten = new Set(written.map(({ locator }) => locator));
  const kept = (current?.rows ?? []).filter(({ locator }) => !removed.has(locator) && !rewritten.has(locator));
  const allRows = [...kept, ...written].sort((a, b) => a.section - b.section || (a.locator < b.locator ? -1 : a.locator > b.locator ? 1 : 0));
  const gapsBySection = new Map();
  for (const gap of value.gaps) {
    if (!gapsBySection.has(gap.section)) gapsBySection.set(gap.section, []);
    gapsBySection.get(gap.section).push(gap);
  }
  const keptGaps = (current?.gaps ?? []).filter(({ section }) => !value.rows.some((row) => row.section === section) && !gapsBySection.has(section));
  for (const gap of keptGaps) {
    if (!gapsBySection.has(gap.section)) gapsBySection.set(gap.section, []);
    gapsBySection.get(gap.section).push(gap);
  }

  // A partial update carries only the sections it touched.
  const touched = new Set([...written.map(({ section }) => section), ...value.gaps.map(({ section }) => section),
    ...(current?.rows ?? []).filter(({ locator }) => removed.has(locator)).map(({ section }) => section)]);
  const sections = [1, 2, 3, 4, 5, 6, 7, 8]
    .filter((n) => !current || touched.has(n))
    .map((n) => ({ n, markdown: sectionMarkdown(n, allRows.filter(({ section }) => section === n), gapsBySection.get(n) ?? []) }))
    .filter(({ markdown }) => markdown !== "");

  const considered = new Set([...allRows.map(({ section }) => section), ...gapsBySection.keys()]);
  const theses = written.flatMap(({ links }) => links);
  const usable = allRows.some(({ links }) => links.length > 0);
  const openConditions = [...gapsBySection.values()].flat().flatMap(({ conditionKeys }) => conditionKeys)
    .map((key) => conditions.find((condition) => condition.key === key)).filter(Boolean);
  let state = "ready";
  if (!usable) state = "not_ready";
  else if (gapsBySection.size > 0 || [1, 2, 3, 4, 5, 6, 7, 8].some((n) => !considered.has(n))) state = "partial";

  const draft = {
    draftId,
    workspaceId,
    ...(sections.length > 0 ? { brief: { sections } } : {}),
    theses,
    calculations: [],
    topicGaps: [],
    questions: [],
    basis: { sellerAsOf: snapshot.asOf },
    state,
    ...(state === "not_ready" ? { notReadyReason: "No confirmed seller facts to build the brief from." } : {}),
  };
  validatePairContract("MaterialDraft", draft);
  return {
    draft,
    rows: allRows,
    gaps: [...gapsBySection.entries()].flatMap(([section, list]) => list.map((gap) => ({ ...gap, section }))),
    openConditions,
    changed: plan.changed,
    removed: plan.removed,
  };
}

// Display order 1–9; section 9 comes from the sources of the used links.
export function renderBrief(rows, gaps, sourcesMarkdown) {
  return Object.entries(BRIEF_SECTIONS).map(([n, title]) => {
    const section = Number(n);
    const body = section === 9
      ? sourcesMarkdown
      : sectionMarkdown(section, rows.filter((row) => row.section === section), gaps.filter((gap) => gap.section === section));
    return `## ${section}. ${title}\n\n${body || "Gap: not reviewed yet."}`;
  }).join("\n\n");
}

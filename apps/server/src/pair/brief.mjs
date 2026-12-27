import { listQuestions } from "../catalog/catalog.mjs";
import { validatePairContract } from "../contracts/pair.mjs";
import { validateModelResponse } from "./model-schemas.mjs";
import { escapeMarkdown } from "../materials/fragments.mjs";
import { linkField } from "../materials/links.mjs";
import { mentionsAny } from "./document.mjs";
import { factsOf, namedSubject, rowKey } from "./conditions.mjs";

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
// current.considered lists every row offered before, written or not, so a row the
// model left out is not offered again until its bases change. A written row whose
// links rest on a version or event that left the snapshot is written again too.
// `required` versions belong to rows a pair needs: they are offered again once.
export function planBriefUpdate(current, rows, required = []) {
  if (!current) return { changed: rows.map(({ locator }) => locator), removed: [] };
  const signature = (row) => row.versionIds.join(" ");
  const before = new Map((current.considered ?? current.rows).map((row) => [row.locator, signature(row)]));
  const after = new Map(rows.map((row) => [row.locator, signature(row)]));
  const present = new Set(rows.flatMap(({ versionIds }) => versionIds));
  const stale = new Set(current.rows
    .filter(({ links }) => links.some(({ claimVersionIds, eventIds = [] }) => [...claimVersionIds, ...eventIds].some((id) => !present.has(id))))
    .map(({ locator }) => locator));
  const changed = rows.filter((row) => before.get(row.locator) !== after.get(row.locator) || stale.has(row.locator)
    || row.versionIds.some((id) => required.includes(id))).map(({ locator }) => locator);
  const removed = [...before.keys()].filter((locator) => !after.has(locator));
  return { changed, removed };
}

// The checklist and everything the collector has already looked for are public
// knowledge. A narrower question nobody has looked into yet was just asked by some
// workspace: the others must not learn about it.
const CHECKLIST = new Set(listQuestions().map(({ question }) => question));
const isPublicGap = ({ kind, text }) => kind !== "unchecked" || CHECKLIST.has(text);

// Model input for the requested rows. Returns the input, the keys the model may
// use and the context for links. Events of the seller are supports of section 8.
export function briefInput(snapshot, locators, planNames) {
  const all = briefRows(snapshot);
  const wanted = new Set(locators ?? all.map(({ locator }) => locator));
  const rows = all.filter(({ locator }) => wanted.has(locator) && locator !== EVENTS_ROW);
  // The brief speaks of the seller only: the other products of its stories stay unnamed.
  const others = [...new Set(snapshot.events.flatMap(({ participants }) => participants)
    .filter(({ productId, name }) => productId !== snapshot.productId && name !== snapshot.name).map(({ name }) => name))];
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
        subject: namedSubject(fact.subject, planNames),
        conditions: fact.conditions,
        value: fact.value,
        vendorWording: fact.vendorWording,
        kind: fact.kind,
        quotes: (fact.evidence ?? []).map(({ quote }) => quote).filter((quote) => !mentionsAny(quote, others)),
      };
    }),
  }));
  const events = wanted.has(EVENTS_ROW) ? snapshot.events : [];
  const inputEvents = events.map((event) => {
    const key = `k${supports.size + 1}`;
    supports.set(key, { side: "seller", versionIds: [], eventIds: [event.eventId], evidenceIds: event.evidenceIds });
    return { key, kind: event.kind, customer: event.customer, confirmation: event.confirmation, participants: event.participants.map(({ name, role }) => ({ name: others.includes(name) ? "another product" : name, role })) };
  });
  // Open public questions of the snapshot are the only missing conditions the model may cite.
  // A partial update only reconsiders the sections of the changed rows.
  const sectionsInScope = new Set(locators ? all.filter(({ locator }) => wanted.has(locator)).map(({ section }) => section) : [1, 2, 3, 4, 5, 6, 7, 8]);
  const conditions = snapshot.sections.filter(({ n }) => sectionsInScope.has(n)).flatMap(({ n, gaps }) => gaps.filter(isPublicGap).map((gap, index) => ({ key: `q${n}.${index + 1}`, section: n, text: gap.text, questionId: gap.questionId })));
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
  return { input, allowed, context, conditions, sectionsInScope };
}

const NOT_REVIEWED = "Gap: not reviewed yet.";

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

// snapshot: ProfileSnapshot of the seller. current: { rows, gaps, considered } of
// the workspace's own brief, if any. call: ({ stage, input, allowed }) → model value.
export async function buildBrief({ snapshot, sellerProductId, current, call, draftId, workspaceId, planNames, required }) {
  if (snapshot?.productId !== sellerProductId) throw new BriefError("foreign_product");
  const rows = briefRows(snapshot);
  const plan = planBriefUpdate(current, rows, required);
  if (current && plan.changed.length === 0 && plan.removed.length === 0) return { unchanged: true };

  // Only removed rows: nothing to write, no call.
  const { input, allowed, context, conditions, sectionsInScope } = briefInput(snapshot, current ? plan.changed : undefined, planNames);
  const value = plan.changed.length > 0 ? await call({ stage: "brief", input, allowed }) : { rows: [], gaps: [] };
  validateModelResponse("brief", value, allowed);

  const facts = new Map(rows.map((row) => [row.locator, row]));
  const written = value.rows.map((row) => {
    const locator = row.key;
    const basis = facts.get(locator);
    if (basis.section !== row.section) throw new BriefError("wrong_section", { locator });
    const linked = linkField({ materialKey: "brief", base: locator, parts: row.parts, context });
    return {
      section: row.section,
      locator,
      text: linked.text,
      markdown: linked.markdown,
      links: linked.links,
      evidence: linked.evidence,
      versionIds: basis.versionIds,
      exclusion: basis.facts.some(({ value: factValue }) => isExclusion(factValue)),
    };
  });

  // A gap may only cover a section shown to the model and cite that section's questions.
  // It keeps the stable question IDs: offered keys are local to one call.
  const offeredConditions = new Map(conditions.map((condition) => [condition.key, condition]));
  const newGaps = value.gaps.map((gap) => {
    if (!sectionsInScope.has(gap.section)) throw new BriefError("wrong_section", { section: gap.section });
    const questions = gap.conditionKeys.map((key) => offeredConditions.get(key));
    if (questions.some(({ section }) => section !== gap.section)) throw new BriefError("wrong_section", { section: gap.section });
    return { section: gap.section, code: gap.code, explanation: gap.explanation, questionIds: questions.map(({ questionId }) => questionId) };
  });

  // Unchanged rows keep their verified text. A changed row the model did not write
  // again and a removed row disappear: old text never outlives its bases.
  const replaced = new Set([...plan.changed, ...plan.removed]);
  const kept = (current?.rows ?? []).filter(({ locator }) => !replaced.has(locator));
  const allRows = [...kept, ...written].sort((a, b) => a.section - b.section || (a.locator < b.locator ? -1 : a.locator > b.locator ? 1 : 0));
  // Sections shown to the model get its new gaps; the others keep theirs.
  const allGaps = [...(current?.gaps ?? []).filter(({ section }) => !sectionsInScope.has(section)), ...newGaps];

  // A partial update carries only the sections it touched.
  const touched = new Set([...sectionsInScope, ...(current?.rows ?? []).filter(({ locator }) => replaced.has(locator)).map(({ section }) => section)]);
  const sections = [1, 2, 3, 4, 5, 6, 7, 8]
    .filter((n) => !current || touched.has(n))
    .map((n) => ({ n, markdown: sectionMarkdown(n, allRows.filter(({ section }) => section === n), allGaps.filter(({ section }) => section === n)) || NOT_REVIEWED }));

  const considered = new Set([...allRows, ...allGaps].map(({ section }) => section));
  const usable = allRows.some(({ links }) => links.length > 0);
  // Questions of the seller still open in this snapshot and cited by a gap.
  const open = new Map(snapshot.sections.flatMap(({ n, gaps }) => gaps.map(({ questionId, text }) => [questionId, { questionId, section: n, text }])));
  const openConditions = [...new Set(allGaps.flatMap(({ questionIds }) => questionIds))].filter((id) => open.has(id)).map((id) => open.get(id));
  let state = "ready";
  if (!usable) state = "not_ready";
  else if (allGaps.length > 0 || [1, 2, 3, 4, 5, 6, 7, 8].some((n) => !considered.has(n))) state = "partial";

  const draft = {
    draftId,
    workspaceId,
    brief: { sections },
    theses: written.flatMap(({ links }) => links),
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
    gaps: allGaps,
    // Every row offered so far with its bases: the next update compares against it.
    considered: rows.map(({ locator, versionIds }) => ({ locator, versionIds })),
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
    return `## ${section}. ${title}\n\n${body || NOT_REVIEWED}`;
  }).join("\n\n");
}

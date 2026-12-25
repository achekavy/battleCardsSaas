import { escapeMarkdown } from "../materials/fragments.mjs";
import { linkField } from "../materials/links.mjs";
import { factsOf } from "./conditions.mjs";

// Document of one pair. Profile sections map to document sections:
// 1 → 1 (competitor snapshot), 2 → 5 (pricing), 3–7 → 6 (side by side, five groups),
// 8 → 8 (stories). Sections 2, 3, 4 and 7 are conclusions written per situation.

export const DOCUMENT_SECTIONS = {
  1: "Snapshot", 2: "When we win and lose", 3: "Their strengths and how to respond", 4: "Where we have an edge",
  5: "Pricing and terms", 6: "Side by side", 7: "Questions that surface gaps", 8: "Customer stories", 9: "Sources and verification",
};
export const TABLE_GROUPS = { 3: "Features", 4: "Integrations", 5: "Security", 6: "Implementation", 7: "Support" };
const DOC_SECTION = { 1: 1, 2: 5, 3: 6, 4: 6, 5: 6, 6: 6, 7: 6, 8: 8 };
const GAP_SECTION = { summary: 2, price: 5, reputation: 8, feature: 6, integrations: 6, security: 6, implementation: 6, support: 6 };
export const CONCLUSION_SECTIONS = [2, 3, 4, 7];

export const slugOf = (key) => key.toLowerCase().split(/[^a-z0-9-]+/).filter((part) => part && part !== "-").join(":");
const EVENTS_ROW = "s8.row:events";

function supportOf(basis) {
  return {
    key: basis.versionId,
    predicate: basis.predicate,
    subject: basis.subject,
    conditions: basis.conditions,
    value: basis.value,
    kind: basis.kind,
  };
}

export function documentInput(prepared) {
  const { request, rows, events, price, situations, jobs, missing, names } = prepared;
  const supports = new Map();
  const quotes = new Map([...prepared.brief.facts, ...factsOf(prepared.competitor)].map((fact) => [fact.versionId, fact]));
  const offered = new Map();

  const issue = (support) => {
    const key = `k${supports.size + 1}`;
    supports.set(key, support);
    return key;
  };

  const inputRows = rows.map((row) => {
    const section = DOC_SECTION[row.section];
    const group = section === 6 ? TABLE_GROUPS[row.section].toLowerCase() : null;
    const key = `s${section}.row:${group ? `${group}:` : ""}${slugOf(row.key)}`;
    const sides = {};
    const supportKeys = [];
    for (const side of ["seller", "competitor"]) {
      sides[side] = row[side].map((basis) => {
        const supportKey = issue({ side, versionIds: [basis.versionId], evidenceIds: basis.evidenceIds });
        supportKeys.push(supportKey);
        const fact = quotes.get(basis.versionId);
        return { ...supportOf(basis), key: supportKey, vendorWording: fact?.vendorWording, quotes: (fact?.evidence ?? []).map(({ quote }) => quote) };
      });
    }
    offered.set(key, { section, profileSection: row.section, group, supportKeys, row });
    return { key, section, group, seller: sides.seller, competitor: sides.competitor, notes: row.notes };
  });

  const inputEvents = events.map((event) => {
    const key = issue({ side: "seller", versionIds: [], eventIds: [event.eventId], evidenceIds: event.quotableEvidenceIds });
    return {
      key,
      kind: event.kind,
      customer: event.customer,
      outcomeForSeller: event.outcome,
      roles: event.participants.map(({ side, role }) => ({ product: side === "seller" ? names.seller : names.competitor, role })),
      amongOtherOptions: event.otherOptions,
      quotes: event.quotableEvidenceIds.map((id) => prepared.evidenceQuotes?.get(id)).filter(Boolean),
    };
  });
  if (inputEvents.length > 0) offered.set(EVENTS_ROW, { section: 8, profileSection: 8, group: null, supportKeys: inputEvents.map(({ key }) => key) });

  // One conclusion row per situation in sections 2, 3, 4 and 7.
  for (const section of CONCLUSION_SECTIONS) {
    for (const situation of situations) offered.set(`s${section}.row:${slugOf(situation.key)}`, { section, group: null, supportKeys: [], conclusion: situation.key });
  }

  const calculations = price.calculations;
  const assumptions = new Map();
  if (jobs.assumed && jobs.candidates.length > 0) {
    assumptions.set("a1", `The lead's job is inferred from both profiles: ${jobs.candidates.map(({ text }) => [].concat(text).filter(Boolean).join(" / ")).join("; ")}.`);
  }
  const questions = new Map();
  const conditions = missing.map((entry, index) => {
    const key = `q${index + 1}`;
    const productId = entry.side === "seller" ? request.sellerProductId : request.competitor.productId;
    const present = entry.row ?? rows.find((row) => row.key === entry.rowKey && row.section === entry.section);
    const otherHasPlan = present && [...present.seller, ...present.competitor].some(({ subject }) => subject?.plan);
    questions.set(key, { key, productId, section: entry.section, predicate: entry.predicate, subject: entry.subject, ask: otherHasPlan ? "plans" : "availability" });
    return { key, side: entry.side, section: entry.section, predicate: entry.predicate, subject: entry.subject };
  });

  const input = {
    stage: "pair",
    seller: { name: names.seller },
    competitor: { name: names.competitor },
    lead: { ...(request.context.leadTask ? { task: request.context.leadTask } : {}), assumed: request.context.assumed },
    scenarios: jobs.candidates.map(({ key, text }) => ({ key, text })),
    rows: inputRows,
    events: inputEvents,
    calculations: calculations.map(({ key, formula, result }) => ({ key, formula, result })),
    priceLimitations: price.limitations,
    situations: situations.map(({ key, topic, feature }) => ({ key, topic, ...(feature ? { feature } : {}) })),
    conditions,
    assumptions: [...assumptions].map(([key, text]) => ({ key, text })),
    firstCardOnly: Boolean(request.scope.firstCardOnly),
  };
  const allowed = {
    supportKeys: [...supports.keys()],
    calculationKeys: calculations.map(({ key }) => key),
    assumptionKeys: [...assumptions.keys()],
    conditionKeys: [...questions.keys()],
    rowKeys: [...offered.keys()],
    scenarioKeys: jobs.candidates.map(({ key }) => key),
    situations: situations.map(({ key, topic, feature }) => ({ key, topic, ...(feature ? { feature } : {}) })),
    addresses: [],
  };
  const context = {
    supports,
    requires: new Map(),
    calculations: new Map(calculations.map((calculation) => [calculation.key, calculation])),
    assumptions,
    allowed: {
      seller: new Set(prepared.brief.facts.map(({ versionId }) => versionId)),
      competitor: new Set(factsOf(prepared.competitor).map(({ versionId }) => versionId)),
      events: new Set(events.map(({ eventId }) => eventId)),
    },
  };
  return { input, allowed, context, offered, calculations, questions, assumptions };
}

const locatorOf = (row) => (row.side === "both" ? row.key : `${row.key}:${row.side}`);

export function assembleDocument(value, plan, prepared, target = null) {
  const materialKey = `doc:${prepared.request.competitor.key}`;
  const written = value.rows.map((row) => {
    const offered = plan.offered.get(row.key);
    if (!offered || offered.section !== row.section) throw Object.assign(new Error("wrong_section"), { code: "wrong_section", key: row.key });
    const linked = linkField({ materialKey, base: locatorOf(row), parts: row.parts, context: plan.context });
    return { ...row, locator: locatorOf(row), offered, ...linked };
  });

  // A targeted rebuild keeps only the named rows; unchanged text is never copied into the draft.
  if (target && target.locators !== null) {
    const kept = written.filter((row) => target.locators.has(row.locator) || target.locators.has(row.key));
    const sections = [...new Set(kept.map(({ section }) => section))].sort((a, b) => a - b)
      .map((n) => ({ n, markdown: kept.filter(({ section }) => section === n).map(({ markdown }) => `- ${markdown}`).join("\n") }));
    return { sections, links: kept.flatMap(({ links }) => links), evidence: kept.flatMap(({ evidence }) => evidence), rows: kept, complete: false };
  }
  const lines = new Map(Object.keys(DOCUMENT_SECTIONS).map((n) => [Number(n), []]));
  const links = written.flatMap(({ links: list }) => list);
  const evidence = written.flatMap(({ evidence: list }) => list);

  // Assumption of the lead's job, written by code with links to both sides.
  const assumption = plan.assumptions.get("a1");
  if (assumption) {
    lines.get(1).push(`Assumption: ${escapeMarkdown(assumption)}`);
    const jobVersions = prepared.jobs.candidates.flatMap(({ seller, competitor }) => [...seller, ...competitor]);
    links.push({ materialKey, locator: "s1.row:assumption", claimVersionIds: [...new Set(jobVersions)].sort(), assumption });
  }

  for (const section of [1, 2, 3, 4, 5, 7, 8]) {
    for (const row of written.filter((entry) => entry.section === section)) lines.get(section).push(`- ${row.markdown}`);
  }
  for (const calculation of plan.calculations) {
    if (links.some(({ calculationKey }) => calculationKey === calculation.key)) {
      const { result } = calculation;
      lines.get(5).push(`Calculation ${calculation.key}: ${calculation.formula} = ${result.value} ${result.currency ?? ""} per ${result.period ?? result.unit}`.replace(/\s+/g, " "));
    }
  }

  // Section 6: five groups, one table each, one row per subject with both cells.
  const tableRows = written.filter((row) => row.section === 6);
  for (const title of tableRows.length > 0 ? Object.values(TABLE_GROUPS) : []) {
    const group = title.toLowerCase();
    const groupRows = written.filter((row) => row.section === 6 && row.offered.group === group);
    lines.get(6).push(`### ${title}`);
    if (groupRows.length === 0) {
      lines.get(6).push("No confirmed comparison yet.");
      continue;
    }
    lines.get(6).push(`| Need | ${escapeMarkdown(prepared.names.seller)} | ${escapeMarkdown(prepared.names.competitor)} |`, "| --- | --- | --- |");
    const keys = [...new Set(groupRows.map(({ key }) => key))];
    for (const key of keys) {
      const cell = (side) => groupRows.filter((row) => row.key === key && (row.side === side || row.side === "both")).map(({ markdown }) => markdown).join(" ") || "Not confirmed";
      lines.get(6).push(`| ${escapeMarkdown(key.split(":").slice(2).join(" "))} | ${cell("seller")} | ${cell("competitor")} |`);
    }
  }

  // A skipped topic is explained in its own section.
  for (const gap of value.gaps) lines.get(GAP_SECTION[gap.topic]).push(`Gap (${gap.topic}${gap.feature ? `, ${gap.feature}` : ""}): ${escapeMarkdown(gap.explanation)}`);

  const sections = [1, 2, 3, 4, 5, 6, 7, 8]
    .map((n) => ({ n, markdown: lines.get(n).join("\n").trim() }))
    .filter(({ markdown }) => markdown !== "");
  const complete = [1, 2, 3, 4, 5, 6, 7, 8].every((n) => sections.some((section) => section.n === n));
  return { sections, links, evidence, rows: written, complete };
}

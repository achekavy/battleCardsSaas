import { assembleField, isFactual, renderWithMarkers, spanLocators } from "./fragments.mjs";

// ThesisLink for every factual fragment: the exact versions on each side,
// customer events, the calculation with all its inputs and any assumption.
//
// context:
//   supports: Map key → { side: "seller" | "competitor", versionIds: [], eventIds: [], evidenceIds: [] }
//   requires: Map versionId → [versionIds] that must travel with it (plan header and its condition)
//   calculations: Map key → Calculation
//   assumptions: Map key → English text
//   allowed: { seller: Set(versionIds of the brief), competitor: Set(versionIds of the snapshot), events: Set(eventIds) }

export class LinkError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "LinkError";
    this.code = code;
    Object.assign(this, details);
  }
}

const sorted = (values) => [...new Set(values)].sort();

function withRequirements(versionIds, requires) {
  const result = new Set(versionIds);
  const queue = [...versionIds];
  while (queue.length > 0) {
    for (const required of requires?.get(queue.shift()) ?? []) {
      if (!result.has(required)) {
        result.add(required);
        queue.push(required);
      }
    }
  }
  return [...result];
}

const pairVersions = (context) => new Set([...(context.allowed.seller ?? []), ...(context.allowed.competitor ?? [])]);

// Evidence of a version the model did not cite itself (a required condition or a
// formula input): the one kit the server offered for it. None or several — error.
function evidenceOfVersion(versionId, context, where) {
  const kits = new Set();
  for (const support of context.supports.values()) {
    if ((support.versionIds ?? []).includes(versionId) && (support.evidenceIds ?? []).length > 0) kits.add(JSON.stringify(sorted(support.evidenceIds)));
  }
  if (kits.size === 0) throw new LinkError("version_without_evidence", { where, versionId });
  if (kits.size > 1) throw new LinkError("ambiguous_evidence", { where, versionId });
  return JSON.parse([...kits][0]);
}

function linkOfPart(part, context, where) {
  const versionIds = [];
  const eventIds = [];
  const evidenceIds = [];
  for (const key of part.supportKeys) {
    const support = context.supports.get(key);
    if (!support) throw new LinkError("unknown_support", { where, key });
    for (const versionId of support.versionIds ?? []) {
      if (!context.allowed[support.side]?.has(versionId)) throw new LinkError("foreign_version", { where, versionId });
      versionIds.push(versionId);
    }
    for (const eventId of support.eventIds ?? []) {
      if (!context.allowed.events?.has(eventId)) throw new LinkError("foreign_event", { where, eventId });
      eventIds.push(eventId);
    }
    evidenceIds.push(...(support.evidenceIds ?? []));
  }
  const cited = new Set(versionIds);
  let calculationKey;
  if (part.calculationKey !== "") {
    const calculation = context.calculations?.get(part.calculationKey);
    if (!calculation) throw new LinkError("unknown_calculation", { where, key: part.calculationKey });
    calculationKey = calculation.key;
    // Inputs of a formula are bases of the number, named or not.
    for (const input of calculation.inputs) if (input.claimVersionId) versionIds.push(input.claimVersionId);
  }
  let assumption;
  if (part.assumption !== "") {
    assumption = context.assumptions?.get(part.assumption);
    if (!assumption) throw new LinkError("unknown_assumption", { where, key: part.assumption });
  }
  // Required conditions and formula inputs travel with the part: same pair, own evidence.
  const claimVersionIds = withRequirements(versionIds, context.requires);
  const pair = pairVersions(context);
  for (const versionId of claimVersionIds) {
    if (cited.has(versionId)) continue;
    if (!pair.has(versionId)) throw new LinkError("foreign_version", { where, versionId });
    evidenceIds.push(...evidenceOfVersion(versionId, context, where));
  }
  return {
    claimVersionIds: sorted(claimVersionIds),
    eventIds: sorted(eventIds),
    evidenceIds: sorted(evidenceIds),
    calculationKey,
    assumption,
  };
}

// One field or row: text, Markdown with evidence markers, links and evidence choice.
export function linkField({ materialKey, base, parts, context }) {
  const { text, spans } = assembleField(parts);
  const links = [];
  const evidence = [];
  const byIndex = new Map();
  for (const { span, locator } of spanLocators(base, spans)) {
    const link = linkOfPart(span.part, context, `${materialKey} ${locator}`);
    byIndex.set(span.index, link);
    links.push({
      materialKey,
      locator,
      claimVersionIds: link.claimVersionIds,
      ...(link.calculationKey ? { calculationKey: link.calculationKey } : {}),
      ...(link.eventIds.length > 0 ? { eventIds: link.eventIds } : {}),
      ...(link.assumption ? { assumption: link.assumption } : {}),
    });
    evidence.push({ materialKey, locator, evidenceIds: link.evidenceIds });
  }
  const markdown = renderWithMarkers(text, spans, (span) => byIndex.get(span.index)?.evidenceIds ?? []);
  return { text, spans, markdown, links, evidence };
}

// Conclusions and cards may only use supports of the rows they rest on.
// nodes: Map key → { from: [keys of rows], supportKeys: [own supports] }.
export function allowedSupports(nodes) {
  const resolved = new Map();
  const visiting = new Set();
  const visit = (key) => {
    if (resolved.has(key)) return resolved.get(key);
    if (visiting.has(key)) throw new LinkError("cycle", { key });
    const node = nodes.get(key);
    if (!node) throw new LinkError("unknown_row", { key });
    visiting.add(key);
    const result = new Set(node.supportKeys ?? []);
    for (const parent of node.from ?? []) for (const support of visit(parent)) result.add(support);
    visiting.delete(key);
    resolved.set(key, result);
    return result;
  };
  for (const key of nodes.keys()) visit(key);
  return resolved;
}

export function checkDerivedParts(parts, allowed, where) {
  for (const part of parts) {
    if (!isFactual(part)) continue;
    for (const key of part.supportKeys) if (!allowed.has(key)) throw new LinkError("support_outside_rows", { where, key });
  }
}

// Re-check stored links: versions on the pair's sides, required conditions present.
export function checkLinks(links, context) {
  const all = pairVersions(context);
  for (const link of links) {
    const where = `${link.materialKey} ${link.locator}`;
    for (const versionId of link.claimVersionIds) if (!all.has(versionId)) throw new LinkError("foreign_version", { where, versionId });
    for (const eventId of link.eventIds ?? []) if (!context.allowed.events?.has(eventId)) throw new LinkError("foreign_event", { where, eventId });
    const present = new Set(link.claimVersionIds);
    for (const versionId of link.claimVersionIds) {
      for (const required of context.requires?.get(versionId) ?? []) {
        if (!present.has(required)) throw new LinkError("lost_condition", { where, versionId, required });
      }
    }
    if (link.calculationKey) {
      const calculation = context.calculations?.get(link.calculationKey);
      if (!calculation) throw new LinkError("unknown_calculation", { where });
      for (const input of calculation.inputs) {
        if (input.claimVersionId && !present.has(input.claimVersionId)) throw new LinkError("lost_condition", { where, versionId: input.claimVersionId });
      }
    }
  }
  return links;
}

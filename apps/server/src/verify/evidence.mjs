import { parseLocator, slice } from "../materials/fragments.mjs";
import { CalculationError, recalculate } from "./calculation.mjs";
import { fragmentProblems, inapplicable } from "./applicability.mjs";
import { namedSubject } from "../pair/conditions.mjs";

// Code verdict for every address of a draft, re-derived from the bases on the
// release date: foreign, disputed, stale, unsupported or supported. Notes are
// codes only; text of a foreign fragment is never passed on.

const RANK = { foreign: 4, disputed: 3, stale: 2, unsupported: 1, supported: 0 };
const day = (value) => (typeof value === "string" ? value.slice(0, 10) : null);

// Whether a version is in force on the day, by its interval rather than by
// today's status: a scheduled version whose date has come applies, an active
// one whose replacement has started does not. A superseded version without a
// recorded replacement day never applied; refuted and expired never count.
function notInForce(version, asOf) {
  if (version.status === "disputed") return ["disputed", "disputed_version"];
  if (version.status === "refuted" || version.status === "expired") return ["stale", `${version.status}_version`];
  const from = day(version.effectiveFrom ?? version.fact?.effectiveFrom);
  const to = day(version.effectiveTo ?? version.fact?.effectiveTo);
  const replaced = day(version.replacementFrom);
  if (version.status === "superseded" && !replaced) return ["stale", "superseded_version"];
  if (from && from > asOf) return ["stale", "not_yet_effective"];
  if (version.status === "scheduled" && !from) return ["stale", "not_yet_effective"];
  if (to && to < asOf) return ["stale", "expired_version"];
  if (replaced && replaced <= asOf) return ["stale", "superseded_version"];
  return null;
}

export const addressKey = (materialKey, locator) => `${materialKey}|${locator}`;

function worse(current, verdict, note) {
  return RANK[verdict] > RANK[current.verdict] ? { verdict, note } : current;
}

function ownsMaterial(draft, materialKey) {
  if (!draft.competitorKey) return materialKey === "brief";
  return materialKey === `doc:${draft.competitorKey}` || materialKey.startsWith(`${draft.competitorKey}.`);
}

// bases: {
//   asOf, sellerProductId, competitorProductId, names, plans, context,
//   briefVersionIds: Set (pair drafts only),
//   versions: Map versionId → { productId, status, effectiveFrom?, effectiveTo?, replacementFrom?, fact }
//     (status as stored; whether it applies on asOf is decided here),
//   events: Map eventId → { kind, participants, evidenceIds, usable },
//   evidence: Map addressKey → evidenceIds chosen for the link,
//   texts: Map addressKey(materialKey, base locator) → field text,
//   otherNames?: names of registry products outside the pair,
//   planNames?: Map plan ID → name, when facts carry plan IDs; `plans` are names,
// }
export function verifyEvidence(draft, bases) {
  const calculations = new Map(draft.calculations.map((calculation) => [calculation.key, calculation]));
  const factsOfProduct = (productId) => new Map([...bases.versions].filter(([, version]) => version.productId === productId).map(([id, version]) => [id, version.fact]));
  const pairProducts = new Set([bases.sellerProductId, bases.competitorProductId].filter(Boolean));

  return draft.theses.map((link) => {
    let result = { verdict: "supported" };
    const flag = (verdict, note) => { result = worse(result, verdict, note); };
    if (!ownsMaterial(draft, link.materialKey)) flag("foreign", "foreign_material");

    const facts = [];
    for (const versionId of link.claimVersionIds) {
      const version = bases.versions.get(versionId);
      if (!version) { flag("unsupported", "unknown_version"); continue; }
      if (!pairProducts.has(version.productId)) { flag("foreign", "foreign_product"); continue; }
      if (draft.competitorKey && version.productId === bases.sellerProductId && !bases.briefVersionIds?.has(versionId)) flag("foreign", "outside_brief");
      const ended = notInForce(version, bases.asOf);
      if (ended) flag(...ended);
      const reason = inapplicable(version.fact, bases.context);
      if (reason) flag("unsupported", `inapplicable_${reason}`);
      facts.push({ ...version.fact, subject: namedSubject(version.fact.subject, bases.planNames), versionId, productId: version.productId });
    }

    const events = [];
    for (const eventId of link.eventIds ?? []) {
      const event = bases.events.get(eventId);
      if (!event) { flag("unsupported", "unknown_event"); continue; }
      if (!event.usable) { flag("foreign", "event_outside_pair"); continue; }
      events.push(event);
    }

    const linkedCalculations = [];
    if (link.calculationKey) {
      const calculation = calculations.get(link.calculationKey);
      if (!calculation) flag("unsupported", "unknown_calculation");
      else {
        linkedCalculations.push(calculation);
        // Every input fact of the formula is a basis of this link, with its own evidence.
        if (calculation.inputs.some(({ claimVersionId }) => claimVersionId && !link.claimVersionIds.includes(claimVersionId))) flag("unsupported", "calculation_input_unlinked");
        const sideFacts = calculation.key.startsWith("b-") ? factsOfProduct(bases.competitorProductId)
          : calculation.key.startsWith("a-") ? factsOfProduct(bases.sellerProductId)
            : { a: factsOfProduct(bases.sellerProductId), b: factsOfProduct(bases.competitorProductId) };
        try {
          recalculate(calculation, { facts: sideFacts, usage: bases.usage });
        } catch (error) {
          if (!(error instanceof CalculationError)) throw error;
          flag("unsupported", `calculation_${error.code}`);
        }
      }
    }

    // The chosen evidence must belong to the linked bases, and every basis needs some.
    const chosen = bases.evidence.get(addressKey(link.materialKey, link.locator)) ?? [];
    const own = new Set([...facts.flatMap(({ evidence = [] }) => evidence.map(({ evidenceId }) => evidenceId)), ...events.flatMap(({ evidenceIds }) => evidenceIds)]);
    if (chosen.some((id) => !own.has(id))) flag("unsupported", "evidence_mismatch");
    for (const fact of facts) {
      if (!(fact.evidence ?? []).some(({ evidenceId }) => chosen.includes(evidenceId))) flag("unsupported", "version_without_evidence");
    }
    for (const event of events) {
      if (!event.evidenceIds.some((id) => chosen.includes(id))) flag("unsupported", "event_without_evidence");
    }

    // Words of the fragment against its bases: numbers, currency, plan, way of acting, story.
    if (result.verdict !== "foreign") {
      const base = link.locator.split("@")[0];
      const text = bases.texts.get(addressKey(link.materialKey, base));
      if (typeof text !== "string") flag("unsupported", "text_missing");
      else {
        let fragment;
        try {
          const { start, end } = parseLocator(link.locator, text);
          fragment = slice(text, start, end);
        } catch {
          flag("unsupported", "bad_range");
        }
        if (fragment !== undefined) {
          const problems = fragmentProblems(fragment, { facts, calculations: linkedCalculations, events }, bases);
          if (problems.includes("foreign_name")) flag("foreign", "foreign_name");
          else if (problems.length) flag("unsupported", problems[0]);
        }
      }
    }
    return { materialKey: link.materialKey, locator: link.locator, verdict: result.verdict, ...(result.note ? { note: result.note } : {}) };
  });
}

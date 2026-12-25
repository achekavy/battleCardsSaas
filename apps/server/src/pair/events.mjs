// Customer stories usable in one pair. The direction of a switch never flips,
// "chose" never becomes "switched", a logo proves nothing, and a third product
// stays out of the pair while the story keeps its "among other options" meaning.

import { factsOf } from "./conditions.mjs";

const WEAK_CONFIRMATION = new Set(["logo_only", "review"]);
const CASE_DETAILS = { "case.reason": "reason", "case.outcome": "outcome", "case.period": "period" };

function sideOf(productId, sellerId, competitorId) {
  if (productId === sellerId) return "seller";
  if (productId === competitorId) return "competitor";
  return null;
}

function mentions(text, name) {
  return typeof text === "string" && typeof name === "string" && name.trim() !== "" && text.toLowerCase().includes(name.toLowerCase());
}

// brief: { versionId, facts: [fact with section], events } — verified seller bases.
// competitor: ProfileSnapshot of B. Seller events and case facts come only from the
// brief, never from the profile of A. evidence: Map evidenceId → { quote } for local checks.
export function pairEvents({ sellerId, brief, competitor, evidence = new Map() }) {
  if (!brief?.versionId || !Array.isArray(brief.facts) || !Array.isArray(brief.events)) throw new TypeError("A verified brief is required for the seller side");
  const competitorId = competitor.productId;
  const sellerEvents = brief.events;
  const caseFacts = [...brief.facts, ...factsOf(competitor)].filter(({ predicate }) => CASE_DETAILS[predicate]);
  const inBrief = new Set(sellerEvents.map(({ eventId }) => eventId));
  const all = new Map();
  for (const event of [...sellerEvents, ...competitor.events]) if (!all.has(event.eventId)) all.set(event.eventId, event);

  const usable = [];
  const excluded = [];
  const seen = new Set();
  for (const event of all.values()) {
    const exclude = (reason) => excluded.push({ eventId: event.eventId, reason });
    const roles = event.participants
      .map((participant) => ({ ...participant, side: sideOf(participant.productId, sellerId, competitorId) }));
    const inPair = roles.filter(({ side }) => side);
    const outside = roles.filter(({ side }) => !side);

    if (WEAK_CONFIRMATION.has(event.confirmation)) { exclude("weak_confirmation"); continue; }
    if (inPair.length === 0) { exclude("not_about_pair"); continue; }
    if (inPair.some(({ side }) => side === "seller") && !inBrief.has(event.eventId)) { exclude("seller_event_not_in_brief"); continue; }

    // Duplicates of one story from several sites count once.
    const fingerprint = JSON.stringify([event.customer, event.kind, inPair.map(({ side, role }) => `${side}:${role}`).sort()]);
    if (seen.has(fingerprint)) { exclude("duplicate"); continue; }

    let outcome = "neutral";
    if (event.kind === "switched") {
      const from = inPair.find(({ role }) => role === "from");
      const to = inPair.find(({ role }) => role === "to");
      if (!from || !to || from.side === to.side) { exclude("switch_outside_pair"); continue; }
      outcome = to.side === "seller" ? "win" : "loss";
    } else if (event.kind === "chose" || event.kind === "evaluated") {
      // Narrowed to the pair, a choice of a third product loses its point.
      if (outside.some(({ role }) => role === "chosen")) { exclude("chosen_outside_pair"); continue; }
      const chosen = inPair.find(({ role }) => role === "chosen");
      const considered = inPair.filter(({ role }) => role === "considered");
      if (!chosen && considered.length < 2) { exclude("not_about_pair"); continue; }
      if (chosen && !considered.some(({ side }) => side !== chosen.side)) { exclude("not_about_pair"); continue; }
      if (chosen) outcome = chosen.side === "seller" ? "win" : "loss";
    }
    seen.add(fingerprint);

    // Quotes naming a product outside the pair are never passed to the build.
    const outsideNames = outside.map(({ name }) => name);
    const quotableEvidenceIds = event.evidenceIds.filter((id) => {
      const quote = evidence.get(id)?.quote;
      return typeof quote === "string" && !outsideNames.some((name) => mentions(quote, name));
    });

    // Reason, outcome and period need their own case facts on the same primary evidence.
    const details = { reason: [], outcome: [], period: [] };
    const eventEvidence = new Set(event.evidenceIds);
    for (const fact of caseFacts) {
      const detail = CASE_DETAILS[fact.predicate];
      if (!detail) continue;
      if ((fact.evidence ?? []).some(({ evidenceId }) => eventEvidence.has(evidenceId))) details[detail].push(fact.versionId);
    }

    usable.push({
      eventId: event.eventId,
      kind: event.kind,
      customer: event.customer,
      confirmation: event.confirmation,
      outcome,
      participants: inPair.map(({ side, productId, role }) => ({ side, productId, role })),
      otherOptions: outside.length > 0,
      evidenceIds: [...event.evidenceIds],
      quotableEvidenceIds,
      details,
    });
  }
  usable.sort((left, right) => (left.eventId < right.eventId ? -1 : left.eventId > right.eventId ? 1 : 0));
  return { events: usable, excluded };
}

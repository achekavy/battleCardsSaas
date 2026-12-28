import { isDeepStrictEqual } from "node:util";
import { validateComparisonRequest, validatePairContract } from "../contracts/pair.mjs";
import { assumedJobVersions, comparisonRows, factsOf, jobCandidates, rowKey } from "./conditions.mjs";
import { pairEvents } from "./events.mjs";
import { comparePairCost, parseVolume, planSideCost } from "./pricing.mjs";
import { assignSituationIds, situationKey, SituationError } from "./situations.mjs";
import { assembleCards } from "./cards.mjs";
import { assembleDocument, documentInput, mentionsAny, rowFits, writtenRows } from "./document.mjs";
import { validateModelResponse } from "./model-schemas.mjs";
import { lookupTerm } from "../catalog/catalog.mjs";
import { overlayFragments } from "../materials/versions.mjs";
import { UNPROVEN_REASON } from "./repair.mjs";

// One pair: the request, the exact verified brief version and the competitor
// snapshot → one MaterialDraft with document and cards from a single build
// call, or a demand to update the brief first. The model never sees the
// seller profile, only the facts of the brief.

export class PairError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "PairError";
    this.code = code;
    Object.assign(this, details);
  }
}

const PRICE_KIND = {
  "plan.free": "free", "plan.trial": "trial",
  "plan.price": "volume", "plan.limit": "volume", "plan.unit": "volume", "plan.overage": "volume", "plan.reset": "volume",
  "plan.renewal": "renewal", "plan.cancellation": "renewal", "plan.commitment": "commitment",
  "plan.fee": "extras", "plan.minimum": "minimum", "plan.discount": "discount",
};
const CASE_DETAILS = new Set(["case.reason", "case.outcome", "case.period"]);
const TOPIC_OF_SECTION = { 3: "feature", 4: "integrations", 5: "security", 6: "implementation", 7: "support" };

// Situations the facts could support. The model writes cards only for some of
// them and explains the rest; the code, not the model, chooses the IDs.
export function candidateSituations(rows, events) {
  const found = new Map([["summary:shortlist", { topic: "summary" }]]);
  const add = (situation) => {
    try {
      const { key } = situationKey(situation);
      if (!found.has(key)) found.set(key, situation);
    } catch (error) {
      if (!(error instanceof SituationError)) throw error;
    }
  };
  for (const row of rows) {
    const basis = row.seller[0] ?? row.competitor[0];
    if (row.section === 2 && PRICE_KIND[basis.predicate]) add({ topic: "price", priceKind: PRICE_KIND[basis.predicate] });
    const topic = TOPIC_OF_SECTION[row.section];
    if (topic === "integrations" && !(basis.subject.system && basis.subject.action)) continue;
    if (topic) add({ topic, subject: basis.subject, predicate: basis.predicate });
  }
  for (const event of events) add({ topic: "reputation", predicate: `customer.${event.kind}` });
  return [...found.values()];
}

function priceCalculations(request, brief, competitor) {
  const usage = parseVolume(request.context.volume);
  if (!usage) return { calculations: [], limitations: [{ code: "missing_volume" }] };
  const sellerFacts = brief.facts.filter(({ section }) => section === 2);
  const rivalFacts = factsOf(competitor).filter(({ section }) => section === 2);
  const side = (facts) => {
    const plans = new Set(facts.filter(({ predicate }) => predicate === "plan.price").map(({ subject }) => subject.plan).filter(Boolean));
    const wanted = (request.context.plans ?? []).filter((plan) => plans.has(plan));
    const candidates = (wanted.length ? wanted : [...plans])
      .map((plan) => planSideCost({ plan, facts, usage, billing: "annual" }));
    const applicable = candidates.filter(({ ok }) => ok);
    if (applicable.length === 1) return applicable[0];
    return candidates.length === 1 ? candidates[0] : { ok: false, limitation: { code: "plan_unknown" } };
  };
  return comparePairCost({ a: side(sellerFacts), b: side(rivalFacts) });
}

// Facts the pair needs from the seller that the profile has but the brief does not.
function missingFromBrief(missing, brief, sellerSnapshot) {
  if (!sellerSnapshot) return [];
  const inBrief = new Set(brief.facts.map(({ versionId }) => versionId));
  const wanted = new Set(missing.filter(({ side }) => side === "seller").map(({ section, rowKey }) => `${section}|${rowKey}`));
  return factsOf(sellerSnapshot)
    .filter((fact) => !inBrief.has(fact.versionId))
    .filter((fact) => wanted.has(`${fact.section}|${rowKey(fact)}`))
    .map(({ versionId }) => versionId);
}

// sellerSnapshot: the seller profile, only to notice facts the brief lacks. With
// briefFinal they are not asked for again, and never become a public question.
// reconsider: topics of a targeted rebuild where new situations may appear.
// otherNames: products outside the pair known to the server.
export function preparePair({
  request, brief, competitor, competitorName, sellerName, sellerSnapshot, briefFinal = false, history = [], evidence = new Map(),
  reconsider = [], previousLocators, planNames, otherNames = [], applicable,
}) {
  validateComparisonRequest(request);
  if (request.competitor.kind !== "product") throw new PairError("not_a_product_pair");
  if (competitor.productId !== request.competitor.productId) throw new PairError("foreign_snapshot");
  if (request.competitor.productId === request.sellerProductId) throw new PairError("same_product");
  if (!brief?.versionId) throw new PairError("brief_required");
  if (competitor.asOf !== request.asOf) throw new PairError("snapshot_date");

  const context = applicable ?? {
    ...request.context,
    region: request.context.market && lookupTerm("region", request.context.market),
    customerType: request.context.segment && lookupTerm("customerType", request.context.segment),
  };
  const compared = comparisonRows({ brief, competitor, context });
  const update = missingFromBrief(compared.missing, brief, sellerSnapshot);
  const jobs = jobCandidates({ brief, competitor, context });
  if (context.assumed && context.leadTask && !jobs.candidates.length && sellerSnapshot) {
    update.push(...assumedJobVersions(factsOf(sellerSnapshot), context.leadTask));
  }
  if (update.length > 0 && !briefFinal) return { needsBriefUpdate: update };
  const omitted = new Set(update);
  const known = new Set((sellerSnapshot ? factsOf(sellerSnapshot) : []).filter(({ versionId }) => omitted.has(versionId))
    .map((fact) => `${fact.section}|${rowKey(fact)}`));
  const missing = compared.missing.filter(({ side, section, rowKey: key }) => side !== "seller" || !known.has(`${section}|${key}`));

  const { events, excluded } = pairEvents({ sellerId: request.sellerProductId, brief, competitor, evidence });
  // Reason, outcome and period of a case travel only with a story usable in this pair:
  // a switch from a third product is not a story against this competitor.
  const caseVersions = new Set(events.flatMap(({ details }) => [...details.reason, ...details.outcome, ...details.period]));
  const limitations = [...compared.limitations];
  const keep = (basis) => {
    if (!CASE_DETAILS.has(basis.predicate) || caseVersions.has(basis.versionId)) return true;
    limitations.push({ side: basis.side, versionId: basis.versionId, reason: "story_outside_pair" });
    return false;
  };
  const rows = compared.rows
    .map((row) => ({ ...row, seller: row.seller.filter(keep), competitor: row.competitor.filter(keep) }))
    .filter((row) => row.seller.length + row.competitor.length > 0);
  const price = priceCalculations(request, brief, competitor);
  const topics = new Set(request.scope.topics);
  const assigned = assignSituationIds({
    competitorKey: request.competitor.key,
    situations: candidateSituations(rows, events).filter(({ topic }) => topics.has(topic)),
    history,
  });
  // A targeted rebuild only rewrites the named cards; other cards stay as they are.
  const targetedCards = new Set((request.targets ?? []).map(({ materialKey }) => materialKey).filter((key) => key.split(".").length === 3));
  const situations = request.targets ? assigned.filter(({ id, topic, feature }) => targetedCards.has(id)
    || reconsider.some((entry) => entry.topic === topic && (!entry.feature || entry.feature === feature))) : assigned;
  // Names of products outside the pair that appear in the stories; they must not reach the text.
  const outsideNames = [...new Set([...otherNames, ...[...brief.events, ...competitor.events]
    .flatMap(({ participants }) => participants)
    .filter(({ productId }) => productId !== request.sellerProductId && productId !== competitor.productId)
    .map(({ name }) => name)])];
  const plansOf = (facts) => new Set(facts.map(({ subject }) => subject?.plan).filter(Boolean)).size;
  return {
    reconsider, previousLocators, planNames, planCounts: { seller: plansOf(brief.facts), competitor: plansOf(factsOf(competitor)) },
    request, brief, competitor, rows, limitations, missing, events, excludedEvents: excluded,
    jobs, price, situations, outsideNames, names: { seller: sellerName, competitor: competitorName ?? competitor.name },
    evidenceQuotes: new Map([...evidence].map(([id, { quote }]) => [id, quote])),
  };
}

// One build answer, checked against the keys of its own call.
async function askForPair({ prepared, plan, call }) {
  const value = await call({ stage: "pair", input: plan.input, allowed: plan.allowed });
  // The adapter checks the answer too; checked again here against the keys of this call.
  validateModelResponse("pair", value, plan.allowed);

  // Third-product names never enter the text, whatever the model wrote.
  const answerText = JSON.stringify(value);
  for (const name of prepared.outsideNames) if (mentionsAny(answerText, [name])) throw new PairError("foreign_text", { name });
  if (prepared.request.scope.firstCardOnly && value.cards.length > 1) throw new PairError("too_many_cards");
  return value;
}

// Saved gaps that still stand, in the form of a build answer. Their questions are
// matched by content: local keys belong to one call.
function carriedGaps(current, plan, replaced) {
  const sameQuestion = (old) => [...plan.questions.values()].find((question) =>
    question.productId === old?.productId && question.predicate === old.predicate && isDeepStrictEqual(question.subject, old.subject));
  const oldQuestions = new Map(current.draft.questions.map((question) => [question.key, question]));
  return current.draft.topicGaps.flatMap((gap, index) => replaced(gap, index) ? [] : [{
    topic: gap.topic, feature: gap.feature ?? "", explanation: gap.reason, code: current.gapDetails?.[index]?.code ?? "unproven",
    conditionKeys: gap.questionKeys.map((key) => sameQuestion(oldQuestions.get(key))?.key).filter(Boolean),
  }]);
}

const allCalculations = (current, plan) => [...new Map([...current.draft.calculations, ...plan.calculations]
  .map((calculation) => [calculation.key, calculation])).values()];

// The whole pair in one build call. call: ({ stage, input, allowed }) → model value.
// sourcesOf: (links, evidence) → card sources, the same function the release uses.
export async function buildPair({ prepared, call, sourcesOf, draftId, workspaceId, current }) {
  if (prepared.needsBriefUpdate) throw new PairError("brief_update_required", { versionIds: prepared.needsBriefUpdate });
  const { request } = prepared;
  const plan = documentInput(prepared);
  const value = await askForPair({ prepared, plan, call });

  const written = writtenRows(value, plan, prepared);
  const cards = assembleCards(value, plan, prepared, sourcesOf, written);
  let document = assembleDocument(written, value, plan, prepared, cards.rowKeys);
  let gaps = value.gaps;
  if (request.targets && current?.draft.document) {
    // Old rows survive only while every basis is still in force on its own side;
    // a rewritten subject replaces all of its old cells.
    const { seller, competitor, events } = plan.context.allowed;
    const holds = ({ claimVersionIds, eventIds = [] }) => claimVersionIds.every((id) => seller.has(id) || competitor.has(id)) && eventIds.every((id) => events.has(id));
    const rewritten = new Set(document.rows.map(({ key }) => key));
    const replaced = current.rows.filter((row) => rewritten.has(row.key) || !row.links.every(holds)).map(({ locator }) => locator);
    const completeRows = overlayFragments(current.rows, document.rows, replaced);
    // Gaps of topics that were not reconsidered as a whole still stand.
    const reviewed = new Set(prepared.reconsider.filter(({ feature }) => !feature).map(({ topic }) => topic));
    gaps = [...carriedGaps(current, plan, (gap) => reviewed.has(gap.topic)
      || value.gaps.some(({ topic, feature }) => topic === gap.topic && feature === (gap.feature ?? ""))), ...value.gaps];
    plan.calculations = allCalculations(current, plan);
    document = assembleDocument(completeRows, { ...value, gaps }, { ...plan, write: null }, prepared);
  }
  // A targeted draft changes a part of the pair: the state of the whole comes from
  // overlaying it on the current release (task 17), never "not ready" from a part.
  const state = request.targets ? "partial" : cards.cards.length === 0 ? "not_ready" : document.complete && cards.complete ? "ready" : "partial";
  const reason = state === "not_ready"
    ? (value.gaps.find(({ code }) => code === "no_shared_job")?.explanation ?? value.gaps[0]?.explanation ?? "No proven comparison yet.")
    : undefined;

  return pairArtifact({ prepared, plan, draftId, workspaceId, document, cards, gaps, state, reason });
}

// One stored artifact of the pair: the draft with everything needed to check, repair and resume it.
function pairArtifact({ prepared, plan, draftId, workspaceId, document, cards, gaps, state, reason }) {
  const { request } = prepared;
  const draft = {
    draftId,
    workspaceId,
    competitorKey: request.competitor.key,
    ...(document.sections.length > 0 ? { document: { sections: document.sections } } : {}),
    cards: cards.cards,
    theses: [...document.links, ...cards.links],
    calculations: plan.calculations,
    topicGaps: gaps.map((gap) => ({
      topic: gap.topic,
      ...(gap.feature ? { feature: gap.feature } : {}),
      reason: gap.explanation,
      questionKeys: gap.conditionKeys.filter((key) => plan.questions.has(key)),
    })),
    questions: [...new Set(gaps.flatMap(({ conditionKeys }) => conditionKeys))].filter((key) => plan.questions.has(key)).map((key) => plan.questions.get(key)),
    basis: { sellerAsOf: prepared.brief.asOf ?? request.asOf, competitorAsOf: prepared.competitor.asOf, briefVersionId: prepared.brief.versionId },
    state,
    ...(reason ? { notReadyReason: reason } : {}),
  };
  try {
    validatePairContract("MaterialDraft", draft);
  } catch (error) {
    // A card that breaks the card rules (31 words, a repeated point) is a slip of
    // the answer, not a failure of the server: the one repair names the places.
    if (!error.issues?.length || !error.issues.every(({ path }) => path.startsWith("/cards/"))) throw error;
    throw new PairError("card_format", { where: [...new Set(error.issues.map(({ path, message }) => (message ? `${path} ${message}` : path)))].slice(0, 10).join(", ") });
  }
  return {
    draft, evidence: [...document.evidence, ...cards.evidence], rows: document.rows, situations: cards.situations,
    gapDetails: gaps.map(({ code }) => ({ code })),
  };
}

const BLOCKING_CODES = new Set(["missing_data", "conflict", "unproven"]);

// The one repair writes only the refused places. The model sees its own words there
// with the remark of the verifier, everything else stays letter for letter and keeps
// its verdict. places: failedPlaces() without the slips of the verifier.
export async function repairPair({ prepared, previous, places, call, sourcesOf, draftId, workspaceId }) {
  // Only the verifier slipped: the same text goes to it once more.
  if (!places.locators.size && !places.gaps.size && !places.cards.size) return { ...previous, draft: { ...previous.draft, draftId } };

  const { request } = prepared;
  const plan = documentInput(prepared);
  plan.write = { rows: places.rowKeys, locators: new Set() };
  const kept = previous.rows.filter(({ key }) => !places.rowKeys.has(key));
  const usable = new Set([...places.rowKeys, ...kept.map(({ key }) => key)]);
  const rewritten = new Set(previous.situations.filter(({ id }) => places.cards.has(id)).map(({ key }) => key));
  const refusedGaps = [...places.gaps].map((index) => previous.draft.topicGaps[index]);
  const situations = plan.input.situations.filter(({ key }) => rewritten.has(key));
  const keyOf = new Map(previous.situations.map(({ id, key }) => [id, key]));
  plan.input = {
    ...plan.input,
    rowsToWrite: [...places.rowKeys],
    // A card may rest on rows that were already proven; they are not written again.
    keptRows: kept.filter(({ offered }) => situations.some(({ topic }) => rowFits(topic, offered))).map(({ key, side, text, parts }) =>
      ({ key, side, text, supportKeys: [...new Set(parts.flatMap(({ supportKeys }) => supportKeys))] })),
    situations: situations.map((situation) => ({
      ...situation, cardRows: situation.cardRows.filter((key) => usable.has(key)),
      conclusionRows: Object.fromEntries(Object.entries(situation.conclusionRows).filter(([, key]) => places.rowKeys.has(key))),
    })),
    previousCards: previous.draft.cards.filter(({ id }) => places.cards.has(id)).map(({ id, title, leadSays, say, points, ask }) =>
      ({ materialKey: id, situationKey: keyOf.get(id), title, leadSays, say, points, ask })),
    gapsToWrite: refusedGaps.map(({ topic, feature }) => ({ topic, ...(feature ? { feature } : {}) })),
  };
  // A gap may name any feature of the pair, so the situations stay known; cards outside the repair are ignored.
  const answer = await askForPair({ prepared, plan, call });
  const value = { ...answer, cards: answer.cards.filter(({ situationKey }) => rewritten.has(situationKey)) };

  const written = writtenRows(value, plan, prepared);
  const cards = assembleCards(value, plan, prepared, sourcesOf, [...kept, ...written]);
  const writtenKeys = new Set(written.map(({ key }) => key));
  // A refused row the model did not write again stays with its old verdict and is cut out later.
  const rows = overlayFragments(previous.rows, written, previous.rows.filter(({ key }) => writtenKeys.has(key)).map(({ locator }) => locator));

  const replacedCards = new Map(cards.cards.map((card) => [card.id, card]));
  const dropped = previous.draft.cards.filter(({ id }) => places.cards.has(id) && !replacedCards.has(id));
  const same = (gap) => (entry) => entry.topic === gap.topic && (entry.feature ?? "") === (gap.feature ?? "");
  const asked = [...refusedGaps, ...dropped];
  const newGaps = value.gaps.filter((gap) => asked.some(same(gap)));
  const gaps = [
    ...carriedGaps(previous, plan, (gap, index) => places.gaps.has(index) && newGaps.some(same(gap))),
    ...newGaps,
    ...dropped.filter((card) => !newGaps.some(same(card))).map((card) => (
      { topic: card.topic, feature: card.feature ?? "", code: "unproven", explanation: UNPROVEN_REASON, conditionKeys: [] })),
  ];
  plan.calculations = allCalculations(previous, plan);
  const document = assembleDocument(rows, { ...value, gaps }, { ...plan, write: null }, prepared);

  const stays = ({ materialKey }) => previous.draft.cards.some(({ id }) => id === materialKey) && !places.cards.has(materialKey);
  const complete = [...previous.draft.cards.flatMap((card) => (places.cards.has(card.id) ? replacedCards.get(card.id) ?? [] : card))];
  const all = {
    cards: complete,
    links: [...previous.draft.theses.filter(stays), ...cards.links],
    evidence: [...previous.evidence.filter(stays), ...cards.evidence],
    situations: [...previous.situations.filter(({ id }) => !places.cards.has(id)), ...cards.situations],
  };
  const covered = new Set([...complete, ...gaps].map(({ topic }) => topic));
  const ready = document.complete && request.scope.topics.every((topic) => covered.has(topic)) && !gaps.some(({ code }) => BLOCKING_CODES.has(code));
  const state = request.targets ? "partial" : complete.length === 0 ? "not_ready" : ready ? "ready" : "partial";
  const reason = state === "not_ready" ? gaps[0]?.explanation ?? "No proven comparison yet." : undefined;
  return pairArtifact({ prepared, plan, draftId, workspaceId, document, cards: all, gaps, state, reason });
}

// The stored document without the refused rows. The explanations of its gaps come from the stripped draft.
export function documentWithout({ prepared, artifact, draft, droppedRows }) {
  const plan = { ...documentInput(prepared), calculations: draft.calculations, write: null };
  const gaps = draft.topicGaps.map(({ topic, feature, reason }) => ({ topic, feature: feature ?? "", explanation: reason }));
  const rows = artifact.rows.filter(({ locator }) => !droppedRows.includes(locator));
  return { rows, document: { sections: assembleDocument(rows, { gaps }, plan, prepared).sections } };
}

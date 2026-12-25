import { validateComparisonRequest, validatePairContract } from "../contracts/pair.mjs";
import { comparisonRows, factsOf, jobCandidates, rowKey } from "./conditions.mjs";
import { pairEvents } from "./events.mjs";
import { comparePairCost, parseVolume, planSideCost } from "./pricing.mjs";
import { assignSituationIds, situationKey, SituationError } from "./situations.mjs";
import { assembleCards } from "./cards.mjs";
import { assembleDocument, documentInput } from "./document.mjs";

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
  const planOf = (facts) => {
    const plans = new Set(facts.filter(({ predicate }) => predicate === "plan.price").map(({ subject }) => subject.plan));
    const wanted = (request.context.plans ?? []).filter((plan) => plans.has(plan));
    return wanted.length === 1 ? wanted[0] : null;
  };
  const sellerPlan = planOf(sellerFacts);
  const rivalPlan = planOf(rivalFacts);
  if (!sellerPlan || !rivalPlan) return { calculations: [], limitations: [{ code: "plan_unknown" }] };
  const side = (plan, facts) => planSideCost({ plan, facts, usage, billing: "annual" });
  return comparePairCost({ a: side(sellerPlan, sellerFacts), b: side(rivalPlan, rivalFacts) });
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

export function preparePair({ request, brief, competitor, competitorName, sellerName, sellerSnapshot, history = [], evidence = new Map() }) {
  validateComparisonRequest(request);
  if (request.competitor.kind !== "product") throw new PairError("not_a_product_pair");
  if (competitor.productId !== request.competitor.productId) throw new PairError("foreign_snapshot");
  if (request.competitor.productId === request.sellerProductId) throw new PairError("same_product");
  if (!brief?.versionId) throw new PairError("brief_required");
  if (competitor.asOf !== request.asOf) throw new PairError("snapshot_date");

  const context = request.context;
  const { rows, limitations, missing } = comparisonRows({ brief, competitor, context });
  const update = missingFromBrief(missing, brief, sellerSnapshot);
  if (update.length > 0) return { needsBriefUpdate: update };

  const { events, excluded } = pairEvents({ sellerId: request.sellerProductId, brief, competitor, evidence });
  const jobs = jobCandidates({ brief, competitor, context });
  const price = priceCalculations(request, brief, competitor);
  const topics = new Set(request.scope.topics);
  const assigned = assignSituationIds({
    competitorKey: request.competitor.key,
    situations: candidateSituations(rows, events).filter(({ topic }) => topics.has(topic)),
    history,
  });
  // A targeted rebuild only rewrites the named cards; other cards stay as they are.
  const targetedCards = new Set((request.targets ?? []).map(({ materialKey }) => materialKey).filter((key) => key.split(".").length === 3));
  const situations = request.targets ? assigned.filter(({ id }) => targetedCards.has(id)) : assigned;
  // Names of products outside the pair that appear in the stories; they must not reach the text.
  const outsideNames = [...new Set([...brief.events, ...competitor.events]
    .flatMap(({ participants }) => participants)
    .filter(({ productId }) => productId !== request.sellerProductId && productId !== competitor.productId)
    .map(({ name }) => name))];
  return {
    request, brief, competitor, rows, limitations, missing, events, excludedEvents: excluded,
    jobs, price, situations, outsideNames, names: { seller: sellerName, competitor: competitorName ?? competitor.name },
    evidenceQuotes: new Map([...evidence].map(([id, { quote }]) => [id, quote])),
  };
}

// Which document rows a targeted rebuild may rewrite: null means the whole document.
function documentTarget(request) {
  if (!request.targets) return null;
  const target = request.targets.find(({ materialKey }) => materialKey === `doc:${request.competitor.key}`);
  if (!target) return { locators: new Set() };
  return { locators: target.locators ? new Set(target.locators) : null };
}

// The whole pair in one build call. call: ({ stage, input, allowed }) → model value.
// sourcesOf: (links, evidence) → card sources, the same function the release uses.
export async function buildPair({ prepared, call, sourcesOf, draftId, workspaceId }) {
  if (prepared.needsBriefUpdate) throw new PairError("brief_update_required", { versionIds: prepared.needsBriefUpdate });
  const { request } = prepared;
  const plan = documentInput(prepared);
  const value = await call({ stage: "pair", input: plan.input, allowed: plan.allowed });

  // Third-product names never enter the text, whatever the model wrote.
  const written = JSON.stringify(value);
  for (const name of prepared.outsideNames) {
    if (name && written.toLowerCase().includes(name.toLowerCase())) throw new PairError("foreign_text", { name });
  }
  if (request.scope.firstCardOnly && value.cards.length > 1) throw new PairError("too_many_cards");

  const document = assembleDocument(value, plan, prepared, documentTarget(request));
  const cards = assembleCards(value, plan, prepared, sourcesOf);
  const state = cards.cards.length === 0 ? "not_ready" : document.complete && cards.complete ? "ready" : "partial";
  const reason = state === "not_ready"
    ? (value.gaps.find(({ code }) => code === "no_shared_job")?.explanation ?? value.gaps[0]?.explanation ?? "No proven comparison yet.")
    : undefined;

  const draft = {
    draftId,
    workspaceId,
    competitorKey: request.competitor.key,
    ...(document.sections.length > 0 ? { document: { sections: document.sections } } : {}),
    cards: cards.cards,
    theses: [...document.links, ...cards.links],
    calculations: plan.calculations,
    topicGaps: value.gaps.map((gap) => ({
      topic: gap.topic,
      ...(gap.feature ? { feature: gap.feature } : {}),
      reason: gap.explanation,
      questionKeys: gap.conditionKeys.filter((key) => plan.questions.has(key)),
    })),
    questions: [...new Set(value.gaps.flatMap(({ conditionKeys }) => conditionKeys))].filter((key) => plan.questions.has(key)).map((key) => plan.questions.get(key)),
    basis: { sellerAsOf: prepared.brief.asOf ?? request.asOf, competitorAsOf: prepared.competitor.asOf, briefVersionId: prepared.brief.versionId },
    state,
    ...(reason ? { notReadyReason: reason } : {}),
  };
  validatePairContract("MaterialDraft", draft);
  return { draft, evidence: [...document.evidence, ...cards.evidence], rows: document.rows, situations: cards.situations };
}

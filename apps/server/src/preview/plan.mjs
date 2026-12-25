// Which public research a preview needs now («Раскладка 120 секунд», «Бюджеты заданий», «Углубление и повторы»).
// Pure planning: inputs are snapshots of public knowledge, open questions and time; outputs are ResearchTask
// bodies without taskId (the queue assigns it). No workspace data enters a task.
import { budgetFor, checkLimits, remainderBudget } from "./budgets.mjs";

// Facts that make the first card answerable, in priority order: audience, job, concrete action,
// limits, applicable conditions, plan differences and a confirmed customer case.
export const quickPredicates = Object.freeze([
  "product.buyer", "product.job",
  "feature.action", "integration.action",
  "feature.limit", "plan.limit",
  "plan.eligibility", "feature.requirement",
  "plan.name", "plan.price",
  "customer.chose", "customer.switched",
]);
const quickRank = new Map(quickPredicates.map((predicate, index) => [predicate, index]));
// Section 9 (sources) is derived from the other sections and is never researched on its own.
const researchSections = [1, 2, 3, 4, 5, 6, 7, 8];

/**
 * Open questions of one product that the fast path may ask: a quick predicate that has never been
 * attempted. Questions already checked are left to background work and the nightly pass.
 */
export function quickQuestionIds(openQuestions, productId, { skipSections = [] } = {}) {
  return openQuestions
    .filter((question) => question.productId === productId && question.status === "open")
    .filter((question) => quickRank.has(question.predicate) && !skipSections.includes(question.section))
    .filter((question) => question.checked.length === 0 && !question.lastAttemptAt)
    .sort((a, b) => quickRank.get(a.predicate) - quickRank.get(b.predicate) || (a.questionId < b.questionId ? -1 : 1))
    .map((question) => question.questionId);
}

function timing(limits, kind, { startedAt, now }) {
  const stageDeadline = startedAt + limits.fastStageMs;
  const left = stageDeadline - now;
  // Fast work runs only while its whole first attempt fits; otherwise it continues in the background.
  if (left >= limits.work[kind].timeMs) {
    return { priority: "interactive", budget: budgetFor(limits, kind, { now, stageDeadline }) };
  }
  return { priority: "background", budget: budgetFor(limits, kind, { now }) };
}

function item(limits, work, kind, body, clock) {
  const { priority, budget } = timing(limits, kind, clock);
  return { work, kind, task: { ...body, budget, priority } };
}

/**
 * First wave for the current state. Call again whenever a result arrives: a seller or candidate
 * without a product gets `identify`; with a product, only its missing quick questions are asked.
 * `needAlternatives` comes from candidate search (task 11). Candidates are taken in rank order, at most four.
 */
export function planFirstWave({ seller, candidates = [], needAlternatives = false, openQuestions = [], startedAt, now, limits }) {
  checkLimits(limits);
  const clock = { startedAt, now };
  const planned = [];

  if (!seller.productId) {
    planned.push(item(limits, "seller", "sellerIdentify", { mode: "identify", target: { url: seller.url } }, clock));
  } else {
    if (needAlternatives) {
      planned.push(item(limits, "alternatives", "alternatives", { mode: "research", productId: seller.productId, sections: [1, 8] }, clock));
    }
    // Sections 1 and 8 are already covered by the parallel alternatives research.
    const questionIds = quickQuestionIds(openQuestions, seller.productId, { skipSections: needAlternatives ? [1, 8] : [] });
    if (questionIds.length > 0) {
      planned.push(item(limits, "seller", "sellerQuestions", { mode: "research", productId: seller.productId, questionIds }, clock));
    }
  }

  const seen = new Set(seller.productId ? [seller.productId] : []);
  for (const candidate of candidates.slice(0, 4)) {
    if (candidate.productId) {
      if (seen.has(candidate.productId)) continue;
      seen.add(candidate.productId);
      const questionIds = quickQuestionIds(openQuestions, candidate.productId);
      if (questionIds.length > 0) {
        planned.push(item(limits, `candidate:${candidate.productId}`, "candidateResearch", { mode: "research", productId: candidate.productId, questionIds }, clock));
      }
    } else if (candidate.url) {
      // A name alone is never turned into a guessed domain; only confirmed addresses are identified.
      planned.push(item(limits, `candidate:${candidate.url}`, "candidateIdentify", { mode: "identify", target: { url: candidate.url } }, clock));
    }
  }
  return planned;
}

/** One concrete gap of one product: a quick question while time allows, otherwise background. */
export function planGapQuestion({ productId, questionId, startedAt, now, limits }) {
  checkLimits(limits);
  return item(limits, `gap:${questionId}`, "gapQuestion", { mode: "question", productId, questionIds: [questionId] }, { startedAt, now });
}

/**
 * After an attempt ends.
 * - `done`: nothing.
 * - `unknown` (request sent, result or cost unknown): reconcile first, never repeat blindly.
 * - `incomplete`: continue the same scope in the background with what is left of the original ceiling
 *   (`used` is cumulative over all attempts of this scope); nothing when the ceiling is spent.
 */
export function planContinuation({ kind, task, used, outcome, now, limits }) {
  if (outcome === "done") return { action: "none" };
  if (outcome === "unknown") return { action: "reconcile" };
  if (outcome !== "incomplete") throw new TypeError(`Unknown outcome: ${outcome}`);
  const budget = remainderBudget(limits, kind, used, { now });
  if (!budget) return { action: "none" };
  const { budget: _spent, priority: _priority, ...scope } = task;
  return { action: "continue", task: { ...scope, budget, priority: "background" } };
}

/**
 * Background research for every established product, including the reserve: only sections that
 * still have unchecked questions. Order of `snapshots` is kept, so the caller puts products of the
 * current output first. Products with nothing unchecked get no task.
 */
export function planBackground({ snapshots, now, limits }) {
  checkLimits(limits);
  return snapshots.flatMap((snapshot) => {
    const sections = snapshot.sections
      .filter((section) => researchSections.includes(section.n) && section.status.unchecked > 0)
      .map((section) => section.n);
    if (sections.length === 0) return [];
    return [{
      work: `background:${snapshot.productId}`,
      kind: "background",
      task: { mode: "research", productId: snapshot.productId, sections, budget: budgetFor(limits, "background", { now }), priority: "background" },
    }];
  });
}

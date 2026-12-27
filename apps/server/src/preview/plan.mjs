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

// First-wave work is interactive while the fast stage lasts; its deadline is cut at the end of the
// stage and the safe remainder continues in the background (planContinuation). A single extra gap
// question is asked only when its whole attempt fits, otherwise it goes straight to the background.
function timing(limits, kind, { startedAt, now }, { wholeAttempt = false } = {}) {
  const stageDeadline = startedAt + limits.fastStageMs;
  const left = stageDeadline - now;
  if (wholeAttempt ? left >= limits.work[kind].timeMs : left > 0) {
    return { priority: "interactive", budget: budgetFor(limits, kind, { now, stageDeadline }) };
  }
  return { priority: "background", budget: budgetFor(limits, kind, { now }) };
}

// `work` names one scope: the caller sums usage of all attempts of a scope for planContinuation.
function item(limits, work, kind, body, clock, options) {
  const { priority, budget } = timing(limits, kind, clock, options);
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
    planned.push(item(limits, `sellerIdentify:${seller.url}`, "sellerIdentify", { mode: "identify", target: { url: seller.url } }, clock));
  } else {
    if (needAlternatives) {
      planned.push(item(limits, `alternatives:${seller.productId}`, "alternatives", { mode: "research", productId: seller.productId, sections: [1, 8] }, clock));
    }
    // Sections 1 and 8 are already covered by the parallel alternatives research.
    const questionIds = quickQuestionIds(openQuestions, seller.productId, { skipSections: needAlternatives ? [1, 8] : [] });
    if (questionIds.length > 0) {
      planned.push(item(limits, `sellerQuestions:${seller.productId}`, "sellerQuestions", { mode: "research", productId: seller.productId, questionIds }, clock));
    }
  }

  // The seller and repeated products do not take one of the four candidate places.
  const seen = new Set(seller.productId ? [seller.productId] : []);
  const distinct = candidates.filter((candidate) => {
    if (!candidate.productId) return true;
    if (seen.has(candidate.productId)) return false;
    seen.add(candidate.productId);
    return true;
  });
  for (const candidate of distinct.slice(0, 4)) {
    if (candidate.productId) {
      const questionIds = quickQuestionIds(openQuestions, candidate.productId);
      if (questionIds.length > 0) {
        planned.push(item(limits, `candidateResearch:${candidate.productId}`, "candidateResearch", { mode: "research", productId: candidate.productId, questionIds }, clock));
      }
    } else if (candidate.url) {
      // A name alone is never turned into a guessed domain; only confirmed addresses are identified.
      planned.push(item(limits, `candidateIdentify:${candidate.url}`, "candidateIdentify", { mode: "identify", target: { url: candidate.url } }, clock));
    }
  }
  return planned;
}

/** One concrete gap of one product: a quick question while time allows, otherwise background. */
export function planGapQuestion({ productId, questionId, startedAt, now, limits }) {
  checkLimits(limits);
  return item(limits, `gapQuestion:${questionId}`, "gapQuestion", { mode: "question", productId, questionIds: [questionId] }, { startedAt, now }, { wholeAttempt: true });
}

/**
 * After an attempt ends.
 * - `done`: nothing.
 * - `unknown` (request sent, result or cost unknown): reconcile first, never repeat blindly.
 * - `incomplete`: continue the same scope in the background with what is left of the original ceiling
 *   (`used` is cumulative over all attempts of this scope); nothing when the ceiling is spent.
 *   A task with `questionIds` keeps only questions still open in `openQuestions`; nothing when none is left.
 */
export function planContinuation({ kind, task, used, outcome, openQuestions, now, limits }) {
  if (outcome === "done") return { action: "none" };
  if (outcome === "unknown") return { action: "reconcile" };
  if (outcome !== "incomplete") throw new TypeError(`Unknown outcome: ${outcome}`);
  const scopedLimits = task.budget ? { ...limits, work: { ...limits.work, [kind]: { ...limits.work[kind], ...task.budget } } } : limits;
  const budget = remainderBudget(scopedLimits, kind, used, { now });
  if (!budget) return { action: "none" };
  const { budget: _spent, priority: _priority, ...scope } = task;
  if (scope.questionIds) {
    if (!Array.isArray(openQuestions)) throw new TypeError("Open questions are required to continue questions");
    const open = new Set(openQuestions
      .filter((question) => question.productId === scope.productId && question.status === "open")
      .map((question) => question.questionId));
    scope.questionIds = scope.questionIds.filter((questionId) => open.has(questionId));
    if (scope.questionIds.length === 0 && !scope.sections) return { action: "none" };
  }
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

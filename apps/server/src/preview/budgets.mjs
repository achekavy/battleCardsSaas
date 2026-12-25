// Tool and time ceilings for public work started by a preview («Бюджеты заданий»).
// The values come from configuration; this module only applies them.

export const workKinds = Object.freeze([
  "sellerIdentify", "alternatives", "sellerQuestions", "candidateIdentify", "candidateResearch", "gapQuestion", "background",
]);

function count(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid ${name}`);
  return value;
}

export function checkLimits(limits) {
  if (!limits || typeof limits !== "object") throw new TypeError("Preview limits are required");
  if (count(limits.fastStageMs, "fast stage") === 0) throw new TypeError("Invalid fast stage");
  for (const kind of workKinds) {
    const work = limits.work?.[kind];
    if (!work) throw new TypeError(`Missing limits for ${kind}`);
    count(work.maxSearches, `${kind} searches`);
    count(work.maxFetches, `${kind} fetches`);
    if (count(work.timeMs, `${kind} time`) === 0) throw new TypeError(`Invalid ${kind} time`);
  }
  return limits;
}

function iso(ms) {
  return new Date(ms).toISOString();
}

/** Budget of one new task. An interactive deadline never passes the end of the fast stage. */
export function budgetFor(limits, kind, { now, stageDeadline = null }) {
  const work = checkLimits(limits).work[kind];
  if (!work) throw new TypeError(`Unknown work kind: ${kind}`);
  const own = now + work.timeMs;
  const deadline = stageDeadline === null ? own : Math.min(own, stageDeadline);
  return { maxSearches: work.maxSearches, maxFetches: work.maxFetches, deadline: iso(deadline) };
}

/**
 * Budget for continuing the same scope after an incomplete attempt: the original ceiling minus
 * everything already used by this scope, with a new background deadline. Null when nothing is left.
 */
export function remainderBudget(limits, kind, used, { now }) {
  const work = checkLimits(limits).work[kind];
  if (!work) throw new TypeError(`Unknown work kind: ${kind}`);
  const maxSearches = Math.max(0, work.maxSearches - count(used?.searches, "used searches"));
  const maxFetches = Math.max(0, work.maxFetches - count(used?.fetches, "used fetches"));
  if (maxSearches === 0 && maxFetches === 0) return null;
  return { maxSearches, maxFetches, deadline: iso(now + limits.work.background.timeMs) };
}

/** Upper bound of the first wave: seller, alternatives, seller questions and `candidates` new pairs. */
export function firstWaveCeiling(limits, candidates = 3) {
  const { work } = checkLimits(limits);
  const sum = (field) => work.sellerIdentify[field] + work.alternatives[field] + work.sellerQuestions[field]
    + candidates * (work.candidateIdentify[field] + work.candidateResearch[field]);
  return { searches: sum("maxSearches"), fetches: sum("maxFetches") };
}

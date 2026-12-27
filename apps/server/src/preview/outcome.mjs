// Attempt outcomes and work counters of one preview («Измерение», «Углубление и повторы»).
import { productsWithCards, TARGET_MS } from "./timings.mjs";

const STOP_REASONS = new Set(["done", "incomplete", "budget_spent", "deadline", "no_candidates", "unidentified", "failed", "waiting_choice", "deferred"]);

/** Adds one finished attempt; repeating the same attempt number changes nothing. */
export function recordAttempt(outcome, { attempt, startedAt, finishedAt, reason }) {
  if (!Number.isSafeInteger(attempt) || attempt < 1) throw new TypeError("Invalid attempt number");
  if (!STOP_REASONS.has(reason)) throw new TypeError(`Unknown stop reason: ${reason}`);
  if (Date.parse(finishedAt) < Date.parse(startedAt)) throw new TypeError("An attempt cannot finish before it starts");
  const attempts = outcome?.attempts ?? [];
  if (attempts.some((item) => item.attempt === attempt)) return outcome;
  return { ...outcome, attempts: [...attempts, { attempt, startedAt, finishedAt, reason }].sort((a, b) => a.attempt - b.attempt) };
}

/**
 * Whether the planned scope is fully checked: every product (seller, found products, confirmed reserve)
 * has no unchecked section, every gap had a real attempt with a reason, section 9 is checked, and every
 * selected pair has all topics processed and released or skipped with a reason.
 */
export function checklistComplete({ products, pairs }) {
  if (products.length === 0) return false;
  const productsDone = products.every((product) => product.unchecked === 0 && product.gapsWithoutAttempt === 0 && product.section9Checked);
  const pairsDone = pairs.every((pair) => pair.topicsPending === 0 && (pair.released || pair.skippedWithReason));
  return productsDone && pairsDone;
}

/** Sets completedAt once, and only for a complete checklist; an expired timer never completes a run. */
export function markComplete(outcome, { at, checklist }) {
  if (outcome?.completedAt) return outcome;
  if (!checklistComplete(checklist)) return outcome;
  return { ...outcome, completedAt: at };
}

/**
 * Separate verdicts that may coincide: late (three products not reached within 120 s, comparable runs only),
 * fewer than three products when the last attempt ended, and no card at all. A run with a choice or a
 * deferral is not compared with the target: `late` is null, not false.
 */
export function attemptVerdict(timings, latestRelease) {
  const products = latestRelease ? productsWithCards(latestRelease) : [];
  return {
    late: !timings.comparable ? null : (!timings.threeCompetitors || timings.threeCompetitors.ms > TARGET_MS),
    fewerThanThree: products.length < 3,
    noCard: products.length === 0,
    at120: timings.at120.products.length,
  };
}

/**
 * Work counters for the server only. Events: { type: "launch", jobId } | { type: "attempt", jobId, claim }
 * | { type: "usage", callId, record } | { type: "continuation", jobId } | { type: "refusal", key }
 * | { type: "new_product", productId }. A public launch shared by two previews counts once per job ID.
 */
export function countWork(events) {
  const unique = (type, key) => new Set(events.filter((event) => event.type === type).map(key)).size;
  const usage = new Map(events.filter((event) => event.type === "usage").map((event) => [event.callId, event.record]));
  const records = [...usage.values()];
  return {
    launches: unique("launch", (event) => event.jobId),
    attempts: unique("attempt", (event) => `${event.jobId}#${event.claim}`),
    searches: records.reduce((sum, record) => sum + record.searches, 0),
    fetches: records.reduce((sum, record) => sum + record.fetches, 0),
    build: records.filter((record) => record.purpose === "build").length,
    verify: records.filter((record) => record.purpose === "verify").length,
    continuations: unique("continuation", (event) => event.jobId),
    refusals: unique("refusal", (event) => event.key),
    newProducts: unique("new_product", (event) => event.productId),
  };
}

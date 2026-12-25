import assert from "node:assert/strict";
import test from "node:test";
import { attemptVerdict, checklistComplete, countWork, markComplete, recordAttempt } from "../src/preview/outcome.mjs";
import { computeTimings, statusTimings } from "../src/preview/timings.mjs";

const receivedAt = "2026-12-24T10:00:00.000Z";
const after = (ms) => new Date(Date.parse(receivedAt) + ms).toISOString();
const competitor = (productId, cards = 1) => ({
  key: productId, name: productId, productId, state: cards ? "ready" : "not_ready",
  cards: Array.from({ length: cards }, (_, index) => ({ id: `${productId}.summary.c${index}`, versionId: `v-${productId}-${index}` })),
});
const release = (n, ms, competitors) => ({ workspaceId: "V", n, createdAt: after(ms), reason: "initial", changeIds: [], competitors });

test("first card and three products come from releases; exactly 120 s still meets the target", () => {
  const releases = [
    release(1, 41_000, [competitor("b")]),
    release(2, 90_000, [competitor("b"), competitor("c")]),
    release(3, 120_000, [competitor("b"), competitor("c"), competitor("d")]),
  ];
  const timings = computeTimings({ receivedAt, releases });
  assert.deepEqual(statusTimings(timings), { firstCardMs: 41_000, threeCompetitorsMs: 120_000 });
  assert.deepEqual(timings.at120, { release: 3, products: ["b", "c", "d"] });
  assert.equal(attemptVerdict(timings, releases[2]).late, false);

  const oneLater = computeTimings({ receivedAt, releases: [...releases.slice(0, 2), release(3, 120_001, releases[2].competitors)] });
  assert.equal(attemptVerdict(oneLater, releases[2]).late, true);
  assert.deepEqual(oneLater.at120, { release: 2, products: ["b", "c"] });
});

test("a late third product keeps the delay while the attempt ends complete", () => {
  const releases = [release(1, 50_000, [competitor("b"), competitor("c")]), release(2, 135_000, [competitor("b"), competitor("c"), competitor("d")])];
  const timings = computeTimings({ receivedAt, releases });
  assert.equal(timings.threeCompetitors.ms, 135_000);
  assert.deepEqual(attemptVerdict(timings, releases[1]), { late: true, fewerThanThree: false, noCard: false, at120: 2 });
  assert.deepEqual(attemptVerdict(timings, releases[0]), { late: true, fewerThanThree: true, noCard: false, at120: 2 });
  assert.deepEqual(attemptVerdict(computeTimings({ receivedAt, releases: [] }), null), { late: true, fewerThanThree: true, noCard: true, at120: 0 });
});

test("withdrawn cards are not added up across releases; three cards of one product or a hypothesis do not count", () => {
  const releases = [
    release(1, 30_000, [competitor("b", 3), { key: "build", name: "Build it", state: "ready", cards: [{ id: "build.summary.c0", versionId: "v-build" }] }]),
    release(2, 60_000, [competitor("b"), competitor("c")]),
    // An objection card next to two products is still two products.
    release(3, 70_000, [competitor("b"), competitor("c"), { key: "status-quo", name: "Spreadsheets", state: "ready", cards: [{ id: "sq.summary.c0", versionId: "v-sq" }] }]),
    // C was withdrawn when D arrived: never three at once.
    release(4, 80_000, [competitor("b"), competitor("c", 0), competitor("d")]),
    release(5, 150_000, [competitor("b"), competitor("c"), competitor("d")]),
  ];
  const timings = computeTimings({ receivedAt, releases });
  assert.equal(timings.firstCard.ms, 30_000);
  assert.equal(timings.threeCompetitors.release, 5);
  assert.deepEqual(timings.at120.products, ["b", "d"]);
});

test("a lost notification or a repeated run computes the same moments from the stored releases", () => {
  const releases = [release(1, 40_000, [competitor("b")]), release(2, 70_000, [competitor("b"), competitor("c")]), release(3, 100_000, [competitor("b"), competitor("c"), competitor("d")])];
  const expected = computeTimings({ receivedAt, releases });
  assert.deepEqual(computeTimings({ receivedAt, releases: [releases[2], releases[0], releases[1]] }), expected);
  // Before the missed release 2 was seen the third product already counts from release 3.
  assert.equal(computeTimings({ receivedAt, releases: [releases[0], releases[2]] }).threeCompetitors.ms, 100_000);
  assert.deepEqual(computeTimings({ receivedAt, releases: [] }), {
    receivedAt, firstCard: null, threeCompetitors: null, complete: null, at120: { release: null, products: [] },
    waits: { choiceMs: 0, deferredMs: 0, open: false, beforeChoiceMs: null, afterChoice: null }, comparable: true,
  });
  assert.deepEqual(statusTimings(computeTimings({ receivedAt, releases: [] })), {});
});

test("choice and deferral waits are kept apart and exclude the run from the target", () => {
  const releases = [release(1, 200_000, [competitor("b"), competitor("c"), competitor("d")])];
  const choice = computeTimings({ receivedAt, releases, waits: [{ kind: "choice", from: after(10_000), to: after(150_000) }] });
  assert.equal(choice.waits.choiceMs, 140_000);
  // Durations stay measured from the start; the human wait is not subtracted.
  assert.equal(choice.threeCompetitors.ms, 200_000);
  assert.equal(choice.comparable, false);
  // Not compared with the target at all, so neither on time nor late.
  assert.equal(attemptVerdict(choice, releases[0]).late, null);
  assert.equal(choice.waits.beforeChoiceMs, 10_000);
  assert.deepEqual(choice.waits.afterChoice, { threeCompetitorsMs: 50_000, firstCardMs: 50_000 });
  const unanswered = computeTimings({ receivedAt, releases: [], waits: [{ kind: "choice", from: after(10_000) }] });
  assert.equal(unanswered.waits.afterChoice, null);
  assert.equal(unanswered.waits.open, true);
  // A second choice request: intervals count from the first request and after the last answer.
  const twice = [{ kind: "choice", from: after(30_000), to: after(60_000) }, { kind: "choice", from: after(5_000), to: after(20_000) }];
  const second = computeTimings({ receivedAt, releases, waits: twice });
  assert.deepEqual([second.waits.choiceMs, second.waits.beforeChoiceMs, second.waits.afterChoice], [45_000, 5_000, { firstCardMs: 140_000, threeCompetitorsMs: 140_000 }]);
  assert.equal(computeTimings({ receivedAt, releases, waits: [{ kind: "choice", from: after(30_000) }, twice[1]] }).waits.afterChoice, null);

  const deferred = computeTimings({ receivedAt, releases, waits: [{ kind: "deferred", from: after(1_000) }] });
  assert.deepEqual(deferred.waits, { choiceMs: 0, deferredMs: 0, open: true, beforeChoiceMs: null, afterChoice: null });
  assert.equal(deferred.comparable, false);
  assert.equal(attemptVerdict(deferred, releases[0]).late, null);
  const night = computeTimings({ receivedAt, releases, waits: [{ kind: "deferred", from: after(1_000), to: after(151_000) }] });
  assert.equal(night.waits.deferredMs, 150_000);
  assert.equal(night.threeCompetitors.ms, 200_000);
});

test("completeMs appears only once a full checklist is processed; a timer never sets it", () => {
  const pending = {
    products: [{ productId: "a", unchecked: 0, gapsWithoutAttempt: 0, section9Checked: true }, { productId: "b", unchecked: 2, gapsWithoutAttempt: 0, section9Checked: true }],
    pairs: [{ key: "b", topicsPending: 0, released: true }],
  };
  let outcome = {};
  outcome = markComplete(outcome, { at: after(600_000), checklist: pending });
  assert.equal(outcome.completedAt, undefined);
  assert.equal(checklistComplete({ products: [], pairs: [] }), false);
  assert.equal(checklistComplete({ ...pending, products: [{ ...pending.products[0], section9Checked: false }] }), false);
  assert.equal(checklistComplete({ products: [pending.products[0]], pairs: [{ key: "b", topicsPending: 1, released: true }] }), false);
  assert.equal(checklistComplete({ products: [{ ...pending.products[0], gapsWithoutAttempt: 1 }], pairs: [] }), false);
  assert.equal(checklistComplete({ products: [pending.products[0]], pairs: [{ key: "b", topicsPending: 0, released: false, skippedWithReason: false }] }), false);

  const done = { products: pending.products.map((product) => ({ ...product, unchecked: 0 })), pairs: [{ key: "b", topicsPending: 0, released: false, skippedWithReason: true }] };
  outcome = markComplete(outcome, { at: after(900_000), checklist: done });
  outcome = markComplete(outcome, { at: after(990_000), checklist: done });
  assert.equal(outcome.completedAt, after(900_000));
  assert.deepEqual(statusTimings(computeTimings({ receivedAt, releases: [], completedAt: outcome.completedAt })), { completeMs: 900_000 });
});

test("attempts are recorded once with their stop reason", () => {
  let outcome = recordAttempt({}, { attempt: 1, startedAt: after(0), finishedAt: after(120_000), reason: "deadline" });
  outcome = recordAttempt(outcome, { attempt: 1, startedAt: after(0), finishedAt: after(130_000), reason: "done" });
  outcome = recordAttempt(outcome, { attempt: 2, startedAt: after(130_000), finishedAt: after(400_000), reason: "budget_spent" });
  assert.deepEqual(outcome.attempts.map((item) => [item.attempt, item.reason]), [[1, "deadline"], [2, "budget_spent"]]);
  assert.throws(() => recordAttempt({}, { attempt: 3, startedAt: after(10), finishedAt: after(5), reason: "done" }), /cannot finish/);
  assert.throws(() => recordAttempt({}, { attempt: 3, startedAt: after(0), finishedAt: after(5), reason: "timeout" }), /stop reason/);
});

test("a public launch shared by two previews counts once; usage counts once per call", () => {
  const usage = (callId, purpose, searches = 0, fetches = 0) => ({ type: "usage", callId, record: { purpose, searches, fetches } });
  const counters = countWork([
    { type: "launch", jobId: "identify-a" }, { type: "launch", jobId: "identify-a" },
    { type: "attempt", jobId: "identify-a", claim: 1 }, { type: "attempt", jobId: "identify-a", claim: 2 }, { type: "attempt", jobId: "identify-a", claim: 1 },
    usage("c1", "identify", 1, 3), usage("c1", "identify", 1, 3), usage("c2", "research", 5, 6),
    usage("c3", "build"), usage("c4", "verify"), usage("c5", "build"),
    { type: "continuation", jobId: "research-b-2" },
    { type: "refusal", key: "pair:c" }, { type: "refusal", key: "pair:c" },
    { type: "new_product", productId: "p-b" }, { type: "new_product", productId: "p-b" }, { type: "new_product", productId: "p-c" },
  ]);
  assert.deepEqual(counters, { launches: 1, attempts: 2, searches: 6, fetches: 9, build: 2, verify: 1, continuations: 1, refusals: 1, newProducts: 2 });
});

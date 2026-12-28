import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateResearchTask } from "../src/contracts/validate.mjs";
import { budgetFor, checkLimits, firstWaveCeiling, remainderBudget } from "../src/preview/budgets.mjs";
import { planBackground, planContinuation, planFirstWave, planGapQuestion, quickQuestionIds } from "../src/preview/plan.mjs";

const limits = JSON.parse(readFileSync(new URL("./fixtures/preview/limits.json", import.meta.url), "utf8"));
const startedAt = Date.parse("2026-12-24T10:00:00Z");
const at = (seconds) => startedAt + seconds * 1000;

function question(questionId, productId, section, predicate, extra = {}) {
  return { questionId, productId, section, predicate, status: "open", checked: [], lastAttemptAt: null, ...extra };
}

// Unanswered quick questions for a new product, as created by registration.
function freshQuestions(productId) {
  return [
    question(`${productId}-buyer`, productId, 1, "product.buyer"),
    question(`${productId}-job`, productId, 1, "product.job"),
    question(`${productId}-action`, productId, 3, "feature.action"),
    question(`${productId}-price`, productId, 2, "plan.price"),
    question(`${productId}-switch`, productId, 8, "customer.switched"),
    question(`${productId}-sla`, productId, 7, "support.sla"),
  ];
}

function totals(items) {
  return items.reduce((sum, { task }) => ({
    searches: sum.searches + task.budget.maxSearches,
    fetches: sum.fetches + task.budget.maxFetches,
  }), { searches: 0, fetches: 0 });
}

function assertTasksValid(items) {
  for (const [index, { task }] of items.entries()) {
    assert.equal(validateResearchTask({ taskId: `t${index}`, ...task }).taskId, `t${index}`);
    assert.ok(!JSON.stringify(task).includes("workspace"));
  }
}

test("the bench limits give the 13/27 ceiling of the design for three new pairs", () => {
  assert.deepEqual(firstWaveCeiling(limits), { searches: 13, fetches: 27 });
  assert.deepEqual(firstWaveCeiling(limits, 4), { searches: 15, fetches: 32 });
  assert.throws(() => checkLimits({ ...limits, work: { ...limits.work, background: undefined } }), /background/);
  assert.throws(() => checkLimits({ ...limits, fastStageMs: 0 }), /fast stage/);
  assert.throws(() => budgetFor(limits, "discover", { now: at(0) }), /Unknown work kind/);
});

test("planning stage by stage for a new seller and three new candidates stays within 13/27", () => {
  const all = [];
  // 1. Only the address is known.
  const first = planFirstWave({ seller: { url: "https://a.example/" }, startedAt, now: at(3), limits });
  assert.deepEqual(first.map(({ kind, task }) => [kind, task.mode, task.priority]), [["sellerIdentify", "identify", "interactive"]]);
  assert.equal(first[0].task.budget.deadline, new Date(at(18)).toISOString());
  all.push(...first);

  // 2. Seller identified; alternatives are needed and candidate addresses are confirmed.
  const candidates = ["b", "c", "d"].map((name) => ({ url: `https://${name}.example/` }));
  const second = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates,
    needAlternatives: true,
    openQuestions: freshQuestions("A"),
    startedAt,
    now: at(18),
    limits,
  });
  assert.deepEqual(second.map(({ kind }) => kind), ["alternatives", "sellerQuestions", "candidateIdentify", "candidateIdentify", "candidateIdentify"]);
  const sellerQuestions = second.find(({ kind }) => kind === "sellerQuestions").task;
  // Sections 1 and 8 are left to the parallel alternatives research.
  assert.deepEqual(sellerQuestions.questionIds, ["A-action", "A-price"]);
  all.push(...second);

  // 3. Candidates identified; each gets one narrow research of its missing quick questions.
  const third = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates: ["B", "C", "D"].map((productId) => ({ productId })),
    openQuestions: ["B", "C", "D"].flatMap(freshQuestions),
    startedAt,
    now: at(42),
    limits,
  });
  assert.deepEqual(third.map(({ kind, task }) => [kind, task.productId]), [["candidateResearch", "B"], ["candidateResearch", "C"], ["candidateResearch", "D"]]);
  assert.deepEqual(third[0].task.questionIds, ["B-buyer", "B-job", "B-action", "B-price", "B-switch"]);
  all.push(...third);

  assert.deepEqual(totals(all), { searches: 13, fetches: 27 });
  assert.ok(all.every(({ task }) => task.priority === "interactive"));
  assertTasksValid(all);
});

test("a profile with every quick fact needs no collection", () => {
  const answered = [
    question("A-sla", "A", 7, "support.sla"),
    question("A-price", "A", 2, "plan.price", { checked: ["https://a.example/pricing"], lastAttemptAt: "2026-12-20T00:00:00Z" }),
    question("B-price", "B", 2, "plan.price", { status: "answered" }),
  ];
  const planned = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates: [{ productId: "B" }, { productId: "C" }, { productId: "A" }, { productId: "B" }],
    openQuestions: answered,
    startedAt,
    now: at(5),
    limits,
  });
  assert.deepEqual(planned, []);
});

test("quick questions keep only untried quick predicates of the product in priority order", () => {
  const open = [
    question("q-price", "A", 2, "plan.price"),
    question("q-buyer", "A", 1, "product.buyer"),
    question("q-other", "B", 1, "product.buyer"),
    question("q-tried", "A", 3, "feature.action", { checked: ["query: a action"] }),
    question("q-detail", "A", 3, "feature.detail"),
    question("q-switch", "A", 8, "customer.switched"),
  ];
  assert.deepEqual(quickQuestionIds(open, "A"), ["q-buyer", "q-price", "q-switch"]);
  assert.deepEqual(quickQuestionIds(open, "A", { skipSections: [1, 8] }), ["q-price"]);
});

test("a known candidate is not identified again and duplicates are skipped", () => {
  const planned = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates: [{ productId: "B" }, { productId: "B", url: "https://b-old.example/" }, { productId: "A" }, { name: "Unnamed tool" }],
    openQuestions: freshQuestions("B"),
    startedAt,
    now: at(20),
    limits,
  });
  assert.deepEqual(planned.map(({ kind, task }) => [kind, task.mode, task.productId ?? task.target.url]), [["candidateResearch", "research", "B"]]);
});

test("repeated targets and addressless hypotheses do not consume candidate slots", () => {
  const urls = ["Alpha", "Beta", "Gamma", "Delta", "Epsilon"].map((path) => `https://shared.example.com/${path}`);
  const items = planFirstWave({
    seller: { productId: "seller" }, startedAt, now: startedAt, limits,
    candidates: [{ name: "Unconfirmed" }, { url: urls[0] }, ...urls.map((url) => ({ url }))],
  });
  assert.deepEqual(items.map(({ task }) => task.target.url), urls.slice(0, 4));
  assert.ok(items.every(({ task }) => task.mode === "identify" && task.budget.maxFetches === 2));
});

test("one gap is asked quickly while time allows and otherwise goes to the background", () => {
  const quick = planGapQuestion({ productId: "B", questionId: "B-price", startedAt, now: at(60), limits });
  assert.equal(quick.task.mode, "question");
  assert.equal(quick.task.priority, "interactive");
  assert.deepEqual(quick.task.budget, { maxSearches: 1, maxFetches: 2, deadline: new Date(at(75)).toISOString() });

  const late = planGapQuestion({ productId: "B", questionId: "B-price", startedAt, now: at(110), limits });
  assert.equal(late.task.priority, "background");
  assert.equal(late.task.budget.deadline, new Date(at(125)).toISOString());
  assertTasksValid([quick, late]);
});

test("an expired fast stage moves all first-wave work to the background without new limits", () => {
  const planned = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates: [{ url: "https://b.example/" }],
    needAlternatives: true,
    openQuestions: freshQuestions("A"),
    startedAt,
    now: at(121),
    limits,
  });
  assert.ok(planned.length > 0);
  for (const { kind, task } of planned) {
    assert.equal(task.priority, "background");
    assert.equal(task.budget.maxSearches, limits.work[kind].maxSearches);
    assert.equal(task.budget.deadline, new Date(at(121) + limits.work[kind].timeMs).toISOString());
  }
  // Fifteen seconds before the end the first wave stays interactive, cut at the end of the stage;
  // the remainder is continued in the background by planContinuation.
  const tail = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates: [{ url: "https://b.example/" }],
    needAlternatives: true,
    openQuestions: freshQuestions("A"),
    startedAt,
    now: at(105),
    limits,
  });
  assert.deepEqual(tail.map(({ kind, task }) => [kind, task.priority, task.budget.deadline]), [
    ["alternatives", "interactive", new Date(at(120)).toISOString()],
    ["sellerQuestions", "interactive", new Date(at(120)).toISOString()],
    ["candidateIdentify", "interactive", new Date(at(117)).toISOString()],
  ]);
  assert.equal(tail[0].task.budget.maxSearches, limits.work.alternatives.maxSearches);
});

test("every planned scope has its own work key", () => {
  const identify = planFirstWave({ seller: { url: "https://a.example/" }, startedAt, now: at(3), limits });
  const known = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates: [{ url: "https://b.example/" }, { productId: "C" }],
    needAlternatives: true,
    openQuestions: [...freshQuestions("A"), ...freshQuestions("C")],
    startedAt,
    now: at(18),
    limits,
  });
  const gap = planGapQuestion({ productId: "C", questionId: "C-price", startedAt, now: at(60), limits });
  const keys = [...identify, ...known, gap].map(({ work }) => work);
  assert.equal(new Set(keys).size, keys.length);
});

test("the seller and repeated products do not take candidate places", () => {
  const planned = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" },
    candidates: ["A", "B", "B", "C", "D", "E", "F"].map((productId) => ({ productId })),
    openQuestions: ["B", "C", "D", "E", "F"].flatMap(freshQuestions),
    startedAt,
    now: at(42),
    limits,
  });
  assert.deepEqual(planned.map(({ task }) => task.productId), ["B", "C", "D", "E"]);
});

test("a continuation of questions asks only those still open", () => {
  const task = planFirstWave({
    seller: { url: "https://a.example/", productId: "A" }, openQuestions: freshQuestions("A"), startedAt, now: at(18), limits,
  })[0].task;
  assert.deepEqual(task.questionIds, ["A-buyer", "A-job", "A-action", "A-price", "A-switch"]);
  const after = freshQuestions("A").map((q) => (["A-buyer", "A-price"].includes(q.questionId)
    ? { ...q, status: "answered" }
    : { ...q, checked: ["https://a.example/"], lastAttemptAt: "2026-12-24T10:00:40Z" }));
  const next = planContinuation({ kind: "sellerQuestions", task, used: { searches: 1, fetches: 1 }, outcome: "incomplete", openQuestions: after, now: at(42), limits });
  // Checked but unanswered questions stay in the scope: the remainder may still find them.
  assert.deepEqual(next.task.questionIds, ["A-job", "A-action", "A-switch"]);
  assert.deepEqual(next.task.budget, { maxSearches: 0, maxFetches: 2, deadline: new Date(at(222)).toISOString() });
  assertTasksValid([next]);

  const answered = freshQuestions("A").map((q) => ({ ...q, status: "answered" }));
  assert.deepEqual(planContinuation({ kind: "sellerQuestions", task, used: { searches: 0, fetches: 0 }, outcome: "incomplete", openQuestions: answered, now: at(42), limits }), { action: "none" });
  assert.throws(() => planContinuation({ kind: "sellerQuestions", task, used: { searches: 0, fetches: 0 }, outcome: "incomplete", now: at(42), limits }), /Open questions/);
});

test("continuations use only what is left of the original ceiling", () => {
  const task = { mode: "research", productId: "A", sections: [1, 8], budget: budgetFor(limits, "alternatives", { now: at(18) }), priority: "interactive" };
  const next = planContinuation({ kind: "alternatives", task, used: { searches: 2, fetches: 5 }, outcome: "incomplete", now: at(60), limits });
  assert.equal(next.action, "continue");
  assert.deepEqual(next.task, {
    mode: "research", productId: "A", sections: [1, 8], priority: "background",
    budget: { maxSearches: 3, maxFetches: 1, deadline: new Date(at(240)).toISOString() },
  });
  assertTasksValid([next]);

  // The second continuation counts all attempts of the scope and stops when the ceiling is spent.
  const again = planContinuation({ kind: "alternatives", task: next.task, used: { searches: 5, fetches: 6 }, outcome: "incomplete", now: at(240), limits });
  assert.deepEqual(again, { action: "none" });
  const fetchOnly = remainderBudget(limits, "alternatives", { searches: 9, fetches: 2 }, { now: at(0) });
  assert.deepEqual([fetchOnly.maxSearches, fetchOnly.maxFetches], [0, 4]);

  assert.deepEqual(planContinuation({ kind: "alternatives", task, used: { searches: 1, fetches: 1 }, outcome: "unknown", now: at(60), limits }), { action: "reconcile" });
  assert.deepEqual(planContinuation({ kind: "alternatives", task, used: { searches: 1, fetches: 1 }, outcome: "done", now: at(60), limits }), { action: "none" });
  assert.throws(() => planContinuation({ kind: "alternatives", task, used: { searches: -1, fetches: 0 }, outcome: "incomplete", now: at(60), limits }), /used searches/);
  assert.throws(() => planContinuation({ kind: "alternatives", task, used: {}, outcome: "timeout", now: at(60), limits }), /Unknown outcome/);
});

test("background research covers only unchecked sections of every product, reserve included", () => {
  const section = (n, unchecked) => ({ n, status: { answered: 1, limited: 0, gaps: 0, conflicts: 0, unchecked }, facts: [], gaps: [], conflicts: [] });
  const snapshots = [
    { productId: "B", sections: [section(1, 0), section(2, 3), section(7, 1), section(9, 4)] },
    { productId: "A", sections: [section(1, 0), section(2, 0)] },
    { productId: "E-reserve", sections: [section(8, 2)] },
  ];
  const planned = planBackground({ snapshots, now: at(130), limits });
  assert.deepEqual(planned.map(({ task }) => [task.productId, task.sections]), [["B", [2, 7]], ["E-reserve", [8]]]);
  assert.ok(planned.every(({ task }) => task.priority === "background" && task.budget.maxFetches === 10));
  assertTasksValid(planned);
});

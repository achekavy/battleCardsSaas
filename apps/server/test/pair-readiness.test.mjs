import assert from "node:assert/strict";
import test from "node:test";
import { pairState, TOPICS } from "../src/pair/readiness.mjs";
import { buildVerified, passed, repairErrors, stripUnproven } from "../src/pair/repair.mjs";

const card = (id, topic, feature) => ({ id: `rival.${topic}.${id}`, topic, ...(feature ? { feature } : {}) });
const gap = (topic, code, explanation = `${topic}: ${code}`) => ({ topic, code, explanation });

test("ready with fewer cards when nothing blocks; partial with ten cards and one important gap; not ready at zero", () => {
  const six = [card("shortlist", "summary"), card("volume", "price"), card("hubspot", "integrations"), card("iso", "security"), card("manager", "support"), card("switch", "reputation")];
  const ready = pairState({ changes: { cards: six }, gaps: [gap("feature", "no_difference"), gap("implementation", "not_applicable")] });
  assert.equal(ready.state, "ready");
  assert.deepEqual(ready.missingTopics, []);

  const ten = [...six, card("free", "price"), card("renewal", "price"), card("known", "feature", "known"), card("ads", "feature", "ads")];
  const partial = pairState({ changes: { cards: ten }, gaps: [gap("implementation", "missing_data")] });
  assert.equal(partial.state, "partial", "the number of cards never decides the state");
  assert.deepEqual(partial.blocking.map(({ topic }) => topic), ["implementation"]);

  const unreviewed = pairState({ changes: { cards: ten } });
  assert.equal(unreviewed.state, "partial");
  assert.deepEqual(unreviewed.missingTopics, ["implementation"]);

  const none = pairState({ gaps: [gap("summary", "no_shared_job", "No shared job: report or CRM handoff?")] });
  assert.deepEqual([none.state, none.reason], ["not_ready", "No shared job: report or CRM handoff?"]);
  assert.equal(pairState({}).reason, "No verified comparison yet.");
  assert.equal(TOPICS.length, 8);

  // A gap code the readiness rules do not know blocks rather than explains.
  assert.equal(pairState({ changes: { cards: [card("shortlist", "summary")] }, gaps: [gap("summary", "unproven")], topics: ["summary"] }).state, "partial");
  assert.equal(pairState({ changes: { cards: [card("shortlist", "summary")] }, gaps: [gap("summary", "deal_detail")], topics: ["summary"] }).state, "ready");
});

test("a card the model left out stays; only a confirmed removal drops it", () => {
  const current = [card("shortlist", "summary"), card("ads", "feature", "ads")];
  const kept = pairState({ current, changes: { cards: [card("shortlist", "summary")], removed: [] }, topics: ["summary", "feature"] });
  assert.deepEqual(kept.cards.map(({ id }) => id), ["rival.summary.shortlist", "rival.feature.ads"]);
  assert.equal(kept.state, "ready");
  const removed = pairState({ current, changes: { cards: [], removed: ["rival.feature.ads"] }, gaps: [gap("feature", "no_difference")], topics: ["summary", "feature"] });
  assert.deepEqual(removed.cards.map(({ id }) => id), ["rival.summary.shortlist"]);
  assert.equal(removed.state, "ready");
});

// A candidate with a document, two cards and links; verdicts are scripted.
const candidate = (tag = "first") => ({
  tag,
  draft: {
    draftId: `draft-${tag}`, workspaceId: "W", competitorKey: "rival",
    document: { sections: [{ n: 2, markdown: "- text" }] },
    cards: [{ id: "rival.summary.shortlist", topic: "summary" }, { id: "rival.price.volume", topic: "price" }, { id: "rival.feature.ads", topic: "feature", feature: "ads" }],
    theses: [
      { materialKey: "doc:rival", locator: "s2", claimVersionIds: ["v1"] },
      { materialKey: "rival.summary.shortlist", locator: "say", claimVersionIds: ["v1"] },
      { materialKey: "rival.price.volume", locator: "say", claimVersionIds: ["v2"] },
      { materialKey: "rival.feature.ads", locator: "say", claimVersionIds: ["v3"] },
    ],
    calculations: [], topicGaps: [], questions: [], basis: { sellerAsOf: "2026-12-23", competitorAsOf: "2026-12-23", briefVersionId: "b" }, state: "partial",
  },
});
// The result names the draft it checked, as VerificationResult requires.
const verdict = (failing = [], extra = {}, { draftId = "draft-first", formatErrors = [] } = {}) => ({
  result: {
    draftId, pass: failing.length === 0 && formatErrors.length === 0, formatErrors,
    theses: candidate().draft.theses.map(({ materialKey, locator }) => ({ materialKey, locator, verdict: failing.includes(materialKey) ? "unsupported" : "supported", ...(failing.includes(materialKey) ? { note: "meaning" } : {}) })),
  },
  ...extra,
});

test("one repair fixes the text and passes", async () => {
  const builds = [];
  const verdicts = [verdict(["rival.price.volume"]), verdict([], {}, { draftId: "draft-repaired" })];
  const outcome = await buildVerified({
    build: async (args) => { builds.push(args); return candidate(builds.length === 1 ? "first" : "repaired"); },
    verify: async () => verdicts.shift(),
    recheck: async () => assert.fail("no recheck after a successful repair"),
  });
  assert.equal(outcome.ok, true);
  assert.equal(outcome.repairs, 1);
  assert.equal(outcome.candidate.tag, "repaired");
  assert.equal(builds[0].errors, null);
  assert.deepEqual(builds[1].errors.theses, [{ materialKey: "rival.price.volume", locator: "say", verdict: "unsupported", note: "meaning" }]);
});

test("a second content failure strips the unproven card, keeps the rest unchanged and checks the remainder", async () => {
  let rechecked;
  let builds = 0;
  let verifies = 0;
  const outcome = await buildVerified({
    build: async () => { builds += 1; return candidate(); },
    verify: async () => { verifies += 1; return verdict(["rival.price.volume"]); },
    recheck: async (remainder) => { rechecked = remainder; return { result: { draftId: remainder.draftId, pass: true, formatErrors: [], theses: [] } }; },
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual([builds, verifies, outcome.repairs], [2, 2, 1], "exactly one repair");
  assert.deepEqual(outcome.removed, ["rival.price.volume"]);
  assert.notEqual(rechecked.draftId, candidate().draft.draftId, "the remainder is a separate draft");
  assert.equal(outcome.candidate.draft.state, "partial", "a removed situation leaves the pair short of ready");
  assert.deepEqual(rechecked.cards.map(({ id }) => id), ["rival.summary.shortlist", "rival.feature.ads"]);
  assert.deepEqual(rechecked.cards[1], candidate().draft.cards[2], "unchanged parts are byte for byte the same");
  assert.ok(!rechecked.theses.some(({ materialKey }) => materialKey === "rival.price.volume"));
  assert.deepEqual(rechecked.topicGaps, [{ topic: "price", reason: "The claim could not be proven against the current sources.", questionKeys: [] }]);

  // If the remainder still fails, nothing goes out.
  const failed = await buildVerified({
    build: async () => candidate(),
    verify: async () => verdict(["rival.price.volume"]),
    recheck: async (remainder) => ({ result: { draftId: remainder.draftId, pass: false, formatErrors: ["/0/say must match pattern"], theses: [] } }),
  });
  assert.deepEqual([failed.ok, failed.failure], [false, "unproven"]);

  // A pass for another draft is not a pass for the remainder.
  const misnamed = await buildVerified({
    build: async () => candidate(),
    verify: async () => verdict(["rival.price.volume"]),
    recheck: async () => ({ result: { draftId: "draft-first", pass: true, formatErrors: [], theses: [] } }),
  });
  assert.deepEqual([misnamed.ok, misnamed.failure], [false, "unproven"]);
});

test("a second failure found only by the meaning check never goes out through the code recheck", async () => {
  // All verdicts supported, but the verifier marked one card unusable and left the document unreviewed.
  const meaningOnly = verdict([], {}, { formatErrors: ["rival.feature.ads say: editorial", "doc:rival|s2: missing_review"] });
  const outcome = await buildVerified({
    build: async () => candidate(),
    verify: async () => meaningOnly,
    recheck: async (remainder) => ({ result: { draftId: remainder.draftId, pass: true, formatErrors: [], theses: [] } }),
  });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.removed, ["rival.summary.shortlist", "rival.feature.ads"]);
  assert.equal(outcome.documentRemoved, true);
  assert.deepEqual(outcome.candidate.draft.cards.map(({ id }) => id), ["rival.price.volume"]);

  // An error that names no material cannot be cut out: the same text is not rechecked into a pass.
  const unaddressed = await buildVerified({
    build: async () => candidate(),
    verify: async () => verdict([], {}, { formatErrors: ["/2/say must NOT have more than 30 words"] }),
    recheck: async () => assert.fail("the failed text is not rechecked unchanged"),
  });
  assert.deepEqual([unaddressed.ok, unaddressed.failure], [false, "unproven"]);

  // A failed brief cannot be cut into parts.
  const brief = { draftId: "brief-1", workspaceId: "W", brief: { sections: [{ n: 1, markdown: "x" }] }, theses: [{ materialKey: "brief", locator: "s1", claimVersionIds: ["v1"] }], calculations: [], topicGaps: [], questions: [], basis: { sellerAsOf: "2026-12-23" }, state: "ready" };
  const briefOutcome = await buildVerified({
    build: async () => ({ draft: brief }),
    verify: async () => ({ result: { draftId: "brief-1", pass: false, formatErrors: [], theses: [{ materialKey: "brief", locator: "s1", verdict: "unsupported" }] } }),
    recheck: async () => assert.fail("no recheck of an unresolved brief"),
  });
  assert.deepEqual([briefOutcome.ok, briefOutcome.failure], [false, "unproven"]);
});

test("a pass is trusted only when it agrees with its parts and names the draft", async () => {
  const draft = candidate().draft;
  assert.equal(passed(verdict().result, draft), true);
  assert.equal(passed({ ...verdict(["rival.price.volume"]).result, pass: true }, draft), false);
  assert.equal(passed({ ...verdict().result, formatErrors: ["/0/ask"] }, draft), false);
  assert.equal(passed(verdict([], {}, { draftId: "other" }).result, draft), false);
  let builds = 0;
  const lying = await buildVerified({
    build: async () => { builds += 1; return candidate(); },
    verify: async () => ({ result: { ...verdict(["rival.price.volume"]).result, pass: true } }),
    recheck: async (remainder) => ({ result: { draftId: remainder.draftId, pass: true, formatErrors: [], theses: [] } }),
  });
  assert.equal(builds, 2, "an inconsistent pass is treated as a failure and repaired");
  assert.ok(!lying.candidate.draft.cards.some(({ id }) => id === "rival.price.volume"));
});

test("a failed document takes the summary with it", () => {
  const { remainder, removed, documentRemoved } = stripUnproven(candidate().draft, verdict(["doc:rival"]).result);
  assert.equal(documentRemoved, true);
  assert.ok(!("document" in remainder));
  assert.deepEqual(removed, ["rival.summary.shortlist"]);
  assert.deepEqual(remainder.cards.map(({ id }) => id), ["rival.price.volume", "rival.feature.ads"]);
});

test("no budget, a technical failure and a foreign verdict never repair", async () => {
  const noBudget = await buildVerified({
    build: async ({ errors }) => { if (errors) throw Object.assign(new Error("budget"), { code: "budget_exceeded" }); return candidate(); },
    verify: async () => verdict(["rival.price.volume"]),
    recheck: async () => assert.fail("no recheck without budget"),
  });
  assert.deepEqual([noBudget.ok, noBudget.failure, noBudget.code], [false, "budget", "budget_exceeded"]);

  // verifyDraft reports a refused call as technical; a budget code still means no budget.
  let verifies = 0;
  const noBudgetToVerify = await buildVerified({
    build: async () => candidate(),
    verify: async () => { verifies += 1; return verifies === 1 ? verdict(["rival.price.volume"]) : verdict([], { technical: "usage_unknown" }, { formatErrors: ["verification_failed"] }); },
    recheck: async () => assert.fail("no recheck without budget"),
  });
  assert.deepEqual([noBudgetToVerify.ok, noBudgetToVerify.failure, noBudgetToVerify.code], [false, "budget", "usage_unknown"]);

  let builds = 0;
  const technical = await buildVerified({
    build: async () => { builds += 1; return candidate(); },
    verify: async () => verdict([], { technical: "deadline_exceeded" }),
    recheck: async () => assert.fail("no recheck"),
  });
  assert.deepEqual([technical.ok, technical.failure, technical.code, builds], [false, "technical", "deadline_exceeded", 1]);

  const foreign = await buildVerified({
    build: async () => { builds += 1; return candidate(); },
    verify: async () => verdict(["rival.price.volume"], { stopped: "foreign" }),
    recheck: async () => assert.fail("no recheck"),
  });
  assert.deepEqual([foreign.ok, foreign.failure, builds], [false, "foreign", 2]);

  const broken = await buildVerified({ build: async () => { throw Object.assign(new Error("x"), { code: "transport_error" }); }, verify: async () => assert.fail(), recheck: async () => assert.fail() });
  assert.deepEqual([broken.ok, broken.failure, broken.code], [false, "technical", "transport_error"]);
  assert.deepEqual(repairErrors(verdict(["rival.feature.ads"]).result).theses.map(({ materialKey }) => materialKey), ["rival.feature.ads"]);
});

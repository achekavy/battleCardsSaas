import assert from "node:assert/strict";
import test from "node:test";
import {
  validateFactChanged,
  validateFindingBatch,
  validateIntakeResult,
  validateProfileSnapshot,
  validateResearchQuestion,
  validateResearchTask,
  validateUsageRecord,
} from "../src/contracts/validate.mjs";

const time = "2026-03-01T09:00:00Z";
const baseTask = {
  taskId: "task-1",
  priority: "interactive",
  budget: { maxSearches: 0, maxFetches: 0, deadline: time },
};
const batch = {
  batchId: "batch-1",
  taskId: "task-1",
  runId: "run-1",
  collector: "checklist@1",
  productId: "p1",
  pages: [],
  attempts: [],
  evidence: [],
  claims: [],
  events: [],
  gaps: [],
  mentions: [],
};
const identity = {
  vendor: { name: "Example", domain: "example.com" },
  verdict: "one_product",
  products: [{
    name: "Product",
    formerNames: [],
    urls: ["https://example.com/"],
    buyer: "Sales operations",
    job: "Route leads",
    isMain: true,
  }],
  evidenceKeys: ["e1"],
};
const claim = {
  key: "c1",
  section: 2,
  predicate: "plan.price",
  subject: { plan: "Starter" },
  conditions: { billing: "annual" },
  value: { type: "money", amount: 49, currency: "USD", unit: "seat", period: "month" },
  vendorWording: "USD 49 per seat per month, billed annually",
  kind: "rule",
  evidenceKeys: ["e1"],
};

function rejectsAt(validate, value, path) {
  assert.throws(() => validate(value), (error) => {
    assert.equal(error.name, "ContractError");
    assert.ok(error.issues.some((issue) => issue.path === path), error.message);
    return true;
  });
}

test("research tasks use mode-specific inputs and keep the budgets unchanged", () => {
  for (const scope of [
    { mode: "identify", target: { url: "example.com" } },
    { mode: "research", productId: "p1", sections: [2] },
    { mode: "research", productId: "p1", questionIds: ["q1"] },
    { mode: "question", productId: "p1", questionIds: ["q1"] },
    { mode: "recheck", productId: "p1", sources: [{ sourceId: "s1", url: "https://example.com/" }] },
    { mode: "discover", productId: "p1" },
    { mode: "discover", productId: "p1", sections: [9] },
  ]) {
    const task = { ...baseTask, ...scope };
    assert.strictEqual(validateResearchTask(task), task);
    assert.deepEqual(task.budget, { maxSearches: 0, maxFetches: 0, deadline: time });
  }
  const research = { ...baseTask, mode: "research", productId: "p1", sections: [2] };
  rejectsAt(validateResearchTask, { ...research, mode: "compare" }, "/mode");
  rejectsAt(validateResearchTask, { ...research, productId: 10 }, "/productId");
  rejectsAt(validateResearchTask, { ...research, workspaceId: "w1" }, "/workspaceId");
  rejectsAt(validateResearchTask, { ...research, target: { url: "example.com" } }, "/target");
  rejectsAt(validateResearchTask, { ...research, sections: [] }, "/sections");
  rejectsAt(validateResearchTask, { ...research, mode: "question", sections: undefined }, "/questionIds");
  rejectsAt(validateResearchTask, { ...research, budget: { ...baseTask.budget, deadline: "2026-02-30T10:00:00Z" } }, "/budget/deadline");
  rejectsAt(validateResearchTask, { ...research, budget: { ...baseTask.budget, deadline: "2026-03-01T10:00:00+01:00" } }, "/budget/deadline");
});

test("research scopes are nonempty when present and may be combined", () => {
  const research = { ...baseTask, mode: "research", productId: "p1", sections: [2], questionIds: ["q1"] };
  assert.strictEqual(validateResearchTask(research), research);
  rejectsAt(validateResearchTask, { ...research, sections: [] }, "/sections");
  rejectsAt(validateResearchTask, { ...research, questionIds: [] }, "/questionIds");
});

test("a finding batch accepts empty lists and rejects conflicting product targets", () => {
  assert.strictEqual(validateFindingBatch(batch), batch);
  const { productId, ...identifyBatch } = batch;
  assert.deepEqual(validateFindingBatch({ ...identifyBatch, identity }).identity, identity);
  rejectsAt(validateFindingBatch, { ...batch, identity }, "/productId");
  rejectsAt(validateFindingBatch, { ...batch, pages: undefined }, "/pages");
  rejectsAt(validateFindingBatch, { ...batch, claims: [claim, { ...claim, vendorWording: "Changed" }] }, "/claims/1/key");
});

test("an unsuccessful identification can report attempts before a product is known", () => {
  const { productId, ...identifyBatch } = batch;
  const failed = {
    ...identifyBatch,
    attempts: [{
      key: "a1",
      url: "https://example.com/",
      scope: ["1"],
      startedAt: time,
      finishedAt: "2026-03-01T09:00:03Z",
      outcome: "unreachable",
      error: "timeout",
    }],
  };
  assert.strictEqual(validateFindingBatch(failed), failed);
});

test("claims have a closed structure and all six value types", () => {
  for (const value of [
    claim.value,
    { type: "quantity", amount: 0, unit: "contacts", period: "month" },
    { type: "availability", state: "conditional", condition: "After activation" },
    { type: "closed_price" },
    { type: "date", date: "2028-02-29" },
    { type: "text", text: "Administrator permissions" },
  ]) {
    const withClaim = { ...batch, claims: [{ ...claim, value }] };
    assert.strictEqual(validateFindingBatch(withClaim), withClaim);
  }
  rejectsAt(validateFindingBatch, {
    ...batch, claims: [{ ...claim, subject: { plan: "Starter", tenant: "x" } }],
  }, "/claims/0/subject/tenant");
  rejectsAt(validateFindingBatch, {
    ...batch, claims: [{ ...claim, evidenceKeys: [] }],
  }, "/claims/0/evidenceKeys");
  const { evidenceKeys, ...claimWithoutEvidence } = claim;
  rejectsAt(validateFindingBatch, { ...batch, claims: [claimWithoutEvidence] }, "/claims/0/evidenceKeys");
  rejectsAt(validateFindingBatch, {
    ...batch, claims: [{ ...claim, conditions: "Paid plan" }],
  }, "/claims/0/conditions");
  rejectsAt(validateFindingBatch, {
    ...batch, claims: [{ ...claim, value: { type: "date", date: "2026-02-29" } }],
  }, "/claims/0/value/date");
});

test("known output and question fields stay closed", () => {
  const change = { changeId: "c1", kind: "identity_changed", productId: "p1", detectedAt: time };
  assert.strictEqual(validateFactChanged(change), change);
  rejectsAt(validateFactChanged, { ...change, claimId: "c1" }, "/claimId");

  const result = { batchId: "b1", accepted: { evidence: 0, observations: 0, events: 0, gaps: 0 }, rejected: [], changes: [change] };
  assert.strictEqual(validateIntakeResult(result), result);
  rejectsAt(validateIntakeResult, { ...result, changes: [{ ...change, detectedAt: 0 }] }, "/changes/0/detectedAt");

  const question = { key: "q1", productId: "p1", section: 2, predicate: "plan.price", subject: { plan: "p-starter" }, ask: "value" };
  assert.strictEqual(validateResearchQuestion(question), question);
  rejectsAt(validateResearchQuestion, { ...question, text: "Private sales context" }, "/text");
  rejectsAt(validateResearchQuestion, { ...question, conditions: "Paid plan" }, "/conditions");

  const sections = Array.from({ length: 9 }, (_, i) => ({
    n: i + 1,
    status: { answered: 0, limited: 0, gaps: 0, conflicts: 0, unchecked: 1 },
    facts: [],
    gaps: [{ questionId: `q${i}`, text: "What is known?", kind: "unchecked", checked: [] }],
    conflicts: [],
  }));
  const snapshot = { productId: "p1", name: "Product", formerNames: [], vendor: { id: "v1", name: "Example" }, domains: [], asOf: "2026-03-01", sections, events: [] };
  assert.strictEqual(validateProfileSnapshot(snapshot), snapshot);
  rejectsAt(validateProfileSnapshot, { ...snapshot, sections: [...sections.slice(0, 8), sections[0]] }, "/sections/8/n");
  const withCheckedGap = structuredClone(snapshot);
  withCheckedGap.sections[0].gaps[0].checked.push("https://example.com/");
  rejectsAt(validateProfileSnapshot, withCheckedGap, "/sections/0/gaps/0/checked");
});

test("public usage records cannot include workspace data", () => {
  const usage = {
    at: time, purpose: "research", model: "test-model", inputTokens: 4, outputTokens: 2,
    cacheReadTokens: 0, cacheWriteTokens: 0, searches: 0, fetches: 1, batch: false, costUsd: 0.001,
  };
  assert.strictEqual(validateUsageRecord(usage), usage);
  rejectsAt(validateUsageRecord, { ...usage, workspaceId: "w1" }, "/workspaceId");
  const workspaceUsage = { ...usage, purpose: "build", workspaceId: "w1" };
  assert.strictEqual(validateUsageRecord(workspaceUsage), workspaceUsage);
  rejectsAt(validateUsageRecord, { ...usage, costUsd: "0.001" }, "/costUsd");
});

test("public change triage cannot include a workspace ID", () => {
  const triage = {
    at: time, purpose: "triage", model: "test-model", inputTokens: 4, outputTokens: 2,
    cacheReadTokens: 0, cacheWriteTokens: 0, searches: 0, fetches: 0, batch: false, costUsd: 0.001,
  };
  assert.strictEqual(validateUsageRecord(triage), triage);
  rejectsAt(validateUsageRecord, { ...triage, workspaceId: "w1" }, "/workspaceId");
});

import assert from "node:assert/strict";
import test from "node:test";
import { claimJob, enqueueJob } from "../src/ops/jobs.mjs";
import { beginRun } from "../src/ops/runs.mjs";
import {
  buildUsageRecord, markUnknownUsage, remainingToolBudget, saveUsage, summarizeUsage,
} from "../src/ops/usage.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const at = "2026-03-01T12:00:00Z";
const tariff = {
  effectiveOn: "2026-01-01", inputUsdPerMillion: 1, outputUsdPerMillion: 2,
  cacheReadUsdPerMillion: 3, cacheWriteUsdPerMillion: 4, searchUsdPerThousand: 10,
};
const apiResponse = {
  model: "synthetic-model",
  usage: {
    input_tokens: 100_000, output_tokens: 100_000, cache_read_input_tokens: 100_000,
    cache_creation_input_tokens: 100_000, server_tool_use: { web_search_requests: 2, web_fetch_requests: 3 },
  },
};
const options = {
  at, purpose: "research", tariff, productId: "p1", response: apiResponse,
  toolCalls: { searches: 2, fetches: 3, billableSearches: 1 },
};

test("account for tokens, the successful search and the failed attempt once", () => {
  const record = buildUsageRecord(options);
  assert.deepEqual(record, {
    at: "2026-03-01T12:00:00.000Z", purpose: "research", model: "synthetic-model",
    inputTokens: 100_000, outputTokens: 100_000, cacheReadTokens: 100_000,
    cacheWriteTokens: 100_000, searches: 2, fetches: 3, batch: false,
    costUsd: 1.01, productId: "p1",
  });
  assert.deepEqual(remainingToolBudget({ maxSearches: 3, maxFetches: 2, deadline: at }, record),
    { maxSearches: 1, maxFetches: 0, deadline: at });
});

test("continuations account for their own usage, including a deferred search result", () => {
  const response = { model: "synthetic-model", usage: { input_tokens: 20_000, output_tokens: 10_000 } };
  const continuation = buildUsageRecord({
    ...options, response, toolCalls: { searches: 0, fetches: 0, billableSearches: 1 },
  });
  assert.equal(continuation.searches, 0);
  assert.equal(continuation.fetches, 0);
  assert.equal(continuation.costUsd, 0.05);
  assert.throws(() => buildUsageRecord({ ...options, response: undefined }), /provider usage/);
  assert.throws(() => buildUsageRecord({ ...options, tariff: { ...tariff, effectiveOn: "2026-03-02" } }), /not yet effective/);
});

test("persist a response once and preserve a no-response attempt separately", async (t) => {
  const { pools } = await startTestPostgres(t);
  const ops = pools.ops_worker;
  const task = {
    taskId: "usage-job", mode: "research", productId: "p1", priority: "interactive", sections: [2],
    budget: { maxSearches: 4, maxFetches: 4, deadline: "2026-03-01T12:10:00Z" },
  };
  const job = await enqueueJob(ops, task, { reason: "initial", now: at });
  const claim = await claimJob(ops, { jobId: job.id, now: at });
  const run = await beginRun(ops, claim, { collector: "checklist@1", now: at });
  const first = buildUsageRecord({ ...options, jobId: job.id, runId: run.id });

  assert.equal(await markUnknownUsage(ops, run.id, "call-1"), true);
  assert.equal(await markUnknownUsage(ops, run.id, "call-1"), false);
  assert.deepEqual(await summarizeUsage(ops, { runId: run.id }), {
    knownCalls: 0, unknownCalls: 1, searches: 0, fetches: 0, knownCostUsd: 0,
  });
  const saved = await Promise.all([saveUsage(ops, "call-1", first), saveUsage(ops, "call-1", first)]);
  assert.deepEqual(saved.sort(), [false, true]);
  assert.equal(await markUnknownUsage(ops, run.id, "call-1"), false);
  await assert.rejects(saveUsage(ops, "call-1", { ...first, costUsd: 1.02 }), /different usage/);

  await saveUsage(ops, "call-2", first);
  await markUnknownUsage(ops, run.id, "call-3");
  assert.deepEqual(await summarizeUsage(ops, { jobId: job.id, productId: "p1", purpose: "research" }), {
    knownCalls: 2, unknownCalls: 1, searches: 4, fetches: 6, knownCostUsd: 2.02,
  });
  assert.deepEqual(await summarizeUsage(ops, { productId: "p2" }), {
    knownCalls: 0, unknownCalls: 0, searches: 0, fetches: 0, knownCostUsd: 0,
  });
});

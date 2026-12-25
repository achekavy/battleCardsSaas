import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runCollectorMessages } from "../src/collector/messages.mjs";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/messages.json", import.meta.url), "utf8"));
const time = "2026-03-01T09:00:03.000Z";
const deadline = "2026-03-01T09:05:00Z";
const tariff = {
  effectiveOn: "2026-03-01",
  inputUsdPerMillion: 2,
  outputUsdPerMillion: 4,
  cacheReadUsdPerMillion: 1,
  cacheWriteUsdPerMillion: 2,
  searchUsdPerThousand: 10,
};
const task = {
  taskId: "task-1",
  mode: "research",
  productId: "product-1",
  sections: [2],
  budget: { maxSearches: 3, maxFetches: 4, deadline },
  priority: "interactive",
};
const prompt = {
  instruction: "Use verified public sources.",
  input: { mode: "research", product: { name: "Product" } },
  draftSchema: {
    type: "object",
    properties: { claims: { type: "array", items: { type: "string" } } },
    required: ["claims"],
    additionalProperties: false,
  },
};
const emptyMessage = {
  ...fixtures.refusal,
  stop_reason: "end_turn",
  content: [{ type: "text", text: '{"claims":[]}' }],
};

function harness(outputs, overrides = {}) {
  const params = [];
  const started = [];
  const billed = [];
  const unknown = [];
  const queue = [...outputs];
  const client = {
    messages: {
      async create(request, options) {
        params.push({ request, options });
        assert.ok(queue.length, "Collector made an unexpected API call");
        const response = queue.shift();
        if (response instanceof Error) throw response;
        return response;
      },
    },
  };
  const startedOptions = {
    client, task, prompt, tariff,
    model: "fixture-model", maxTokens: 200,
    runId: "run-1", jobId: "job-1",
    verifyUrl: async (input) => new URL(input).href,
    now: () => time,
    createCallId: () => `call-${started.length + 1}`,
    onCallStart: async (entry) => started.push(entry),
    onUsage: async (entry) => billed.push(entry),
    onUnknownUsage: async (entry) => unknown.push(entry),
    ...overrides,
  };
  return { run: () => runCollectorMessages(startedOptions), params, started, billed, unknown };
}

test("request uses strict JSON, direct tools and the same turn for a pause continuation", async () => {
  const api = harness([fixtures.pause, fixtures.continuation]);
  const result = await api.run();
  assert.equal(result.error, null);
  assert.strictEqual(result.message, fixtures.continuation);
  assert.equal(api.params.length, 2);
  assert.deepEqual(api.params[0].request, {
    model: "fixture-model",
    max_tokens: 200,
    system: prompt.instruction,
    messages: [{ role: "user", content: JSON.stringify(prompt.input) }],
    tools: [
      { type: "web_search_20250305", name: "web_search", max_uses: 3 },
      { type: "web_fetch_20260309", name: "web_fetch", max_uses: 4, allowed_callers: ["direct"], use_cache: false },
    ],
    output_config: { format: { type: "json_schema", schema: prompt.draftSchema } },
  });
  assert.deepEqual(api.params[1].request, {
    ...api.params[0].request,
    messages: [...api.params[0].request.messages, { role: "assistant", content: fixtures.pause.content }],
  });
  assert.strictEqual(api.params[1].request.messages[1].content, fixtures.pause.content);
  assert.equal(api.params[0].options.maxRetries, 0);
  assert.strictEqual(api.params[0].options.signal, api.params[1].options.signal);

  assert.deepEqual(api.started, [{ callId: "call-1", at: time }, { callId: "call-2", at: time }]);
  assert.equal(api.billed.length, 2);
  assert.deepEqual(api.billed.map(({ record }) => [record.searches, record.fetches]), [[1, 0], [0, 1]]);
  assert.deepEqual(api.billed.map(({ record }) => [record.runId, record.jobId, record.productId, record.purpose]),
    [["run-1", "job-1", "product-1", "research"], ["run-1", "job-1", "product-1", "research"]]);
  assert.ok(Math.abs(api.billed[0].record.costUsd - 0.01003) < 1e-12);
  assert.ok(Math.abs(api.billed[1].record.costUsd - 0.00003) < 1e-12);
  assert.deepEqual(result.remainingBudget, { maxSearches: 2, maxFetches: 3, deadline });
  assert.deepEqual(result.log.pages.map(({ text }) => text), [fixtures.pageText]);
  assert.deepEqual(result.log.toolCalls,
    { searches: 1, fetches: 1, billableSearches: 1, pendingSearches: 0, pendingFetches: 0 });
});

test("zero budgets omit both tools and recheck explicitly disables search", async () => {
  const zero = harness([emptyMessage], { task: { ...task, budget: { maxSearches: 0, maxFetches: 0, deadline } } });
  assert.equal((await zero.run()).error, null);
  assert.deepEqual(zero.params[0].request.tools, []);
  assert.deepEqual(zero.unknown, []);

  const { sections, ...baseTask } = task;
  const recheck = harness([fixtures.blocked], {
    task: { ...baseTask, mode: "recheck", sources: [{ sourceId: "source-1", url: fixtures.url }] },
    prompt: { ...prompt, input: { mode: "recheck", sources: [{ url: fixtures.url }] } },
  });
  const result = await recheck.run();
  assert.deepEqual(recheck.params[0].request.tools.map(({ name }) => name), ["web_fetch"]);
  assert.equal(result.error, null);
  assert.equal(result.remainingBudget.maxSearches, 0);
  assert.deepEqual(result.log.pages, []);
  assert.deepEqual(result.log.reads.map(({ attempt }) => [attempt.outcome, attempt.error, attempt.url]), [
    ["blocked", "url_not_allowed", undefined],
    ["blocked", "url_not_allowed", fixtures.url],
  ]);
});

test("tool errors use budget once and only completed searches are billable", async () => {
  const api = harness([fixtures.searchError]);
  const result = await api.run();
  assert.equal(result.error, null);
  assert.equal(api.billed.length, 1);
  assert.equal(api.billed[0].record.searches, 2);
  assert.ok(Math.abs(api.billed[0].record.costUsd - 0.01003) < 1e-12);
  assert.equal(result.remainingBudget.maxSearches, 1);
  assert.deepEqual(result.log.searches.map(({ attempt }) => [attempt.outcome, attempt.error]),
    [["unreachable", "too_many_requests"], ["empty", undefined]]);
  assert.deepEqual(result.log.pages, []);
});

function toolUsage(searches, fetches = 0) {
  return { ...fixtures.pause.usage, server_tool_use: { web_search_requests: searches, web_fetch_requests: fetches } };
}

test("a pending search completing after the pause is billed without a second budget debit", async () => {
  // The provider runs a call left pending by pause_turn at the start of the next request
  // and reports it in that response's usage.
  const [, tool, result] = fixtures.pause.content;
  const api = harness([
    { ...fixtures.pause, content: [tool], usage: toolUsage(0) },
    { ...fixtures.continuation, content: [result, ...fixtures.continuation.content], usage: toolUsage(1, 1) },
  ]);
  const outcome = await api.run();
  assert.equal(outcome.error, null);
  assert.deepEqual(api.billed.map(({ record }) => [record.searches, record.fetches]), [[0, 0], [1, 1]]);
  assert.ok(Math.abs(api.billed[0].record.costUsd - 0.00003) < 1e-12);
  assert.ok(Math.abs(api.billed[1].record.costUsd - 0.01003) < 1e-12);
  assert.deepEqual(outcome.remainingBudget, { maxSearches: 2, maxFetches: 3, deadline });
  assert.equal(outcome.log.searches[0].attempt.outcome, "read");
});

test("a call still pending when the run stops reduces the proven remainder", async () => {
  const [, tool] = fixtures.pause.content;
  const api = harness([{ ...fixtures.pause, content: [tool], usage: toolUsage(0) }, new Error("Connection lost")]);
  const outcome = await api.run();
  assert.equal(outcome.error, "transport_error");
  assert.deepEqual(api.billed.map(({ record }) => record.searches), [0]);
  assert.equal(outcome.remainingBudget.maxSearches, 2);
  assert.deepEqual(outcome.log.searches.map(({ attempt }) => [attempt.outcome, attempt.error]),
    [["unreachable", "tool_result_missing"]]);
});

test("a call refused by max_uses is an attempt, not spent budget, and keeps the final answer", async () => {
  const [, tool, result] = fixtures.pause.content;
  const extra = { ...tool, id: "tool-search-extra", input: { query: "Product extra" } };
  const refused = {
    type: "web_search_tool_result", tool_use_id: extra.id,
    content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
  };
  const final = { type: "text", text: '{"claims":[]}' };
  const message = { ...fixtures.continuation, content: [tool, result, extra, refused, final], usage: toolUsage(1) };
  const api = harness([message], { task: { ...task, budget: { maxSearches: 1, maxFetches: 0, deadline } } });
  const outcome = await api.run();
  assert.equal(outcome.error, null);
  assert.strictEqual(outcome.message, message);
  assert.equal(api.billed[0].record.searches, 1);
  assert.ok(Math.abs(api.billed[0].record.costUsd - 0.01003) < 1e-12);
  assert.equal(outcome.remainingBudget.maxSearches, 0);
  assert.deepEqual(outcome.log.searches.map(({ attempt }) => [attempt.outcome, attempt.error]),
    [["read", undefined], ["blocked", "max_uses_exceeded"]]);
});

test("only paired readings become pages, and PDF extraction distinguishes a scan", async () => {
  const pause = { ...fixtures.incomplete, stop_reason: "pause_turn" };
  const api = harness([pause, fixtures.pdf]);
  const outcome = await api.run();
  assert.equal(outcome.error, null);
  assert.deepEqual(outcome.log.pages.map(({ text }) => text), [fixtures.pdfText]);
  assert.deepEqual(outcome.log.reads.map(({ attempt }) => [attempt.outcome, attempt.error]), [
    ["partial", "missing_read_time"],
    ["unreachable", "tool_result_missing"],
    ["read", undefined],
    ["empty", undefined],
  ]);
  assert.equal(outcome.remainingBudget.maxFetches, 0);
});

test("pause without progress or with depleted tool budget stops before another request", async () => {
  const noProgress = { ...fixtures.pause, content: [], usage: emptyMessage.usage };
  const idle = harness([noProgress, noProgress]);
  assert.equal((await idle.run()).error, "pause_without_progress");
  assert.equal(idle.params.length, 2);
  const spent = harness([fixtures.pause], { task: { ...task, budget: { maxSearches: 1, maxFetches: 0, deadline } } });
  assert.equal((await spent.run()).error, "budget_exhausted");
  assert.equal(spent.params.length, 1);
});

test("the same deadline stops a continuation even if the client does not handle abort", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pendingContinuation = Promise.withResolvers();
  const base = Date.parse(time);
  let wall = base;
  let calls = 0;
  const options = [];
  const client = {
    messages: {
      create(_request, requestOptions) {
        options.push(requestOptions);
        calls += 1;
        if (calls === 1) return fixtures.pause;
        pendingContinuation.resolve();
        return new Promise(() => {});
      },
    },
  };
  const api = harness([], {
    client,
    task: { ...task, budget: { ...task.budget, deadline: new Date(base + 1000).toISOString() } },
    now: () => wall,
  });
  const running = api.run();
  await pendingContinuation.promise;
  wall = base + 1000;
  t.mock.timers.tick(1000);
  const outcome = await running;
  assert.equal(outcome.message, null);
  assert.equal(outcome.error, "deadline_exceeded");
  assert.equal(outcome.usageUnknown, true);
  assert.equal(calls, 2);
  assert.equal(options[1].signal.aborted, true);
  assert.strictEqual(options[0].signal, options[1].signal);
  assert.equal(api.billed.length, 1);
  assert.deepEqual(api.unknown, [{ callId: "call-2", at: new Date(wall).toISOString(), error: "deadline_exceeded" }]);
  assert.equal(outcome.log.attempts.length, 1);
});

test("refusal, truncation and loss of the connection keep attempts and use safe codes", async () => {
  for (const [name, message] of [["refusal", fixtures.refusal], ["max_tokens", fixtures.maxTokens]]) {
    const api = harness([message]);
    const outcome = await api.run();
    assert.equal(outcome.error, name);
    assert.equal(outcome.message, null);
    assert.equal(api.billed.length, 1);
    assert.deepEqual(api.unknown, []);
  }
  const startedRead = { ...fixtures.continuation, stop_reason: "pause_turn" };
  const api = harness([startedRead, new Error("Synthetic transport details must stay out of the journal")]);
  const outcome = await api.run();
  assert.equal(outcome.error, "transport_error");
  assert.equal(outcome.message, null);
  assert.equal(outcome.log.pages.length, 1);
  assert.equal(api.billed.length, 1);
  assert.equal(outcome.usageUnknown, true);
  assert.deepEqual(api.unknown, [{ callId: "call-2", at: time, error: "transport_error" }]);
});

test("invalid setup and an expired deadline stop before the first paid request", async () => {
  const invalid = harness([], { tariff: undefined });
  await assert.rejects(invalid.run(), /Tariff/);
  assert.deepEqual(invalid.started, []);
  const futureTariff = harness([], { tariff: { ...tariff, effectiveOn: "2026-03-02" } });
  await assert.rejects(futureTariff.run(), /not yet effective/);
  assert.deepEqual(futureTariff.started, []);
  const expired = harness([], { task: { ...task, budget: { ...task.budget, deadline: time } } });
  assert.equal((await expired.run()).error, "deadline_exceeded");
  assert.deepEqual(expired.params, []);
  assert.deepEqual(expired.unknown, []);
});

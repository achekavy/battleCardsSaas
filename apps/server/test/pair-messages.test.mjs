import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { validateUsageRecord } from "../src/contracts/validate.mjs";
import { getInstruction } from "../src/pair/instructions.mjs";
import { callPairStage, createBudget, PairCallError } from "../src/pair/messages.mjs";
import { getModelSchema } from "../src/pair/model-schemas.mjs";

const fixtures = JSON.parse(readFileSync(new URL("./fixtures/pair/messages.json", import.meta.url), "utf8"));
const settings = { ...fixtures.settings, tariff: fixtures.tariff };
const at = "2026-12-24T03:00:00.000Z";

// A stand-in Messages client: records every request and returns one scripted reply.
function fakeClient(reply) {
  const calls = [];
  return {
    calls,
    messages: {
      async create(request, options) {
        calls.push({ request, options });
        if (reply instanceof Error) throw reply;
        if (typeof reply === "function") return reply(request, options);
        return reply;
      },
    },
  };
}

const textReply = (text, stopReason = "end_turn", usage = fixtures.usage) => ({
  id: "msg_test", type: "message", role: "assistant", model: settings.model,
  content: [{ type: "text", text }], stop_reason: stopReason, usage,
});

function call(stage, client, overrides = {}) {
  const usage = [];
  const unknown = [];
  let id = 0;
  const promise = callPairStage({
    client, stage, input: fixtures.inputs[stage], allowed: fixtures.allowed, settings,
    budget: overrides.budget ?? createBudget(5), jobId: "job-7", workspaceId: "ws-1",
    productId: stage === "brief" ? "prod-a" : "prod-b",
    now: () => new Date(at), createCallId: () => `call-${++id}`,
    onUsage: async (entry) => usage.push(entry), onUnknownUsage: async (entry) => unknown.push(entry),
    ...overrides,
  });
  return { promise, usage, unknown };
}

const rejectsWith = async (promise, code) => assert.rejects(promise, (error) => {
  assert.ok(error instanceof PairCallError, String(error));
  assert.equal(error.code, code);
  return true;
});

test("the outgoing request has no tools, one user message and the strict stage schema", async () => {
  const client = fakeClient(textReply(JSON.stringify(fixtures.responses.pair)));
  const { promise, usage } = call("pair", client);
  const { value, record, callId } = await promise;
  assert.deepEqual(value, fixtures.responses.pair);
  assert.equal(callId, "call-1");

  assert.equal(client.calls.length, 1, "no hidden retries");
  const [{ request, options }] = client.calls;
  assert.deepEqual(Object.keys(request).sort(), ["max_tokens", "messages", "model", "output_config", "system"]);
  assert.ok(!("tools" in request) && !("tool_choice" in request), "no tools field at all");
  assert.equal(request.model, settings.model);
  assert.equal(request.max_tokens, settings.maxTokens);
  assert.equal(request.system, getInstruction("pair"));
  assert.deepEqual(request.messages, [{ role: "user", content: JSON.stringify(fixtures.inputs.pair) }]);
  assert.deepEqual(request.output_config, { format: { type: "json_schema", schema: getModelSchema("pair") } });
  assert.equal(options.maxRetries, 0);
  assert.ok(options.signal instanceof AbortSignal);
  const body = JSON.stringify(request);
  assert.doesNotMatch(body, /ws-1|job-7|prod-b|web_search|web_fetch/);

  validateUsageRecord(record);
  assert.deepEqual(usage, [{ callId: "call-1", record }]);
  assert.equal(record.purpose, "build");
  assert.equal(record.jobId, "job-7");
  assert.equal(record.workspaceId, "ws-1");
  assert.equal(record.productId, "prod-b");
  assert.equal(record.searches, 0);
  assert.equal(record.fetches, 0);
  assert.equal(record.at, at);
});

test("brief and verify use their own purposes and products", async () => {
  const brief = call("brief", fakeClient(textReply(JSON.stringify(fixtures.responses.brief))));
  const briefResult = await brief.promise;
  assert.equal(briefResult.record.purpose, "build");
  assert.equal(briefResult.record.productId, "prod-a");

  const client = fakeClient(textReply(JSON.stringify(fixtures.responses.verify)));
  const verify = call("verify", client);
  const verifyResult = await verify.promise;
  assert.equal(verifyResult.record.purpose, "verify");
  assert.equal(client.calls[0].request.system, getInstruction("verify"));
});

test("cost follows the tariff and the budget keeps room for parallel calls", async () => {
  const { promise } = call("pair", fakeClient(textReply(JSON.stringify(fixtures.responses.pair))));
  const { record } = await promise;
  assert.ok(Math.abs(record.costUsd - fixtures.expectedCostUsd) < 1e-12, String(record.costUsd));

  // Measure one worst-case reservation, then allow room for one and a half.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = fakeClient(async () => { await gate; return textReply(JSON.stringify(fixtures.responses.pair)); });
  const probe = createBudget(100);
  const held = call("pair", slow, { budget: probe });
  await new Promise((resolve) => setImmediate(resolve));
  const reserved = probe.state.reservedUsd;
  assert.ok(reserved > fixtures.expectedCostUsd, "the reservation is a worst case");

  const budget = createBudget(reserved * 1.5);
  const first = call("pair", slow, { budget });
  await new Promise((resolve) => setImmediate(resolve));
  const blocked = fakeClient(new Error("must not be sent"));
  await rejectsWith(call("pair", blocked, { budget }).promise, "budget_exceeded");
  assert.equal(blocked.calls.length, 0, "a parallel call over the remaining budget is not sent");
  release();
  await Promise.all([held.promise, first.promise]);
  assert.equal(budget.state.reservedUsd, 0);
  assert.ok(Math.abs(budget.state.spentUsd - fixtures.expectedCostUsd) < 1e-12);

  const empty = createBudget(0.01);
  const client = fakeClient(new Error("must not be sent"));
  await rejectsWith(call("pair", client, { budget: empty }).promise, "budget_exceeded");
  assert.equal(client.calls.length, 0, "nothing is sent over the limit");
});

test("refusal and truncation are failures with usage recorded, never empty facts", async () => {
  for (const reason of ["refusal", "max_tokens"]) {
    const { promise, usage } = call("pair", fakeClient(textReply('{"rows": [', reason)));
    await rejectsWith(promise, reason);
    assert.equal(usage.length, 1, `${reason} still costs money`);
  }
  const toolUse = { ...textReply("{}"), content: [{ type: "tool_use", id: "t", name: "web_search", input: {} }], stop_reason: "tool_use" };
  await rejectsWith(call("pair", fakeClient(toolUse)).promise, "tool_use");
  await rejectsWith(call("pair", fakeClient(textReply("not json"))).promise, "invalid_json");
  const forged = structuredClone(fixtures.responses.pair);
  forged.cards[0].say[0].supportKeys = ["https://rival.example/pricing"];
  await rejectsWith(call("pair", fakeClient(textReply(JSON.stringify(forged)))).promise, "schema_error");
  await rejectsWith(call("pair", fakeClient(textReply(JSON.stringify(fixtures.responses.pair), "pause_turn"))).promise, "unexpected_stop_reason");
});

test("a broken connection or unknown usage blocks paid retries until reconciled", async () => {
  const budget = createBudget(5);
  const broken = call("pair", fakeClient(new Error("socket hang up")), { budget });
  await assert.rejects(broken.promise, (error) => {
    assert.equal(error.code, "transport_error");
    assert.equal(typeof error.reservation, "number");
    budget.pending = error.reservation;
    return true;
  });
  assert.equal(broken.usage.length, 0);
  assert.deepEqual(broken.unknown.map(({ error, purpose, jobId }) => [error, purpose, jobId]), [["transport_error", "build", "job-7"]]);
  assert.equal(budget.state.unknownCalls, 1);
  assert.ok(budget.state.spentUsd > 0, "the worst case counts as spent");

  const retry = fakeClient(new Error("must not be sent"));
  await rejectsWith(call("pair", retry, { budget }).promise, "usage_unknown");
  assert.equal(retry.calls.length, 0);

  budget.reconcile(budget.pending, 0.02);
  assert.equal(budget.state.unknownCalls, 0);
  assert.ok(Math.abs(budget.state.spentUsd - 0.02) < 1e-12);
  await call("pair", fakeClient(textReply(JSON.stringify(fixtures.responses.pair))), { budget }).promise;

  const noUsage = call("pair", fakeClient({ ...textReply(JSON.stringify(fixtures.responses.pair)), usage: undefined }));
  await rejectsWith(noUsage.promise, "usage_unavailable");
  assert.equal(noUsage.unknown[0].error, "usage_unavailable");

  const searched = call("pair", fakeClient(textReply(JSON.stringify(fixtures.responses.pair), "end_turn", { ...fixtures.usage, server_tool_use: { web_search_requests: 1 } })));
  await rejectsWith(searched.promise, "usage_unavailable");

  const slow = fakeClient((request, { signal }) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason))));
  await rejectsWith(call("pair", slow, { settings: { ...settings, timeoutMs: 20 } }).promise, "deadline_exceeded");
});

test("nothing is paid without explicit settings, and private fields never reach the model", async () => {
  const client = fakeClient(new Error("must not be sent"));
  for (const broken of [undefined, { ...settings, model: "" }, { ...settings, tariff: undefined }, { ...settings, timeoutMs: 0 }, { ...settings, maxTokens: 1.5 }, { ...settings, tariff: { ...fixtures.tariff, effectiveOn: "2027-01-01" } }]) {
    await rejectsWith(call("pair", client, { settings: broken }).promise, "not_configured");
  }
  await rejectsWith(call("pair", client, { budget: null }).promise, "not_configured");
  await rejectsWith(call("pair", { messages: {} }).promise, "not_configured");

  for (const leak of [{ workspaceId: "ws-1" }, { supports: [{ key: "k1", note: "CEO prefers us" }] }, { nested: { jobId: "job-7" } }]) {
    const result = call("pair", client, { input: { ...fixtures.inputs.pair, ...leak } });
    await rejectsWith(result.promise, "forbidden_input");
  }
  assert.equal(client.calls.length, 0);
  await assert.rejects(call("research", client).promise, /Unknown pair stage/);
});

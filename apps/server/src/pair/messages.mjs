import { randomUUID } from "node:crypto";
import { validateUsageRecord } from "../contracts/validate.mjs";
import { buildUsageRecord, costUsd, validateTariff } from "../ops/usage.mjs";
import { getInstruction } from "./instructions.mjs";
import { getModelSchema, validateModelResponse } from "./model-schemas.mjs";

// One Messages call of a pair stage: no tools, no web, no retries, one
// structured answer or an explicit failure, and a UsageRecord for every
// response that actually came back.

const PURPOSE = { brief: "build", pair: "build", verify: "verify" };

// Fields that must never reach the model, at any depth of the input.
const FORBIDDEN_KEYS = new Set([
  "workspaceId", "workspace_id", "workspace", "jobId", "runId", "draftId", "apiKey", "authorization",
  "author", "note", "notes", "edit", "edits", "log", "logs", "prompt", "reasoning",
]);

export class PairCallError extends Error {
  constructor(code, details = {}) {
    super(code);
    this.name = "PairCallError";
    this.code = code;
    Object.assign(this, details);
  }
}

function forbiddenPath(value, path = "") {
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      const found = forbiddenPath(item, `${path}/${index}`);
      if (found) return found;
    }
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (FORBIDDEN_KEYS.has(key)) return `${path}/${key}`;
      const found = forbiddenPath(item, `${path}/${key}`);
      if (found) return found;
    }
  }
  return null;
}

// A shared spending limit for one operation, including parallel calls.
// Every call reserves its worst case before sending; an unknown outcome keeps
// the reservation and blocks further paid calls until reconciled.
export function createBudget(limitUsd) {
  if (!Number.isFinite(limitUsd) || limitUsd < 0) throw new TypeError("Budget limit must be a nonnegative amount in USD");
  let spent = 0;
  let reserved = 0;
  const open = new Map();
  const unknownCalls = new Map();
  let sequence = 0;
  return {
    get state() {
      return { limitUsd, spentUsd: spent, reservedUsd: reserved, unknownCalls: unknownCalls.size, remainingUsd: limitUsd - spent - reserved };
    },
    reserve(amount) {
      if (unknownCalls.size > 0) throw new PairCallError("usage_unknown");
      if (!Number.isFinite(amount) || amount < 0) throw new TypeError("Invalid reservation");
      if (spent + reserved + amount > limitUsd) throw new PairCallError("budget_exceeded", { needUsd: amount, remainingUsd: limitUsd - spent - reserved });
      const id = ++sequence;
      reserved += amount;
      open.set(id, amount);
      return id;
    },
    settle(id, actual) {
      const amount = open.get(id);
      if (amount === undefined) throw new TypeError("Unknown reservation");
      open.delete(id);
      reserved -= amount;
      spent += actual;
    },
    cancel(id) {
      this.settle(id, 0);
    },
    // The request may have been billed: keep the worst case as spent.
    unknown(id) {
      const amount = open.get(id);
      if (amount === undefined) throw new TypeError("Unknown reservation");
      open.delete(id);
      reserved -= amount;
      spent += amount;
      unknownCalls.set(id, amount);
    },
    // After checking the provider's usage, an operator records what was really spent.
    reconcile(id, actualUsd) {
      const amount = unknownCalls.get(id);
      if (amount === undefined) throw new TypeError("Nothing to reconcile");
      if (!Number.isFinite(actualUsd) || actualUsd < 0) throw new TypeError("Invalid amount");
      unknownCalls.delete(id);
      spent += actualUsd - amount;
    },
  };
}

// Tokens never exceed UTF-8 bytes, so the bytes of the instruction, the input
// and the output schema bound the prompt. Counting them again as a cache write
// leaves room for the provider's fixed wrapper around structured output.
function worstCaseUsd({ system, content, schema, maxTokens, tariff }) {
  const inputTokens = [system, content, JSON.stringify(schema)].reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0);
  return costUsd({ inputTokens, outputTokens: maxTokens, cacheReadTokens: 0, cacheWriteTokens: inputTokens }, tariff, 0);
}

// Current models always think, so their thinking blocks come before the answer.
// Anything else except text means a tool that was never offered.
const ANSWER_BLOCKS = new Set(["text", "thinking", "redacted_thinking"]);

function lastText(message) {
  const blocks = Array.isArray(message.content) ? message.content : [];
  if (blocks.some((block) => !ANSWER_BLOCKS.has(block.type))) return { toolUse: true };
  const texts = blocks.filter((block) => block.type === "text");
  return { text: texts.at(-1)?.text };
}

// The call used by the build stages: fixed client, settings and budget; the stage
// adds its input and the product it is about. Every known cost is saved.
export function pairCaller({ client, settings, budget, workspaceId, jobId, now, onUsage, onUnknownUsage, beforeSend }) {
  return async (args) => (await callPairStage({
    client, settings, budget, workspaceId, jobId, now, onUsage, onUnknownUsage, beforeSend, ...args,
  })).value;
}

export async function callPairStage({ stage, allowed, ...options }) {
  const purpose = PURPOSE[stage];
  if (!purpose) throw new TypeError(`Unknown pair stage: ${stage}`);
  return callModelStage({
    ...options,
    purpose,
    system: () => getInstruction(stage),
    schema: () => getModelSchema(stage),
    validate: (value) => validateModelResponse(stage, value, allowed),
  });
}

// The shared rules of one paid call without tools: explicit settings, no workspace data in the input,
// a reserved worst case, one structured answer and a UsageRecord for every response that came back.
// `system` and `schema` are read only after the settings checks; `validate` throws with `path` on a bad answer.
export async function callModelStage({
  client, purpose, system: readSystem, schema: readSchema, validate, input, settings, budget, jobId, workspaceId, productId,
  now = () => new Date(), createCallId = randomUUID, signal, beforeSend,
  onUsage = async () => {}, onUnknownUsage = async () => {},
}) {
  if (!["build", "verify"].includes(purpose)) throw new TypeError(`Unknown model purpose: ${purpose}`);
  if (typeof readSystem !== "function" || typeof readSchema !== "function" || typeof validate !== "function") {
    throw new TypeError("Stage instruction, schema and validator are required");
  }
  // Paid execution needs explicit settings: a model, an output limit, a time limit and a tariff.
  if (!settings || typeof settings.model !== "string" || !settings.model.trim() ||
      !Number.isSafeInteger(settings.maxTokens) || settings.maxTokens < 1 ||
      !Number.isSafeInteger(settings.timeoutMs) || settings.timeoutMs < 1 || !settings.tariff) {
    throw new PairCallError("not_configured");
  }
  try {
    validateTariff(settings.tariff);
  } catch {
    throw new PairCallError("not_configured");
  }
  if (settings.tariff.effectiveOn > new Date(now()).toISOString().slice(0, 10)) throw new PairCallError("not_configured");
  if (typeof client?.messages?.create !== "function") throw new PairCallError("not_configured");
  if (!budget) throw new PairCallError("not_configured");
  for (const id of [jobId, workspaceId, productId]) {
    if (typeof id !== "string" || !id.trim()) throw new TypeError("Job, workspace and product IDs are required");
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) throw new TypeError("Stage input must be an object");
  const leak = forbiddenPath(input);
  if (leak) throw new PairCallError("forbidden_input", { path: leak });

  const system = readSystem();
  const content = JSON.stringify(input);
  // The workspace and job must not reach the model under any other key either.
  if (content.includes(workspaceId) || content.includes(jobId)) throw new PairCallError("forbidden_input", { path: "" });
  const schema = readSchema();
  const request = {
    model: settings.model,
    max_tokens: settings.maxTokens,
    system,
    messages: [{ role: "user", content }],
    output_config: { format: { type: "json_schema", schema }, ...(settings.effort && { effort: settings.effort }) },
  };

  // An operation cancelled before sending costs nothing and must not block the budget.
  if (signal?.aborted) throw new PairCallError("request_aborted");
  const callId = createCallId();
  const reservation = await budget.reserve(worstCaseUsd({ system, content, schema, maxTokens: settings.maxTokens, tariff: settings.tariff }), callId);
  try {
    if (beforeSend) await beforeSend();
    if (signal?.aborted) throw new PairCallError("request_aborted");
  } catch (error) {
    await budget.cancel(reservation);
    throw error;
  }
  const timeout = AbortSignal.timeout(settings.timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;

  let message;
  try {
    // An explicit SDK timeout replaces its 10-minute default and its refusal to
    // send a long non-streaming request; our signal still enforces the limit.
    message = await client.messages.create(request, { signal: combined, timeout: settings.timeoutMs, maxRetries: 0 });
  } catch (failure) {
    budget.unknown(reservation);
    const expired = timeout.aborted || failure?.name === "APIConnectionTimeoutError";
    const error = expired ? "deadline_exceeded" : signal?.aborted ? "request_aborted" : "transport_error";
    await onUnknownUsage({ callId, at: new Date(now()).toISOString(), error, purpose, jobId, workspaceId });
    throw new PairCallError(error, { callId, reservation });
  }

  let record;
  try {
    record = buildUsageRecord({ response: message, at: now(), purpose, model: settings.model, jobId, productId, tariff: settings.tariff });
    record = validateUsageRecord({ ...record, workspaceId });
  } catch {
    budget.unknown(reservation);
    await onUnknownUsage({ callId, at: new Date(now()).toISOString(), error: "usage_unavailable", purpose, jobId, workspaceId });
    throw new PairCallError("usage_unavailable", { callId, reservation });
  }
  budget.settle(reservation, record.costUsd);
  await onUsage({ callId, record });

  // No tools are offered, so any search or fetch is a provider-side violation:
  // the known cost is recorded above, the answer is not used.
  if (record.searches !== 0 || record.fetches !== 0) throw new PairCallError("tool_use", { callId, record });

  if (message.stop_reason === "refusal" || message.stop_reason === "max_tokens") {
    throw new PairCallError(message.stop_reason, { callId, record });
  }
  const { text, toolUse } = lastText(message);
  if (toolUse) throw new PairCallError("tool_use", { callId, record });
  if (message.stop_reason !== "end_turn") throw new PairCallError("unexpected_stop_reason", { callId, record });
  if (typeof text !== "string") throw new PairCallError("invalid_json", { callId, record });

  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new PairCallError("invalid_json", { callId, record });
  }
  try {
    validate(value);
  } catch (error) {
    throw new PairCallError("schema_error", { callId, record, path: error.path });
  }
  return { value, record, callId };
}

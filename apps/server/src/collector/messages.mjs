import { randomUUID } from "node:crypto";
import { validateResearchTask } from "../contracts/validate.mjs";
import { buildUsageRecord, remainingToolBudget, validateTariff } from "../ops/usage.mjs";
import { createReadLog } from "./read-log.mjs";

const toolModes = new Set(["identify", "research", "question", "recheck"]);
const terminalErrors = new Set(["refusal", "max_tokens"]);

function messageTools({ maxSearches, maxFetches }) {
  return [
    { type: "web_search_20250305", name: "web_search", max_uses: maxSearches },
    {
      type: "web_fetch_20260309", name: "web_fetch", max_uses: maxFetches,
      allowed_callers: ["direct"], use_cache: false,
    },
  ].filter((tool) => tool.max_uses > 0);
}

function clockTime(now) {
  return new Date(now()).toISOString();
}

function deadlineSignal(deadline, now, signal) {
  const controller = new AbortController();
  let timer;
  function arm() {
    const remaining = deadline - Date.parse(clockTime(now));
    if (remaining <= 0) {
      controller.abort();
    } else {
      timer = setTimeout(arm, Math.min(remaining, 2_147_483_647));
    }
  }
  arm();
  return {
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
    close: () => clearTimeout(timer),
    expired: () => controller.signal.aborted || Date.parse(clockTime(now)) >= deadline,
  };
}

async function requestMessage(client, request, signal) {
  signal.throwIfAborted();
  const { promise: interrupted, reject } = Promise.withResolvers();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  try {
    const response = Promise.resolve().then(() => client.messages.create(request, { signal, maxRetries: 0 }));
    return await Promise.race([
      response,
      interrupted,
    ]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function toolDelta(before, after) {
  return {
    searches: after.searches - before.searches,
    fetches: after.fetches - before.fetches,
    billableSearches: after.billableSearches - before.billableSearches,
  };
}

export async function runCollectorMessages({
  client, task, prompt, model, maxTokens, tariff, verifyUrl,
  runId, jobId, scope,
  questionId = task?.questionIds?.length === 1 ? task.questionIds[0] : undefined,
  now = () => new Date(), createCallId = randomUUID, signal,
  onCallStart = async () => {}, onUsage = async () => {}, onUnknownUsage = async () => {},
}) {
  validateResearchTask(task);
  if (!toolModes.has(task.mode)) throw new TypeError("Collector does not support the selected mode");
  if (typeof client?.messages?.create !== "function") throw new TypeError("A Messages client is required");
  if (typeof model !== "string" || !model.trim() || !Number.isSafeInteger(maxTokens) || maxTokens < 1) {
    throw new TypeError("A model and positive maxTokens are required");
  }
  if (typeof prompt?.instruction !== "string" || !prompt.instruction.trim() || !prompt.input || !prompt.draftSchema) {
    throw new TypeError("A prepared public collector prompt is required");
  }
  for (const id of [runId, jobId]) {
    if (id !== undefined && (typeof id !== "string" || !id.trim())) throw new TypeError("Invalid run or job ID");
  }
  validateTariff(tariff);
  if (tariff.effectiveOn > clockTime(now).slice(0, 10)) throw new RangeError("Tariff is not yet effective");

  const recheck = task.mode === "recheck";
  const budget = { ...task.budget, ...(recheck && { maxSearches: 0 }) };
  const used = { searches: 0, fetches: 0 };
  const readSections = task.mode === "identify" ? [1] : [
    ...(task.sections ?? []),
    ...(prompt.input.questions ?? []).map(({ section }) => section),
    ...(recheck ? prompt.input.claims ?? [] : []).map(({ section }) => section),
  ];
  const log = createReadLog({
    verifyUrl, allowedUrls: recheck ? task.sources.map(({ url }) => url) : undefined,
    scope: scope ?? [...new Set(readSections.map(String))], questionId,
  });
  const conversation = [{ role: "user", content: JSON.stringify(prompt.input) }];
  const request = {
    model,
    max_tokens: maxTokens,
    system: prompt.instruction,
    tools: messageTools(budget),
    output_config: { format: { type: "json_schema", schema: prompt.draftSchema } },
  };

  const deadline = deadlineSignal(Date.parse(budget.deadline), now, signal);
  const interruption = () => deadline.expired() ? "deadline_exceeded" : deadline.signal.aborted ? "request_aborted" : null;
  let usageUnknown = false;
  let previousPause = false;
  let view = log.snapshot();
  // Calls still waiting for a result may run on the provider side, so they reduce the proven remainder.
  // Provider usage may already include such a call, hence the maximum instead of a sum.
  const committed = ({ searches, fetches, pendingSearches, pendingFetches }) => ({
    searches: Math.max(used.searches, searches + pendingSearches),
    fetches: Math.max(used.fetches, fetches + pendingFetches),
  });
  const result = (message, error) => {
    const finished = log.finish();
    return {
      message, error, log: finished,
      remainingBudget: remainingToolBudget(budget, committed(finished.toolCalls)),
      usageUnknown,
    };
  };

  try {
    for (;;) {
      let stopped = interruption();
      if (stopped) return result(null, stopped);
      const callId = createCallId();
      await onCallStart({ callId, at: clockTime(now) });
      stopped = interruption();
      if (stopped) return result(null, stopped);
      const startedAt = clockTime(now);

      let message;
      try {
        message = await requestMessage(client, { ...request, messages: [...conversation] }, deadline.signal);
      } catch {
        const error = interruption() ?? "transport_error";
        usageUnknown = true;
        await onUnknownUsage({ callId, at: clockTime(now), error });
        return result(null, error);
      }

      const finishedAt = clockTime(now);
      const previous = view;
      view = await log.append(message, { startedAt, finishedAt, signal: deadline.signal });
      const toolCalls = toolDelta(previous.toolCalls, view.toolCalls);
      let record;
      try {
        record = buildUsageRecord({
          response: message, at: finishedAt, purpose: task.mode, model, runId, jobId,
          productId: task.productId, toolCalls, tariff,
        });
      } catch {
        used.searches += toolCalls.searches;
        used.fetches += toolCalls.fetches;
        usageUnknown = true;
        await onUnknownUsage({ callId, at: finishedAt, error: "usage_unavailable" });
        return result(null, "usage_unavailable");
      }
      used.searches += record.searches;
      used.fetches += record.fetches;
      await onUsage({ callId, at: finishedAt, record });

      stopped = interruption();
      if (stopped) return result(null, stopped);
      const spent = committed(view.toolCalls);
      if (spent.searches > budget.maxSearches || spent.fetches > budget.maxFetches) return result(null, "tool_budget_exceeded");
      if (message.stop_reason === "end_turn") return result(message, null);
      if (terminalErrors.has(message.stop_reason)) return result(null, message.stop_reason);
      if (message.stop_reason !== "pause_turn") return result(null, "unexpected_stop_reason");
      if (spent.searches === budget.maxSearches && spent.fetches === budget.maxFetches) return result(null, "budget_exhausted");

      const pending = ({ pendingSearches, pendingFetches }) => pendingSearches + pendingFetches;
      const progressed = record.searches > 0 || record.fetches > 0 ||
        view.attempts.length > previous.attempts.length || pending(view.toolCalls) > pending(previous.toolCalls);
      if (previousPause && !progressed) return result(null, "pause_without_progress");
      previousPause = true;
      conversation.push({ role: "assistant", content: message.content });
    }
  } finally {
    deadline.close();
  }
}

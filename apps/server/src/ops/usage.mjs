import { validateUsageRecord } from "../contracts/validate.mjs";
import { withTransaction } from "../db/pool.mjs";

const tokenRates = [
  ["inputTokens", "inputUsdPerMillion"],
  ["outputTokens", "outputUsdPerMillion"],
  ["cacheReadTokens", "cacheReadUsdPerMillion"],
  ["cacheWriteTokens", "cacheWriteUsdPerMillion"],
];

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validateTariff(tariff) {
  if (!isDate(tariff?.effectiveOn)) throw new TypeError("Tariff effectiveOn must be a calendar date");
  for (const rate of [...tokenRates.map(([, key]) => key), "searchUsdPerThousand"]) {
    if (!Number.isFinite(tariff[rate]) || tariff[rate] < 0) {
      throw new TypeError(`Tariff ${rate} must be a finite nonnegative amount in USD`);
    }
  }
  return tariff;
}

export function costUsd(counts, tariff, billableSearches) {
  validateTariff(tariff);
  counter(billableSearches, "billable searches");

  let tokenCost = 0;
  for (const [counter, rate] of tokenRates) {
    if (!Number.isSafeInteger(counts[counter]) || counts[counter] < 0) {
      throw new TypeError(`Invalid ${counter}`);
    }
    tokenCost += counts[counter] * tariff[rate] / 1_000_000;
  }
  const total = tokenCost + billableSearches * tariff.searchUsdPerThousand / 1_000;
  if (!Number.isFinite(total)) throw new RangeError("Cost exceeds the supported range");
  return total;
}

function counter(value, name) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(`Invalid ${name}`);
  return value;
}

export function responseCounts(response, toolCalls = {}) {
  const usage = response?.usage;
  if (!usage) throw new TypeError("A response with provider usage is required");

  const reportedSearches = counter(usage.server_tool_use?.web_search_requests ?? 0, "reported searches");
  const reportedFetches = counter(usage.server_tool_use?.web_fetch_requests ?? 0, "reported fetches");
  const counts = {
    inputTokens: counter(usage.input_tokens, "input tokens"),
    outputTokens: counter(usage.output_tokens, "output tokens"),
    cacheReadTokens: counter(usage.cache_read_input_tokens ?? 0, "cache read tokens"),
    cacheWriteTokens: counter(usage.cache_creation_input_tokens ?? 0, "cache write tokens"),
    searches: Math.max(reportedSearches, counter(toolCalls.searches ?? 0, "observed searches")),
    fetches: Math.max(reportedFetches, counter(toolCalls.fetches ?? 0, "observed fetches")),
  };
  return { counts, billableSearches: toolCalls.billableSearches ?? reportedSearches };
}

export function remainingToolBudget(budget, used) {
  return {
    deadline: budget.deadline,
    maxSearches: Math.max(0, budget.maxSearches - counter(used.searches, "used searches")),
    maxFetches: Math.max(0, budget.maxFetches - counter(used.fetches, "used fetches")),
  };
}

export function buildUsageRecord({
  response, at, purpose, model, runId, jobId, productId, toolCalls, tariff,
}) {
  const { counts, billableSearches } = responseCounts(response, toolCalls);
  const timestamp = new Date(at).toISOString();
  const cost = costUsd(counts, tariff, billableSearches);
  if (tariff.effectiveOn > timestamp.slice(0, 10)) {
    throw new RangeError("Tariff is not yet effective");
  }
  return validateUsageRecord({
    at: timestamp, purpose, model: response.model ?? model, ...counts, batch: false, costUsd: cost,
    ...(runId === undefined ? {} : { runId }),
    ...(jobId === undefined ? {} : { jobId }),
    ...(productId === undefined ? {} : { productId }),
  });
}

function requireAttemptId(attemptId) {
  if (typeof attemptId !== "string" || !attemptId.trim()) throw new TypeError("A local call ID is required");
}

export async function markUnknownUsage(pool, runId, attemptId) {
  requireAttemptId(attemptId);
  return withTransaction(pool, async (client) => {
    await client.query("SELECT id FROM ops.collector_run WHERE id = $1 FOR UPDATE", [runId]);
    const { rowCount } = await client.query(
      `UPDATE ops.collector_run
       SET unknown_usage_attempts = array_append(unknown_usage_attempts, $2)
       WHERE id = $1 AND NOT ($2 = ANY(unknown_usage_attempts))
         AND NOT EXISTS (SELECT FROM ops.usage WHERE attempt_id = $2)`,
      [runId, attemptId],
    );
    return rowCount === 1;
  });
}

export async function saveUsage(pool, attemptId, record) {
  requireAttemptId(attemptId);
  validateUsageRecord(record);
  return withTransaction(pool, async (client) => {
    let jobId = record.jobId;
    if (record.runId !== undefined) {
      // Lock in the same order as a job deletion with ON DELETE SET NULL.
      await client.query(
        `SELECT id FROM ops.job
         WHERE id = (SELECT job_id FROM ops.collector_run WHERE id = $1) FOR KEY SHARE`,
        [record.runId],
      );
      const { rows: [run] } = await client.query(
        "SELECT job_id, task FROM ops.collector_run WHERE id = $1 FOR UPDATE",
        [record.runId],
      );
      if (
        !run || (record.jobId !== undefined && run.task.taskId !== record.jobId) ||
        run.task.productId !== record.productId || run.task.mode !== record.purpose
      ) {
        throw new Error("Usage record does not match its collector run");
      }
      jobId = run.job_id;
    }
    const { rowCount } = await client.query(
      `INSERT INTO ops.usage (attempt_id, run_id, job_id, at, purpose, product_id, record)
       VALUES ($1, $2, (SELECT id FROM ops.job WHERE id = $3), $4, $5, $6, $7)
       ON CONFLICT (attempt_id) DO NOTHING`,
      [attemptId, record.runId, jobId, record.at, record.purpose, record.productId, record],
    );
    if (rowCount === 0) {
      const { rows: [saved] } = await client.query(
        "SELECT record = $2::jsonb AS same FROM ops.usage WHERE attempt_id = $1",
        [attemptId, record],
      );
      if (!saved?.same) throw new Error("Call ID already has a different usage record");
    }
    if (record.runId !== undefined) {
      await client.query(
        "UPDATE ops.collector_run SET unknown_usage_attempts = array_remove(unknown_usage_attempts, $2) WHERE id = $1",
        [record.runId, attemptId],
      );
    }
    return rowCount === 1;
  });
}

export async function summarizeUsage(pool, { runId = null, jobId = null, productId = null, purpose = null } = {}) {
  const { rows: [summary] } = await pool.query(
    `WITH recorded AS (
       SELECT count(*) AS calls,
              coalesce(sum((u.record ->> 'searches')::numeric), 0) AS searches,
              coalesce(sum((u.record ->> 'fetches')::numeric), 0) AS fetches,
              coalesce(sum((u.record ->> 'costUsd')::numeric), 0) AS usd
       FROM ops.usage u
       LEFT JOIN ops.collector_run r ON r.id = u.run_id
       WHERE ($1::text IS NULL OR u.run_id = $1)
         AND ($2::text IS NULL OR coalesce(u.job_id, u.record ->> 'jobId', r.task ->> 'taskId') = $2)
         AND ($3::text IS NULL OR u.product_id = $3) AND ($4::text IS NULL OR u.purpose = $4)
     ), unknown AS (
       SELECT coalesce(sum(cardinality(unknown_usage_attempts)), 0) AS calls
       FROM ops.collector_run
       WHERE ($1::text IS NULL OR id = $1) AND ($2::text IS NULL OR (task ->> 'taskId') = $2)
         AND ($3::text IS NULL OR (task ->> 'productId') = $3)
         AND ($4::text IS NULL OR (task ->> 'mode') = $4)
     )
     SELECT recorded.*, unknown.calls AS unknown_calls FROM recorded CROSS JOIN unknown`,
    [runId, jobId, productId, purpose],
  );
  return {
    knownCalls: Number(summary.calls), unknownCalls: Number(summary.unknown_calls),
    searches: Number(summary.searches), fetches: Number(summary.fetches), knownCostUsd: Number(summary.usd),
  };
}

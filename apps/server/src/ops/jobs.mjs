import { createHash } from "node:crypto";
import { validateResearchTask } from "../contracts/validate.mjs";
import { withTransaction } from "../db/pool.mjs";

const reasons = new Set(["initial", "preview", "question", "nightly", "discover"]);
const defaultLeaseMs = 30_000;

function workKey(task, exactIdentify) {
  if (task.mode === "identify") {
    const { url } = task.target;
    const target = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    return exactIdentify ? JSON.stringify(["identify-url", target.href])
      : JSON.stringify(["identify", target.hostname.toLowerCase().replace(/\.$/, "")]);
  }
  return JSON.stringify([
    task.mode,
    task.productId,
    [...new Set(task.sections)].sort((a, b) => a - b),
    [...new Set(task.questionIds)].sort(),
    [...new Set(task.sources?.map(({ sourceId }) => sourceId))].sort(),
  ]);
}

function compactKey(scope) {
  return Buffer.byteLength(scope) > 2000
    ? `research:${createHash("sha256").update(scope).digest("hex")}`
    : scope;
}

function instant(value) {
  return new Date(value).toISOString();
}

function futureLease(now, leaseMs) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) {
    throw new TypeError("Lease duration must be a positive number of milliseconds");
  }
  return instant(Date.parse(instant(now)) + leaseMs);
}

// `pool` may also be a pooled client inside an open transaction (it has `release`): the job is then written
// in that transaction, so a caller can enqueue atomically with its own rows.
export async function enqueueJob(pool, task, { reason, now = new Date(), runAfter = now, exactIdentify = false }) {
  validateResearchTask(task);
  if (!reasons.has(reason)) throw new TypeError("Unknown research reason");
  if (task.mode === "discover") throw new Error("Discover is not available");
  if (exactIdentify && task.mode !== "identify") throw new TypeError("Exact scope requires identify");
  const scope = workKey(task, exactIdentify);
  // Exact question lists can exceed the B-tree index entry size. Keep the
  // entire scope in the payload and use a compact key for large entries.
  const key = compactKey(scope);
  const keys = key === scope ? [key] : [key, scope];
  const hostScope = workKey(task, false);
  const sharedKey = task.mode === "identify" ? compactKey(workKey(task, !exactIdentify)) : key;
  const at = instant(now);
  const inTransaction = typeof pool.release === "function" ? (work) => work(pool) : (work) => withTransaction(pool, work);
  return inTransaction(async (client) => {
    const locks = [`request:${task.taskId}`, `work:${hostScope}`].sort();
    for (const lock of locks) {
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 271))", [lock]);
    }
    const { rows: [existing] } = await client.query(
      "SELECT * FROM ops.job WHERE request_ids @> ARRAY[$1]::text[]",
      [task.taskId],
    );
    if (existing) return existing;

    await client.query(
      `UPDATE ops.job SET status = 'failed', finished_at = $2, error = 'deadline_exceeded'
       WHERE work_key = ANY($1) AND status = 'queued' AND deadline <= $2`,
      [[...keys, sharedKey], at],
    );
    const { rows: [active] } = await client.query(
      `SELECT id FROM ops.job WHERE status IN ('queued', 'running')
        AND (work_key = ANY($1) OR (
          work_key = $2 AND deadline > $3 AND payload #>> '{target,url}' = $4
        ))
        ORDER BY (work_key = ANY($1)) DESC, id LIMIT 1 FOR UPDATE`,
      [keys, sharedKey, at, task.target?.url ?? null],
    );
    if (active) {
      const { rows: [job] } = await client.query(
        `UPDATE ops.job
         SET request_ids = array_append(request_ids, $2),
             priority = CASE WHEN $3 = 'interactive' THEN $3 ELSE priority END,
             payload = CASE WHEN $3 = 'interactive' THEN jsonb_set(payload, '{priority}', to_jsonb($3::text)) ELSE payload END
         WHERE id = $1 RETURNING *`,
        [active.id, task.taskId, task.priority],
      );
      return job;
    }

    const { rows: [job] } = await client.query(
      `INSERT INTO ops.job (
         id, kind, payload, priority, run_after, deadline, idempotency_key,
         request_ids, work_key, reason, created_at
       ) VALUES ($1, 'research', $2, $3, $4, $5, $6, ARRAY[$1]::text[], $7, $8, $9) RETURNING *`,
      [task.taskId, task, task.priority, instant(runAfter), task.budget.deadline,
        JSON.stringify([key, task.taskId]), key, reason, at],
    );
    return job;
  });
}

export async function getJob(pool, taskId) {
  const { rows: [job] } = await pool.query(
    "SELECT * FROM ops.job WHERE request_ids @> ARRAY[$1]::text[]",
    [taskId],
  );
  return job ?? null;
}

// Cleanup and the initial capture that schedules it must survive worker downtime.
const previewLifecycleJob = "(kind = 'preview_cleanup' OR (kind = 'preview' AND payload ->> 'action' = 'start'))";

// `kinds` keeps research workers on research jobs; private preview work is claimed by its own worker.
export async function claimJob(pool, { now = new Date(), leaseMs = defaultLeaseMs, jobId = null, kinds = ["research"], rebuildWorkspaceKind = null } = {}) {
  if (!Array.isArray(kinds) || kinds.length === 0) throw new TypeError("Job kinds are required");
  const at = instant(now);
  return withTransaction(pool, async (client) => {
    await client.query(
      `WITH expired AS (
        SELECT id FROM ops.job
        WHERE status = 'queued' AND kind <> 'rebuild' AND NOT ${previewLifecycleJob}
          AND deadline <= $1 AND ($2::text IS NULL OR id = $2) AND kind = ANY($3::text[])
        FOR UPDATE SKIP LOCKED
      )
      UPDATE ops.job AS j SET status = 'failed', finished_at = $1, error = 'deadline_exceeded'
      FROM expired WHERE j.id = expired.id`,
      [at, jobId, kinds],
    );
    // Expired running jobs can still be reclaimed to recover a committed receipt.
    const { rows: [job] } = await client.query(
      `WITH candidate AS (
        SELECT j.id FROM ops.job j
        WHERE ((status = 'queued' AND run_after <= $1 AND (deadline > $1 OR kind = 'rebuild' OR ${previewLifecycleJob})
                AND (kind <> 'rebuild' OR NOT EXISTS (
                  SELECT 1 FROM ops.job running WHERE running.kind = 'rebuild' AND running.workspace_id = j.workspace_id
                    AND running.status = 'running'
                )))
               OR (status = 'running' AND lease_until <= $1)
               OR (status = 'failed' AND error = 'deadline_exceeded' AND ${previewLifecycleJob}))
          AND ($3::text IS NULL OR id = $3) AND kind = ANY($4::text[])
          AND (j.kind <> 'rebuild' OR j.rebuild_workspace_kind = $5::text)
        ORDER BY (priority = 'interactive') DESC, run_after, id
        FOR UPDATE SKIP LOCKED LIMIT 1
      )
      UPDATE ops.job AS j SET status = 'running', attempts = j.attempts + 1, lease_until = $2, finished_at = NULL,
        error = CASE WHEN j.status = 'failed' THEN NULL ELSE j.error END
      FROM candidate WHERE j.id = candidate.id RETURNING j.*`,
      [at, futureLease(at, leaseMs), jobId, kinds, rebuildWorkspaceKind],
    );
    return job ?? null;
  });
}

export async function renewClaim(pool, claim, { now = new Date(), leaseMs = defaultLeaseMs } = {}) {
  const at = instant(now);
  const { rowCount } = await pool.query(
    `UPDATE ops.job SET lease_until = greatest(lease_until, $4)
     WHERE id = $1 AND attempts = $2 AND status = 'running' AND lease_until > $3`,
    [claim.id, claim.attempts, at, futureLease(at, leaseMs)],
  );
  return rowCount === 1;
}

export async function finishJob(pool, claim, { status, result = null, error = null, now = new Date() }) {
  if (status !== "done" && status !== "failed") throw new TypeError("Invalid terminal status");
  const { rowCount } = await pool.query(
    `UPDATE ops.job SET status = $4, lease_until = NULL, finished_at = $3, result = $5, error = $6
     WHERE id = $1 AND attempts = $2 AND status = 'running' AND lease_until > $3`,
    [claim.id, claim.attempts, instant(now), status, result, error],
  );
  return rowCount === 1;
}

export async function retryJob(pool, claim, { now = new Date(), runAfter, error = null }) {
  const at = instant(now);
  const next = instant(runAfter);
  if (next < at) throw new RangeError("Retry time must not precede the current time");
  const { rowCount } = await pool.query(
    `UPDATE ops.job SET status = 'queued', lease_until = NULL, run_after = $4, error = $5
     WHERE id = $1 AND attempts = $2 AND status = 'running' AND lease_until > $3 AND deadline > $4`,
    [claim.id, claim.attempts, at, next, error],
  );
  return rowCount === 1;
}

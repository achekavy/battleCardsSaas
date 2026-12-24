import { randomUUID } from "node:crypto";
import { validateResearchTask } from "../contracts/validate.mjs";

export async function beginRun(pool, claim, {
  collector, task = claim.payload, now = new Date(), generateId = randomUUID,
}) {
  validateResearchTask(task);
  if (task.taskId !== claim.id || typeof collector !== "string" || !collector.trim()) {
    throw new TypeError("Research run must match its claimed job and name a collector");
  }
  const { rows: [run] } = await pool.query(
    `INSERT INTO ops.collector_run (
      id, job_id, claim_number, batch_id, collector, task, reason, status, started_at
    )
    SELECT $4, j.id, j.attempts, $5, $6, $7, j.reason, 'running', $3
    FROM ops.job j
    WHERE j.id = $1 AND j.attempts = $2 AND j.status = 'running' AND j.lease_until > $3
      AND j.deadline > $3
      AND (j.payload - 'budget' - 'priority') = ($7::jsonb - 'budget' - 'priority')
      AND j.deadline = ($7::jsonb -> 'budget' ->> 'deadline')::timestamptz
      AND (j.payload -> 'budget' ->> 'maxSearches')::numeric >= ($7::jsonb -> 'budget' ->> 'maxSearches')::numeric
      AND (j.payload -> 'budget' ->> 'maxFetches')::numeric >= ($7::jsonb -> 'budget' ->> 'maxFetches')::numeric
    FOR UPDATE OF j
    ON CONFLICT (job_id, claim_number) DO NOTHING RETURNING *`,
    [claim.id, claim.attempts, new Date(now).toISOString(), generateId(), generateId(), collector, task],
  );
  return run ?? null;
}

export async function listRuns(pool, jobId) {
  const { rows } = await pool.query(
    "SELECT * FROM ops.collector_run WHERE job_id = $1 ORDER BY claim_number DESC",
    [jobId],
  );
  return rows;
}

export async function finishRun(pool, runId, { status, error = null, now = new Date() }) {
  if (!["done", "failed", "incomplete"].includes(status)) throw new TypeError("Invalid terminal run status");
  const { rowCount } = await pool.query(
    `UPDATE ops.collector_run SET status = $2, finished_at = $3, error = $4
     WHERE id = $1 AND status = 'running'`,
    [runId, status, new Date(now).toISOString(), error],
  );
  return rowCount === 1;
}

export async function findAcceptedRun(pool, jobId, readReceipt) {
  for (const run of await listRuns(pool, jobId)) {
    const receipt = await readReceipt(run.batch_id, run.id);
    if (receipt) return { run, receipt };
  }
  return null;
}

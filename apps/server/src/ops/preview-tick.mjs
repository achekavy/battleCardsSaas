import { cleanAdmission } from "./preview-admission.mjs";

// The minute tick of the preview service («Расписание»). Repeatable and safe to run twice at once:
// it only removes expired short-lived rows and reports the state of the queue. Ready jobs are claimed
// continuously by the worker; overdue deferred starts are simply ready jobs after a restart.

export async function previewTick({ ops }, { databaseNow = null, now = databaseNow } = {}) {
  const cleaned = await cleanAdmission(ops, { now: databaseNow });
  await ops.query("SELECT ops.clean_preview_jobs(coalesce($1::timestamptz, clock_timestamp()))", [databaseNow]);
  // A completed night_start can have a still-running preview continuation.
  const { rows: [queue] } = await ops.query(`
    WITH clock AS MATERIALIZED (SELECT coalesce($1::timestamptz, clock_timestamp()) AS at)
    SELECT
      count(*) FILTER (WHERE status = 'queued' AND run_after <= at - interval '1 minute')::int AS overdue,
      count(*) FILTER (WHERE status = 'running' AND lease_until <= at)::int AS expired_leases,
      count(DISTINCT j.workspace_id) FILTER (WHERE j.kind = 'preview' AND j.payload ->> 'action' = 'night_start'
        AND j.run_after + interval '4 hours' <= at
        AND (j.status IN ('queued', 'running') OR (j.status = 'done' AND EXISTS (
          SELECT 1 FROM ops.job next WHERE next.kind = 'preview' AND next.workspace_id = j.workspace_id
            AND next.status IN ('queued', 'running') AND (next.payload->>'step')::int > (j.payload->>'step')::int
        ))))::int AS night_delayed
    FROM ops.job j CROSS JOIN clock
  `, [now === null ? null : new Date(now).toISOString()]);
  return { cleaned, overdue: queue.overdue, expiredLeases: queue.expired_leases, nightDelayed: queue.night_delayed };
}

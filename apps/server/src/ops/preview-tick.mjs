import { cleanAdmission } from "./preview-admission.mjs";

// The minute tick of the preview service («Расписание»). Repeatable and safe to run twice at once:
// it only removes expired short-lived rows and reports the state of the queue. Ready jobs are claimed
// continuously by the worker; overdue deferred starts are simply ready jobs after a restart.

export async function previewTick({ ops }, { databaseNow = null, now = databaseNow } = {}) {
  const cleaned = await cleanAdmission(ops, { now: databaseNow });
  // Report against the latest 06:00 UTC cutoff, including before the next day's cutoff.
  const { rows: [queue] } = await ops.query(`
    WITH clock AS MATERIALIZED (SELECT coalesce($1::timestamptz, clock_timestamp()) AS at)
    SELECT
      count(*) FILTER (WHERE status = 'queued' AND run_after <= at - interval '1 minute')::int AS overdue,
      count(*) FILTER (WHERE status = 'running' AND lease_until <= at)::int AS expired_leases,
      count(*) FILTER (WHERE kind = 'preview' AND payload ->> 'action' = 'night_start'
                       AND status IN ('queued', 'running')
                       AND run_after <= date_trunc('day', at - interval '6 hours', 'UTC') + interval '2 hours')::int AS night_delayed
    FROM ops.job CROSS JOIN clock
  `, [now === null ? null : new Date(now).toISOString()]);
  return { cleaned, overdue: queue.overdue, expiredLeases: queue.expired_leases, nightDelayed: queue.night_delayed };
}

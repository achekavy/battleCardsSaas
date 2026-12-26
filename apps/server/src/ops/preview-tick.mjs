import { cleanAdmission } from "./preview-admission.mjs";

// The minute tick of the preview service («Расписание»). Repeatable and safe to run twice at once:
// it only removes expired short-lived rows and reports the state of the queue. Ready jobs are claimed
// continuously by the worker; overdue deferred starts are simply ready jobs after a restart.

function todayAt(now, hour) {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), hour);
}

export async function previewTick({ ops }, { now = new Date(), databaseNow = null } = {}) {
  const at = new Date(now);
  const cleaned = await cleanAdmission(ops, { now: databaseNow });
  // A night start still waiting at 06:00 UTC is a delay to report, never a success.
  const nightCheck = at.getTime() >= todayAt(at, 6);
  const { rows: [queue] } = await ops.query(`
    SELECT
      count(*) FILTER (WHERE status = 'queued' AND run_after <= $1::timestamptz - interval '1 minute')::int AS overdue,
      count(*) FILTER (WHERE status = 'running' AND lease_until <= $1)::int AS expired_leases,
      count(*) FILTER (WHERE $3 AND kind = 'preview' AND payload ->> 'action' = 'night_start'
                       AND status IN ('queued', 'running') AND run_after <= $2)::int AS night_delayed
    FROM ops.job
  `, [at.toISOString(), new Date(todayAt(at, 2)).toISOString(), nightCheck]);
  return { cleaned, overdue: queue.overdue, expiredLeases: queue.expired_leases, nightDelayed: queue.night_delayed };
}

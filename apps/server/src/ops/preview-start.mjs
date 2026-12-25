import { createHash } from "node:crypto";
import { withTransaction } from "../db/pool.mjs";
import { lockHosts, lookupUrl } from "../registry/lookup.mjs";
import { enqueueJob, getJob } from "./jobs.mjs";

// The daily ceiling of new root research («Дневной потолок и ночь»).
// The unit is one new identify per normalized host and UTC day; known products, joins of an
// active identify and attempts of the same work never take a slot. Over the ceiling a new host
// waits for the next 02:00 UTC. The ceiling lives in the existing queue, there is no second queue.

const dayLockNamespace = 1945319411;
const nightHourUtc = 2;

/** The next 02:00 UTC strictly after `now`: 01:59 → today 02:00, 02:00 or later → tomorrow. */
export function nextNight(now) {
  const at = new Date(now);
  const night = Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate(), nightHourUtc);
  return new Date(night > at.getTime() ? night : night + 24 * 3_600_000);
}

function hostOf(url) {
  return new URL(url).hostname.toLowerCase().replace(/\.$/, "");
}

export function hostHash(host) {
  return createHash("sha256").update(host, "utf8").digest();
}

function known(found) {
  return found.state === "found" || found.state === "candidates";
}

/**
 * Starts research for a verified public URL of a preview.
 * - Known in the registry (before or after the host lock): { state: "found" | "candidates", ... } — no slot.
 * - An active identify for this host exists: join it — { state: "identifying", jobId, joined: true }, no slot.
 * - A new host within today's ceiling: one identify and one slot, committed together.
 * - Over the ceiling (and not `night`): nothing is written — { state: "deferred", deferredUntil }.
 * `night: true` is the 02:00 start of deferred previews: the ceiling is not applied again.
 * `kb` reads the registry; `ops` (ops_worker) owns the queue and the slots.
 */
export async function startPreviewResearch({ kb, ops }, { url, taskId, budget, priority }, { dailyCeiling, now = new Date(), night = false }) {
  if (!Number.isSafeInteger(dailyCeiling) || dailyCeiling < 0) throw new TypeError("A daily ceiling of new research is required");
  // Check out the registry reader before taking the host lock: waiting for a pooled connection while
  // holding the lock deadlocks with a registry writer that holds the last one and waits for the lock.
  const reader = await kb.connect();
  let broken = false;
  try {
    return await decide(reader, ops, { url, taskId, budget, priority }, { dailyCeiling, now, night });
  } catch (error) {
    broken = true;
    throw error;
  } finally {
    reader.release(broken);
  }
}

async function decide(reader, ops, { url, taskId, budget, priority }, { dailyCeiling, now, night }) {
  const before = await lookupUrl(reader, url);
  if (known(before)) return before;

  const host = hostOf(url);
  const at = new Date(now);
  const utcDay = at.toISOString().slice(0, 10);
  return withTransaction(ops, async (tx) => {
    // The registry takes the same host lock when it records an identify result.
    await lockHosts(tx, [host]);
    const after = await lookupUrl(reader, url);
    if (known(after)) return after;
    // A repeat of a request that already has its job (also after the UTC day changed) is not a new start.
    const existing = await getJob(tx, taskId);
    if (existing) return { state: "identifying", jobId: existing.id, joined: existing.id !== taskId };

    // One decision per UTC day at a time, so two hosts cannot both take the last slot.
    await tx.query("SELECT pg_catalog.pg_advisory_xact_lock($1, pg_catalog.hashtext($2))", [dayLockNamespace, utcDay]);
    await tx.query("SAVEPOINT preview_start");
    const job = await enqueueJob(tx, {
      taskId, mode: "identify", target: { url }, budget, priority: night ? "background" : priority,
    }, { reason: "preview", now: at });
    if (job.id !== taskId) return { state: "identifying", jobId: job.id, joined: true };
    if (night) return { state: "identifying", jobId: job.id, joined: false };

    const hash = hostHash(host);
    const { rowCount: startedToday } = await tx.query(
      "SELECT 1 FROM ops.preview_daily_start WHERE utc_day = $1 AND host_hash = $2",
      [utcDay, hash],
    );
    if (startedToday === 0) {
      const { rows: [{ starts }] } = await tx.query(
        "SELECT count(*)::int AS starts FROM ops.preview_daily_start WHERE utc_day = $1",
        [utcDay],
      );
      if (starts >= dailyCeiling) {
        await tx.query("ROLLBACK TO SAVEPOINT preview_start");
        return { state: "deferred", deferredUntil: nextNight(at).toISOString() };
      }
      await tx.query(
        "INSERT INTO ops.preview_daily_start (utc_day, host_hash, started_at) VALUES ($1, $2, $3)",
        [utcDay, hash, at.toISOString()],
      );
    }
    return { state: "identifying", jobId: job.id, joined: false };
  });
}

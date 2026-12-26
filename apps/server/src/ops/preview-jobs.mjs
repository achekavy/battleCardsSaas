import { claimJob } from "./jobs.mjs";

// Private preview jobs in the shared queue: a trusted workspace ID, the step version and an action name.
// The key of a job is (workspace, step, action), so enqueuing the same continuation twice is a no-op.
export const PREVIEW_KINDS = Object.freeze(["preview", "preview_cleanup"]);
export const PREVIEW_CREATION_WINDOW_MS = 10_000;
const previewActions = new Set(["start", "identify", "choice_wake", "night_start", "search"]);

export function validatePreviewAction(action, kind = "preview") {
  if (kind === "preview_cleanup" ? action !== "cleanup" : !previewActions.has(action)) {
    throw new TypeError("Invalid preview action");
  }
}

function iso(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new TypeError("Invalid time");
  return date.toISOString();
}

export function previewJobKey(workspaceId, step, action) {
  return JSON.stringify(["preview", workspaceId, step, action]);
}

/**
 * Adds one preview job, or returns the existing one with the same key.
 * `db` is a pool or a pooled client inside an open transaction.
 */
export async function enqueuePreviewJob(db, { workspaceId, kind = "preview", step, action, runAfter, deadline, priority = "interactive", now = new Date() }) {
  if (!PREVIEW_KINDS.includes(kind)) throw new TypeError("Unknown preview job kind");
  if (typeof workspaceId !== "string" || !workspaceId) throw new TypeError("A trusted workspace ID is required");
  if (!Number.isSafeInteger(step) || step < 0) throw new TypeError("Invalid step");
  validatePreviewAction(action, kind);
  if (!["interactive", "background"].includes(priority)) throw new TypeError("Invalid priority");
  const key = previewJobKey(workspaceId, step, action);
  const id = `preview:${workspaceId}:${step}:${action}`;
  const { rows: [created] } = await db.query(`
    INSERT INTO ops.job (id, kind, payload, workspace_id, priority, run_after, deadline, idempotency_key, request_ids, work_key, reason, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, ARRAY[$1]::text[], $8, 'preview', $9)
    ON CONFLICT (idempotency_key) DO NOTHING
    RETURNING *
  `, [id, kind, { step, action }, workspaceId, priority, iso(runAfter), iso(deadline), key, iso(now)]);
  if (created) return created;
  const { rows: [existing] } = await db.query("SELECT * FROM ops.job WHERE idempotency_key = $1", [key]);
  return existing;
}

/** Makes a delayed queued job available now (after the preview rows are committed). */
export async function releasePreviewJob(db, jobId, { now = new Date() } = {}) {
  const { rowCount } = await db.query(
    "UPDATE ops.job SET run_after = $2 WHERE id = $1 AND status = 'queued' AND run_after > $2",
    [jobId, iso(now)],
  );
  return rowCount === 1;
}

export function claimPreviewJob(pool, options = {}) {
  return claimJob(pool, { ...options, kinds: [...PREVIEW_KINDS] });
}

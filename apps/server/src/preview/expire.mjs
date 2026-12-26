import { withWorkspace } from "../db/workspace.mjs";
import { finishJob, renewClaim } from "../ops/jobs.mjs";
import { enqueuePreviewJob } from "../ops/preview-jobs.mjs";

// Cleanup of one preview («Срок и удаление»). Under the job's workspace context the root and the
// link are locked in the same order as an opening; the expiry is checked after the wait.
// Extended: the cleanup moves to the new expiry. Expired: the root is deleted and every private row of
// this preview goes with it (all ws tables reference the root ON DELETE CASCADE). Repeating is harmless.

const day = 24 * 3_600_000;

/**
 * @param claim a claimed `preview_cleanup` job.
 * @param databaseNow replaces the database clock in tests only.
 */
export async function expirePreview({ ws, ops }, claim, { now = () => new Date(), databaseNow = null } = {}) {
  const workspaceId = claim.workspace_id;
  const decision = await withWorkspace(ws, workspaceId, async (client) => {
    const { rows: [root] } = await client.query(`
      SELECT kind FROM ws.workspace WHERE id = ws.current_workspace_id() FOR UPDATE
    `);
    if (root?.kind === "preview") {
      await client.query("SELECT 1 FROM ws.access_link WHERE workspace_id = ws.current_workspace_id() FOR UPDATE");
    }
    if (!await renewClaim(ops, claim, { now: now() })) return { outcome: "lost_claim" };
    if (!root) return { outcome: "gone" };
    // A company is never removed by a preview job, whatever the queue says.
    if (root.kind !== "preview") return { outcome: "not_preview" };
    const { rows: [live] } = await client.query(`
      SELECT expires_at FROM ws.workspace WHERE id = ws.current_workspace_id()
        AND expires_at > coalesce($1::timestamptz, clock_timestamp())
    `, [databaseNow === null ? null : new Date(databaseNow).toISOString()]);
    if (live) return { outcome: "extended", expiresAt: live.expires_at };
    await client.query("DELETE FROM ws.workspace WHERE id = ws.current_workspace_id() AND kind = 'preview'");
    return { outcome: "deleted" };
  });

  if (decision.outcome === "lost_claim") return decision;
  if (decision.outcome === "extended") {
    await enqueuePreviewJob(ops, {
      workspaceId, kind: "preview_cleanup", step: claim.payload.step + 1, action: "cleanup", priority: "background",
      runAfter: decision.expiresAt, deadline: new Date(decision.expiresAt.getTime() + 7 * day), now: now(),
    });
  } else if (decision.outcome !== "not_preview") {
    // Remaining private work of a deleted preview is cancelled; public jobs live on.
    await ops.query(`
      UPDATE ops.job SET status = 'failed', lease_until = NULL, finished_at = $3, error = 'preview_deleted'
      WHERE workspace_id = $1 AND status IN ('queued', 'running') AND id <> $2
    `, [workspaceId, claim.id, now().toISOString()]);
  }
  const finished = await finishJob(ops, claim, {
    status: decision.outcome === "not_preview" ? "failed" : "done", result: { outcome: decision.outcome }, now: now(),
  });
  return finished ? decision : { outcome: "lost_claim" };
}

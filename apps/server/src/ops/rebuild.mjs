import { randomUUID } from "node:crypto";
import { validateRebuildJob } from "../contracts/pair.mjs";
import { withTransaction } from "../db/pool.mjs";
import { withWorkspace } from "../db/workspace.mjs";
import { mergeRebuildJobs } from "../impact/targets.mjs";
import { claimJob } from "./jobs.mjs";

export const rebuildPayload = ({ workspaceId, ...payload }) => payload;
export const readRebuildJob = (row) => validateRebuildJob({ ...row.payload, workspaceId: row.workspace_id });

export function rebuildWorkspaceKind(ws, workspaceId) {
  return withWorkspace(ws, workspaceId, async (client) => {
    const { rows: [root] } = await client.query("SELECT kind FROM ws.workspace WHERE id = $1", [workspaceId]);
    return root?.kind ?? null;
  });
}

// A dispatched change and all its jobs are written by the caller's one transaction.
export async function enqueueRebuild(client, message, { workspaceKind, now = new Date(), requestKey } = {}) {
  validateRebuildJob(message);
  if (!["company", "preview"].includes(workspaceKind)) throw new TypeError("Unknown rebuild workspace kind");
  const { workspaceId } = message;
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 404))", [workspaceId]);
  if (requestKey) {
    const { rows: [existing] } = await client.query(`
      SELECT id FROM ops.job WHERE kind = 'rebuild' AND workspace_id = $1
        AND request_ids @> ARRAY[$2]::text[] AND rebuild_workspace_kind = $3
    `, [workspaceId, requestKey, workspaceKind]);
    if (existing) return existing.id;
  }
  const { rows: [waiting] } = await client.query(`
    SELECT id, workspace_id, payload FROM ops.job WHERE kind = 'rebuild' AND workspace_id = $1 AND status = 'queued' FOR UPDATE
  `, [workspaceId]);
  if (waiting) {
    const merged = mergeRebuildJobs([readRebuildJob(waiting), message]);
    await client.query(`
      UPDATE ops.job SET payload = $2, request_ids = request_ids || $3::text[], rebuild_workspace_kind = $4 WHERE id = $1
    `, [waiting.id, rebuildPayload(merged), requestKey ? [requestKey] : [], workspaceKind]);
    return waiting.id;
  }
  const id = randomUUID();
  await client.query(`
    INSERT INTO ops.job (id,kind,payload,workspace_id,priority,run_after,deadline,idempotency_key,request_ids,work_key,reason,created_at,rebuild_workspace_kind)
    VALUES ($1,'rebuild',$2,$3,'background',$4,$4::timestamptz + interval '1 day',
      $1, $5, $1,'nightly',$4,$6)
  `, [id, rebuildPayload(message), workspaceId, now, requestKey ? [id, requestKey] : [id], workspaceKind]);
  return id;
}

export function claimRebuild(pool, { rebuildWorkspaceKind = "company", ...options } = {}) {
  return claimJob(pool, { ...options, kinds: ["rebuild"], rebuildWorkspaceKind });
}

// A lease is checked under its row lock for the short publication only.
export function withRebuildLease(pool, claim, callback, now = () => new Date()) {
  return withTransaction(pool, async (client) => {
    const { rowCount } = await client.query(`
      SELECT id FROM ops.job WHERE id = $1 AND attempts = $2 AND workspace_id = $3
        AND kind = 'rebuild' AND status = 'running' AND lease_until > $4 FOR UPDATE
    `, [claim.id, claim.attempts, claim.workspace_id, now()]);
    if (!rowCount) throw Object.assign(new Error("rebuild_lease_lost"), { code: "rebuild_lease_lost" });
    return callback();
  });
}

export async function cleanRebuildJobs(ops) {
  const { rows: [{ removed }] } = await ops.query("SELECT ops.clean_rebuild_jobs() AS removed");
  return removed;
}

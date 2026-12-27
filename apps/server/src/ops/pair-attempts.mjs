import { randomUUID } from "node:crypto";
import { withWorkspace } from "../db/workspace.mjs";
import { loadMaterialStage, loadStageFailure } from "../materials/versions.mjs";
import { PairCallError } from "../pair/messages.mjs";

export async function finishPairAttempt(ops, workspaceId, id) {
  const { rowCount } = await ops.query("DELETE FROM ops.pair_attempt WHERE workspace_id = $1 AND id = $2", [workspaceId, id]);
  return rowCount === 1;
}

// An earlier worker may have committed the draft/verdict and died before
// clearing its marker. Recover only on the exact private stage receipt.
export async function beginPairAttempt({ ops, ws }, workspaceId, operationId, stageKey, phase, now, lane = "") {
  const id = randomUUID();
  async function recover(pending) {
    if (!pending) return;
    const complete = await withWorkspace(ws, workspaceId, async (client) => {
      const saved = await loadMaterialStage(client, workspaceId, pending.stage_key);
      return (saved && (pending.phase === "build" || saved.verification))
        || (pending.lane && await loadStageFailure(client, workspaceId, pending.stage_key, pending.phase));
    });
    if (!complete) throw new PairCallError("usage_unknown", { callId: pending.id });
    await finishPairAttempt(ops, workspaceId, pending.id);
  }
  const pendingAt = async (slot) => (await ops.query(
    "SELECT id,stage_key,phase,lane FROM ops.pair_attempt WHERE workspace_id = $1 AND lane = $2", [workspaceId, slot],
  )).rows[0];
  // Reconcile a pre-migration send before opening any new slot in this preview.
  if (lane) await recover(await pendingAt(""));
  const insert = () => ops.query(`
    INSERT INTO ops.pair_attempt (workspace_id,id,operation_id,stage_key,phase,started_at,lane)
    VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (workspace_id, lane) DO NOTHING RETURNING id
  `, [workspaceId, id, operationId, stageKey, phase, now, lane]);
  if ((await insert()).rowCount) return id;
  await recover(await pendingAt(lane));
  if (!(await insert()).rowCount) throw new PairCallError("usage_unknown");
  return id;
}

export async function registerPairBuild(ops, workspaceId, operationId, now) {
  await ops.query(`
    INSERT INTO ops.job (id,kind,payload,workspace_id,priority,run_after,deadline,idempotency_key,request_ids,work_key,reason,created_at)
    VALUES ($1,'pair_build','{}',$2,'interactive',$3,$3::timestamptz + interval '1 day',$1,ARRAY[$1],$1,'initial',$3)
    ON CONFLICT (id) DO NOTHING
  `, [operationId, workspaceId, now]);
  const { rowCount } = await ops.query("SELECT 1 FROM ops.job WHERE id = $1 AND kind = 'pair_build' AND workspace_id = $2",
    [operationId, workspaceId]);
  if (rowCount !== 1) throw new PairCallError("operation_unavailable");
}

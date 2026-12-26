import { withWorkspace } from "../db/workspace.mjs";
import { runComparisons } from "../pair/run.mjs";
import { finishJob, renewClaim } from "./jobs.mjs";
import { claimRebuild, readRebuildJob, withRebuildLease } from "./rebuild.mjs";

export async function processPairJob(deps, { call, makeCall, questionBudget, now = () => new Date() } = {}) {
  const claim = await claimRebuild(deps.ops, { now: now() });
  if (!claim) return { state: "idle" };
  const job = readRebuildJob(claim);
  const competitors = await withWorkspace(deps.ws, job.workspaceId, async (client) => {
    const { rows } = await client.query(`
      SELECT c.key,c.product_id FROM ws.competitor c JOIN ws.comparison cmp
        ON (c.workspace_id,c.id) = (cmp.workspace_id,cmp.competitor_id)
      WHERE c.workspace_id = $1 AND c.kind = 'product' AND c.status = 'active' ORDER BY c.key
    `, [job.workspaceId]);
    const selected = new Set(job.reconsider.map(({ competitorKey }) => competitorKey));
    const brief = job.targets.some(({ materialKey }) => materialKey === "brief");
    for (const { materialKey } of job.targets) {
      if (materialKey.startsWith("doc:")) selected.add(materialKey.slice(4));
      else if (materialKey.includes(".")) selected.add(materialKey.split(".")[0]);
    }
    return rows.filter(({ key }) => brief || selected.has(key))
      .map(({ key, product_id: productId }) => ({ competitor: { key, kind: "product", productId } }));
  });
  try {
    const result = competitors.length ? await runComparisons(deps, job.workspaceId, competitors, {
      operationKey: claim.id, call: call ?? makeCall?.(job.workspaceId, claim.id), changeIds: job.changeIds, questionBudget, now,
      beforeCall: async ({ stageKey, phase }) => {
        if (!await renewClaim(deps.ops, claim, { now: now(), leaseMs: 120_000 })) {
          throw Object.assign(new Error("rebuild_lease_lost"), { code: "rebuild_lease_lost" });
        }
        // If a provider call was sent and no saved stage proves the outcome,
        // a reclaimed worker must not pay for that call a second time.
        const attempt = `${stageKey}:${phase}`;
        const { rowCount } = await deps.ops.query(`
          UPDATE ops.job SET result = COALESCE(result, '{}'::jsonb) ||
            jsonb_build_object('callStarts', COALESCE(result->'callStarts', '[]'::jsonb) || to_jsonb($3::text))
          WHERE id = $1 AND attempts = $2 AND status = 'running' AND lease_until > $4
            AND NOT (COALESCE(result->'callStarts', '[]'::jsonb) ? $3)
        `, [claim.id, claim.attempts, attempt, now()]);
        if (!rowCount) throw Object.assign(new Error("usage_unknown"), { code: "usage_unknown" });
      },
      publish: (work) => withRebuildLease(deps.ops, claim, work, now),
    }) : {};
    const finished = await finishJob(deps.ops, claim, { status: "done", result: { releaseN: result.release?.n ?? null }, now: now() });
    return { state: finished ? "done" : "lost", jobId: claim.id, releaseN: result.release?.n ?? null };
  } catch (error) {
    const code = typeof error.code === "string" && /^[a-z][a-z_]+$/.test(error.code) ? error.code : "pair_failed";
    const finished = await finishJob(deps.ops, claim, { status: "failed", error: code, result: { unsafe: job.unsafe }, now: now() });
    return { state: finished ? "failed" : "lost", jobId: claim.id, code };
  }
}

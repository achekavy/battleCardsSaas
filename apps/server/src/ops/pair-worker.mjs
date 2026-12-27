import { ComparisonError, withComparisonWorkspace, withPreviewClaim } from "../materials/context.mjs";
import { runComparisons } from "../pair/run.mjs";
import { finishJob, renewClaim } from "./jobs.mjs";
import { claimRebuild, readRebuildJob, withRebuildLease } from "./rebuild.mjs";

// The inputs moved while we were building: read them again. Stages saved for the
// same inputs are reused, so another round does not pay twice.
const RACES = new Set(["inputs_changed", "release_changed", "40001"]);

// What a job asks of one pair: exact places of its materials and topics to reconsider.
function rebuildOf(job, key) {
  const targets = job.targets.filter(({ materialKey }) => materialKey === `doc:${key}` || materialKey.startsWith(`${key}.`));
  const reconsider = job.reconsider.filter(({ competitorKey }) => competitorKey === key).map(({ topic, feature }) => ({ topic, ...(feature && { feature }) }));
  return { targets, reconsider };
}

export async function processPairJob(deps, { call, makeCall, preparePreviewCall, questionBudget, now = () => new Date(), leaseMs = 120_000 } = {}) {
  const preview = Boolean(preparePreviewCall);
  const rebuildWorkspaceKind = preview ? "preview" : "company";
  const claim = await claimRebuild(deps.ops, { now: now(), leaseMs, rebuildWorkspaceKind });
  if (!claim) return { state: "idle" };
  const job = readRebuildJob(claim);
  const renew = () => renewClaim(deps.ops, claim, { now: now(), leaseMs });
  const ownedWorkspace = (work) => withComparisonWorkspace(deps.ws, job.workspaceId, async (client, kind) => {
    if (kind !== rebuildWorkspaceKind) throw new ComparisonError("workspace_unavailable");
    if (!await renew()) throw new ComparisonError("rebuild_lease_lost");
    return work(client);
  }, { repeatableRead: false });
  try {
    const competitors = await ownedWorkspace(async (client) => {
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
        .map(({ key, product_id: productId }) => ({ competitor: { key, kind: "product", productId }, rebuild: rebuildOf(job, key) }));
    });
    const stageCall = preview ? await preparePreviewCall(job.workspaceId, claim.id) : call ?? makeCall?.(job.workspaceId, claim.id);
    const run = () => runComparisons(deps, job.workspaceId, competitors, {
      operationKey: claim.id, call: stageCall, changeIds: job.changeIds, questionBudget, now,
      beforeCall: () => ownedWorkspace(() => {}),
      ...(preview ? { rememberPreviewFailures: true } : { publish: (work) => withRebuildLease(deps.ops, claim, work, now) }),
    });
    let result = {};
    for (let round = 1; competitors.length; round += 1) {
      try {
        result = await (preview ? withPreviewClaim(job.workspaceId, renew, run) : run());
        break;
      } catch (error) {
        if (!RACES.has(error.code) || round === 3) throw error;
      }
    }
    if (result.questionsPending) {
      // Keep this exact operation recoverable after publication. The other
      // queued job for the same workspace retains its slot and its inputs.
      const at = now();
      const { rowCount } = await deps.ops.query(`
        UPDATE ops.job SET lease_until = $4::timestamptz + interval '1 minute'
        WHERE id = $1 AND attempts = $2 AND status = 'running' AND lease_until > $3
      `, [claim.id, claim.attempts, at, at]);
      return { state: rowCount ? "deferred" : "lost", jobId: claim.id, code: "questions_pending", releaseN: result.release?.n ?? null };
    }
    // A released pair that could not be proven again keeps its last edition: the job
    // reports the places that must not be shown until a later rebuild succeeds.
    const failed = Boolean(result.unproven?.length);
    const finished = await finishJob(deps.ops, claim, {
      status: failed ? "failed" : "done", ...(failed && { error: "unproven" }),
      result: { releaseN: result.release?.n ?? null, ...(failed && { unsafe: job.unsafe, unproven: result.unproven }) }, now: now(),
    });
    return { state: !finished ? "lost" : failed ? "failed" : "done", jobId: claim.id, releaseN: result.release?.n ?? null, ...(failed && { code: "unproven" }) };
  } catch (error) {
    const code = typeof error.code === "string" && /^[a-z][a-z_]+$/.test(error.code) ? error.code : "pair_failed";
    const finished = await finishJob(deps.ops, claim, { status: "failed", error: code, result: { unsafe: job.unsafe }, now: now() });
    return { state: finished ? "failed" : "lost", jobId: claim.id, code };
  }
}

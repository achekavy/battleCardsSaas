import { setTimeout as sleep } from "node:timers/promises";
import { withTransaction } from "../db/pool.mjs";
import { withWorkspace } from "../db/workspace.mjs";
import { withComparisonWorkspace, withPreviewClaim } from "../materials/context.mjs";
import { loadMaterialStage, loadStageFailure } from "../materials/versions.mjs";
import { PairCallError, pairCaller } from "../pair/messages.mjs";
import { advancePreview } from "../preview/advance.mjs";
import { budgetFor } from "../preview/budgets.mjs";
import { expirePreview } from "../preview/expire.mjs";
import { preparePreviewFirst } from "../preview/first.mjs";
import { advancePreviewFollowUp } from "../preview/follow-up.mjs";
import { identifyHandlers } from "../preview/identify.mjs";
import { readSelectionWork, selectPreview } from "../preview/selection.mjs";
import { previewCoverage } from "../preview/status.mjs";
import { readPreviewRun } from "../preview/store.mjs";
import { TARGET_MS } from "../preview/timings.mjs";
import { dispatchPending } from "./dispatch.mjs";
import { finishPairAttempt } from "./pair-attempts.mjs";
import { renewClaim } from "./jobs.mjs";
import { processPairJob } from "./pair-worker.mjs";
import { claimPreviewJob } from "./preview-jobs.mjs";
import { saveUsage } from "./usage.mjs";
import { processNextJob } from "./worker.mjs";

const finished = (job) => ["done", "failed"].includes(job.status);
const expectedPairFailures = new Set([
  "unproven", "brief_unproven", "foreign", "foreign_text", "deadline_exceeded", "budget_exceeded", "budget_spent", "usage_unknown",
  "usage_unavailable", "transport_error", "release_changed", "brief_changed", "inputs_changed",
  "competitor_unavailable", "product_unavailable", "product_closed", "workspace_unavailable", "preview_claim_lost",
  "refusal", "max_tokens", "schema_error", "invalid_json", "unexpected_stop_reason", "tool_use",
]);

// Use the actual shared job and the original requested ceiling. A final error
// or missing worker alone does not prove how many tools remain.
export async function previewFastWork(ops, requests) {
  const fast = [];
  const continuations = [];
  function observeRemainder(job, kind, task) {
    const original = job.payload.budget;
    const skipped = job.attempts === 0 && job.error === "deadline_exceeded";
    const rest = skipped ? original : job.result?.remainingBudget;
    if (job.priority !== "interactive" || !finished(job) || (!job.error && !job.result?.error)
        || rest?.deadline !== original.deadline) return;
    const searches = original.maxSearches - rest.maxSearches;
    const fetches = original.maxFetches - rest.maxFetches;
    if (!Number.isSafeInteger(searches) || searches < 0 || !Number.isSafeInteger(fetches) || fetches < 0) return;
    continuations.push({ kind, task, sourceJobId: job.id, used: {
      searches: Math.max(searches, task.budget.maxSearches - rest.maxSearches),
      fetches: Math.max(fetches, task.budget.maxFetches - rest.maxFetches),
    }, outcome: "incomplete" });
  }
  for (const { kind, task, requestId, job, next } of await readSelectionWork(ops, requests)) {
    if (!job) {
      // An absent job cannot give a proven residual budget. Still keep its
      // scope out of the unrelated background allowance.
      fast.push({ id: requestId, payload: task, status: "unconfirmed" });
      continue;
    }
    fast.push(job, ...next);
    if (kind === "candidateIdentify") {
      // Registration may spend some of identify's allowance on initial
      // research. Only that product-scoped remainder can continue.
      for (const child of next) observeRemainder(child, kind, child.payload);
    } else observeRemainder(job, kind, task);
  }
  return { fast, continuations };
}

// A stage whose private receipt was committed before a crash can clear its
// mark. A transport failure, lost result or legacy unproven send cannot.
export async function reconcilePreviewCalls({ ops, ws }, workspaceId) {
  const { rows } = await ops.query("SELECT * FROM ops.pair_attempt WHERE workspace_id = $1", [workspaceId]);
  if (!rows.length) return true;
  const settled = await withWorkspace(ws, workspaceId, async (client) => {
    const run = await readPreviewRun(client);
    return Promise.all(rows.map(async (entry) => {
      if (entry.lane === "fit") {
        return Object.values(run?.outcome?.selectionFits ?? {}).some(({ callId }) => callId === entry.id);
      }
      const stage = await loadMaterialStage(client, workspaceId, entry.stage_key);
      return (stage && (entry.phase === "build" || stage.verification))
        || (entry.lane && await loadStageFailure(client, workspaceId, entry.stage_key, entry.phase));
    }));
  });
  await Promise.all(rows.filter((_, index) => settled[index]).map(({ id }) => finishPairAttempt(ops, workspaceId, id)));
  return settled.every(Boolean);
}

// One limit across fit, brief, pairs and rebuilds of the same preview. Usage
// receipts survive job retention. A prior worker's unaccounted send fences
// new calls. Local concurrent lanes share the same persisted reservations.
export function previewModelBudget(ops, { workspaceId, operationId, limitUsd, fit = false, active = new Set() }) {
  return {
    async reserve(amount, callId) {
      active.add(callId);
      try {
        return await withTransaction(ops, async (tx) => {
          await tx.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 286))", [workspaceId]);
          const { rows: [{ unresolved, allowed }] } = await tx.query(`
            WITH open AS (
              SELECT p.id, p.reserved_usd, u.attempt_id AS recorded
              FROM ops.pair_attempt p LEFT JOIN ops.usage u ON u.attempt_id = p.id
              WHERE p.workspace_id = $1 AND p.id <> $2 AND p.reserved_usd IS NOT NULL
            ), spent AS (
              SELECT coalesce(sum((record->>'costUsd')::numeric), 0) AS usd
              FROM ops.usage WHERE record ? 'workspaceId' AND record->>'workspaceId' = $1
            )
            SELECT EXISTS (SELECT FROM open WHERE NOT id = ANY($3::text[])) AS unresolved,
              usd + coalesce((SELECT sum(reserved_usd) FROM open WHERE recorded IS NULL), 0) + $4::numeric <= $5::numeric AS allowed
            FROM spent
          `, [workspaceId, callId, [...active], amount, limitUsd]);
          if (unresolved) throw new PairCallError("usage_unknown");
          if (!allowed) throw new PairCallError("budget_exceeded");
          if (fit) {
            await tx.query(`
              INSERT INTO ops.pair_attempt (workspace_id,id,operation_id,stage_key,phase,started_at,lane,reserved_usd)
              VALUES ($1,$2,$3,$2,'build',clock_timestamp(),'fit',$4)
            `, [workspaceId, callId, operationId, amount]);
          } else {
            const { rowCount } = await tx.query(`
              UPDATE ops.pair_attempt SET reserved_usd = $3 WHERE workspace_id = $1 AND id = $2 AND reserved_usd IS NULL
            `, [workspaceId, callId, amount]);
            if (!rowCount) throw new PairCallError("usage_unknown");
          }
          return callId;
        });
      } catch (error) {
        active.delete(callId);
        throw error;
      }
    },
    // saveUsage accounts for a known response. The stage owns its mark until
    // its private receipt is committed, and retains it for an unknown send.
    settle() {},
    unknown(callId) { active.delete(callId); },
    async cancel(callId) {
      active.delete(callId);
      await finishPairAttempt(ops, workspaceId, callId);
    },
  };
}

function privateCalls(deps, config, { workspaceId, jobId, now }) {
  const { client, settings } = config.model;
  const active = new Set();
  const base = {
    client, settings, workspaceId, jobId, now,
    async onUsage({ callId, record }) {
      try {
        await saveUsage(deps.ops, callId, record);
      } catch (error) {
        // Other lanes must treat this response as unresolved until it has a receipt.
        active.delete(callId);
        throw error;
      }
    },
    beforeSend: () => withComparisonWorkspace(deps.ws, workspaceId, (_client, kind) => {
      if (kind !== "preview") throw new PairCallError("workspace_unavailable");
    }, { repeatableRead: false }),
  };
  const options = { workspaceId, operationId: jobId, limitUsd: config.budgetUsd, active };
  return {
    pair: pairCaller({ ...base, budget: previewModelBudget(deps.ops, options) }),
    fit: { ...base, budget: previewModelBudget(deps.ops, { ...options, fit: true }) },
  };
}

function searchHandler(deps, config, claim, clock) {
  const { limits } = config;
  return {
    schedule: (run, now) => {
      const background = now - run.receivedAt >= limits.fastStageMs;
      const cutoff = +run.receivedAt + TARGET_MS;
      const next = +now + (background ? 5_000 : 1_000);
      return { priority: background ? "background" : "interactive",
        runAfter: new Date(cutoff > +now ? Math.min(next, cutoff) : next) };
    },
    async run(input) {
      const { workspaceId, run, stillOwned } = input;
      const step = run.step;
      const now = clock;
      const settled = await reconcilePreviewCalls(deps, workspaceId);
      const calls = settled ? privateCalls(deps, config, { workspaceId, jobId: claim.id, now }) : {};
      const beforeCall = async () => {
        if (!await stillOwned()) throw new PairCallError("preview_claim_lost");
      };
      const fast = +now() - +run.receivedAt < limits.fastStageMs;
      const operationKey = `preview-first:${workspaceId}`;
      // Start the shared brief without waiting for all fits.
      const brief = fast && calls.pair ? preparePreviewFirst(deps, workspaceId,
        { operationKey, call: calls.pair, now, beforeCall }).catch((error) => error) : null;
      let selection;
      let stopReason;
      try {
        selection = await selectPreview(deps, { ...input, step, call: calls.fit }, {
          limits, scheduleFast: fast || run.stage === "seller_known",
          continueAdmitted: true, lookup: config.lookup, clock,
          afterFit: (id) => id && finishPairAttempt(deps.ops, workspaceId, id),
        });
      } catch (error) {
        if (!expectedPairFailures.has(error.code)) {
          await brief;
          throw error;
        }
        stopReason = error.code === "budget_exceeded" ? "budget_spent" : "failed";
      }
      const prepared = await brief;
      if (prepared instanceof Error) {
        if (!expectedPairFailures.has(prepared.code)) throw prepared;
        if (prepared.code === "budget_exceeded") stopReason = "budget_spent";
      }
      if (!await stillOwned()) return { changes: {}, actions: [] };
      if (selection?.decision.changes.state === "failed") return selection.decision;

      if (prepared && !(prepared instanceof Error)) {
        const outcomes = await Promise.allSettled((selection?.pairs ?? []).map((pair) => prepared.publishPair(pair)));
        for (const outcome of outcomes) {
          if (outcome.status === "rejected" && !expectedPairFailures.has(outcome.reason.code)) throw outcome.reason;
        }
        if (outcomes.some(({ status, value }) => status === "fulfilled" && value?.changed)) {
          const projection = await selectPreview(deps, { ...input, step }, { limits, scheduleFast: false });
          if (projection?.decision.changes.state === "failed") return projection.decision;
          if (projection && selection?.decision.changes.awaitingJobIds.length) {
            const { changes } = projection.decision;
            changes.awaitingJobIds = [...new Set([...changes.awaitingJobIds, ...selection.decision.changes.awaitingJobIds])];
            changes.state = projection.pairs.length ? "building" : "searching";
            changes.stage = "selection_research";
            changes.reasons = [];
            projection.decision.actions = ["search"];
          }
          selection = projection ?? selection;
        }
      }

      const current = await withWorkspace(deps.ws, workspaceId, (client) => readPreviewRun(client));
      const observed = await previewFastWork(deps.ops, current?.outcome?.fastResearch);
      let followUp;
      if (calls.pair && !stopReason) {
        const hasVisibleCard = async (client, currentRun) => (await previewCoverage(client, currentRun, now().toISOString(), {
          includeHistory: false,
        })).hasCard;
        followUp = await advancePreviewFollowUp(deps, { workspaceId, step, stillOwned }, {
          limits, call: calls.pair, now, hasVisibleCard, ...observed,
          admittedProducts: selection?.admittedProducts,
          awaitingSelection: Boolean(selection?.decision.changes.awaitingJobIds.length),
        });
      }
      const changes = selection?.decision.changes ?? {};
      if (stopReason) changes.reasons = [stopReason];
      const cutoffPending = +now() < +run.receivedAt + TARGET_MS;
      const followUpDeadline = current?.outcome?.followUp?.deadline;
      const withinFollowUp = !followUpDeadline || +now() < Date.parse(followUpDeadline);
      const more = cutoffPending || (!stopReason && (withinFollowUp && selection?.decision.actions.length
        || followUp?.state === "waiting" || followUp?.state === "fast_stage"));
      if (!more) {
        changes.stage = "selection_complete";
        changes.state = "partial";
      }
      return { changes, actions: more ? ["search"] : [] };
    },
  };
}

export async function processPreviewJob(deps, config, { now = () => new Date(), jobId } = {}) {
  const claim = await claimPreviewJob(deps.ops, { now: now(), jobId });
  if (!claim) return { outcome: "idle" };
  if (claim.kind === "preview_cleanup") return expirePreview(deps, claim, { now });
  const handlers = identifyHandlers(deps, {
    dailyCeiling: config.dailyCeiling, lookup: config.lookup, choiceWakeMs: 60 * 60_000,
    budget: (at) => budgetFor(config.limits, "sellerIdentify", { now: +at }),
  });
  handlers.search = searchHandler(deps, config, claim, now);
  const renew = () => renewClaim(deps.ops, claim, { now: now() });
  const lease = setInterval(() => { renew().catch(() => {}); }, 10_000);
  try {
    return await withPreviewClaim(claim.workspace_id, renew, () => advancePreview(deps, claim, {
      handlers, now,
      async beforeSave(client, run, changes) {
        if (!run.productId || (run.timings.at120 && run.timings.threeCompetitors)) return changes;
        const { rows: [{ at }] } = await client.query("SELECT clock_timestamp() AS at");
        const timing = await previewCoverage(client, run, at.toISOString());
        return { ...changes, timings: {
          ...run.timings, ...changes.timings,
          ...(timing.firstCard && !run.timings.firstCard && { firstCard: timing.firstCard }),
          ...(timing.threeCompetitors && !run.timings.threeCompetitors && { threeCompetitors: timing.threeCompetitors }),
          ...(!run.timings.at120 && timing.at120 && at - run.receivedAt >= TARGET_MS && { at120: timing.at120 }),
        } };
      },
    }));
  } finally {
    clearInterval(lease);
  }
}

export async function runPreviewWorker(deps, config, { signal, log = () => {} } = {}) {
  const pause = (ms) => sleep(ms, undefined, { signal }).catch((error) => {
    if (!signal?.aborted) throw error;
  });
  const loop = async (work, idle) => {
    while (!signal?.aborted) {
      try {
        if (idle(await work())) await pause(250);
      } catch {
        log("preview_worker_unavailable");
        await pause(1_000);
      }
    }
  };
  await Promise.all([
    loop(() => processPreviewJob(deps, config), ({ outcome }) => outcome === "idle"),
    loop(() => processNextJob({ ...deps, client: config.collector.client, config: config.collector.settings, lookup: config.lookup }),
      ({ state }) => state === "idle" || state === "not_live"),
    loop(async () => {
      await dispatchPending(deps);
      await pause(5_000);
    }, () => false),
    loop(() => processPairJob(deps, {
      preparePreviewCall: async (workspaceId, jobId) => {
        if (!await reconcilePreviewCalls(deps, workspaceId)) throw new PairCallError("usage_unknown");
        return privateCalls(deps, config, { workspaceId, jobId, now: () => new Date() }).pair;
      },
      leaseMs: Math.max(120_000, config.model.settings.timeoutMs + 60_000),
    }), ({ state }) => state === "idle"),
  ]);
}

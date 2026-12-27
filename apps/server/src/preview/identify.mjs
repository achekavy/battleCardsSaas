import { randomUUID } from "node:crypto";
import { withWorkspace } from "../db/workspace.mjs";
import { normalizePublicUrl, PublicUrlError, verifyPublicUrl } from "../intake/public-url.mjs";
import { getJob } from "../ops/jobs.mjs";
import { startPreviewResearch } from "../ops/preview-start.mjs";
import { lookupUrl } from "../registry/lookup.mjs";
import { readPreviewRun } from "./store.mjs";

// Which product is behind the visitor's address («Адрес и выбор продукта»).
// The registry is read first, without DNS: a known address keeps working while its site is down.
// Only an unknown address is checked as a public URL and researched through the daily ceiling.

export class PreviewInputError extends Error {
  constructor(code) {
    super(code);
    this.name = "PreviewInputError";
    this.code = code;
  }
}

/** Syntax check before a preview exists: a safe public http(s) address, or an error code. */
export function previewTarget(domain) {
  try {
    return normalizePublicUrl(domain);
  } catch (error) {
    if (error instanceof PublicUrlError) throw new PreviewInputError("invalid_domain");
    throw error;
  }
}

function fromRegistry(found) {
  if (found.state === "found") return { state: "found", productId: found.productId };
  if (found.state === "candidates") {
    return { state: "needs_choice", choices: found.candidates.map((candidate) => ({ name: candidate.name, url: candidate.urls[0] })) };
  }
  return null;
}

/**
 * Address → { state: "found", productId } | { state: "needs_choice", choices } | { state: "identifying", jobId }
 *   | { state: "deferred", deferredUntil } | { state: "failed", reason } | null if the step lost ownership.
 */
export async function resolveSeller({ kb, ops }, { url, taskId, budget }, {
  dailyCeiling, now = new Date(), night = false, lookup, resumeTaskId, reserveTaskId = () => taskId,
}) {
  const known = fromRegistry(await lookupUrl(kb, url));
  if (known) return known;
  // Reattach to already verified work even if DNS is down during the retry.
  if (resumeTaskId) {
    const existing = await getJob(ops, resumeTaskId);
    if (existing) return { state: "identifying", jobId: existing.id, joined: existing.id !== resumeTaskId };
  }
  let verified;
  try {
    verified = await verifyPublicUrl(url, lookup ? { lookup } : {});
  } catch (error) {
    if (!(error instanceof PublicUrlError)) throw error;
    // A DNS failure never permits a new request; a private or mixed answer is refused outright.
    return { state: "failed", reason: error.code === "dns_unresolved" ? "site_unreachable" : "unsafe_address" };
  }
  const reserved = await reserveTaskId();
  if (reserved === null) return null; // The private step can no longer enqueue.
  const started = await startPreviewResearch({ kb, ops }, { url: verified, taskId: reserved, budget, priority: "interactive" }, { dailyCeiling, now, night });
  return fromRegistry(started) ?? started;
}

async function identifyFailure({ kb, ops }, job, url) {
  const batchId = job.result?.intake?.batchId;
  const fallback = "product_not_identified";
  if (!batchId || job.result.error || job.payload?.target?.url !== url) return fallback;
  // A reclaimed job can finish from an earlier claim's committed batch. Use the
  // batch selected by the finished job, never the latest attempt for the host.
  const { rows: [run] } = await ops.query(`
    SELECT id FROM ops.collector_run
    WHERE job_id = $1 AND batch_id = $2 AND status = 'done'
      AND task->>'mode' = 'identify' AND task->'target'->>'url' = $3
  `, [job.id, batchId, url]);
  if (!run) return fallback;
  const { rows } = await kb.query(`
    SELECT DISTINCT a.outcome, a.error
    FROM kb.batch_receipt r
    JOIN kb.check_attempt a ON a.run_id = r.run_id AND a.batch_id = r.batch_id
    JOIN kb.source s ON s.id = a.source_id
    WHERE r.batch_id = $1 AND r.run_id = $2 AND r.result IS NOT NULL AND s.url = $3
  `, [batchId, run.id, url]);
  // Tool and policy errors may carry either outcome without proving a site failure.
  if (rows.length !== 1 || rows[0].error !== null) return fallback;
  if (rows[0].outcome === "blocked") return "site_blocked";
  if (rows[0].outcome === "unreachable") return "site_unreachable";
  return fallback;
}

/**
 * After the identify job: the registry decides; a finished job without a product is a failed attempt.
 * A failed or vanished job is our own failure (deadline, worker error), not proof that the site is down.
 */
export async function afterIdentify({ kb, ops }, { url, jobId }) {
  const job = await getJob(ops, jobId);
  const known = fromRegistry(await lookupUrl(kb, url));
  if (known) return known;
  if (job && (job.status === "queued" || job.status === "running")) return { state: "identifying", jobId };
  return { state: "failed", reason: job?.status === "done" ? await identifyFailure({ kb, ops }, job, url) : "identify_failed" };
}

// Save the opaque request before the separate queue transaction. The active
// step stays unchanged until advancePreview commits its decision.
async function reserveIdentifyRequest(ws, run, night, stillOwned) {
  const mode = night ? "night" : "day";
  return withWorkspace(ws, run.workspaceId, async (client) => {
    const { rowCount } = await client.query(`
      SELECT 1 FROM ws.workspace WHERE id = ws.current_workspace_id() AND kind = 'preview' FOR UPDATE
    `);
    if (!rowCount) return null;
    const current = await readPreviewRun(client, { lock: true });
    if (current?.step !== run.step || !await stillOwned()) return null;
    const { rows: [{ live }] } = await client.query(`
      SELECT expires_at > clock_timestamp() AS live FROM ws.workspace WHERE id = ws.current_workspace_id()
    `);
    if (!live) return null;
    const saved = current.outcome?.identifyRequest;
    const ids = saved?.step === run.step ? saved : { step: run.step };
    if (ids[mode]) return ids[mode];
    const id = randomUUID();
    await client.query(`
      UPDATE ws.preview_run SET outcome = coalesce(outcome, '{}') || jsonb_build_object('identifyRequest', $1::jsonb)
      WHERE workspace_id = ws.current_workspace_id()
    `, [{ ...ids, [mode]: id }]);
    return id;
  });
}

function openWait(timings, kind, at) {
  const waits = timings.waits ?? [];
  if (waits.some((wait) => wait.kind === kind && !wait.to)) return timings;
  return { ...timings, waits: [...waits, { kind, from: at }] };
}

export function closeWait(timings, kind, at) {
  return { ...timings, waits: (timings.waits ?? []).map((wait) => (wait.kind === kind && !wait.to ? { ...wait, to: at } : wait)) };
}

// A night identify runs in the background; its preview is followed at the background pace.
const backgroundStage = "identifying_background";

function decide(run, result, now, { background = false } = {}) {
  const at = now.toISOString();
  switch (result.state) {
    case "found":
      return { changes: { state: "searching", stage: "seller_known", productId: result.productId, choices: [], awaitingJobIds: [] }, actions: ["search"] };
    case "needs_choice":
      return {
        changes: { state: "needs_choice", stage: "awaiting_choice", choices: result.choices, awaitingJobIds: [], timings: openWait(run.timings, "choice", at) },
        actions: ["choice_wake"],
      };
    case "identifying":
      return { changes: { state: "identifying", stage: background ? backgroundStage : "identifying", awaitingJobIds: [result.jobId] }, actions: ["identify"] };
    case "deferred":
      return {
        changes: { state: "deferred", stage: "deferred", deferredUntil: result.deferredUntil, reasons: ["deferred_until_night"], timings: openWait(run.timings, "deferred", at) },
        actions: ["night_start"],
      };
    case "failed":
      return { changes: { state: "failed", stage: "failed", awaitingJobIds: [], reasons: [result.reason] }, actions: [] };
    default:
      throw new TypeError(`Unknown resolution: ${result.state}`);
  }
}

/**
 * Step handlers for advancePreview: `start` (the first job of a preview) and `identify` resolve the address
 * or follow its identify job — once a second, every five seconds in the background — `night_start` restarts
 * a deferred preview at 02:00 without the daily ceiling, `choice_wake` is the
 * backup wake of a preview waiting for a choice (it repeats rarely and changes nothing else).
 */
export function identifyHandlers({ kb, ops, ws }, {
  dailyCeiling, budget, lookup, choiceWakeMs = 10 * 60_000, identifyPollMs = 1_000, backgroundPollMs = 5_000,
}) {
  const target = (run) => run.selectedUrl ?? run.domain;
  const resolve = ({ run, now, stillOwned }, night) => {
    if (run.awaitingJobIds.length > 0) return afterIdentify({ kb, ops }, { url: target(run), jobId: run.awaitingJobIds[0] });
    const saved = run.outcome?.identifyRequest;
    const resumeTaskId = saved?.step === run.step ? saved[night ? "night" : "day"] : undefined;
    const reserveTaskId = async () => {
      const id = await reserveIdentifyRequest(ws, run, night, stillOwned);
      return id && await stillOwned() ? id : null;
    };
    return resolveSeller({ kb, ops }, { url: target(run), budget: budget(now) }, {
      dailyCeiling, now, night, lookup, resumeTaskId, reserveTaskId,
    });
  };
  const unchanged = { changes: {}, actions: [] };
  const identify = {
    run: async (input) => {
      const { run, now } = input;
      const result = await resolve(input, false);
      return result ? decide(run, result, now, { background: run.stage === backgroundStage }) : unchanged;
    },
    schedule: (run, now) => (run.stage === backgroundStage
      ? { runAfter: new Date(now.getTime() + backgroundPollMs), priority: "background" }
      : { runAfter: new Date(now.getTime() + identifyPollMs), priority: "interactive" }),
  };
  return {
    start: identify,
    identify,
    night_start: {
      run: async (input) => {
        const { run, now } = input;
        const result = await resolve({ ...input, run: { ...run, awaitingJobIds: [] } }, true);
        if (!result) return unchanged;
        const timings = {
          ...closeWait(run.timings, "deferred", now.toISOString()),
          nightDeadline: new Date(+new Date(run.deferredUntil) + 4 * 3_600_000).toISOString(),
        };
        const decision = decide({ ...run, timings }, result, now, { background: true });
        return { ...decision, changes: { deferredUntil: null, reasons: [], timings, ...decision.changes } };
      },
      schedule: (run) => ({ runAfter: run.deferredUntil, priority: "background" }),
    },
    choice_wake: {
      run: async ({ run }) => (run.state === "needs_choice" ? { changes: {}, actions: ["choice_wake"] } : { changes: {}, actions: [] }),
      schedule: (_run, now) => ({ runAfter: new Date(now.getTime() + choiceWakeMs), priority: "background" }),
    },
  };
}

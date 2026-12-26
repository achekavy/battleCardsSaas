import { createHash } from "node:crypto";
import { normalizePublicUrl, PublicUrlError, verifyPublicUrl } from "../intake/public-url.mjs";
import { getJob } from "../ops/jobs.mjs";
import { startPreviewResearch } from "../ops/preview-start.mjs";
import { lookupUrl } from "../registry/lookup.mjs";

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
 *   | { state: "deferred", deferredUntil } | { state: "failed", reason }.
 */
export async function resolveSeller({ kb, ops }, { url, taskId, budget }, { dailyCeiling, now = new Date(), night = false, lookup }) {
  const known = fromRegistry(await lookupUrl(kb, url));
  if (known) return known;
  let verified;
  try {
    verified = await verifyPublicUrl(url, lookup ? { lookup } : {});
  } catch (error) {
    if (!(error instanceof PublicUrlError)) throw error;
    // A DNS failure never permits a new request; a private or mixed answer is refused outright.
    return { state: "failed", reason: error.code === "dns_unresolved" ? "site_unreachable" : "unsafe_address" };
  }
  const started = await startPreviewResearch({ kb, ops }, { url: verified, taskId, budget, priority: "interactive" }, { dailyCeiling, now, night });
  return fromRegistry(started) ?? started;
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
  return { state: "failed", reason: job?.status === "done" ? "product_not_identified" : "identify_failed" };
}

/**
 * An opaque, repeatable task ID. It is derived from the random preview ID that only ws.preview_run holds:
 * ops keeps the workspace ID of private jobs, so a hash of that ID would link the research to the preview.
 */
export function identifyTaskId(previewId, step, night = false) {
  return createHash("sha256").update(`preview-identify\u0000${previewId}\u0000${step}\u0000${night ? "night" : "day"}`).digest("hex").slice(0, 32);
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
export function identifyHandlers({ kb, ops }, {
  dailyCeiling, budget, lookup, choiceWakeMs = 10 * 60_000, identifyPollMs = 1_000, backgroundPollMs = 5_000,
}) {
  const target = (run) => run.selectedUrl ?? run.domain;
  const resolve = (run, now, night) => {
    if (run.awaitingJobIds.length > 0) return afterIdentify({ kb, ops }, { url: target(run), jobId: run.awaitingJobIds[0] });
    return resolveSeller({ kb, ops }, { url: target(run), taskId: identifyTaskId(run.previewId, run.step, night), budget: budget(now) }, { dailyCeiling, now, night, lookup });
  };
  const identify = {
    run: async ({ run, now }) => decide(run, await resolve(run, now, false), now, { background: run.stage === backgroundStage }),
    schedule: (run, now) => (run.stage === backgroundStage
      ? { runAfter: new Date(now.getTime() + backgroundPollMs), priority: "background" }
      : { runAfter: new Date(now.getTime() + identifyPollMs), priority: "interactive" }),
  };
  return {
    start: identify,
    identify,
    night_start: {
      run: async ({ run, now }) => {
        const decision = decide({ ...run, timings: closeWait(run.timings, "deferred", now.toISOString()) }, await resolve({ ...run, awaitingJobIds: [] }, now, true), now, { background: true });
        return { ...decision, changes: { deferredUntil: null, reasons: [], timings: closeWait(run.timings, "deferred", now.toISOString()), ...decision.changes } };
      },
      schedule: (run) => ({ runAfter: run.deferredUntil, priority: "background" }),
    },
    choice_wake: {
      run: async ({ run }) => (run.state === "needs_choice" ? { changes: {}, actions: ["choice_wake"] } : { changes: {}, actions: [] }),
      schedule: (_run, now) => ({ runAfter: new Date(now.getTime() + choiceWakeMs), priority: "background" }),
    },
  };
}

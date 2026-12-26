import { admitPreview } from "../ops/preview-admission.mjs";
import { enqueuePreviewJob, PREVIEW_CREATION_WINDOW_MS, releasePreviewJob } from "../ops/preview-jobs.mjs";
import { createPreview, newAccessSecret } from "./access.mjs";

const day = 24 * 3_600_000;

/**
 * The admitted request becomes a preview with its link («Продолжение работы», п. 1):
 * 1. the admission transaction (ops_worker) records the request and a delayed first job for the future workspace;
 * 2. a bounded ws_worker transaction creates the root, the link and the run;
 * 3. after commit the first job becomes available at once.
 * If the process dies between steps, the delayed job wakes up by itself and finds the root or not.
 * Returns the token once, or the refusal of the admission.
 */
export async function createPreviewRequest({ ws, ops }, { domain, receivedAt, address, confirmation }, {
  admission, creationWindowMs = PREVIEW_CREATION_WINDOW_MS, now = new Date(), databaseNow = null, secret = newAccessSecret(),
}) {
  if (!Number.isSafeInteger(creationWindowMs) || creationWindowMs < 1) throw new TypeError("Invalid creation window");
  const creationDeadline = performance.now() + creationWindowMs;
  const created = new Date(now);
  const admitted = await admitPreview(ops, admission, { address, confirmation }, (tx) => enqueuePreviewJob(tx, {
    workspaceId: secret.workspaceId,
    step: 0,
    action: "start",
    runAfter: new Date(created.getTime() + creationWindowMs),
    deadline: new Date(created.getTime() + 30 * day),
    now: created,
  }), { now: databaseNow });
  if (admitted.status !== "admitted") return { status: admitted.status };

  // The same secret on every attempt: a collision fails the request instead of attaching elsewhere,
  // and the delayed job then ends without a root.
  await createPreview(ws, { domain, receivedAt }, () => secret, { creationDeadline });
  await releasePreviewJob(ops, admitted.job.id, { now: created });
  return { status: "admitted", previewId: secret.previewId, accessToken: secret.accessToken };
}

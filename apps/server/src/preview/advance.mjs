import { withWorkspace } from "../db/workspace.mjs";
import { finishJob, renewClaim, retryJob } from "../ops/jobs.mjs";
import { enqueuePreviewJob, PREVIEW_CREATION_WINDOW_MS, validatePreviewAction } from "../ops/preview-jobs.mjs";
import { readPreviewRun, updatePreviewRun } from "./store.mjs";

// One short step of a preview («Продолжение работы», п. 2–5). No SQL transaction is open while the
// handler works; the step is fixed by its version, the continuation is enqueued before the claim ends,
// and a repeated claim only adds what is missing.

const day = 24 * 3_600_000;

function defaultSchedule(_run, now) {
  return { runAfter: new Date(now.getTime() + 1_000), priority: "interactive" };
}

export async function enqueuePreviewActions(ops, workspaceId, run, handlers, now) {
  for (const action of run.actions) {
    const schedule = handlers[action]?.schedule ?? defaultSchedule;
    const { runAfter, priority } = schedule(run, now);
    await enqueuePreviewJob(ops, {
      workspaceId, step: run.step, action, runAfter, priority,
      deadline: new Date(Math.max(new Date(runAfter).getTime(), now.getTime()) + 30 * day), now,
    });
  }
}

async function readState(client, { lock = false } = {}) {
  const { rows: [root] } = await client.query(
    `SELECT kind, expires_at FROM ws.workspace WHERE id = ws.current_workspace_id()${lock ? " FOR UPDATE" : ""}`,
  );
  return { root, run: root?.kind === "preview" ? await readPreviewRun(client, { lock }) : null };
}

function isLive(root, now) {
  return root?.kind === "preview" && root.expires_at > now;
}

/**
 * @param claim a claimed preview job (payload { step, action }, workspace_id from the queue only).
 * @param handlers { [action]: { run({ run, workspaceId, now, stillOwned }) → { changes, actions }, schedule?(run, now) } }
 *   `changes` are run fields of the next step; `actions` are action names to enqueue for it.
 * @returns { outcome } for logs and tests.
 */
export async function advancePreview({ ws, ops }, claim, {
  handlers, now: clock = () => new Date(), creationWindowMs = PREVIEW_CREATION_WINDOW_MS, retryMs = 1_000, beforeSave,
}) {
  const now = clock();
  const { step, action } = claim.payload;
  const workspaceId = claim.workspace_id;
  const finish = async (outcome, status = "done") => {
    const finished = await finishJob(ops, claim, { status, result: { outcome }, now: clock() });
    return { outcome: finished ? outcome : "lost_claim" };
  };
  const recover = async (run) => {
    await enqueuePreviewActions(ops, workspaceId, run, handlers, clock());
    return finish("recovered");
  };

  const { root, run } = await withWorkspace(ws, workspaceId, readState);
  if (root && root.kind !== "preview") return finish("expired");
  if (!root || !run) {
    // The creation transaction is bounded, so after its window a missing root is final.
    if (now.getTime() < new Date(claim.created_at).getTime() + creationWindowMs) {
      const retryAt = clock();
      const retried = await retryJob(ops, claim, { now: retryAt, runAfter: new Date(retryAt.getTime() + retryMs) });
      return { outcome: retried ? "waiting_root" : "lost_claim" };
    }
    return finish("no_preview");
  }
  // Even an already expired preview needs a cleanup if the first capture was delayed.
  await enqueuePreviewJob(ops, {
    workspaceId, kind: "preview_cleanup", step: 0, action: "cleanup", priority: "background",
    runAfter: root.expires_at, deadline: new Date(new Date(root.expires_at).getTime() + 7 * day), now,
  });
  if (!isLive(root, clock())) return finish("expired");

  // This step was already fixed by an earlier claim that stopped before enqueuing: add what is missing.
  if (run.step === step + 1) return recover(run);
  if (run.step !== step) return finish("superseded");

  const handler = handlers[action];
  if (!handler) return finish("unknown_action", "failed");
  const current = await withWorkspace(ws, workspaceId, readState);
  const checkedAt = clock();
  if (!isLive(current.root, checkedAt)) return finish("expired");
  if (current.run?.step === step + 1) return recover(current.run);
  if (current.run?.step !== step) return finish("superseded");
  if (!await renewClaim(ops, claim, { now: checkedAt })) return { outcome: "lost_claim" };

  // The handler uses this guard again before any later external call.
  const stillOwned = async () => {
    const current = await withWorkspace(ws, workspaceId, readState);
    const checkedAt = clock();
    return current.run?.step === step && isLive(current.root, checkedAt)
      && await renewClaim(ops, claim, { now: checkedAt });
  };
  const decision = await handler.run({ run: current.run, workspaceId, now: checkedAt, stillOwned });

  const saved = await withWorkspace(ws, workspaceId, async (client) => {
    const current = await readState(client, { lock: true });
    const checkedAt = clock();
    if (!isLive(current.root, checkedAt)) return { outcome: "expired" };
    if (current.run?.step === step + 1) return { outcome: "recovered", run: current.run };
    if (current.run?.step !== step) return { outcome: "superseded" };
    // Renew after any wait for the workspace locks. A replaced claim cannot commit a decision.
    if (!await renewClaim(ops, claim, { now: checkedAt })) return { outcome: "lost_claim" };
    const changes = beforeSave ? await beforeSave(client, current.run, decision.changes) : decision.changes;
    const { rows: [{ live }] } = await client.query(
      "SELECT expires_at > clock_timestamp() AS live FROM ws.workspace WHERE id = ws.current_workspace_id()",
    );
    if (!live || !isLive(current.root, clock())) return { outcome: "expired" };
    if (!await renewClaim(ops, claim, { now: clock() })) return { outcome: "lost_claim" };
    const actions = decision.actions ?? [];
    for (const nextAction of actions) validatePreviewAction(nextAction);
    const next = await updatePreviewRun(client, step, { ...changes, actions });
    return { outcome: "advanced", run: next };
  });
  if (saved.outcome === "lost_claim") return { outcome: "lost_claim" };
  if (saved.outcome === "recovered") return recover(saved.run);
  if (saved.outcome !== "advanced") return finish(saved.outcome);
  await enqueuePreviewActions(ops, workspaceId, saved.run, handlers, clock());
  return finish("advanced");
}

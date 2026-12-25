import { withWorkspace } from "../db/workspace.mjs";
import { finishJob, renewClaim, retryJob } from "../ops/jobs.mjs";
import { enqueuePreviewJob } from "../ops/preview-jobs.mjs";
import { readPreviewRun, updatePreviewRun } from "./store.mjs";

// One short step of a preview («Продолжение работы», п. 2–5). No SQL transaction is open while the
// handler works; the step is fixed by its version, the continuation is enqueued before the claim ends,
// and a repeated claim only adds what is missing.

const day = 24 * 3_600_000;

function defaultSchedule(_run, now) {
  return { runAfter: new Date(now.getTime() + 1_000), priority: "interactive" };
}

async function enqueueActions(ops, workspaceId, run, handlers, now) {
  for (const action of run.actions) {
    const schedule = handlers[action]?.schedule ?? defaultSchedule;
    const { runAfter, priority } = schedule(run, now);
    await enqueuePreviewJob(ops, {
      workspaceId, step: run.step, action, runAfter, priority,
      deadline: new Date(Math.max(new Date(runAfter).getTime(), now.getTime()) + 30 * day), now,
    });
  }
}

async function readState(ws, workspaceId) {
  return withWorkspace(ws, workspaceId, async (client) => {
    const { rows: [root] } = await client.query(
      "SELECT kind, expires_at FROM ws.workspace WHERE id = ws.current_workspace_id()",
    );
    return { root: root ?? null, run: root ? await readPreviewRun(client) : null };
  });
}

/**
 * @param claim a claimed preview job (payload { step, action }, workspace_id from the queue only).
 * @param handlers { [action]: { run({ run, workspaceId, now, stillOwned }) → { changes, actions }, schedule?(run, now) } }
 *   `changes` are run fields of the next step; `actions` are action names to enqueue for it.
 * @returns { outcome } for logs and tests.
 */
export async function advancePreview({ ws, ops }, claim, { handlers, now: clock = () => new Date(), creationWindowMs = 10_000, retryMs = 1_000 }) {
  const now = clock();
  const { step, action } = claim.payload;
  const workspaceId = claim.workspace_id;
  const finish = async (outcome, status = "done") => {
    await finishJob(ops, claim, { status, result: { outcome }, now });
    return { outcome };
  };

  const { root, run } = await readState(ws, workspaceId);
  if (!root || !run) {
    // The creation transaction is bounded, so after its window a missing root is final.
    if (now.getTime() < new Date(claim.created_at).getTime() + creationWindowMs) {
      await retryJob(ops, claim, { now, runAfter: new Date(now.getTime() + retryMs) });
      return { outcome: "waiting_root" };
    }
    return finish("no_preview");
  }
  if (root.kind !== "preview" || new Date(root.expires_at) <= now) return finish("expired");

  // Every preview has its cleanup job from the first capture on.
  await enqueuePreviewJob(ops, {
    workspaceId, kind: "preview_cleanup", step: 0, action: "cleanup", priority: "background",
    runAfter: root.expires_at, deadline: new Date(new Date(root.expires_at).getTime() + 7 * day), now,
  });

  // This step was already fixed by an earlier claim that stopped before enqueuing: add what is missing.
  if (run.step === step + 1) {
    await enqueueActions(ops, workspaceId, run, handlers, now);
    return finish("recovered");
  }
  if (run.step !== step) return finish("superseded");

  const handler = handlers[action];
  if (!handler) return finish("unknown_action", "failed");
  // Check the right to the claim before any external call.
  if (!(await renewClaim(ops, claim, { now }))) return { outcome: "lost_claim" };
  const decision = await handler.run({ run, workspaceId, now, stillOwned: () => renewClaim(ops, claim, { now: clock() }) });

  const next = await withWorkspace(ws, workspaceId, (client) => updatePreviewRun(client, step, {
    ...decision.changes, actions: decision.actions ?? [],
  }));
  if (!next) return finish("superseded");
  await enqueueActions(ops, workspaceId, next, handlers, now);
  return finish("advanced");
}

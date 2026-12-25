import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { claimJob, finishJob } from "../src/ops/jobs.mjs";
import { admissionConfig } from "../src/ops/preview-admission.mjs";
import { claimPreviewJob, enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { newAccessSecret, withPreviewAccess } from "../src/preview/access.mjs";
import { advancePreview } from "../src/preview/advance.mjs";
import { createPreviewRequest } from "../src/preview/create.mjs";
import { readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const t0 = Date.parse("2026-12-24T10:00:00Z");
const at = (ms) => new Date(t0 + ms);
const admission = admissionConfig({ addressKeys: [randomBytes(32)], dailyAddressLimit: 50 });
let counter = 0;
const confirmation = () => ({ ok: true, fingerprint: createHash("sha256").update(`token-${(counter += 1)}`).digest("hex"), expiresAt: at(300_000).toISOString() });

test("a preview is created with a resumable first job and advances step by step", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 3 });
  const { migration: owner, ws_worker: ws, ops_worker: ops } = pools;
  const calls = [];
  const handlers = {
    start: { run: async ({ run }) => { calls.push(["start", run.step]); return { changes: { state: "searching", stage: "search" }, actions: ["search"] }; } },
    search: {
      run: async ({ run }) => { calls.push(["search", run.step]); return { changes: { stage: "wait" }, actions: [] }; },
      schedule: (_run, now) => ({ runAfter: new Date(now.getTime() + 5_000), priority: "background" }),
    },
  };
  const request = (secret, now = at(0)) => createPreviewRequest({ ws, ops }, {
    domain: "a.example.org", receivedAt: now.toISOString(), address: `198.51.100.${(counter % 200) + 1}`, confirmation: confirmation(),
  }, { admission, now, databaseNow: now, secret, creationWindowMs: 10_000 });
  const jobsOf = async (workspaceId) => (await owner.query(
    "SELECT id, kind, status, payload, run_after FROM ops.job WHERE workspace_id = $1 ORDER BY id", [workspaceId],
  )).rows;
  const stepOf = (workspaceId) => withWorkspace(ws, workspaceId, (client) => readPreviewRun(client));

  await t.test("creation returns the link once and makes the first job available at once", async () => {
    const secret = newAccessSecret();
    const created = await request(secret);
    assert.deepEqual(created, { status: "admitted", previewId: secret.previewId, accessToken: secret.accessToken });
    const [job] = await jobsOf(secret.workspaceId);
    assert.deepEqual([job.kind, job.status, job.payload], ["preview", "queued", { step: 0, action: "start" }]);
    assert.equal(job.run_after.getTime(), t0);
    await withPreviewAccess(ws, created, {}, async () => {});
  });

  await t.test("a research worker never claims preview jobs", async () => {
    assert.equal(await claimJob(ops, { now: at(1_000) }), null);
  });

  await t.test("one step: handler outside transactions, versioned change, continuation before finishing", async () => {
    const claim = await claimPreviewJob(ops, { now: at(1_000) });
    assert.equal(claim.payload.action, "start");
    const result = await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) });
    assert.equal(result.outcome, "advanced");
    const run = await stepOf(claim.workspace_id);
    assert.deepEqual([run.step, run.state, run.stage, run.actions], [1, "searching", "search", ["search"]]);
    const jobs = await jobsOf(claim.workspace_id);
    assert.deepEqual(jobs.map((job) => [job.kind, job.payload.action, job.payload.step, job.status]).sort(), [
      ["preview", "search", 1, "queued"], ["preview", "start", 0, "done"], ["preview_cleanup", "cleanup", 0, "queued"],
    ]);
    // The schedule of the enqueued action decides: "search" is background work five seconds later.
    const search = jobs.find((job) => job.payload.action === "search");
    assert.equal(search.run_after.getTime(), t0 + 6_000);
    assert.equal(await claimPreviewJob(ops, { now: at(5_999) }), null);

    const next = await claimPreviewJob(ops, { now: at(6_000) });
    assert.equal((await advancePreview({ ws, ops }, next, { handlers, now: () => at(6_000) })).outcome, "advanced");
    assert.deepEqual(calls, [["start", 0], ["search", 1]]);
    assert.equal((await stepOf(claim.workspace_id)).step, 2);
  });

  await t.test("a stop after the process died before the rows were written ends without work", async () => {
    const secret = newAccessSecret();
    // The admission and its delayed job are committed, the preview rows never are.
    const brokenWs = { connect: async () => { throw new Error("database gone"); } };
    await assert.rejects(createPreviewRequest({ ws: brokenWs, ops }, {
      domain: "b.example.org", receivedAt: at(0).toISOString(), address: "198.51.100.250", confirmation: confirmation(),
    }, { admission, now: at(0), databaseNow: at(0), secret, creationWindowMs: 10_000 }), /database gone/);
    const [job] = await jobsOf(secret.workspaceId);
    assert.equal(job.run_after.getTime(), t0 + 10_000, "the first job stays delayed");
    const claim = await claimJob(ops, { now: at(10_000), jobId: job.id, kinds: ["preview"] });
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(10_000) })).outcome, "no_preview");
    assert.equal(calls.length, before);
    assert.equal((await jobsOf(secret.workspaceId))[0].status, "done");
  });

  await t.test("within the creation window a missing root is read again later", async () => {
    const secret = newAccessSecret();
    const job = await enqueuePreviewJob(ops, { workspaceId: secret.workspaceId, step: 0, action: "start", runAfter: at(0), deadline: at(86_400_000), now: at(0) });
    const claim = await claimJob(ops, { now: at(3_000), jobId: job.id, kinds: ["preview"] });
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(3_000) })).outcome, "waiting_root");
    const [row] = await jobsOf(secret.workspaceId);
    assert.deepEqual([row.status, row.run_after.getTime()], ["queued", t0 + 4_000]);
  });

  await t.test("rows written but the job never released: the delayed capture continues normally", async () => {
    const secret = newAccessSecret();
    await request(secret);
    await owner.query("UPDATE ops.job SET run_after = $2 WHERE workspace_id = $1", [secret.workspaceId, at(10_000)]);
    assert.equal(await claimJob(ops, { now: at(9_999), kinds: ["preview"], jobId: `preview:${secret.workspaceId}:0:start` }), null);
    const claim = await claimJob(ops, { now: at(10_000), kinds: ["preview"], jobId: `preview:${secret.workspaceId}:0:start` });
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(10_000) })).outcome, "advanced");
  });

  await t.test("a step fixed before a crash is only completed: no second handler call, no duplicate job", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const claim = await claimPreviewJob(ops, { now: at(1_000) });
    assert.equal(claim.workspace_id, secret.workspaceId);
    // The earlier claim fixed step 1 and died before enqueuing its continuation.
    await withWorkspace(ws, secret.workspaceId, (client) => updatePreviewRun(client, 0, { stage: "search", actions: ["search"] }));
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) })).outcome, "recovered");
    assert.equal(calls.length, before);
    const pending = (await jobsOf(secret.workspaceId)).filter((job) => job.payload.action === "search");
    assert.equal(pending.length, 1);
    // A second recovery of the same step adds nothing.
    await enqueuePreviewJob(ops, { workspaceId: secret.workspaceId, step: 1, action: "search", runAfter: at(5_000), deadline: at(86_400_000), now: at(1_000) });
    assert.equal((await jobsOf(secret.workspaceId)).filter((job) => job.payload.action === "search").length, 1);
  });

  await t.test("an old claim of a superseded step does nothing", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const claim = await claimPreviewJob(ops, { now: at(1_000) });
    await withWorkspace(ws, secret.workspaceId, async (client) => {
      await updatePreviewRun(client, 0, { stage: "x" });
      await updatePreviewRun(client, 1, { stage: "y" });
    });
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) })).outcome, "superseded");
    assert.equal(calls.length, before);
  });

  await t.test("a claim lost to another worker never calls the handler", async () => {
    const secret = newAccessSecret();
    await request(secret);
    const stale = await claimPreviewJob(ops, { now: at(1_000), leaseMs: 1_000 });
    // The lease expired and another worker took the job.
    const fresh = await claimJob(ops, { now: at(3_000), kinds: ["preview"], jobId: stale.id });
    assert.equal(fresh.attempts, stale.attempts + 1);
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, stale, { handlers, now: () => at(3_000) })).outcome, "lost_claim");
    assert.equal(calls.length, before);
    assert.equal((await stepOf(secret.workspaceId)).step, 0);
    await finishJob(ops, fresh, { status: "done", now: at(3_000) });
  });

  await t.test("an expired preview ends its jobs without any work", async () => {
    const secret = newAccessSecret();
    await request(secret);
    await owner.query("UPDATE ws.workspace SET expires_at = $2 WHERE id = $1", [secret.workspaceId, at(500)]);
    const claim = await claimJob(ops, { now: at(1_000), kinds: ["preview"], jobId: `preview:${secret.workspaceId}:0:start` });
    const before = calls.length;
    assert.equal((await advancePreview({ ws, ops }, claim, { handlers, now: () => at(1_000) })).outcome, "expired");
    assert.equal(calls.length, before);
  });

  await t.test("the queue holds no free text and keeps private and public jobs apart", async () => {
    const { rows } = await owner.query("SELECT payload FROM ops.job WHERE kind <> 'research'");
    assert.ok(rows.length > 0);
    for (const { payload } of rows) assert.deepEqual(Object.keys(payload).sort(), ["action", "step"]);
    const insert = (kind, workspaceId, payload) => owner.query(`
      INSERT INTO ops.job (id, kind, payload, workspace_id, priority, run_after, deadline, idempotency_key, request_ids, work_key, reason, created_at)
      VALUES ($1, $2, $3, $4, 'interactive', now(), now() + interval '1 day', $1, ARRAY[$1], $1, 'preview', now())
    `, [`bad-${(counter += 1)}`, kind, payload, workspaceId]);
    const violates = { code: "23514" };
    await assert.rejects(insert("preview", "w1", { step: 0, action: "start", domain: "a.example.org" }), violates);
    await assert.rejects(insert("preview", "w1", { step: 0, action: "start", note: "free text" }), violates);
    await assert.rejects(insert("preview", null, { step: 0, action: "start" }), violates);
    await assert.rejects(insert("research", "w1", { taskId: "x" }), violates);
    await assert.rejects(insert("rebuild", "w1", { step: 0, action: "start" }), violates);
  });
});

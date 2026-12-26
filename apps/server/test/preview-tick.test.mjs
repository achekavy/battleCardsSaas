import assert from "node:assert/strict";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { claimJob, enqueueJob, finishJob } from "../src/ops/jobs.mjs";
import { enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { previewTick } from "../src/ops/preview-tick.mjs";
import { createPreview, withPreviewAccess } from "../src/preview/access.mjs";
import { advancePreview } from "../src/preview/advance.mjs";
import { expirePreview } from "../src/preview/expire.mjs";
import { updatePreviewRun } from "../src/preview/store.mjs";
import { profileSnapshot } from "../src/profile/snapshot.mjs";
import { publishRelease } from "../src/release/publish.mjs";
import { smallPairWorld } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const day = 24 * 3_600_000;

async function waitForBlockedLock(owner) {
  for (let attempt = 0; attempt < 250; attempt += 1) {
    const { rows: [{ blocked }] } = await owner.query("SELECT EXISTS (SELECT 1 FROM pg_locks WHERE NOT granted) AS blocked");
    if (blocked) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("The cleanup never waited for a lock");
}

test("expired previews are deleted alone; extended ones move their cleanup", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 4 });
  const { migration: owner, ws_worker: ws, ops_worker: ops } = pools;
  const receivedAt = new Date().toISOString();
  const expiresOf = async (id) => (await owner.query("SELECT expires_at FROM ws.workspace WHERE id = $1", [id])).rows[0]?.expires_at;
  const cleanupClaim = async (workspaceId, runAfter, step = 0, options = {}) => {
    const job = await enqueuePreviewJob(ops, { workspaceId, kind: "preview_cleanup", step, action: "cleanup", priority: "background", runAfter, deadline: new Date(runAfter.getTime() + 7 * day), now: new Date() });
    return claimJob(ops, { now: runAfter, jobId: job.id, kinds: ["preview_cleanup"], ...options });
  };
  const rowsOf = async (workspaceId) => (await owner.query(`
    SELECT (SELECT count(*) FROM ws.workspace WHERE id = $1)::int AS roots,
      (SELECT count(*) FROM ws.access_link WHERE workspace_id = $1)::int AS links,
      (SELECT count(*) FROM ws.preview_run WHERE workspace_id = $1)::int AS runs,
      (SELECT count(*) FROM ws.sales_context WHERE workspace_id = $1)::int AS contexts,
      (SELECT count(*) FROM ws.release WHERE workspace_id = $1)::int AS releases
  `, [workspaceId])).rows[0];

  await t.test("every reference to the workspace root cascades, so deletion covers future tables too", async () => {
    const { rows } = await owner.query(`
      SELECT c.conrelid::regclass::text AS tbl, c.confdeltype
      FROM pg_constraint c WHERE c.contype = 'f' AND c.confrelid = 'ws.workspace'::regclass
    `);
    assert.ok(rows.length >= 5);
    for (const row of rows) assert.equal(row.confdeltype, "c", row.tbl);
  });

  const v = await createPreview(ws, { domain: "https://a.example.org/", receivedAt });
  const v2 = await createPreview(ws, { domain: "https://b.example.org/", receivedAt });
  const { create, productIds, snapshots } = await smallPairWorld(pools);
  await create("W_A");
  await owner.query("INSERT INTO ws.sales_context (workspace_id, seller_product_id, assumed) VALUES ($1, $2, true)", [v.workspaceId, productIds.alpha]);
  for (const workspaceId of ["W_A", v2.workspaceId]) {
    await publishRelease(ws, workspaceId, { operationKey: "initial", expectedReleaseN: 0, reason: "initial" });
  }
  await withWorkspace(ws, v.workspaceId, (client) => updatePreviewRun(client, 0, { stage: "search" }));

  await t.test("a cleanup before the expiry moves to the extended date", async () => {
    const original = await expiresOf(v.workspaceId);
    const openedAt = new Date(original.getTime() - 25 * day);
    let finishOpen;
    const holdOpen = new Promise((resolve) => { finishOpen = resolve; });
    let opened;
    const opening = new Promise((resolve) => { opened = resolve; });
    const open = withPreviewAccess(ws, v, { open: true, now: openedAt }, async () => {
      opened();
      await holdOpen;
    });
    await Promise.race([opening, open]);
    const claim = await cleanupClaim(v.workspaceId, original);
    const cleanup = expirePreview({ ws, ops }, claim, { now: () => original, databaseNow: original });
    try {
      await waitForBlockedLock(owner);
    } finally {
      finishOpen();
      await open;
    }
    assert.equal((await cleanup).outcome, "extended");
    const extended = await expiresOf(v.workspaceId);
    assert.equal(extended.getTime(), openedAt.getTime() + 30 * day);

    const { rows } = await owner.query("SELECT payload, status, run_after FROM ops.job WHERE workspace_id = $1 AND kind = 'preview_cleanup' ORDER BY (payload->>'step')::int", [v.workspaceId]);
    assert.deepEqual(rows.map((row) => [row.payload.step, row.status, row.run_after.getTime()]), [[0, "done", original.getTime()], [1, "queued", extended.getTime()]]);
    assert.deepEqual(await rowsOf(v.workspaceId), { roots: 1, links: 1, runs: 1, contexts: 1, releases: 0 });
  });

  await t.test("exactly at 30 days the preview is deleted with every private row, after a release in progress", async () => {
    const expiresAt = await expiresOf(v.workspaceId);
    const queuedStep = await enqueuePreviewJob(ops, { workspaceId: v.workspaceId, step: 1, action: "search", runAfter: expiresAt, deadline: new Date(expiresAt.getTime() + day), now: new Date() });
    const beforeExpiry = new Date(expiresAt.getTime() - 1);
    await withPreviewAccess(ws, v, { now: beforeExpiry }, async () => {});
    await assert.rejects(withPreviewAccess(ws, v, { now: expiresAt }, async () => assert.fail("expired link granted")), { code: "not_found" });
    const inFlight = await enqueuePreviewJob(ops, { workspaceId: v.workspaceId, step: 2, action: "search", runAfter: beforeExpiry, deadline: expiresAt });
    const inFlightClaim = await claimJob(ops, { now: beforeExpiry, jobId: inFlight.id, kinds: ["preview"] });
    const otherJob = await enqueuePreviewJob(ops, { workspaceId: v2.workspaceId, step: 1, action: "search", runAfter: expiresAt, deadline: new Date(expiresAt.getTime() + day) });
    const research = await enqueueJob(ops, { taskId: "public-1", mode: "identify", target: { url: "https://a.example.org/" }, budget: { maxSearches: 1, maxFetches: 1, deadline: new Date(Date.now() + day).toISOString() }, priority: "background" }, { reason: "preview" });

    // A release holds the root while the cleanup arrives: the cleanup waits, then checks the expiry.
    let release;
    const holding = new Promise((resolve) => { release = resolve; });
    let locked;
    const isLocked = new Promise((resolve) => { locked = resolve; });
    const publisher = publishRelease(ws, v.workspaceId, {
      operationKey: "initial", expectedReleaseN: 0, reason: "initial", now: beforeExpiry,
      async checkInputs() {
        locked();
        await holding;
      },
    });
    await Promise.race([isLocked, publisher]);
    const claim = await cleanupClaim(v.workspaceId, expiresAt, 1);
    const expiring = expirePreview({ ws, ops }, claim, { now: () => expiresAt, databaseNow: expiresAt });
    try {
      await waitForBlockedLock(owner);
    } finally {
      release();
      assert.equal((await publisher).changed, true);
    }
    assert.equal((await expiring).outcome, "deleted");

    assert.deepEqual(await rowsOf(v.workspaceId), { roots: 0, links: 0, runs: 0, contexts: 0, releases: 0 });
    const { rows: [step] } = await owner.query("SELECT status, error FROM ops.job WHERE id = $1", [queuedStep.id]);
    assert.deepEqual(step, { status: "failed", error: "preview_deleted" });
    const { rows: [running] } = await owner.query("SELECT status, error, lease_until FROM ops.job WHERE id = $1", [inFlight.id]);
    assert.deepEqual(running, { status: "failed", error: "preview_deleted", lease_until: null });
    assert.equal(await finishJob(ops, inFlightClaim, { status: "done", now: expiresAt }), false);
    assert.equal((await owner.query("SELECT status FROM ops.job WHERE id = $1", [otherJob.id])).rows[0].status, "queued");
    const { rows: [publicJob] } = await owner.query("SELECT status FROM ops.job WHERE id = $1", [research.id]);
    assert.equal(publicJob.status, "queued");
    // The company, the other preview and public knowledge are untouched.
    assert.deepEqual(await rowsOf("W_A"), { roots: 1, links: 0, runs: 0, contexts: 1, releases: 1 });
    assert.deepEqual(await rowsOf(v2.workspaceId), { roots: 1, links: 1, runs: 1, contexts: 0, releases: 1 });
    assert.deepEqual(await profileSnapshot(ws, productIds.alpha, snapshots.alpha.asOf), snapshots.alpha);
  });

  await t.test("a late answer cannot recreate a deleted preview; a repeated cleanup is harmless", async () => {
    assert.equal(await withWorkspace(ws, v.workspaceId, (client) => updatePreviewRun(client, 1, { stage: "late" })), null);
    await assert.rejects(withWorkspace(ws, v.workspaceId, (client) => client.query(
      "INSERT INTO ws.preview_run (workspace_id, preview_id, domain, received_at, updated_at) VALUES ($1, $2, 'x', now(), now())",
      [v.workspaceId, v.previewId],
    )), { code: "23503" });
    await assert.rejects(publishRelease(ws, v.workspaceId, {
      operationKey: "late", expectedReleaseN: 0, reason: "initial",
    }), { code: "workspace_unavailable" });
    const again = await cleanupClaim(v.workspaceId, new Date(), 7);
    assert.equal((await expirePreview({ ws, ops }, again)).outcome, "gone");
  });

  await t.test("a cleanup job pointing at a company deletes nothing", async () => {
    const claim = await cleanupClaim("W_A", new Date());
    assert.equal((await expirePreview({ ws, ops }, claim, { databaseNow: new Date(Date.now() + 1000 * day) })).outcome, "not_preview");
    assert.deepEqual(await rowsOf("W_A"), { roots: 1, links: 0, runs: 0, contexts: 1, releases: 1 });
  });

  await t.test("one millisecond before the expiry the preview stays", async () => {
    const expiresAt = await expiresOf(v2.workspaceId);
    const claim = await cleanupClaim(v2.workspaceId, new Date(expiresAt.getTime() - 1));
    assert.equal((await expirePreview({ ws, ops }, claim, { databaseNow: new Date(expiresAt.getTime() - 1) })).outcome, "extended");
    assert.equal((await rowsOf(v2.workspaceId)).roots, 1);
  });

  await t.test("a cleanup that loses its lease while blocked leaves deletion to the new claim", async () => {
    const preview = await createPreview(ws, { domain: "https://lease.example.org/", receivedAt });
    const expiresAt = await expiresOf(preview.workspaceId);
    const stale = await cleanupClaim(preview.workspaceId, expiresAt, 0, { leaseMs: 1 });
    let now = expiresAt;
    const { cleanup, fresh } = await withWorkspace(ws, preview.workspaceId, async (client) => {
      await client.query("SELECT 1 FROM ws.workspace WHERE id = ws.current_workspace_id() FOR UPDATE");
      const cleanup = expirePreview({ ws, ops }, stale, { now: () => now, databaseNow: expiresAt });
      await waitForBlockedLock(owner);
      now = new Date(expiresAt.getTime() + 1);
      const fresh = await claimJob(ops, { now, jobId: stale.id, kinds: ["preview_cleanup"] });
      assert.equal(fresh.attempts, stale.attempts + 1);
      return { cleanup, fresh };
    });
    assert.equal((await cleanup).outcome, "lost_claim");
    assert.equal((await rowsOf(preview.workspaceId)).roots, 1);
    assert.equal((await expirePreview({ ws, ops }, fresh, { now: () => now, databaseNow: now })).outcome, "deleted");
    assert.equal((await rowsOf(preview.workspaceId)).roots, 0);
  });

  await t.test("first start and deletion resume after an outage longer than their queue deadlines", async () => {
    const preview = await createPreview(ws, { domain: "https://outage.example.org/", receivedAt });
    const expiresAt = await expiresOf(preview.workspaceId);
    const now = new Date(expiresAt.getTime() + 8 * day);
    const job = await enqueuePreviewJob(ops, {
      workspaceId: preview.workspaceId, step: 0, action: "start",
      runAfter: new Date(expiresAt.getTime() - 30 * day), deadline: expiresAt,
    });
    const first = await claimJob(ops, { now, jobId: job.id, kinds: ["preview"] });
    assert.ok(first, "first capture must still leave a cleanup job after a long outage");
    await advancePreview({ ws, ops }, first, { now: () => now, handlers: { start: { run: () => assert.fail("expired preview started work") } } });
    const cleanup = await claimJob(ops, { now, jobId: `preview:${preview.workspaceId}:0:cleanup`, kinds: ["preview_cleanup"] });
    assert.equal(cleanup?.workspace_id, preview.workspaceId);
    assert.equal((await expirePreview({ ws, ops }, cleanup, { now: () => now, databaseNow: now })).outcome, "deleted");
    assert.equal((await rowsOf(preview.workspaceId)).roots, 0);
  });

  await t.test("cleanup jobs expired by the previous scheduler can still purge their preview", async () => {
    const preview = await createPreview(ws, { domain: "https://resume.example.org/", receivedAt });
    const expiresAt = await expiresOf(preview.workspaceId);
    const deadline = new Date(expiresAt.getTime() + 7 * day);
    const job = await enqueuePreviewJob(ops, {
      workspaceId: preview.workspaceId, kind: "preview_cleanup", step: 0, action: "cleanup",
      runAfter: expiresAt, deadline,
    });
    await owner.query("UPDATE ops.job SET status = 'failed', error = 'deadline_exceeded', finished_at = $2 WHERE id = $1", [job.id, deadline]);
    const cleanup = await claimJob(ops, { now: deadline, jobId: job.id, kinds: ["preview_cleanup"] });
    assert.equal(cleanup?.error, null);
    assert.equal((await expirePreview({ ws, ops }, cleanup, { now: () => deadline, databaseNow: deadline })).outcome, "deleted");
    assert.equal((await rowsOf(preview.workspaceId)).roots, 0);
  });

  await t.test("a new cleanup claim finishes cancellation if the worker stopped after deletion", async () => {
    const preview = await createPreview(ws, { domain: "https://cancel.example.org/", receivedAt });
    const expiresAt = await expiresOf(preview.workspaceId);
    const step = await enqueuePreviewJob(ops, {
      workspaceId: preview.workspaceId, step: 1, action: "search", runAfter: expiresAt,
      deadline: new Date(expiresAt.getTime() + day),
    });
    const first = await cleanupClaim(preview.workspaceId, expiresAt);
    const stoppedOps = {
      query(sql, args) {
        if (sql.includes("preview_deleted")) throw new Error("worker stopped");
        return ops.query(sql, args);
      },
    };
    await assert.rejects(expirePreview({ ws, ops: stoppedOps }, first, {
      now: () => expiresAt, databaseNow: expiresAt,
    }), /worker stopped/);
    assert.equal((await rowsOf(preview.workspaceId)).roots, 0);
    const now = new Date(expiresAt.getTime() + 31_000);
    const retry = await claimJob(ops, { now, jobId: first.id, kinds: ["preview_cleanup"] });
    assert.equal(retry.attempts, first.attempts + 1);
    assert.equal((await expirePreview({ ws, ops }, retry, { now: () => now, databaseNow: now })).outcome, "gone");
    const { rows: [cancelled] } = await owner.query("SELECT status, error FROM ops.job WHERE id = $1", [step.id]);
    assert.deepEqual(cancelled, { status: "failed", error: "preview_deleted" });
  });
});

test("the minute tick cleans short-lived rows and reports delays; two ticks at once are fine", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 4 });
  const { migration: owner, ops_worker: ops } = pools;
  const night = new Date("2027-01-10T02:00:00Z");
  await owner.query(`
    INSERT INTO ops.preview_admission (address_hash, accepted_at) VALUES (decode(repeat('ab', 32), 'hex'), '2027-01-09T01:00:00Z');
    INSERT INTO ops.preview_confirmation (fingerprint, expires_at) VALUES (decode(repeat('cd', 32), 'hex'), '2027-01-10T01:00:00Z');
  `);
  await enqueuePreviewJob(ops, { workspaceId: "w-deferred", step: 4, action: "night_start", priority: "background", runAfter: night, deadline: new Date(night.getTime() + 30 * day), now: new Date("2027-01-09T12:00:00Z") });

  const [left, right] = await Promise.all([
    previewTick({ ops }, { now: new Date("2027-01-10T05:59:00Z"), databaseNow: new Date("2027-01-10T05:59:00Z") }),
    previewTick({ ops }, { now: new Date("2027-01-10T05:59:00Z"), databaseNow: new Date("2027-01-10T05:59:00Z") }),
  ]);
  assert.equal(left.cleaned.admissions + right.cleaned.admissions, 1);
  assert.equal(left.cleaned.confirmations + right.cleaned.confirmations, 1);
  assert.equal(left.nightDelayed, 0, "before 06:00 the night is still running");
  assert.equal(left.overdue, 1);

  const late = await previewTick({ ops }, { now: new Date("2027-01-10T06:00:00Z"), databaseNow: new Date("2027-01-10T06:00:00Z") });
  assert.deepEqual([late.nightDelayed, late.cleaned.admissions], [1, 0]);
  // After a stop the overdue night start is simply a ready job.
  const claim = await claimJob(ops, { now: new Date("2027-01-10T06:02:00Z"), kinds: ["preview"] });
  assert.equal(claim.payload.action, "night_start");
  assert.equal((await previewTick({ ops }, { now: new Date("2027-01-10T06:03:00Z") })).nightDelayed, 1, "a running night start past 06:00 is still a delay");
  const nextMorning = new Date("2027-01-11T03:00:00Z");
  const afterRestart = await previewTick({ ops }, { now: nextMorning, databaseNow: nextMorning });
  assert.equal(afterRestart.nightDelayed, 1, "midnight does not clear a delay from the previous night");
  assert.equal(afterRestart.expiredLeases, 1);
  const reclaimed = await claimJob(ops, { now: nextMorning, kinds: ["preview"] });
  assert.equal(reclaimed.attempts, claim.attempts + 1);
  assert.equal(await finishJob(ops, claim, { now: nextMorning, status: "done" }), false);
  assert.equal(await finishJob(ops, reclaimed, { now: nextMorning, status: "done" }), true);
  assert.equal((await previewTick({ ops }, { now: nextMorning, databaseNow: nextMorning })).nightDelayed, 0);
});

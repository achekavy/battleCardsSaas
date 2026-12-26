import assert from "node:assert/strict";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { claimJob, enqueueJob } from "../src/ops/jobs.mjs";
import { enqueuePreviewJob } from "../src/ops/preview-jobs.mjs";
import { previewTick } from "../src/ops/preview-tick.mjs";
import { createPreview, withPreviewAccess } from "../src/preview/access.mjs";
import { expirePreview } from "../src/preview/expire.mjs";
import { updatePreviewRun } from "../src/preview/store.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const day = 24 * 3_600_000;

test("expired previews are deleted alone; extended ones move their cleanup", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 4 });
  const { migration: owner, ws_worker: ws, ops_worker: ops } = pools;
  const receivedAt = new Date().toISOString();
  const expiresOf = async (id) => (await owner.query("SELECT expires_at FROM ws.workspace WHERE id = $1", [id])).rows[0]?.expires_at;
  const cleanupClaim = async (workspaceId, runAfter, step = 0) => {
    const job = await enqueuePreviewJob(ops, { workspaceId, kind: "preview_cleanup", step, action: "cleanup", priority: "background", runAfter, deadline: new Date(runAfter.getTime() + 7 * day), now: new Date() });
    return claimJob(ops, { now: runAfter, jobId: job.id, kinds: ["preview_cleanup"] });
  };
  const rowsOf = async (workspaceId) => (await owner.query(`
    SELECT (SELECT count(*) FROM ws.workspace WHERE id = $1)::int AS roots,
      (SELECT count(*) FROM ws.access_link WHERE workspace_id = $1)::int AS links,
      (SELECT count(*) FROM ws.preview_run WHERE workspace_id = $1)::int AS runs,
      (SELECT count(*) FROM ws.sales_context WHERE workspace_id = $1)::int AS contexts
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
  await owner.query(`
    INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ('W_A', 'W_A', 'company', 'Company A');
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v1', 'Vendor', 'a.example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('p1', 'v1', 'Product');
  `);
  await owner.query("INSERT INTO ws.sales_context (workspace_id, seller_product_id, assumed) VALUES ($1, 'p1', true), ('W_A', 'p1', false)", [v.workspaceId]);
  await withWorkspace(ws, v.workspaceId, (client) => updatePreviewRun(client, 0, { stage: "search" }));

  await t.test("a cleanup before the expiry moves to the extended date", async () => {
    const original = await expiresOf(v.workspaceId);
    const openedAt = new Date(original.getTime() - 25 * day);
    await withPreviewAccess(ws, v, { open: true, now: openedAt }, async () => {});
    const extended = await expiresOf(v.workspaceId);
    assert.equal(extended.getTime(), openedAt.getTime() + 30 * day);

    const claim = await cleanupClaim(v.workspaceId, original);
    const result = await expirePreview({ ws, ops }, claim, { now: () => original, databaseNow: original });
    assert.equal(result.outcome, "extended");
    const { rows } = await owner.query("SELECT payload, status, run_after FROM ops.job WHERE workspace_id = $1 AND kind = 'preview_cleanup' ORDER BY (payload->>'step')::int", [v.workspaceId]);
    assert.deepEqual(rows.map((row) => [row.payload.step, row.status, row.run_after.getTime()]), [[0, "done", original.getTime()], [1, "queued", extended.getTime()]]);
    assert.deepEqual(await rowsOf(v.workspaceId), { roots: 1, links: 1, runs: 1, contexts: 1 });
  });

  await t.test("exactly at 30 days the preview is deleted with every private row, after a release in progress", async () => {
    const expiresAt = await expiresOf(v.workspaceId);
    const queuedStep = await enqueuePreviewJob(ops, { workspaceId: v.workspaceId, step: 1, action: "search", runAfter: expiresAt, deadline: new Date(expiresAt.getTime() + day), now: new Date() });
    const research = await enqueueJob(ops, { taskId: "public-1", mode: "identify", target: { url: "https://a.example.org/" }, budget: { maxSearches: 1, maxFetches: 1, deadline: new Date(Date.now() + day).toISOString() }, priority: "background" }, { reason: "preview" });

    // A release holds the root while the cleanup arrives: the cleanup waits, then checks the expiry.
    let release;
    const holding = new Promise((resolve) => { release = resolve; });
    let locked;
    const isLocked = new Promise((resolve) => { locked = resolve; });
    const publisher = withWorkspace(ws, v.workspaceId, async (client) => {
      await client.query("SELECT 1 FROM ws.workspace WHERE id = ws.current_workspace_id() FOR UPDATE");
      locked();
      await holding;
    });
    await isLocked;
    const claim = await cleanupClaim(v.workspaceId, expiresAt, 1);
    const expiring = expirePreview({ ws, ops }, claim, { now: () => expiresAt, databaseNow: expiresAt });
    await new Promise((resolve) => setTimeout(resolve, 150));
    release();
    await publisher;
    assert.equal((await expiring).outcome, "deleted");

    assert.deepEqual(await rowsOf(v.workspaceId), { roots: 0, links: 0, runs: 0, contexts: 0 });
    const { rows: [step] } = await owner.query("SELECT status, error FROM ops.job WHERE id = $1", [queuedStep.id]);
    assert.deepEqual(step, { status: "failed", error: "preview_deleted" });
    const { rows: [publicJob] } = await owner.query("SELECT status FROM ops.job WHERE id = $1", [research.id]);
    assert.equal(publicJob.status, "queued");
    // The company, the other preview and public knowledge are untouched.
    assert.deepEqual(await rowsOf("W_A"), { roots: 1, links: 0, runs: 0, contexts: 1 });
    assert.deepEqual(await rowsOf(v2.workspaceId), { roots: 1, links: 1, runs: 1, contexts: 0 });
    assert.equal((await owner.query("SELECT count(*)::int AS n FROM kb.product")).rows[0].n, 1);
  });

  await t.test("a late answer cannot recreate a deleted preview; a repeated cleanup is harmless", async () => {
    assert.equal(await withWorkspace(ws, v.workspaceId, (client) => updatePreviewRun(client, 1, { stage: "late" })), null);
    await assert.rejects(withWorkspace(ws, v.workspaceId, (client) => client.query(
      "INSERT INTO ws.preview_run (workspace_id, preview_id, domain, received_at, updated_at) VALUES ($1, $2, 'x', now(), now())",
      [v.workspaceId, v.previewId],
    )), { code: "23503" });
    const again = await cleanupClaim(v.workspaceId, new Date(), 7);
    assert.equal((await expirePreview({ ws, ops }, again)).outcome, "gone");
  });

  await t.test("a cleanup job pointing at a company deletes nothing", async () => {
    const claim = await cleanupClaim("W_A", new Date());
    assert.equal((await expirePreview({ ws, ops }, claim, { databaseNow: new Date(Date.now() + 1000 * day) })).outcome, "not_preview");
    assert.deepEqual(await rowsOf("W_A"), { roots: 1, links: 0, runs: 0, contexts: 1 });
  });

  await t.test("one millisecond before the expiry the preview stays", async () => {
    const expiresAt = await expiresOf(v2.workspaceId);
    const claim = await cleanupClaim(v2.workspaceId, new Date(expiresAt.getTime() - 1));
    assert.equal((await expirePreview({ ws, ops }, claim, { databaseNow: new Date(expiresAt.getTime() - 1) })).outcome, "extended");
    assert.equal((await rowsOf(v2.workspaceId)).roots, 1);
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

  const late = await previewTick({ ops }, { now: new Date("2027-01-10T06:01:00Z"), databaseNow: new Date("2027-01-10T06:01:00Z") });
  assert.deepEqual([late.nightDelayed, late.cleaned.admissions], [1, 0]);
  // After a stop the overdue night start is simply a ready job.
  const claim = await claimJob(ops, { now: new Date("2027-01-10T06:02:00Z"), kinds: ["preview"] });
  assert.equal(claim.payload.action, "night_start");
  assert.equal((await previewTick({ ops }, { now: new Date("2027-01-10T06:03:00Z") })).nightDelayed, 1, "a running night start past 06:00 is still a delay");
});

import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../src/db/migrate.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { enqueuePreviewJob, claimPreviewJob } from "../src/ops/preview-jobs.mjs";
import { previewTick } from "../src/ops/preview-tick.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { createPreview, withPreviewAccess } from "../src/preview/access.mjs";
import { expirePreview } from "../src/preview/expire.mjs";
import { readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { profileSnapshot } from "../src/profile/snapshot.mjs";
import { readRelease } from "../src/release/read.mjs";
import { datedNow, modelDouble, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";
import { snapshot } from "./helpers/preview-isolation.mjs";
import { applicationState, assertEmptySchemas, startTransferRehearsal } from "./helpers/preview-transfer.mjs";

const day = 86_400_000;
const missingLink = { code: "not_found" };
const forbidden = { code: "42501" };
const runAt = (pools, preview, now) => withPreviewAccess(pools.ws_worker, preview, { now }, readPreviewRun);
const admissionSequence = async (owner) =>
  (await owner.query("SELECT last_value, is_called FROM ops.preview_admission_id_seq")).rows[0];

async function removeExpired(pools, jobId, at) {
  const deps = { ws: pools.ws_worker, ops: pools.ops_worker };
  const claim = await claimPreviewJob(deps.ops, { jobId, now: at });
  assert.equal(claim?.id, jobId);
  assert.deepEqual(await expirePreview(deps, claim, { now: () => at, databaseNow: at }), { outcome: "deleted" });
  const { cleaned } = await previewTick(deps, { databaseNow: at });
  assert.deepEqual(cleaned, { admissions: 1, confirmations: 1, dailyStarts: 1 });
}

test("preview-transfer on two disposable PostgreSQL 17.12 clusters", { timeout: 90_000 }, async (t) => {
  const { source, clean, createRestoreDatabase } = await startTransferRehearsal(t);
  await t.test("clean start applies the whole package once and has no operational rows", async () => {
    await assertEmptySchemas(clean.migration);
    const applied = await migrate(clean.migration);
    assert.ok(applied.length > 0);
    await seedCatalogTerms(clean.kb_writer);
    const initial = await applicationState(clean.migration);
    assert.equal(initial["ops.schema_migration"].count, applied.length);
    assert.ok(initial["kb.term"].count > 0);
    for (const [table, { count }] of Object.entries(initial)) {
      if (table !== "ops.schema_migration" && table !== "kb.term") assert.equal(count, 0, table);
    }
    assert.deepEqual(await migrate(clean.migration), []);
    await seedCatalogTerms(clean.kb_writer);
    assert.deepEqual(await applicationState(clean.migration), initial);
  });

  const { deps, productIds, snapshots } = await smallPairWorld(source);
  const baseTime = new Date();
  const survivor = await createPreview(deps.ws, { domain: "https://survives.example/", receivedAt: baseTime });
  const expiring = await createPreview(deps.ws, { domain: "https://expires.example/", receivedAt: baseTime });
  await withPreviewAccess(deps.ws, survivor, { open: true, now: +baseTime + day }, async () => {});
  for (const preview of [survivor, expiring]) {
    await withWorkspace(deps.ws, preview.workspaceId, async (db) => {
      await db.query("INSERT INTO ws.sales_context (workspace_id, seller_product_id) VALUES ($1, $2)",
        [preview.workspaceId, productIds.alpha]);
      const run = await updatePreviewRun(db, 0, { stage: "search", productId: productIds.alpha });
      assert.equal(run.step, 1);
    });
    await runComparisons(deps, preview.workspaceId, [pairInput(productIds.bravo)], {
      operationKey: "synthetic-initial", call: modelDouble([]), now: datedNow,
    });
  }
  const { rows: [{ expires_at: cutover }] } = await source.migration.query(
    "SELECT expires_at FROM ws.workspace WHERE id = $1", [expiring.workspaceId],
  );
  const frozenAt = new Date(+cutover - 1);
  const read = (pools, preview) => readRelease(pools.ws_worker, preview.workspaceId, { now: datedNow() });
  const release = await read(source, survivor);
  assert.equal(release.n, 1);
  assert.ok(release.competitors[0]?.cards.length);
  assert.ok((await read(source, expiring)).competitors[0]?.cards.length);
  assert.equal((await runAt(source, expiring, frozenAt)).step, 1);

  const cleanup = await enqueuePreviewJob(deps.ops, {
    workspaceId: expiring.workspaceId, kind: "preview_cleanup", step: 0, action: "cleanup",
    priority: "background", runAfter: cutover, deadline: new Date(+cutover + day), now: frozenAt,
  });
  const pending = await enqueuePreviewJob(deps.ops, {
    workspaceId: expiring.workspaceId, step: 1, action: "search",
    runAfter: cutover, deadline: new Date(+cutover + day), now: frozenAt,
  });
  const retained = await enqueuePreviewJob(deps.ops, {
    workspaceId: survivor.workspaceId, step: 1, action: "night_start",
    runAfter: cutover, deadline: new Date(+cutover + day), now: frozenAt,
  });
  await deps.ops.query("INSERT INTO ops.preview_admission (address_hash, accepted_at) VALUES ($1, $2)",
    [Buffer.alloc(32, 1), new Date(+cutover - day)]);
  await deps.ops.query("INSERT INTO ops.preview_confirmation (fingerprint, expires_at) VALUES ($1, $2)",
    [Buffer.alloc(32, 2), cutover]);
  await deps.ops.query("INSERT INTO ops.preview_daily_start (utc_day, host_hash, started_at) VALUES ($1, $2, $3)",
    [new Date(+cutover - day).toISOString().slice(0, 10), Buffer.alloc(32, 3), new Date(+cutover - day)]);
  await source.migration.query(`
    CREATE ROLE rehearsal_source_only NOLOGIN;
    CREATE TABLE public.rehearsal_excluded (marker text);
    INSERT INTO public.rehearsal_excluded VALUES ('outside approved schemas');
  `);

  const frozen = await applicationState(source.migration);
  const liveWorkspace = await snapshot(source.ws_worker, survivor.workspaceId);
  const sequence = await admissionSequence(source.migration);
  assert.ok(frozen["kb.batch_receipt"].count > 0);
  assert.ok(frozen["ws.thesis_link"].count > 0);
  assert.equal(frozen["ops.preview_admission"].count, 1);

  await t.test("snapshot failure rolls back copying, and retry preserves approved data", async (copyTest) => {
    const { pools: target, capture, restore, compareDefinitions, disableConnections } =
      await createRestoreDatabase(copyTest);
    await capture();
    await assert.rejects(restore({ fail: true }), (error) => {
      assert.match(error.stdout, /^copied_releases=2$/m);
      assert.match(error.stderr, /could not open file "\/dev\/null\/rehearsal-copy-failure" for reading/);
      return true;
    });
    await assertEmptySchemas(target.migration);
    assert.deepEqual(await applicationState(source.migration), frozen);
    assert.deepEqual(await read(source, survivor), release);

    await restore();
    await compareDefinitions();
    assert.deepEqual(await migrate(target.migration), []);
    assert.deepEqual(await applicationState(target.migration), frozen);
    assert.deepEqual(await admissionSequence(target.migration), sequence);
    const { rows: [scope] } = await target.migration.query(`
      SELECT to_regclass('public.rehearsal_excluded') AS outside,
        EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'rehearsal_source_only') AS source_role
    `);
    assert.deepEqual(scope, { outside: null, source_role: false });

    await copyTest.test("restored links, versions, role isolation and references", async () => {
      assert.deepEqual(await read(target, survivor), release);
      assert.deepEqual(await profileSnapshot(target.ws_worker, productIds.alpha, snapshots.alpha.asOf), snapshots.alpha);
      assert.deepEqual(await runAt(target, survivor, cutover), await runAt(source, survivor, frozenAt));
      assert.equal((await runAt(target, expiring, frozenAt)).step, 1);
      await assert.rejects(runAt(target, { ...survivor, accessToken: expiring.accessToken }, frozenAt), missingLink);
      await assert.rejects(runAt(target, expiring, cutover), missingLink);
      for (const role of ["kb_writer", "impact_reader", "ops_worker"]) {
        await assert.rejects(target[role].query("SELECT token_hash FROM ws.access_link"), forbidden);
      }
      assert.ok((await target.impact_reader.query("SELECT product_id FROM ws.competitor")).rowCount > 0);
      await assert.rejects(target.impact_reader.query("SELECT content FROM ws.material_version"), forbidden);
      await assert.rejects(target.ws_worker.query("UPDATE kb.product SET name = 'forbidden'"), forbidden);
      assert.equal((await target.ws_worker.query("SELECT id FROM ws.workspace")).rowCount, 0);
      await withWorkspace(target.ws_worker, survivor.workspaceId, async (db) => {
        assert.equal((await db.query("SELECT id FROM ws.workspace WHERE id = $1", [expiring.workspaceId])).rowCount, 0);
        assert.equal((await db.query("UPDATE ws.workspace SET name = 'forbidden' WHERE id = $1", [expiring.workspaceId])).rowCount, 0);
      });
      await assert.rejects(withWorkspace(target.ws_worker, survivor.workspaceId, (db) =>
        db.query("UPDATE ws.sales_context SET seller_product_id = 'missing-product' WHERE workspace_id = $1",
          [survivor.workspaceId])), { code: "23503" });
      assert.deepEqual(await applicationState(target.migration), frozen);
    });

    await copyTest.test("expire restored link and short-lived records before serving", async () => {
      await removeExpired(target, cleanup.id, cutover);
      await assert.rejects(runAt(target, expiring, cutover), missingLink);
      const { rows: [oldJob] } = await target.ops_worker.query("SELECT status, error FROM ops.job WHERE id = $1", [pending.id]);
      assert.deepEqual(oldJob, { status: "failed", error: "preview_deleted" });
      const state = await applicationState(target.migration);
      assert.equal(state["ws.workspace"].count, 1);
      assert.equal(state["ws.access_link"].count, 1);
      assert.equal(state["ws.preview_run"].count, 1);
      assert.equal(state["ws.release"].count, 1);
      assert.deepEqual(await read(target, survivor), release);
      assert.deepEqual(await snapshot(target.ws_worker, survivor.workspaceId), liveWorkspace);
      for (const table of Object.keys(liveWorkspace)) {
        const { rowCount } = await target.migration.query(
          `SELECT 1 FROM ws."${table}" WHERE workspace_id = $1 LIMIT 1`, [expiring.workspaceId],
        );
        assert.equal(rowCount, 0, table);
      }
      for (const table of Object.keys(frozen).filter((name) => name.startsWith("kb."))) {
        assert.deepEqual(state[table], frozen[table], table);
      }
    });

    await copyTest.test("disable target before resuming writes and queue on the unchanged source", async () => {
      await disableConnections();
      assert.deepEqual(await applicationState(source.migration), frozen);
      await removeExpired(source, cleanup.id, cutover);
      await assert.rejects(runAt(source, expiring, cutover), missingLink);
      const resumed = await withPreviewAccess(deps.ws, survivor, { now: cutover, open: true }, (db) =>
        updatePreviewRun(db, 1, { stage: "resume" }));
      assert.equal(resumed.step, 2);
      assert.deepEqual(await read(source, survivor), release);
      assert.equal((await claimPreviewJob(deps.ops, { jobId: retained.id, now: cutover }))?.id, retained.id);
    });
  });
});

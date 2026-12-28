import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import test from "node:test";
import { migrate } from "../src/db/migrate.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { factChangedMessage } from "../src/intake/changes.mjs";
import { findAffected } from "../src/impact/find.mjs";
import { dispatchChange } from "../src/ops/dispatch.mjs";
import { finishJob } from "../src/ops/jobs.mjs";
import { claimRebuild, readRebuildJob } from "../src/ops/rebuild.mjs";
import { prepareComparison } from "../src/pair/request.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { datedNow, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";

test("a public change dispatches atomically to both roles and never extends running work", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A");
  await create("W_B", productIds.bravo);
  await prepareComparison(deps.ws, "W_A", { ...pairInput(productIds.bravo), asOf: "2026-12-23" });
  await prepareComparison(deps.ws, "W_B", { ...pairInput(productIds.alpha), asOf: "2026-12-23" });
  const { rows: changes } = await deps.kb.query(`
    SELECT * FROM kb.fact_change WHERE product_id = $1 AND section = 1 AND kind = 'new' ORDER BY id
  `, [productIds.alpha]);
  const change = factChangedMessage(changes[0]);
  const next = factChangedMessage(changes[1]);
  const now = datedNow();
  assert.deepEqual((await findAffected(deps, change)).map(({ workspaceId }) => workspaceId), ["W_A", "W_B"]);
  await assert.rejects(deps.impact.query("SELECT content FROM ws.material_version"), { code: "42501" });
  await assert.rejects(deps.impact.query("SELECT reason FROM ws.topic_gap"), { code: "42501" });
  await assert.rejects(deps.impact.query("UPDATE ws.thesis_link SET current = false"), { code: "42501" });
  await assert.rejects(dispatchChange(deps, change, { now, afterEnqueue() { throw new Error("test interruption"); } }));
  assert.equal((await deps.ops.query("SELECT * FROM ops.job")).rowCount, 0);
  assert.equal((await deps.ops.query("SELECT * FROM ops.dispatched_change")).rowCount, 0);
  const deliveries = await Promise.all([dispatchChange(deps, change, { now }), dispatchChange(deps, change, { now })]);
  assert.equal(deliveries.filter(({ repeated }) => repeated).length, 1);
  const running = await claimRebuild(deps.ops, { now });
  assert.deepEqual(readRebuildJob(running).changeIds, [change.changeId]);
  await dispatchChange(deps, next, { now });
  const waiting = await deps.ops.query("SELECT id,payload FROM ops.job WHERE workspace_id = $1 AND status = 'queued'", [running.workspace_id]);
  assert.deepEqual(waiting.rows[0].payload.changeIds, [next.changeId]);
  assert.equal(await claimRebuild(deps.ops, { now, jobId: waiting.rows[0].id }), null);
  assert.equal(await finishJob(deps.ops, running, { status: "done", now }), true);
  assert.ok(await claimRebuild(deps.ops, { now }));
});

test("routing migration classifies unfinished rebuilds and preserves leases and delivery records", async (t) => {
  const { pools } = await startTestPostgres(t, { applyMigrations: false, maxConnections: 1 });
  const { migration: owner, ws_worker: ws, ops_worker: ops } = pools;
  const directory = new URL("../db/", import.meta.url);
  const migrations = (await readdir(directory)).filter((file) => /^\d{3}-.*\.sql$/.test(file)).sort();
  const previous = migrations.filter((file) => Number(file.slice(0, 3)) <= 21);
  // Every migration after 021 is applied in directory order, whatever the newest one is.
  const laterMigrations = migrations.filter((file) => Number(file.slice(0, 3)) > 21);
  for (const file of previous) await owner.query(await readFile(new URL(file, directory), "utf8"));
  await owner.query(`
    CREATE TABLE ops.schema_migration (version integer PRIMARY KEY, name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP)
  `);
  for (const file of previous) await owner.query(
    "INSERT INTO ops.schema_migration(version, name) VALUES ($1,$2)", [Number(file.slice(0, 3)), file],
  );

  const now = datedNow();
  const lease = new Date(+now + 30_000);
  for (const kind of ["company", "preview"]) {
    await withWorkspace(ws, kind, (client) => client.query(`
      INSERT INTO ws.workspace (id,workspace_id,kind,name,expires_at)
      VALUES ($1,$1,$1,$1,CASE WHEN $1 = 'preview' THEN clock_timestamp() + interval '1 day' END)
    `, [kind]));
  }
  const payload = { changeIds: ["legacy-public-change"], targets: [{ materialKey: "brief", locators: ["s1"] }],
    reconsider: [], unsafe: [] };
  for (const [id, workspace, ends] of [
    ["old-company-running", "company", lease], ["old-company-queued", "company", null],
    ["old-preview-queued", "preview", null], ["old-missing-running", "missing", lease],
  ]) {
    await ops.query(`
      INSERT INTO ops.job (id,kind,payload,workspace_id,priority,run_after,deadline,idempotency_key,request_ids,
        work_key,reason,status,attempts,lease_until,created_at)
      VALUES ($1,'rebuild',$2,$3,'background',$4,$4::timestamptz + interval '1 day',$1,ARRAY[$1,'historic-request'],
        $1,'nightly',CASE WHEN $5::timestamptz IS NULL THEN 'queued' ELSE 'running' END,
        CASE WHEN $5::timestamptz IS NULL THEN 0 ELSE 2 END,$5,$4)
    `, [id, payload, workspace, now, ends]);
  }
  await ops.query("INSERT INTO ops.dispatched_change (change_id, dispatched_at) VALUES ($1,$2)", ["legacy-public-change", now]);
  const knownJobs = () => ops.query("SELECT to_jsonb(j) - 'rebuild_workspace_kind' AS job FROM ops.job j WHERE workspace_id <> 'missing' ORDER BY id");
  const before = (await knownJobs()).rows;

  // Exercise the backfill with an owner that is still subject to forced RLS.
  await owner.query(`
    CREATE ROLE routing_migration_owner NOLOGIN;
    GRANT USAGE ON SCHEMA ws, ops TO routing_migration_owner;
    GRANT CREATE ON SCHEMA ops TO routing_migration_owner;
    GRANT USAGE, CREATE ON SCHEMA kb TO routing_migration_owner;
    GRANT REFERENCES (id) ON kb.mention, kb.product, kb.source TO routing_migration_owner;
    GRANT REFERENCES (evidence_id, check_attempt_id) ON kb.evidence_attempt TO routing_migration_owner;
    ALTER TABLE ws.workspace OWNER TO routing_migration_owner;
    ALTER TABLE ops.job OWNER TO routing_migration_owner;
    ALTER TABLE ops.schema_migration OWNER TO routing_migration_owner;
    ALTER TABLE kb.fact_change OWNER TO routing_migration_owner;
    ALTER TABLE kb.claim_version OWNER TO routing_migration_owner;
    SET ROLE routing_migration_owner;
  `);
  try {
    assert.equal((await owner.query("SELECT id FROM ws.workspace")).rowCount, 0);
    assert.deepEqual(await migrate(owner), laterMigrations);
    assert.equal((await owner.query("SELECT id FROM ws.workspace")).rowCount, 0);
    assert.deepEqual(await migrate(owner), []);
  } finally {
    await owner.query("RESET ROLE");
  }
  assert.deepEqual((await knownJobs()).rows, before);
  assert.deepEqual((await ops.query("SELECT rebuild_workspace_kind, status, error, lease_until FROM ops.job WHERE id = 'old-missing-running'")).rows,
    [{ rebuild_workspace_kind: null, status: "failed", error: "workspace_unavailable", lease_until: null }]);
  assert.equal((await ops.query("SELECT change_id FROM ops.dispatched_change WHERE change_id = 'legacy-public-change'")).rowCount, 1);
  await assert.rejects(ops.query("SELECT kind FROM ws.workspace"), { code: "42501" });
  await assert.rejects(ops.query("UPDATE ops.job SET rebuild_workspace_kind = NULL WHERE id = 'old-preview-queued'"), { code: "23514" });
  assert.equal(await claimRebuild(ops, { jobId: "old-preview-queued", now }), null);
  assert.equal(await claimRebuild(ops, { jobId: "old-company-queued", rebuildWorkspaceKind: "preview", now }), null);
  const preview = await claimRebuild(ops, { rebuildWorkspaceKind: "preview", now });
  assert.equal(preview.id, "old-preview-queued");
  assert.deepEqual(readRebuildJob(preview), { ...payload, workspaceId: "preview" });
  assert.equal(await claimRebuild(ops, { now }), null);
  const regained = await claimRebuild(ops, { now: lease });
  assert.equal(regained.id, "old-company-running");
  assert.equal(regained.attempts, 3);
  assert.equal(await finishJob(ops, { ...regained, attempts: 2 }, { status: "done", now: lease }), false);
  assert.equal(await finishJob(ops, regained, { status: "done", now: lease }), true);
  assert.equal((await claimRebuild(ops, { now: lease })).id, "old-company-queued");
});

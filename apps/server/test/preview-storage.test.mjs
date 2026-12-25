import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { migrate } from "../src/db/migrate.mjs";
import { withTransaction } from "../src/db/pool.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { insertPreviewRows, readPreviewRun, updatePreviewRun } from "../src/preview/store.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const previewTables = ["access_link", "preview_run"];
const hash = (label) => createHash("sha256").update(label).digest();
const receivedAt = "2026-12-24T10:00:00.000Z";

async function createRoot(worker, id, kind = "preview") {
  await withWorkspace(worker, id, (client) => client.query(
    "INSERT INTO ws.workspace (id, workspace_id, kind, name, expires_at) VALUES ($1, $1, $2, $1, $3)",
    [id, kind, kind === "preview" ? "2027-01-01T00:00:00Z" : null],
  ));
}

async function createPreview(worker, id, previewId = randomUUID()) {
  await createRoot(worker, id);
  return withWorkspace(worker, id, (client) => insertPreviewRows(client, {
    previewId, tokenHash: hash(id), domain: `${id.toLowerCase()}.example`, receivedAt,
  }));
}

function rejectsWith(code) {
  return (error) => {
    assert.equal(error.code, code, error.message);
    return true;
  };
}

test("preview tables migrate once after the existing schema and keep forced RLS", async (t) => {
  const { pools } = await startTestPostgres(t, { applyMigrations: false, maxConnections: 2 });
  const { migration: owner, ws_worker: worker } = pools;

  const applied = await migrate(owner);
  assert.ok(applied.includes("010-preview.sql"));
  assert.deepEqual(await migrate(owner), []);
  const { rows: ledger } = await owner.query("SELECT version FROM ops.schema_migration ORDER BY version");
  assert.equal(ledger.filter(({ version }) => version === 10).length, 1);

  await t.test("system catalog: workspace_id, forced policies, grants only to ws_worker", async () => {
    const { rows: columns } = await owner.query(`
      SELECT table_name, is_nullable FROM information_schema.columns
      WHERE table_schema = 'ws' AND table_name = ANY($1) AND column_name = 'workspace_id'
    `, [previewTables]);
    assert.deepEqual(columns.map((row) => [row.table_name, row.is_nullable]).sort(), [["access_link", "NO"], ["preview_run", "NO"]]);

    const { rows: tables } = await owner.query(`
      SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS forced, pg_get_userbyid(c.relowner) AS owner
      FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'ws' AND c.relname = ANY($1)
    `, [previewTables]);
    assert.equal(tables.length, 2);
    for (const table of tables) {
      assert.equal(table.rls, true);
      assert.equal(table.forced, true);
      assert.ok(!["kb_writer", "ws_worker", "impact_reader", "ops_worker"].includes(table.owner));
    }

    const { rows: policies } = await owner.query(`
      SELECT tablename, roles::text[] AS roles, cmd, qual, with_check FROM pg_policies
      WHERE schemaname = 'ws' AND tablename = ANY($1)
    `, [previewTables]);
    assert.equal(policies.length, 2);
    for (const policy of policies) {
      assert.deepEqual(policy.roles, ["ws_worker"]);
      assert.equal(policy.cmd, "ALL");
      assert.match(policy.qual, /workspace_id = ws\.current_workspace_id\(\)/);
      assert.match(policy.with_check, /workspace_id = ws\.current_workspace_id\(\)/);
    }

    for (const table of previewTables) {
      for (const role of ["kb_writer", "impact_reader", "ops_worker", "public"]) {
        const { rows: [granted] } = await owner.query(`
          SELECT bool_or(has_table_privilege($1, $2, p)) AS any
          FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p
        `, [role, `ws.${table}`]);
        assert.equal(granted.any, false, `${role} on ${table}`);
      }
      const { rows: [own] } = await owner.query(`
        SELECT has_table_privilege('ws_worker', $1, 'SELECT') AND has_table_privilege('ws_worker', $1, 'INSERT')
          AND has_table_privilege('ws_worker', $1, 'UPDATE') AND has_table_privilege('ws_worker', $1, 'DELETE') AS crud,
          has_table_privilege('ws_worker', $1, 'TRUNCATE') AS truncate
      `, [`ws.${table}`]);
      assert.deepEqual(own, { crud: true, truncate: false });
    }
  });

  const v = await createPreview(worker, "V");
  const v2 = await createPreview(worker, "V2");
  await createRoot(worker, "W_A", "company");

  await t.test("creation stores the hash, the run and one expiry for link and root", async () => {
    await withWorkspace(worker, "V", async (client) => {
      const { rows: [row] } = await client.query(`
        SELECT l.token_hash, l.created_at, l.last_used_at, l.expires_at AS link_expires, w.expires_at AS root_expires
        FROM ws.access_link AS l JOIN ws.workspace AS w ON w.id = l.workspace_id
      `);
      assert.deepEqual(row.token_hash, hash("V"));
      assert.equal(row.last_used_at.getTime(), row.created_at.getTime());
      assert.equal(row.link_expires.getTime(), row.created_at.getTime() + 720 * 3_600_000);
      assert.equal(row.root_expires.getTime(), row.link_expires.getTime());
      assert.equal(v.expiresAt.getTime(), row.link_expires.getTime());

      const run = await readPreviewRun(client);
      assert.equal(run.previewId, v.previewId);
      assert.equal(run.workspaceId, "V");
      assert.equal(run.domain, "v.example");
      assert.equal(run.state, "identifying");
      assert.equal(run.step, 0);
      assert.deepEqual([run.choices, run.awaitingProductIds, run.awaitingJobIds, run.reasons, run.timings], [[], [], [], [], {}]);
      assert.deepEqual(run.actions, []);
      assert.equal(run.receivedAt.toISOString(), receivedAt);
    });
  });

  await t.test("the link expiry is always 30 × 24 hours after its last use", async () => {
    for (const assignment of [
      "expires_at = expires_at + interval '1 hour'",
      "last_used_at = last_used_at + interval '1 hour'",
      "expires_at = last_used_at + interval '30 days' - interval '1 microsecond'",
    ]) {
      await assert.rejects(withWorkspace(worker, "V", (client) => client.query(
        `UPDATE ws.access_link SET ${assignment}`,
      )), rejectsWith("23514"), assignment);
    }
    // Moving both dates together is allowed; roll it back to keep V unchanged.
    await assert.rejects(withWorkspace(worker, "V", async (client) => {
      const { rowCount } = await client.query(
        "UPDATE ws.access_link SET last_used_at = last_used_at + interval '1 hour', expires_at = expires_at + interval '1 hour'",
      );
      assert.equal(rowCount, 1);
      throw new Error("rollback");
    }), /^Error: rollback$/);
  });

  await t.test("an empty context sees no rows and cannot write", async () => {
    await withTransaction(worker, async (client) => {
      for (const table of previewTables) {
        const { rowCount } = await client.query(`SELECT 1 FROM ws.${table}`);
        assert.equal(rowCount, 0);
      }
      await assert.rejects(readPreviewRun(client), /workspace context is required/);
      await assert.rejects(updatePreviewRun(client, 0, { stage: "x" }), /workspace context is required/);
    });
    await assert.rejects(withTransaction(worker, (client) => client.query(
      "INSERT INTO ws.preview_run (workspace_id, preview_id, domain, received_at, updated_at) VALUES ('V', $1, 'x.example', now(), now())",
      [randomUUID()],
    )), rejectsWith("42501"));
  });

  await t.test("another preview's rows are invisible and immutable, foreign parents are refused", async () => {
    await withWorkspace(worker, "V", async (client) => {
      const { rowCount: seen } = await client.query("SELECT 1 FROM ws.preview_run WHERE preview_id = $1", [v2.previewId]);
      assert.equal(seen, 0);
      const { rowCount: byHash } = await client.query("SELECT 1 FROM ws.access_link WHERE token_hash = $1", [hash("V2")]);
      assert.equal(byHash, 0);
      const { rowCount: updated } = await client.query("UPDATE ws.preview_run SET stage = 'stolen' WHERE workspace_id = 'V2'");
      assert.equal(updated, 0);
      const { rowCount: revoked } = await client.query("UPDATE ws.access_link SET revoked_at = now() WHERE workspace_id = 'V2'");
      assert.equal(revoked, 0);
      const { rowCount: deleted } = await client.query("DELETE FROM ws.access_link WHERE workspace_id <> 'V'");
      assert.equal(deleted, 0);
    });
    // Moving own rows to another workspace violates WITH CHECK.
    await assert.rejects(withWorkspace(worker, "V", (client) => client.query(
      "UPDATE ws.preview_run SET workspace_id = 'V2'",
    )), rejectsWith("42501"));
    // Writing into another workspace from this context is refused by the policy.
    await assert.rejects(withWorkspace(worker, "V", (client) => client.query(
      "INSERT INTO ws.access_link (workspace_id, token_hash, created_at, last_used_at, expires_at) VALUES ('V2', $1, now(), now(), now() + interval '720 hours')",
      [hash("other")],
    )), rejectsWith("42501"));
    // A company root can never carry a preview link or run, even in its own context.
    await assert.rejects(withWorkspace(worker, "W_A", (client) => insertPreviewRows(client, {
      previewId: randomUUID(), tokenHash: hash("W_A"), domain: "a.example", receivedAt,
    })), /preview root is missing/);
    await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(
      "INSERT INTO ws.preview_run (workspace_id, preview_id, domain, received_at, updated_at) VALUES ('W_A', $1, 'a.example', now(), now())",
      [randomUUID()],
    )), rejectsWith("23503"));
    await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(
      "INSERT INTO ws.access_link (workspace_id, token_hash, created_at, last_used_at, expires_at) VALUES ('W_A', $1, now(), now(), now() + interval '720 hours')",
      [hash("W_A")],
    )), rejectsWith("23503"));
    // A preview root with a link cannot be turned into a company.
    await assert.rejects(withWorkspace(worker, "V", (client) => client.query(
      "UPDATE ws.workspace SET kind = 'company', expires_at = NULL",
    )), rejectsWith("23503"));
    // Only one link and one run per preview.
    await assert.rejects(withWorkspace(worker, "V", (client) => insertPreviewRows(client, {
      previewId: randomUUID(), tokenHash: hash("V-again"), domain: "v.example", receivedAt,
    })), rejectsWith("23505"));
  });

  await t.test("a failed creation rolls back the root, link and run together", async () => {
    await assert.rejects(withWorkspace(worker, "V3", async (client) => {
      await client.query(
        "INSERT INTO ws.workspace (id, workspace_id, kind, name, expires_at) VALUES ('V3', 'V3', 'preview', 'V3', now())",
      );
      // Same preview ID as V: the run insert fails after the link was written.
      await insertPreviewRows(client, { previewId: v.previewId, tokenHash: hash("V3"), domain: "v3.example", receivedAt });
    }), rejectsWith("23505"));
    await withWorkspace(worker, "V3", async (client) => {
      for (const table of ["workspace", ...previewTables]) {
        const { rowCount } = await client.query(`SELECT 1 FROM ws.${table}`);
        assert.equal(rowCount, 0, table);
      }
    });
    const { rows: [counts] } = await owner.query(
      "SELECT (SELECT count(*) FROM ws.access_link)::int AS links, (SELECT count(*) FROM ws.preview_run)::int AS runs",
    );
    assert.deepEqual(counts, { links: 2, runs: 2 });
  });

  await t.test("step updates apply once; a stale step or concurrent writer gets null", async () => {
    const first = await withWorkspace(worker, "V", (client) => updatePreviewRun(client, 0, {
      state: "needs_choice",
      stage: "awaiting_choice",
      choices: [{ name: "A", url: "https://a.example/" }, { name: "A API", url: "https://a.example/api" }],
      awaitingJobIds: ["job-1"],
      reasons: ["Two products share the site."],
    }));
    assert.equal(first.step, 1);
    assert.equal(first.state, "needs_choice");
    assert.deepEqual(first.awaitingJobIds, ["job-1"]);
    assert.equal(await withWorkspace(worker, "V", (client) => updatePreviewRun(client, 0, { stage: "stale" })), null);
    // V2's step 0 is untouched by V's writes and cannot be advanced from V.
    assert.equal(await withWorkspace(worker, "V", (client) => client.query(
      "UPDATE ws.preview_run SET step = 99 WHERE preview_id = $1", [v2.previewId],
    )).then(({ rowCount }) => rowCount), 0);

    // Two writers expect step 1: the second waits for the first lock and then finds step 2.
    let release;
    const holding = new Promise((resolve) => { release = resolve; });
    let locked;
    const lockedReady = new Promise((resolve) => { locked = resolve; });
    const winner = withWorkspace(worker, "V", async (client) => {
      const run = await readPreviewRun(client, { lock: true });
      locked();
      await holding;
      return updatePreviewRun(client, run.step, { state: "searching", choices: [], selectedUrl: "https://a.example/" });
    });
    await lockedReady;
    const loser = withWorkspace(worker, "V", (client) => updatePreviewRun(client, 1, { state: "failed" }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    release();
    const [won, lost] = await Promise.all([winner, loser]);
    assert.equal(won.step, 2);
    assert.equal(won.state, "searching");
    assert.equal(lost, null);

    const deferred = await withWorkspace(worker, "V", (client) => updatePreviewRun(client, 2, {
      state: "deferred", deferredUntil: "2026-12-25T02:00:00Z",
    }));
    assert.equal(deferred.deferredUntil.toISOString(), "2026-12-25T02:00:00.000Z");
    await assert.rejects(withWorkspace(worker, "V", (client) => updatePreviewRun(client, 3, { deferredUntil: null })), rejectsWith("23514"));
  });

  await t.test("the actions a step must enqueue are recorded with that step only", async () => {
    const queued = await withWorkspace(worker, "V", (client) => updatePreviewRun(client, 3, {
      state: "identifying", deferredUntil: null, actions: ["identify", "cleanup"],
    }));
    assert.equal(queued.step, 4);
    assert.deepEqual(queued.actions, ["identify", "cleanup"]);
    assert.deepEqual((await withWorkspace(worker, "V", (client) => readPreviewRun(client))).actions, ["identify", "cleanup"]);
    // The next step starts without the previous step's actions unless it records its own.
    const next = await withWorkspace(worker, "V", (client) => updatePreviewRun(client, 4, { stage: "identifying" }));
    assert.equal(next.step, 5);
    assert.deepEqual(next.actions, []);
    for (const actions of ["ARRAY['Run step']", "ARRAY['identify', '']", "ARRAY['']", "ARRAY['identify', NULL]"]) {
      await assert.rejects(withWorkspace(worker, "V", (client) => client.query(
        `UPDATE ws.preview_run SET actions = ${actions}`,
      )), rejectsWith("23514"), actions);
    }
  });

  await t.test("inputs are validated before reaching the database", async () => {
    await withWorkspace(worker, "V2", async (client) => {
      const base = { previewId: randomUUID(), tokenHash: hash("x"), domain: "x.example", receivedAt };
      await assert.rejects(insertPreviewRows(client, { ...base, tokenHash: Buffer.alloc(31) }), /token hash/);
      await assert.rejects(insertPreviewRows(client, { ...base, tokenHash: "aa".repeat(32) }), /token hash/);
      await assert.rejects(insertPreviewRows(client, { ...base, previewId: "V2" }), /preview ID/);
      await assert.rejects(insertPreviewRows(client, { ...base, domain: "x .example" }), /domain/);
      await assert.rejects(insertPreviewRows(client, { ...base, receivedAt: "yesterday" }), /receipt time/);
      await assert.rejects(updatePreviewRun(client, 0, { workspaceId: "V" }), /Unknown run field/);
      await assert.rejects(updatePreviewRun(client, 0, { step: 5 }), /Unknown run field/);
      await assert.rejects(updatePreviewRun(client, 0, { state: "ready" }), /Invalid state/);
      await assert.rejects(updatePreviewRun(client, 0, { choices: [{ name: "A", url: "https://a/", id: 1 }] }), /Invalid choice/);
      await assert.rejects(updatePreviewRun(client, 0, { awaitingProductIds: ["p1", "p1"] }), /Duplicate/);
      await assert.rejects(updatePreviewRun(client, 0, { actions: ["identify", "identify"] }), /Duplicate/);
      await assert.rejects(updatePreviewRun(client, 0, { actions: ["Identify"] }), /Invalid action/);
      await assert.rejects(updatePreviewRun(client, -1, {}), /expected step/);
      assert.equal((await readPreviewRun(client)).step, 0);
    });
  });

  await t.test("deleting the root removes only that preview's rows", async () => {
    await withWorkspace(worker, "V2", (client) => client.query("DELETE FROM ws.workspace"));
    const { rows } = await owner.query(`
      SELECT 'link' AS kind, workspace_id FROM ws.access_link
      UNION ALL SELECT 'run', workspace_id FROM ws.preview_run
      UNION ALL SELECT 'root', id FROM ws.workspace ORDER BY 1, 2
    `);
    assert.deepEqual(rows.map((row) => `${row.kind}:${row.workspace_id}`), ["link:V", "root:V", "root:W_A", "run:V"]);
  });
});

test("one pooled connection never carries a preview context into the next transaction", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 1 });
  const { ws_worker: worker } = pools;
  const a = await createPreview(worker, "V");
  const b = await createPreview(worker, "V2");

  for (const [id, own] of [["V", a], ["V2", b], ["V", a]]) {
    const run = await withWorkspace(worker, id, (client) => readPreviewRun(client));
    assert.equal(run.previewId, own.previewId);
  }
  await assert.rejects(withWorkspace(worker, "V", async (client) => {
    await readPreviewRun(client);
    throw new Error("boom");
  }), /boom/);
  await withTransaction(worker, async (client) => {
    const { rows: [{ id }] } = await client.query("SELECT ws.current_workspace_id() AS id");
    assert.equal(id, null);
    const { rowCount } = await client.query("SELECT 1 FROM ws.preview_run");
    assert.equal(rowCount, 0);
  });
  assert.equal((await withWorkspace(worker, "V2", (client) => readPreviewRun(client))).previewId, b.previewId);
});

import assert from "node:assert/strict";
import test from "node:test";
import { migrate } from "../src/db/migrate.mjs";
import { createPool, withTransaction } from "../src/db/pool.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const workspaces = new Map([
  ["W_A", "company"],
  ["W_B", "company"],
  ["V", "preview"],
  ["V2", "preview"],
]);
const marker = (id) => `private-marker-${id}`;
const denied = { code: "42501" };

test("role pools pin the login role and require a separate migration owner", () => {
  assert.throws(() => createPool("invalid", {}), /Unknown database role/);
  assert.throws(() => createPool("kb_writer", { user: "ws_worker" }), /match role kb_writer/);
  assert.throws(() => createPool("migration", { user: "kb_writer" }), /separate database owner/);
  assert.throws(() => createPool("ws_worker", { connectionString: "postgresql://owner@localhost/" }), /without a connection string/);
});

test("failed rollback discards the damaged connection and preserves the original failure", async () => {
  const original = new Error("query failed");
  let discarded;
  const client = {
    async query(sql) {
      if (sql === "ROLLBACK") throw new Error("connection closed");
    },
    release(discard) {
      discarded = discard;
    },
  };
  await assert.rejects(
    withTransaction({ connect: async () => client }, async () => { throw original; }),
    (error) => error === original,
  );
  assert.equal(discarded, true);
});

test("PostgreSQL isolates workspaces and database roles", async (t) => {
  const { pools } = await startTestPostgres(t, { applyMigrations: false, maxConnections: 1 });
  const { migration: owner, ws_worker: worker } = pools;

  await t.test("migrations apply once and are recorded in the database", async () => {
    const applied = await migrate(owner);
    assert.equal(applied[0], "001-access.sql");
    assert.deepEqual(await migrate(owner), []);
    const { rows } = await owner.query("SELECT version, name FROM ops.schema_migration ORDER BY version");
    assert.deepEqual(rows[0], { version: 1, name: "001-access.sql" });
    assert.deepEqual(rows.map(({ name }) => name), applied);
  });

  await owner.query(`
    CREATE TABLE ws.access_test_marker (
      workspace_id text NOT NULL REFERENCES ws.workspace (id),
      local_id text NOT NULL,
      value text NOT NULL,
      PRIMARY KEY (workspace_id, local_id)
    );
    ALTER TABLE ws.access_test_marker ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ws.access_test_marker FORCE ROW LEVEL SECURITY;
    CREATE POLICY marker_context ON ws.access_test_marker TO ws_worker
      USING (workspace_id = ws.current_workspace_id())
      WITH CHECK (workspace_id = ws.current_workspace_id());
    GRANT SELECT, INSERT, UPDATE, DELETE ON ws.access_test_marker TO ws_worker;
  `);

  for (const [id, kind] of workspaces) {
    await withWorkspace(worker, id, async (client) => {
      await client.query(
        "INSERT INTO ws.workspace (id, workspace_id, kind, name, expires_at) VALUES ($1, $1, $2, $3, $4)",
        [id, kind, id, kind === "preview" ? "2027-01-30T00:00:00Z" : null],
      );
      await client.query(
        "INSERT INTO ws.access_test_marker (workspace_id, local_id, value) VALUES ($1, 'shared', $2)",
        [id, marker(id)],
      );
    });
  }

  await t.test("workspace callbacks require the workspace login role", async () => {
    await assert.rejects(withWorkspace(owner, "W_A", () => {
      assert.fail("workspace callback must not run on the migration connection");
    }), { message: "Workspace transactions require the ws_worker login role" });
  });

  await t.test("catalog confirms ownership, forced policies, and scoped grants", async () => {
    const { rows: [role] } = await owner.query("SELECT current_user AS name");
    const { rows: schemas } = await owner.query(`
      SELECT n.nspname AS name, pg_get_userbyid(n.nspowner) AS owner,
        EXISTS (SELECT FROM aclexplode(n.nspacl) WHERE grantee = 0) AS public_access
      FROM pg_namespace AS n
      WHERE n.nspname IN ('kb', 'ws', 'ops')
      ORDER BY n.nspname
    `);
    assert.deepEqual(schemas, ["kb", "ops", "ws"].map((name) => ({
      name, owner: role.name, public_access: false,
    })));

    const { rows: tables } = await owner.query(`
      SELECT c.relname AS name, pg_get_userbyid(c.relowner) AS owner,
        c.relrowsecurity AS rls, c.relforcerowsecurity AS forced,
        coalesce(a.attnotnull, false) AS not_null
      FROM pg_class AS c
      JOIN pg_namespace AS n ON n.oid = c.relnamespace
      LEFT JOIN pg_attribute AS a ON a.attrelid = c.oid
        AND a.attname = 'workspace_id' AND NOT a.attisdropped
      WHERE n.nspname = 'ws' AND c.relkind IN ('r', 'p')
      ORDER BY c.relname
    `);
    assert.ok(tables.some(({ name }) => name === "workspace"));
    assert.ok(tables.some(({ name }) => name === "access_test_marker"));
    for (const row of tables) {
      assert.deepEqual(row, { name: row.name, owner: role.name, rls: true, forced: true, not_null: true });
    }

    const schemaGrants = {
      kb_writer: ["kb"],
      ws_worker: ["kb", "ws"],
      impact_reader: ["ws"],
      ops_worker: ["ops"],
    };
    for (const [name, allowed] of Object.entries(schemaGrants)) {
      const { rows: [actual] } = await pools[name].query(`
        SELECT current_user AS name, rolcanlogin AS login, rolinherit AS inherits,
          rolsuper AS superuser, rolbypassrls AS bypass, rolcreaterole AS creates_roles,
          rolcreatedb AS creates_databases, rolreplication AS replication,
          EXISTS (SELECT FROM pg_auth_members WHERE member = pg_roles.oid) AS member
        FROM pg_roles WHERE rolname = current_user
      `);
      assert.deepEqual(actual, {
        name, login: true, inherits: false, superuser: false, bypass: false,
        creates_roles: false, creates_databases: false, replication: false, member: false,
      });
      const { rows: grants } = await pools[name].query(`
        SELECT nspname AS name, has_schema_privilege(oid, 'USAGE') AS allowed,
          has_schema_privilege(oid, 'CREATE') AS can_create
        FROM pg_namespace WHERE nspname IN ('kb', 'ws', 'ops')
        ORDER BY nspname
      `);
      assert.deepEqual(grants, ["kb", "ops", "ws"].map((schema) => ({
        name: schema, allowed: allowed.includes(schema), can_create: false,
      })));
      const { rows: [privileges] } = await owner.query(`
        SELECT has_table_privilege($1, 'ws.workspace', 'SELECT') AS can_select,
          has_table_privilege($1, 'ws.workspace', 'INSERT') AS can_insert,
          has_table_privilege($1, 'ws.workspace', 'UPDATE') AS can_update,
          has_table_privilege($1, 'ws.workspace', 'DELETE') AS can_delete,
          has_table_privilege($1, 'ws.workspace', 'TRUNCATE') AS can_truncate,
          has_function_privilege($1, 'ws.current_workspace_id()', 'EXECUTE') AS can_read_context
      `, [name]);
      const allowedWorkspace = name === "ws_worker";
      assert.deepEqual(privileges, {
        can_select: allowedWorkspace, can_insert: allowedWorkspace, can_update: allowedWorkspace,
        can_delete: allowedWorkspace, can_truncate: false, can_read_context: allowedWorkspace,
      });
    }
    await assert.rejects(pools.kb_writer.query("SELECT * FROM ws.workspace"), denied);
    await assert.rejects(pools.kb_writer.query("SELECT ws.current_workspace_id()"), denied);
    await assert.rejects(pools.impact_reader.query("SELECT * FROM ws.access_test_marker"), denied);
    await assert.rejects(pools.ops_worker.query("SELECT * FROM ops.schema_migration"), denied);
  });

  await t.test("companies and both previews read only their own rows", async () => {
    for (const id of workspaces.keys()) {
      await withWorkspace(worker, id, async (client) => {
        const { rows: visible } = await client.query("SELECT id FROM ws.workspace");
        assert.deepEqual(visible, [{ id }]);
        const { rows: values } = await client.query(
          "SELECT value FROM ws.access_test_marker WHERE local_id = 'shared'",
        );
        assert.deepEqual(values, [{ value: marker(id) }]);
        const unseen = await client.query("DELETE FROM ws.access_test_marker WHERE workspace_id <> $1", [id]);
        assert.equal(unseen.rowCount, 0);
      });
    }
  });

  await t.test("foreign inserts and transfers fail and leave rows unchanged", async () => {
    await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(
      "INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ('X', 'X', 'company', 'X')",
    )), denied);
    await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(
      "INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ('X', 'W_A', 'company', 'X')",
    )), { code: "23514" });
    await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(
      "INSERT INTO ws.access_test_marker VALUES ('W_B', 'new', 'foreign')",
    )), denied);
    await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(
      "UPDATE ws.access_test_marker SET workspace_id = 'W_B', local_id = 'transferred'",
    )), denied);
    await assert.rejects(withWorkspace(worker, "W_A", (client) => client.query(
      "UPDATE ws.workspace SET workspace_id = 'X', id = 'X'",
    )), denied);
    const { rows: roots } = await owner.query("SELECT id, workspace_id, kind FROM ws.workspace ORDER BY id");
    const expectedIds = [...workspaces.keys()].sort();
    assert.deepEqual(roots, expectedIds.map((id) => ({ id, workspace_id: id, kind: workspaces.get(id) })));
    const { rows: markers } = await owner.query("SELECT workspace_id, local_id, value FROM ws.access_test_marker ORDER BY workspace_id");
    assert.deepEqual(markers, expectedIds.map((id) => ({ workspace_id: id, local_id: "shared", value: marker(id) })));
  });

  await t.test("reuse after commit and rollback does not leak context", async () => {
    const connectionState = "SELECT pg_backend_pid() AS pid, nullif(current_setting('app.workspace_id', true), '') AS workspace";
    const { rows: [initial] } = await worker.query(connectionState);
    assert.equal(initial.workspace, null);

    await withWorkspace(worker, "W_A", async (client) => {
      const { rows: [inside] } = await client.query(connectionState);
      assert.deepEqual(inside, { ...initial, workspace: "W_A" });
    });
    assert.deepEqual((await worker.query(connectionState)).rows, [initial]);

    const abort = new Error("abort");
    await assert.rejects(withWorkspace(worker, "W_B", async (client) => {
      const { rows: [inside] } = await client.query(connectionState);
      assert.deepEqual(inside, { ...initial, workspace: "W_B" });
      await client.query("DELETE FROM ws.access_test_marker");
      throw abort;
    }), (error) => error === abort);
    assert.deepEqual((await worker.query(connectionState)).rows, [initial]);
    assert.deepEqual((await worker.query("SELECT id FROM ws.workspace")).rows, []);
    assert.deepEqual((await worker.query("SELECT value FROM ws.access_test_marker")).rows, []);
    await assert.rejects(
      worker.query("INSERT INTO ws.access_test_marker VALUES ('W_B', 'new', 'empty-context')"),
      denied,
    );
    await assert.rejects(withWorkspace(worker, "", () => assert.fail("callback must not run")), TypeError);
    const { rows } = await withWorkspace(worker, "W_B", (client) =>
      client.query("SELECT value FROM ws.access_test_marker"));
    assert.deepEqual(rows, [{ value: marker("W_B") }]);
  });
});

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { createPool } from "../../src/db/pool.mjs";
import { startTestPostgres } from "./postgres.mjs";
import { sortedDump, fingerprint } from "./preview-isolation.mjs";

const exec = promisify(execFile);
const schemas = ["kb", "ws", "ops"];
const scope = schemas.map((schema) => "--schema=" + schema);

async function pg(command, args, pool) {
  const connection = pool ? [
    "--host=" + pool.options.host, "--port=" + pool.options.port,
    "--username=" + pool.options.user, "--dbname=" + pool.options.database, "--no-password",
  ] : [];
  return exec(command, [...connection, ...args], {
    env: { PATH: process.env.PATH, LC_ALL: "C", PGPASSFILE: "/dev/null" },
    timeout: 30_000,
  });
}

export async function applicationState(owner) {
  const state = {};
  for (const schema of schemas) {
    for (const [table, rows] of Object.entries(await sortedDump(owner, schema))) {
      state[schema + "." + table] = { count: rows.length, digest: fingerprint(rows) };
    }
  }
  return state;
}

export async function assertEmptySchemas(owner) {
  const { rows } = await owner.query(
    "SELECT nspname FROM pg_namespace WHERE nspname = ANY($1::text[])", [schemas],
  );
  assert.deepEqual(rows, [], "application schemas must be absent");
}

// Connections and paths come only from clusters and files created by this run.
export async function startTransferRehearsal(t) {
  assert.ok(!process.env.PGPASSWORD, "run the rehearsal without PostgreSQL credentials");
  assert.match((await pg("pg_ctl", ["--version"])).stdout.trim(), /^pg_ctl \(PostgreSQL\) 17\.12$/);
  const { pools: source } = await startTestPostgres(t);
  const { pools: clean } = await startTestPostgres(t, { applyMigrations: false });
  const scratch = await mkdtemp("/tmp/battlecards-transfer-");
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const archive = join(scratch, "application.dump");
  const restoreSql = join(scratch, "application.sql");
  const clusterIds = [];
  for (const { migration } of [source, clean]) {
    const { rows: [server] } = await migration.query(`
      SELECT current_setting('server_version_num') AS version,
        current_setting('listen_addresses') AS listeners,
        (SELECT system_identifier::text FROM pg_control_system()) AS id
    `);
    assert.equal(server.version, "170012");
    assert.equal(server.listeners, "");
    clusterIds.push(server.id);
  }
  assert.notEqual(...clusterIds);

  async function createRestoreDatabase(context) {
    // Clean-start migrations prepared the cluster-wide roles. A new database in
    // that cluster starts with empty schemas for the snapshot path.
    await clean.migration.query("CREATE DATABASE rehearsal_copy TEMPLATE template0");
    const target = Object.fromEntries(Object.keys(clean).map((role) => [role, createPool(role, {
      ...clean[role].options, database: "rehearsal_copy",
    })]));
    let closing;
    const closePools = () => closing ??= Promise.all(Object.values(target).map((pool) => pool.end()));
    context.after(closePools);
    return {
      pools: target,
      async capture() {
        await pg("pg_dump", [...scope, "--format=custom", "--file=" + archive], source.migration);
      },
      async restore({ fail = false } = {}) {
        await assertEmptySchemas(target.migration);
        if (!fail) {
          await pg("pg_restore", ["--exit-on-error", "--single-transaction", archive], target.migration);
          return;
        }
        // In failure mode, confirm data was visible inside the restore transaction
        // before failing a subsequent copy. psql must roll back even the DDL.
        await pg("pg_restore", ["--exit-on-error", "--file=" + restoreSql, archive]);
        const steps = [
          "-c", "SELECT 'copied_releases=' || count(*) FROM ws.release HAVING count(*) > 0",
          "-c", "COPY ws.release FROM '/dev/null/rehearsal-copy-failure'",
        ];
        await pg("psql", ["-X", "-Atq", "-v", "ON_ERROR_STOP=1", "--single-transaction", "-f", restoreSql, ...steps], target.migration);
      },
      async compareDefinitions() {
        const dump = async (owner) => (await pg("pg_dump",
          [...scope, "--schema-only", "--restrict-key=PreviewTransferRehearsal"], owner)).stdout;
        const [before, after] = await Promise.all([dump(source.migration), dump(target.migration)]);
        assert.equal(fingerprint(after), fingerprint(before), "application DDL, owners, grants and constraints");
      },
      async disableConnections() {
        await clean.migration.query("ALTER DATABASE rehearsal_copy WITH ALLOW_CONNECTIONS false");
        await closePools();
        await assert.rejects(pg("psql", ["-X", "-c", "SELECT 1"], target.migration),
          { stderr: /database "rehearsal_copy" is not currently accepting connections/ });
      },
    };
  }

  return { source, clean, createRestoreDatabase };
}

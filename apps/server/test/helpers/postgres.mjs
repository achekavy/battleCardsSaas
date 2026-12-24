import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { migrate } from "../../src/db/migrate.mjs";
import { createPool } from "../../src/db/pool.mjs";

const run = promisify(execFile);
const testOwner = "profile_test_owner";
const databaseRoles = ["migration", "kb_writer", "ws_worker", "impact_reader", "ops_worker"];
const port = 5432;

export async function startTestPostgres(t, { applyMigrations = true, maxConnections = 4 } = {}) {
  // Keep the Unix socket path short even when the system TMPDIR is long.
  const directory = await mkdtemp("/tmp/battlecards-pg-");
  const data = join(directory, "data");
  const log = join(directory, "server.log");
  const pid = join(data, "postmaster.pid");
  const pools = {};

  t.after(async () => {
    try {
      await Promise.all(Object.values(pools).map((pool) => pool.end()));
    } finally {
      const running = await stat(pid).catch((error) => {
        if (error.code !== "ENOENT") throw error;
        return null;
      });
      if (running) {
        await run("pg_ctl", ["-D", data, "-m", "fast", "-w", "-t", "15", "stop"]);
      }
      await rm(directory, { recursive: true, force: true });
    }
  });

  await run("initdb", [
    "-D", data, "--username", testOwner, "--no-sync", "--locale=C", "--encoding=UTF8",
    "--auth-local=trust", "--auth-host=reject",
  ]);
  try {
    await run("pg_ctl", [
      "-D", data, "-l", log, "-w", "-t", "15", "start",
      "-o", `-c listen_addresses='' -k ${directory} -p ${port} -c unix_socket_permissions=0700`,
    ]);
  } catch (error) {
    const details = await readFile(log, "utf8").catch(() => "");
    throw new Error(`Unable to start the test PostgreSQL cluster.\n${details}`, { cause: error });
  }

  for (const role of databaseRoles) {
    pools[role] = createPool(role, {
      host: directory,
      port,
      database: "postgres",
      options: "-c search_path=pg_catalog",
      ssl: false,
      max: maxConnections,
      connectionTimeoutMillis: 5_000,
      ...(role === "migration" ? { user: testOwner } : {}),
    });
  }
  if (applyMigrations) await migrate(pools.migration);
  return { pools };
}

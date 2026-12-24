import { readdir, readFile } from "node:fs/promises";
import { withTransaction } from "./pool.mjs";

const migrationsDirectory = new URL("../../db/", import.meta.url);
const migrationName = /^(\d+)-[a-z0-9-]+\.sql$/;

export async function migrate(pool) {
  const migrations = (await readdir(migrationsDirectory))
    .filter((name) => migrationName.test(name))
    .map((name) => ({ name, version: Number(migrationName.exec(name)[1]) }))
    .sort((left, right) => left.version - right.version);

  if (
    migrations.length === 0 ||
    new Set(migrations.map(({ version }) => version)).size !== migrations.length
  ) {
    throw new Error("Expected numbered SQL migrations with unique versions");
  }

  const applied = [];
  for (const { name, version } of migrations) {
    const sql = await readFile(new URL(name, migrationsDirectory), "utf8");
    const changed = await withTransaction(pool, async (client) => {
      // Serialize migration writers, including the first run before the ledger exists.
      await client.query("SELECT pg_catalog.pg_advisory_xact_lock(1945319403, 1)");
      const { rows: [ledger] } = await client.query(
        "SELECT pg_catalog.to_regclass('ops.schema_migration') IS NOT NULL AS present",
      );
      if (ledger.present) {
        const { rows: [existing] } = await client.query(
          "SELECT name FROM ops.schema_migration WHERE version = $1",
          [version],
        );
        if (existing) {
          if (existing.name !== name) throw new Error(`Migration version ${version} was already applied as ${existing.name}`);
          return false;
        }
      }

      await client.query(sql);
      if (!ledger.present) {
        await client.query(`
          CREATE TABLE ops.schema_migration (
            version integer PRIMARY KEY,
            name text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
          )
        `);
      }
      await client.query(
        "INSERT INTO ops.schema_migration (version, name) VALUES ($1, $2)",
        [version, name],
      );
      return true;
    });
    if (changed) applied.push(name);
  }
  return applied;
}

import pg from "pg";

const { Pool } = pg;

// A calendar day stays "YYYY-MM-DD". As a JS Date it would be local midnight and could shift by a day.
pg.types.setTypeParser(pg.types.builtins.DATE, (value) => value);
const workerRoles = new Set(["kb_writer", "ws_worker", "impact_reader", "ops_worker"]);

export function createPool(role, config) {
  if (role !== "migration" && !workerRoles.has(role)) {
    throw new TypeError(`Unknown database role: ${role}`);
  }
  if (!config || typeof config !== "object" || Array.isArray(config) || "connectionString" in config) {
    throw new TypeError("Supply database connection options as an object without a connection string");
  }
  const user = role === "migration" ? config.user : role;
  if (typeof user !== "string" || !user || (role === "migration" && workerRoles.has(user))) {
    throw new TypeError("Supply a separate database owner for migrations");
  }
  if (config.user !== undefined && config.user !== user) {
    throw new TypeError(`Database connection user must match role ${role}`);
  }
  return new Pool({ ...config, user });
}

export async function withTransaction(pool, callback) {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN");
    const result = await callback(client);
    const commit = await client.query("COMMIT");
    if (commit.command !== "COMMIT") throw new Error("Database transaction did not commit");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

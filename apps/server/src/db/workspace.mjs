import { withTransaction } from "./pool.mjs";

export async function withWorkspace(pool, workspaceId, callback) {
  if (typeof workspaceId !== "string" || !workspaceId.trim()) {
    throw new TypeError("A trusted workspace ID is required");
  }
  return withTransaction(pool, async (client) => {
    await client.query("SELECT pg_catalog.set_config('app.workspace_id', $1, true)", [workspaceId]);
    return callback(client);
  });
}

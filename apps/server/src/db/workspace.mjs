import { withTransaction } from "./pool.mjs";

export async function withWorkspace(pool, workspaceId, callback, { repeatableRead = false } = {}) {
  if (typeof workspaceId !== "string" || !workspaceId.trim()) {
    throw new TypeError("A trusted workspace ID is required");
  }
  return withTransaction(pool, async (client) => {
    if (repeatableRead) await client.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ");
    const { rowCount } = await client.query(`
      SELECT pg_catalog.set_config('app.workspace_id', $1, true)
      WHERE session_user = 'ws_worker' AND current_user = 'ws_worker'
    `, [workspaceId]);
    if (rowCount !== 1) throw new Error("Workspace transactions require the ws_worker login role");
    return callback(client);
  });
}

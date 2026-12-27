import { withTransaction } from "../db/pool.mjs";
import { findAffected } from "../impact/find.mjs";
import { factChangedMessage } from "../intake/changes.mjs";
import { enqueueRebuild, rebuildWorkspaceKind } from "./rebuild.mjs";

export async function dispatchChange(deps, change, { now = new Date(), afterEnqueue } = {}) {
  const affected = await findAffected(deps, change);
  const classified = [];
  for (const message of affected.sort((a, b) => a.workspaceId.localeCompare(b.workspaceId))) {
    const workspaceKind = await rebuildWorkspaceKind(deps.ws, message.workspaceId);
    if (workspaceKind) classified.push({ message, workspaceKind });
  }
  return withTransaction(deps.ops, async (client) => {
    const receipt = await client.query(`
      INSERT INTO ops.dispatched_change (change_id, dispatched_at) VALUES ($1,$2)
      ON CONFLICT DO NOTHING RETURNING change_id
    `, [change.changeId, now]);
    if (!receipt.rowCount) return { repeated: true, jobs: [] };
    const jobs = [];
    for (const { message, workspaceKind } of classified) {
      jobs.push(await enqueueRebuild(client, message, { now, workspaceKind }));
      await afterEnqueue?.(jobs.length);
    }
    return { repeated: false, jobs };
  });
}

export async function dispatchPending(deps, options) {
  const results = [];
  let cursor = "";
  for (;;) {
    const { rows } = await deps.kb.query("SELECT * FROM kb.fact_change WHERE id > $1 ORDER BY id LIMIT 200", [cursor]);
    if (!rows.length) return results;
    const { rows: receipts } = await deps.ops.query("SELECT change_id FROM ops.dispatched_change WHERE change_id = ANY($1::text[])",
      [rows.map(({ id }) => id)]);
    const alreadyDone = new Set(receipts.map(({ change_id: id }) => id));
    for (const row of rows) {
      if (!alreadyDone.has(row.id)) results.push(await dispatchChange(deps, factChangedMessage(row), options));
    }
    cursor = rows.at(-1).id;
  }
}

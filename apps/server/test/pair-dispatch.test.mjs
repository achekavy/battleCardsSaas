import assert from "node:assert/strict";
import test from "node:test";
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

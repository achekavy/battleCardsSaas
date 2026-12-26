import assert from "node:assert/strict";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { traceFragment } from "../src/materials/history.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { readRelease } from "../src/release/read.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { datedNow, modelDouble, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";

test("two companies and a preview keep release versions and sight of lead context private", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 1 });
  const { deps, create, productIds } = await smallPairWorld(pools);
  const spaces = [
    ["W_A", productIds.alpha, productIds.bravo, "lead-marker-a"],
    ["W_B", productIds.bravo, productIds.alpha, "lead-marker-b"],
    ["V", productIds.alpha, productIds.bravo, "lead-marker-preview", "preview"],
    ["W_C", productIds.charlie, productIds.alpha, "lead-marker-c"],
  ];
  const notices = [];
  for (const [workspaceId, seller, rival, marker, kind] of spaces) {
    await create(workspaceId, seller, kind);
    const calls = [];
    const result = await runComparisons(deps, workspaceId, [pairInput(rival, { leadTask: marker })], {
      operationKey: "same-private-operation", call: modelDouble(calls), now: datedNow,
    });
    const release = await readRelease(deps.ws, workspaceId, { now: datedNow() });
    assert.equal(release.n, 1);
    assert.equal(release.competitors[0].cards.length, 1);
    assert.ok(JSON.stringify(calls).includes(marker));
    for (const [, , , other] of spaces.filter(([id]) => id !== workspaceId)) {
      assert.ok(!JSON.stringify([calls, release]).includes(other));
    }
    notices.push(result.release);
  }
  const [a, b, preview] = notices;
  assert.equal(a.competitors[0].cards[0].id, preview.competitors[0].cards[0].id);
  assert.notEqual(a.competitors[0].cards[0].versionId, preview.competitors[0].cards[0].versionId);
  const { rows: [link] } = await withWorkspace(deps.ws, "W_A", (db) => db.query(
    "SELECT locator FROM ws.thesis_link WHERE material_version_id = $1 ORDER BY locator LIMIT 1",
    [a.competitors[0].documentVersionId],
  ));
  const visible = await traceFragment(deps.ws, "W_A", 1, "doc:leadfeeder", link.locator);
  assert.equal(visible.versionId, a.competitors[0].documentVersionId);
  assert.equal(visible.sources.length, 1);
  await assert.rejects(traceFragment(deps.ws, "W_B", 1, "doc:leadfeeder", link.locator), { code: "material_unavailable" });
  const foreign = await withWorkspace(deps.ws, "W_A", (db) =>
    db.query("SELECT id FROM ws.material_version WHERE id = $1", [b.competitors[0].cards[0].versionId]));
  assert.equal(foreign.rowCount, 0);
  assert.equal((await deps.ws.query("SELECT id FROM ws.material_version")).rowCount, 0);
});

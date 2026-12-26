import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runPairCommand } from "../src/cli/pair.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { datedNow, modelDouble, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";

test("local commands plan for free and export only into a new verified path", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, productIds } = await smallPairWorld(pools);
  deps.now = datedNow;
  deps.makeCall = () => assert.fail("Paid calls are disabled");
  const { workspaceId } = await runPairCommand(["create", productIds.alpha], deps);
  assert.deepEqual(await runPairCommand(["build", workspaceId, productIds.bravo], deps), { state: "planned", competitorKey: "leadfeeder" });
  await runComparisons(deps, workspaceId, [pairInput(productIds.bravo)], {
    operationKey: "initial", call: modelDouble([]), now: datedNow,
  });
  const state = await runPairCommand(["show", workspaceId], deps);
  assert.equal(state.n, 1);
  assert.equal(state.competitors[0].key, "leadfeeder");
  const dir = await mkdtemp(join(await realpath(tmpdir()), "pair-cli-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const target = join(dir, "set");
  const result = await runPairCommand(["export", workspaceId, target], deps);
  assert.equal(result.releaseN, 1);
  assert.match(await readFile(join(target, "brief.md"), "utf8"), /## 9\./);
  const cards = JSON.parse(await readFile(join(target, "leadfeeder", "leadfeeder.json"), "utf8"));
  assert.equal(cards.length, 1);
  await promisify(execFile)("uv", ["run", "--offline", "--quiet",
    "../../agents/battlecard-generator/scripts/validate.py", join(target, "leadfeeder", "leadfeeder.json")]);
  assert.equal(JSON.parse(await readFile(join(target, "status.json"), "utf8")).n, 1);
  await assert.rejects(runPairCommand(["export", workspaceId, target], deps), { code: "EEXIST" });
  await assert.rejects(runPairCommand(["export", workspaceId, join(process.cwd(), "bad-export")], deps), { code: "export_inside_repository" });
  await symlink(target, join(dir, "alias"));
  await assert.rejects(runPairCommand(["export", workspaceId, join(dir, "alias", "escape")], deps), { code: "export_symlink" });
  await assert.rejects(runPairCommand(["show", "unknown-space"], deps), { code: "release_unavailable" });
});

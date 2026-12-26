import assert from "node:assert/strict";
import test from "node:test";
import { runComparisons } from "../src/pair/run.mjs";
import { publishRelease } from "../src/release/publish.mjs";
import { readRelease } from "../src/release/read.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { datedNow, modelDouble, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";

test("publication is atomic, rejects unverified IDs, and historical editions survive a stale fact", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds, snapshots } = await smallPairWorld(pools);
  await create("W_A");
  const initial = await runComparisons(deps, "W_A", [pairInput(productIds.bravo)], {
    operationKey: "initial", call: modelDouble([]), now: datedNow,
  });
  const { release } = initial;
  const before = await readRelease(deps.ws, "W_A", { now: datedNow() });
  const invalid = { ...release.competitors[0], cards: [{ id: before.competitors[0].cards[0].id, versionId: "wrong-version" }] };
  const attempt = { operationKey: "invalid", expectedReleaseN: 1, competitors: [invalid], reason: "initial", now: datedNow() };
  await assert.rejects(publishRelease(deps.ws, "W_A", attempt), { code: "version_unavailable" });
  assert.deepEqual(await readRelease(deps.ws, "W_A", { now: datedNow() }), before);
  const retired = { ...release.competitors[0], cards: [], state: "not_ready", reason: "No confirmed difference." };
  await assert.rejects(publishRelease(deps.ws, "W_A", {
    ...attempt, operationKey: "rollback", competitors: [retired],
    checkInputs() { throw new Error("changed while waiting"); },
  }), /changed while waiting/);
  assert.deepEqual(await readRelease(deps.ws, "W_A", { now: datedNow() }), before);

  const role = snapshots.bravo.sections[0].facts.find(({ predicate }) => predicate === "product.job");
  await deps.kb.query("UPDATE kb.claim_version SET status = 'refuted' WHERE id = $1", [role.versionId]);
  const after = await readRelease(deps.ws, "W_A", { now: datedNow() });
  assert.deepEqual(after.competitors[0].cards, []);
  assert.equal(after.competitors[0].state, "not_ready");
  assert.deepEqual(await readRelease(deps.ws, "W_A", { number: 1 }), before);
});

test("of two builds started from one release only one is published, and a reader never sees a mixture", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A");
  // Both builds finish their paid work before either of them publishes.
  let waiting = 0;
  let open;
  const both = new Promise((resolve) => { open = resolve; });
  const publish = async (work) => {
    waiting += 1;
    if (waiting === 2) open();
    await both;
    return work();
  };
  // One paid build of a workspace at a time: the second one waits for its turn.
  const first = runComparisons(deps, "W_A", [pairInput(productIds.bravo)], { operationKey: "first", call: modelDouble([]), now: datedNow, publish });
  while (!waiting) await new Promise((resolve) => { setTimeout(resolve, 5); });
  const second = runComparisons(deps, "W_A", [pairInput(productIds.charlie)], { operationKey: "second", call: modelDouble([]), now: datedNow, publish });
  const results = await Promise.allSettled([first, second]);
  const [won] = results.filter(({ status }) => status === "fulfilled");
  const [lost] = results.filter(({ status }) => status === "rejected");
  assert.ok(won && lost, JSON.stringify(results.map(({ status, reason }) => [status, reason?.code])));
  assert.equal(lost.reason.code, "release_changed");
  const seen = await readRelease(deps.ws, "W_A", { now: datedNow() });
  assert.equal(seen.n, 1);
  assert.deepEqual(seen.competitors.map(({ key }) => key), won.value.release.competitors.map(({ key }) => key));

  // The loser repeats its operation: its saved stages are not paid for again.
  const key = seen.competitors[0].key === "leadfeeder" ? ["second", productIds.charlie] : ["first", productIds.bravo];
  const calls = [];
  const again = await runComparisons(deps, "W_A", [pairInput(key[1])], { operationKey: key[0], call: modelDouble(calls), now: datedNow });
  assert.equal(again.release.n, 2);
  assert.equal(again.release.competitors.length, 2);
  assert.deepEqual(calls, []);
});

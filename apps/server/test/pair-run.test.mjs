import assert from "node:assert/strict";
import test from "node:test";
import { runComparisons } from "../src/pair/run.mjs";
import { readRelease } from "../src/release/read.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { datedNow, modelDouble, pairInput, smallPairWorld } from "./helpers/pair-run.mjs";

test("one brief and two pairs are assembled, verified, and published as one release", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A");
  const calls = [];
  const opts = { operationKey: "test-initial", call: modelDouble(calls), now: datedNow };
  const inputs = [pairInput(productIds.bravo), pairInput(productIds.charlie)];
  const result = await runComparisons(deps, "W_A", inputs, opts);
  assert.equal(result.release.n, 1);
  assert.equal(result.release.competitors.length, 2);
  assert.deepEqual(calls.map(({ stage }) => stage), ["brief", "verify", "pair", "verify", "pair", "verify"]);
  const read = await readRelease(deps.ws, "W_A", { now: datedNow() });
  assert.ok(read.brief);
  assert.equal(read.competitors.length, 2);
  for (const pair of read.competitors) {
    assert.equal(pair.cards.length, 1);
    assert.ok(pair.cards[0].sources.length > 0);
    assert.match(pair.document, /## 9\./);
  }
  assert.equal((await runComparisons(deps, "W_A", inputs, opts)).repeated, true);
  assert.equal((await runComparisons(deps, "W_A", inputs, { ...opts, operationKey: "same-inputs" })).changed, false);
  assert.equal(calls.length, 6);
});

test("a restart after saving a draft or its verification resumes without another paid call", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A");
  const calls = [];
  const opts = { operationKey: "restart", call: modelDouble(calls), now: datedNow };
  const inputs = [pairInput(productIds.bravo)];
  await assert.rejects(runComparisons(deps, "W_A", inputs, {
    ...opts, beforeCall({ phase }) {
      if (phase === "verify") throw Object.assign(new Error("interrupted"), { code: "interrupted" });
    },
  }), { code: "interrupted" });
  assert.deepEqual(calls.map(({ stage }) => stage), ["brief"]);
  await assert.rejects(runComparisons(deps, "W_A", inputs, {
    ...opts, publish() { throw new Error("interrupt before publication"); },
  }), /interrupt before publication/);
  assert.deepEqual(calls.map(({ stage }) => stage), ["brief", "verify", "pair", "verify"]);
  assert.equal((await runComparisons(deps, "W_A", inputs, opts)).release.n, 1);
  assert.equal(calls.length, 4);
});

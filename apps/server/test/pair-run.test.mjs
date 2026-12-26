import assert from "node:assert/strict";
import test from "node:test";
import { runComparisons } from "../src/pair/run.mjs";
import { PairCallError } from "../src/pair/messages.mjs";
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
  const later = () => new Date("2026-12-24T00:01:00Z");
  const resumed = await runComparisons(deps, "W_A", inputs, { ...opts, now: later });
  assert.equal(resumed.release.n, 1);
  assert.equal(resumed.release.createdAt, later().toISOString());
  assert.equal(calls.length, 4);
});

test("an unresolved paid send blocks changed inputs and a new operation", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A");
  let sent = 0;
  const options = {
    operationKey: "original", now: datedNow,
    call({ createCallId }) {
      sent += 1;
      throw new PairCallError("transport_error", { callId: createCallId() });
    },
  };
  await assert.rejects(runComparisons(deps, "W_A", [pairInput(productIds.bravo)], options), { code: "transport_error" });
  for (const operationKey of ["original", "changed-operation"]) {
    await assert.rejects(runComparisons(deps, "W_A", [pairInput(productIds.charlie)], {
      ...options, operationKey, call: () => assert.fail("a pending send must stop further calls"),
    }), { code: "usage_unknown" });
  }
  assert.equal(sent, 1);
  assert.equal((await deps.ops.query("SELECT 1 FROM ops.pair_attempt WHERE workspace_id = 'W_A'")).rowCount, 1);
});

test("a refused pair does not block another pair with a verified answer", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A");
  const call = modelDouble([]);
  const result = await runComparisons(deps, "W_A", [pairInput(productIds.bravo), pairInput(productIds.charlie)], {
    operationKey: "independent", now: datedNow,
    call: (args) => {
      if (args.stage === "pair" && args.productId === productIds.bravo) {
        // The provider returned a refusal and its usage receipt.
        throw new PairCallError("refusal", { callId: args.createCallId(), record: { costUsd: 0.01 } });
      }
      return call(args);
    },
  });
  assert.deepEqual(result.unproven, ["leadfeeder"]);
  assert.equal(result.release.competitors.find(({ key }) => key === "leadfeeder").state, "not_ready");
  assert.equal(result.release.competitors.find(({ key }) => key === "lead-forensics").cards.length, 1);
});

test("a workspace can publish from the canonical seller after a registry merge", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A", productIds.delta);
  await deps.kb.query("UPDATE kb.product SET status = 'merged', merged_into_id = $2 WHERE id = $1",
    [productIds.delta, productIds.alpha]);
  const result = await runComparisons(deps, "W_A", [{ ...pairInput(productIds.bravo), sellerProductId: productIds.delta }], {
    operationKey: "merged-seller", call: modelDouble([]), now: datedNow,
  });
  assert.equal(result.release.competitors[0].cards.length, 1);
  const release = await readRelease(deps.ws, "W_A", { now: datedNow() });
  assert.match(release.brief, /Snitcher/);
});

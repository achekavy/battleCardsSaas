import assert from "node:assert/strict";
import test from "node:test";
import { withWorkspace } from "../src/db/workspace.mjs";
import { saveUsage } from "../src/ops/usage.mjs";
import { createBudget, pairCaller } from "../src/pair/messages.mjs";
import { failedPlaces } from "../src/pair/repair.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { readRelease } from "../src/release/read.mjs";
import { PART_ADDRESSES, verificationParts } from "../src/verify/meaning.mjs";
import { controlModel, controlWorld, datedNow, messagesClient, paidSettings, pairInput, part } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const LEAD = { leadTask: "Identify companies visiting the website and hand them to HubSpot", volume: "1000 identified-company/month" };
const REMARK = "The quote does not say this.";
const at = ({ materialKey, locator }) => `${materialKey}|${locator}`;

// One full control pair. edit(stage, input, value) changes the scripted answers.
async function runPair(t, edit) {
  const { pools } = await startTestPostgres(t);
  const world = await controlWorld(pools);
  const { deps, productIds, scenarios, profiles } = world;
  await world.create("W_A", productIds.alpha);
  const model = controlModel({ profiles, situationsOf: () => scenarios.situations });
  const client = messagesClient(async (args) => {
    const value = await model(args);
    edit(args.stage, args.input, value);
    return value;
  });
  const run = (extra = {}) => runComparisons(deps, "W_A", [pairInput(productIds.bravo, LEAD)], {
    operationKey: "op-repair", now: datedNow, call: pairCaller({
      client, settings: paidSettings(), budget: createBudget(1000), workspaceId: "W_A", jobId: "op-repair", now: datedNow,
      onUsage: ({ callId, record }) => saveUsage(deps.ops, callId, record),
    }), ...extra,
  });
  const stored = () => withWorkspace(deps.ws, "W_A", async (db) => (await db.query(`
    SELECT basis->'artifact' AS artifact FROM ws.material_version WHERE basis ? 'artifact' AND basis->'artifact'->'draft' ? 'competitorKey' ORDER BY created_at, n
  `)).rows.map(({ artifact }) => artifact));
  return { deps, client, run, stored, release: () => readRelease(deps.ws, "W_A", { now: datedNow() }) };
}

const refuse = (review) => Object.assign(review, { usable: false, problem: REMARK, fragments: review.fragments.map((entry) => ({ ...entry, verdict: "unsupported" })) });
const pairChecks = (client) => client.requests.filter(({ stage, input }) => stage === "verify" && input.competitor);

test("a long text is split between fields, never inside a card", () => {
  const texts = new Map([
    ...Array.from({ length: 95 }, (_, index) => [`doc:rival|s6.row:${index}`, "x"]),
    ...["a", "b", "c", "d"].flatMap((id) => Array.from({ length: 30 }, (_, index) => [`rival.price.${id}|leadSays[${index}]`, "x"])),
  ]);
  const parts = verificationParts(texts);
  assert.deepEqual(parts.flatMap((entries) => [...entries]), [...texts], "nothing is lost or reordered");
  assert.ok(parts.every(({ size }) => size <= PART_ADDRESSES));
  for (const id of ["a", "b", "c", "d"]) {
    assert.equal(parts.filter((entries) => [...entries.keys()].some((key) => key.startsWith(`rival.price.${id}|`))).length, 1);
  }
  assert.deepEqual(verificationParts(new Map()), []);
});

test("a refusal is repaired in its own places and only the new text is checked again", async (t) => {
  let refused;
  const world = await runPair(t, (stage, input, value) => {
    if (stage === "verify" && input.competitor && !refused) {
      refused = value.reviews.find(({ locator, fragments }) => locator.startsWith("s5.row:") && fragments.length);
      refuse(refused);
    }
    if (stage === "pair" && input.correction) for (const row of value.rows) row.parts.unshift(part("Confirmed: "));
  });
  await world.run();
  const [first, repair] = world.client.requests.filter(({ stage }) => stage === "pair").map(({ input }) => input);
  const [before] = await world.stored();
  const places = failedPlaces(before, { formatErrors: [], theses: [{ ...refused, verdict: "unsupported" }] });
  assert.ok(places.cards.size > 0 && places.cards.size < before.draft.cards.length, "some cards rest on the row, others do not");

  assert.equal(first.correction, undefined);
  assert.deepEqual(repair.correction.places, [{
    materialKey: refused.materialKey, locator: refused.locator, text: before.rows.find(({ locator }) => locator === refused.locator).text, remark: REMARK,
  }]);
  assert.deepEqual(repair.rowsToWrite, [...places.rowKeys]);
  assert.deepEqual(new Set(repair.previousCards.map(({ materialKey }) => materialKey)), places.cards);
  assert.equal(repair.situations.length, places.cards.size);

  // Unchanged words keep their verdict; no proven address is paid for twice.
  const checks = pairChecks(world.client).map(({ input }) => input.text);
  const seen = checks.flat().map((entry) => JSON.stringify([at(entry), entry.text]));
  assert.equal(new Set(seen).size, seen.length);
  assert.ok(checks.at(-1).length < 20 && checks.at(-1).some((entry) => at(entry).startsWith(`${refused.materialKey}|s5.row:`)));

  const release = await world.release();
  const cards = release.competitors[0].cards;
  assert.equal(cards.length, before.draft.cards.length);
  for (const card of before.draft.cards) if (!places.cards.has(card.id)) assert.equal(cards.find(({ id }) => id === card.id).say, card.say);
  assert.match(release.competitors[0].document, /Confirmed: /);
});

test("a second refusal takes out the row and the cards that rest on it, nothing else", async (t) => {
  let refused;
  // The scripted repair returns the same words: their verdict does not change.
  const world = await runPair(t, (stage, input, value) => {
    if (stage !== "verify" || !input.competitor || refused) return;
    refused = value.reviews.find(({ locator, fragments }) => locator.startsWith("s5.row:") && fragments.length);
    refuse(refused);
  });
  await world.run();
  const stored = await world.stored();
  const [before] = stored;
  const places = failedPlaces(before, { formatErrors: [], theses: [{ ...refused, verdict: "unsupported" }] });
  const release = await world.release();
  const [pair] = release.competitors;
  assert.equal(pair.state, "partial");
  assert.deepEqual(new Set(pair.cards.map(({ id }) => id)), new Set(before.draft.cards.map(({ id }) => id).filter((id) => !places.cards.has(id))));
  const row = before.rows.find(({ locator }) => locator === refused.locator);
  const last = stored.at(-1);
  assert.ok(last.draft.draftId.endsWith("-remainder"));
  assert.ok(!last.rows.some(({ locator }) => locator === row.locator));
  assert.ok(!last.draft.document.sections.some(({ markdown }) => markdown.includes(row.markdown)));
  for (const other of before.rows) if (other.locator !== row.locator) assert.ok(last.rows.some(({ locator }) => locator === other.locator));
  assert.ok(!last.draft.theses.some(({ materialKey, locator }) => materialKey === refused.materialKey && locator.split("@")[0] === refused.locator));
});

test("an address the verifier skipped is asked about again without writing the text anew", async (t) => {
  let skipped;
  const world = await runPair(t, (stage, input, value) => {
    if (stage === "verify" && input.competitor && !skipped) skipped = value.reviews.pop();
  });
  await world.run();
  assert.equal(world.client.requests.filter(({ stage }) => stage === "pair").length, 1);
  assert.deepEqual(pairChecks(world.client).at(-1).input.text.map(at), [at(skipped)]);
  assert.equal((await world.release()).competitors[0].state, "ready");
});

test("an interrupted long check leaves no open mark behind a finished part", async (t) => {
  const world = await runPair(t, () => {});
  let checks = 0;
  await assert.rejects(world.run({ beforeCall({ phase, stageKey }) {
    if (phase === "verify" && (checks += 1) === 3) throw Object.assign(new Error(stageKey), { code: "interrupted" });
  } }), { code: "interrupted" });
  assert.equal((await world.deps.ops.query("SELECT 1 FROM ops.pair_attempt")).rowCount, 0);
  await world.run();
  assert.equal(world.client.requests.filter(({ stage }) => stage === "pair").length, 1, "the saved text is not paid again");
  assert.equal((await world.release()).competitors[0].state, "ready");
});

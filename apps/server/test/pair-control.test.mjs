import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { runPairCommand } from "../src/cli/pair.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { traceFragment } from "../src/materials/history.mjs";
import { dispatchPending } from "../src/ops/dispatch.mjs";
import { processPairJob } from "../src/ops/pair-worker.mjs";
import { saveUsage } from "../src/ops/usage.mjs";
import { createBudget, pairCaller } from "../src/pair/messages.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { exportRelease } from "../src/release/export.mjs";
import { readRelease, readReleaseRow } from "../src/release/read.mjs";
import { acceptPairBatch, buildBatch } from "./helpers/pair.mjs";
import { controlModel, controlWorld, datedNow, messagesClient, paidSettings, pairInput } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const run = promisify(execFile);
const LEAD = { leadTask: "Identify companies visiting the website and hand them to HubSpot", volume: "1000 identified-company/month" };
const questionBudget = { maxSearches: 0, maxFetches: 0, deadline: "2027-01-30T00:00:00Z" };

// Everything a workspace needs to run: the scripted model behind the real adapter.
function caller(world, model) {
  const client = messagesClient(model);
  const settings = paidSettings();
  const budget = createBudget(1000);
  const makeCall = (workspaceId, jobId) => pairCaller({
    client, settings, budget, workspaceId, jobId, now: datedNow, onUsage: ({ callId, record }) => saveUsage(world.deps.ops, callId, record),
  });
  // A long text is checked in several calls; consecutive parts of one check count as one stage.
  const stages = () => client.requests.map(({ stage }) => stage).filter((stage, index, all) => stage !== "verify" || all[index - 1] !== "verify");
  return { client, makeCall, stages };
}

function situations(world) {
  const { scenarios } = world;
  return (input) => input.competitor.name === "Lead Forensics" ? scenarios.charlie
    : input.seller.name === "Leadfeeder" ? scenarios.reversed.expectations.map((entry) => ({
      ...entry, leadSays: "They look stronger here.",
      key: { reputation: "reputation:customer.switched", price: "price:free", feature: "feature:display-ads" }[entry.topic],
    })) : scenarios.situations;
}
const linksOf = (deps, workspaceId, versionIds) => withWorkspace(deps.ws, workspaceId, async (db) => (await db.query(
  "SELECT material_key, locator, claim_version_ids, calculation_id FROM ws.thesis_link WHERE material_version_id = ANY($1::text[])", [versionIds],
)).rows);

test("three full control pairs go from public pages to validated files", async (t) => {
  const { pools } = await startTestPostgres(t);
  const world = await controlWorld(pools);
  const { deps, productIds, scenarios, profiles } = world;
  await world.create("W_A", productIds.alpha);
  await world.create("W_B", productIds.bravo);
  const { client, makeCall, stages } = caller(world, controlModel({ profiles, situationsOf: situations(world) }));

  const alpha = await runComparisons(deps, "W_A", [pairInput(productIds.bravo, LEAD), pairInput(productIds.charlie, LEAD)],
    { operationKey: "op-a", call: makeCall("W_A", "op-a"), now: datedNow });
  assert.deepEqual(stages(), ["brief", "verify", "pair", "verify", "pair", "verify"], "one brief for both pairs, no repairs");
  await runComparisons(deps, "W_B", [pairInput(productIds.alpha, LEAD)], { operationKey: "op-b", call: makeCall("W_B", "op-b"), now: datedNow });
  assert.deepEqual(stages(), ["brief", "verify", "pair", "verify", "pair", "verify", "brief", "verify", "pair", "verify"]);
  for (const { request } of client.requests) assert.ok(!("tools" in request));
  const { rows: usage } = await deps.ops.query("SELECT record FROM ops.usage");
  assert.equal(usage.length, client.requests.length, "every part has its own receipt");
  assert.ok(usage.every(({ record }) => record.searches === 0 && record.fetches === 0 && record.workspaceId && record.productId));

  const release = await readRelease(deps.ws, "W_A", { now: datedNow() });
  const [forensics, leadfeeder] = release.competitors;
  assert.deepEqual([forensics.key, leadfeeder.key], ["lead-forensics", "leadfeeder"]);

  await t.test("the full pair has thirteen situations, eight topics, nine sections and five groups", () => {
    assert.equal(leadfeeder.cards.length, 13);
    const topics = leadfeeder.cards.reduce((count, { topic }) => ({ ...count, [topic]: (count[topic] ?? 0) + 1 }), {});
    assert.deepEqual(topics, { summary: 1, price: 3, feature: 4, integrations: 1, security: 1, implementation: 1, support: 1, reputation: 1 });
    assert.equal(leadfeeder.state, "ready");
    for (const text of [release.brief, leadfeeder.document, forensics.document]) assert.equal(text.match(/^## [1-9]\. /gm).length, 9);
    assert.deepEqual(leadfeeder.document.match(/^### .*$/gm), ["### Features", "### Integrations", "### Security", "### Implementation", "### Support"]);
    assert.equal(forensics.state, "partial", "topics without a card or an explanation stay open");
  });

  await t.test("prices keep their own currency and term, savings are not promised", () => {
    assert.match(leadfeeder.document, /Calculation a-annual: rate \* 12 = 2988 USD per year/);
    assert.match(leadfeeder.document, /Calculation b-annual: rate \* 12 = 4428 EUR per year/);
    assert.ok(!/difference|1440|save/i.test(leadfeeder.document));
    assert.ok(!forensics.document.includes("Calculation"), "a price on request is not a number");
  });

  await t.test("no pair names a third product, and plans are shown by name", () => {
    assert.doesNotMatch(JSON.stringify(leadfeeder), /Lead Forensics|TrueReveal/i);
    assert.doesNotMatch(JSON.stringify(forensics), /Leadfeeder|Dealfront|Prepr/i);
    const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-/;
    assert.doesNotMatch(JSON.stringify([release.brief, leadfeeder, forensics]), uuid);
    for (const { input, stage } of client.requests) assert.doesNotMatch(JSON.stringify(input), uuid, `${stage} input`);
  });

  await t.test("a number is traced to the plan, its page and check date", async () => {
    const { rows: [version] } = { rows: alpha.release.competitors.find(({ key }) => key === "leadfeeder").cards.filter(({ id }) => id === "leadfeeder.price.volume") };
    const link = (await linksOf(deps, "W_A", [version.versionId])).find(({ locator, calculation_id: id }) => locator === "points[0]" && id);
    const trace = await traceFragment(deps.ws, "W_A", 1, "leadfeeder.price.volume", link.locator);
    assert.equal(trace.text, "Scale comes to $2,988 a year");
    assert.deepEqual(trace.calculation.inputs.map(({ value }) => value), [249]);
    assert.deepEqual(trace.facts.map(({ value }) => value.amount), [249]);
    assert.deepEqual(trace.sources.map(({ url }) => url), ["https://snitcher.example.com/pricing"]);
  });

  await t.test("the reversed pair keeps the direction of the switch", async () => {
    const reversed = await readRelease(deps.ws, "W_B", { now: datedNow() });
    const [snitcher] = reversed.competitors;
    const story = snitcher.cards.find(({ topic }) => topic === "reputation");
    assert.match(JSON.stringify(story), /Waylay switched from Leadfeeder to Snitcher/);
    assert.ok(snitcher.cards.every(({ id }) => id.startsWith("snitcher.")));
    assert.notEqual(reversed.brief, release.brief);
  });

  await t.test("every file passes the generator validator, and nothing of the other company is in it", async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "pair-control-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const [workspaceId, keys] of [["W_A", ["leadfeeder", "lead-forensics"]], ["W_B", ["snitcher"]]]) {
      const target = join(root, workspaceId);
      await exportRelease(deps.ws, workspaceId, target, { now: datedNow() });
      const files = keys.map((key) => join(target, key, `${key}.json`));
      await run("uv", ["run", "--offline", "--quiet", "../../agents/battlecard-generator/scripts/validate.py", ...files]);
      assert.equal(JSON.parse(await readFile(join(target, "status.json"), "utf8")).competitors.length, keys.length);
    }
  });

  await t.test("the same inputs cost nothing and keep the release", async () => {
    const again = await runComparisons(deps, "W_A", [pairInput(productIds.bravo, LEAD)], { operationKey: "op-again", call: makeCall("W_A", "op-again"), now: datedNow });
    assert.equal(again.changed, false);
    assert.deepEqual(stages(), ["brief", "verify", "pair", "verify", "pair", "verify", "brief", "verify", "pair", "verify"]);
  });
  void scenarios;
});

test("a retired feature removes its card, rewrites only its places and leaves the other pair alone", async (t) => {
  const { pools } = await startTestPostgres(t);
  const world = await controlWorld(pools);
  const { deps, productIds, profiles } = world;
  await world.create("W_A", productIds.alpha);
  await dispatchPending(deps, { now: datedNow() });
  let retired = false;
  const pick = situations(world);
  const model = controlModel({ profiles, situationsOf: (input) => pick(input).filter(({ key }) => !retired || key !== "feature:display-ads") });
  const { client, makeCall, stages } = caller(world, model);
  const first = await runComparisons(deps, "W_A", [pairInput(productIds.bravo, LEAD), pairInput(productIds.charlie, LEAD)],
    { operationKey: "op-a", call: makeCall("W_A", "op-a"), now: datedNow });
  client.requests.length = 0;

  retired = true;
  // The feature page is read again and no longer offers Campaigns; otherwise the
  // two pages of the vendor would contradict each other and stay a dispute.
  const features = profiles.pages["b.features"];
  const spec = profiles.batches.campaignsRetired;
  // Both readings are dated in the past: a snapshot knows nothing recorded after the real "now".
  const reread = { "b.features": { ...features, text: features.text.replace(profiles.evidence["b.campaigns"].quote, "").trim(), readAt: "2026-12-24T08:00:00Z" },
    "b.campaignsRetired": { ...profiles.pages["b.campaignsRetired"], readAt: "2026-12-24T09:00:00Z" } };
  const batch = buildBatch({ ...profiles, pages: { ...profiles.pages, ...reread } }, { ...spec, pages: ["b.features", ...spec.pages] }, { batchId: "batch:retired" });
  await acceptPairBatch(deps.kb, { ...batch, productId: productIds.bravo });
  const later = () => new Date("2026-12-24T12:00:00Z");
  // Before the rebuild the outdated claim is already hidden.
  const between = await readRelease(deps.ws, "W_A", { now: later() });
  assert.ok(!between.competitors[1].cards.some(({ id }) => id === "leadfeeder.feature.display-ads"));

  await dispatchPending(deps, { now: later() });
  const result = await processPairJob(deps, { makeCall, now: later });
  assert.equal(result.state, "done", result.code);
  assert.deepEqual(stages(), ["pair", "verify"], "only the affected pair is rebuilt");
  const written = client.requests[0].input.rowsToWrite;
  assert.ok(written.length > 0 && written.every((key) => !key.startsWith("s5.") && !key.startsWith("s6.row:security")), written.join());

  const row = await withWorkspace(deps.ws, "W_A", (db) => readReleaseRow(db, "W_A"));
  const versions = (release, key) => Object.fromEntries(release.competitors.find((pair) => pair.key === key).cards.map(({ id, versionId }) => [id, versionId]));
  const before = versions(first.release, "leadfeeder");
  const after = versions(row.content, "leadfeeder");
  assert.ok(!("leadfeeder.feature.display-ads" in after));
  for (const [id, versionId] of Object.entries(before)) {
    if (id.includes(".feature.")) continue;
    assert.equal(after[id], versionId, `${id} is not rewritten`);
  }
  assert.deepEqual(versions(row.content, "lead-forensics"), versions(first.release, "lead-forensics"));
  const now = await readRelease(deps.ws, "W_A", { now: later() });
  assert.match(now.competitors[1].document, /Campaigns is not available/);
  assert.match(now.competitors[1].document, /certified to ISO 27001/, "untouched rows stay in the document");
  assert.ok(!now.competitors[1].document.includes("Campaigns runs display ads"));
});

test("a missing plan becomes one exact public question, and its answer adds the card", async (t) => {
  const { pools } = await startTestPostgres(t);
  const world = await controlWorld(pools);
  const { deps, productIds, profiles, scenarios } = world;
  await world.create("W_A", productIds.alpha);
  await dispatchPending(deps, { now: datedNow() });
  const pick = situations(world);
  const createIn = (input) => input.rows.find(({ key }) => key === "s6.row:integrations:hubspot:company:create-in");
  const known = (input) => Boolean(createIn(input)?.seller.length);
  const model = controlModel({
    profiles,
    situationsOf: (input) => pick(input).filter(({ topic }) => topic !== "integrations" || input.competitor.name !== "Leadfeeder" || known(input))
      .map((control) => control.topic === "integrations" ? { ...control, supports: { alpha: ["a.hubspot.create"], bravo: ["b.hubspot.create"] } } : control),
    gapsOf: (input) => {
      if (input.competitor.name !== "Leadfeeder" || known(input)) return [];
      const condition = input.conditions.find(({ side, predicate, subject }) => side === "seller" && predicate === "integration.action" && subject.action === "create-in");
      return [{ topic: "integrations", feature: "", code: "missing_data", explanation: "It is not confirmed on which plans a company is created in HubSpot automatically.", conditionKeys: [condition.key] }];
    },
  });
  const { client, makeCall } = caller(world, model);
  const first = await runComparisons(deps, "W_A", [pairInput(productIds.bravo, LEAD), pairInput(productIds.charlie, LEAD)],
    { operationKey: "op-a", call: makeCall("W_A", "op-a"), now: datedNow, questionBudget });
  const pair = (release, key) => release.competitors.find((entry) => entry.key === key);
  assert.equal(pair(first.release, "leadfeeder").state, "partial");
  assert.ok(!pair(first.release, "leadfeeder").cards.some(({ id }) => id.includes(".integrations.")));
  assert.ok(pair(first.release, "lead-forensics").cards.length > 0, "a gap of one competitor does not hold the other");

  const { rows: jobs } = await deps.ops.query("SELECT payload, workspace_id FROM ops.job WHERE kind = 'research'");
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].workspace_id, null);
  const { rows: [question] } = await deps.kb.query("SELECT text, product_id FROM kb.question WHERE id = $1", [jobs[0].payload.questionIds[0]]);
  assert.deepEqual(question, { text: scenarios.gap.questionText, product_id: productIds.alpha });

  client.requests.length = 0;
  const batch = buildBatch(profiles, profiles.batches.hubspotAnswer, { batchId: "batch:answer" });
  await acceptPairBatch(deps.kb, { ...batch, productId: productIds.alpha });
  const later = () => new Date("2026-12-26T12:00:00Z");
  await dispatchPending(deps, { now: later() });
  const result = await processPairJob(deps, { makeCall, now: later, questionBudget });
  assert.equal(result.state, "done", result.code);
  const row = await withWorkspace(deps.ws, "W_A", (db) => readReleaseRow(db, "W_A"));
  assert.ok(pair(row.content, "leadfeeder").cards.some(({ id }) => id === "leadfeeder.integrations.hubspot"));
  assert.equal(row.content.reason, "fact_change");
  const { rows: open } = await withWorkspace(deps.ws, "W_A", (db) => db.query("SELECT topic FROM ws.topic_gap WHERE resolved_at IS NULL"));
  assert.ok(open.some(({ topic }) => topic === "integrations"), "an answer about Scale leaves coverage of other plans open");
  const versions = (release) => Object.fromEntries(pair(release, "leadfeeder").cards.map(({ id, versionId }) => [id, versionId]));
  const before = versions(first.release);
  for (const [id, versionId] of Object.entries(before)) assert.equal(versions(row.content)[id], versionId, `${id} keeps its edition`);
});

test("live commands pay through the adapter, resume an interrupted build and record every cost", async (t) => {
  const { pools } = await startTestPostgres(t);
  const world = await controlWorld(pools);
  const { deps, productIds, profiles } = world;
  const { client, makeCall, stages } = caller(world, controlModel({ profiles, situationsOf: situations(world) }));
  const live = { ...deps, now: datedNow, makeCall };
  const { workspaceId } = await runPairCommand(["create", productIds.alpha], live);
  const answer = client.messages.create;
  client.messages.create = (request) => {
    if (client.requests.length === 3) throw new Error("socket hang up");
    return answer(request);
  };
  await assert.rejects(runPairCommand(["build", workspaceId, productIds.bravo, "--live"], live), { code: "transport_error" });
  assert.deepEqual(stages(), ["brief", "verify", "pair"]);
  client.messages.create = answer;
  const fresh = caller(world, controlModel({ profiles, situationsOf: situations(world) }));
  await assert.rejects(runPairCommand(["build", workspaceId, productIds.bravo, "--live"], { ...live, makeCall: fresh.makeCall }), { code: "usage_unknown" });
  assert.deepEqual(fresh.stages(), [], "an unresolved provider call prevents another send");
  const { rows: [pending] } = await deps.ops.query("SELECT id FROM ops.pair_attempt WHERE workspace_id = $1", [workspaceId]);
  // The scripted provider never received the fourth request. Reconcile that
  // call explicitly before resuming from the saved draft.
  await assert.rejects(runPairCommand(["settle", workspaceId, "another-call"], live), { code: "attempt_unavailable" });
  assert.deepEqual(await runPairCommand(["settle", workspaceId, pending.id], live), { settled: pending.id });
  const built = await runPairCommand(["build", workspaceId, productIds.bravo, "--live"], { ...live, makeCall: fresh.makeCall });
  assert.equal(built.release.n, 1);
  assert.deepEqual(fresh.stages(), ["verify"], "saved stages are not paid again");
  assert.equal((await deps.ops.query("SELECT 1 FROM ops.usage WHERE job_id IS NOT NULL")).rowCount, 3 + fresh.client.requests.length);
});

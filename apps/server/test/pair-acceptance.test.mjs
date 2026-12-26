import assert from "node:assert/strict";
import test from "node:test";
import { factsOf } from "../src/pair/conditions.mjs";
import { comparePairCost, parseVolume, planSideCost } from "../src/pair/pricing.mjs";
import { runComparisons } from "../src/pair/run.mjs";
import { dispatchChange } from "../src/ops/dispatch.mjs";
import { processPairJob } from "../src/ops/pair-worker.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { readRelease } from "../src/release/read.mjs";
import { fragmentProblems } from "../src/verify/applicability.mjs";
import { checkCardFormat } from "../src/verify/format.mjs";
import { acceptPairBatch, buildBatch, intakePairFixtures, loadPairFixtures } from "./helpers/pair.mjs";
import { datedNow, modelDouble, pairInput, part, smallPairWorld } from "./helpers/pair-run.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

test("control prices are derived from the actual dated tariffs and keep currency limits", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { profiles, expected } = loadPairFixtures();
  const { snapshots } = await intakePairFixtures(pools, profiles);
  const usage = parseVolume("1000 identified-company/month");
  const costs = [];
  for (const [key, label] of [["alpha", "Scale"], ["bravo", "Activate"]]) {
    const { rows: [plan] } = await pools.kb_writer.query("SELECT id FROM kb.plan WHERE product_id = $1 AND name = $2", [snapshots[key].productId, label]);
    const cost = planSideCost({ plan: plan.id, facts: factsOf(snapshots[key]).filter(({ section }) => section === 2), usage, billing: "annual" });
    assert.equal(cost.ok, true, `${key}: ${JSON.stringify(cost.limitation)}`);
    costs.push(cost);
  }
  const result = comparePairCost({ a: costs[0], b: costs[1] });
  assert.deepEqual(result.calculations.map(({ result: item }) => [item.currency, item.value]),
    [[expected.pricing.alpha.currency, expected.pricing.alpha.annual], [expected.pricing.bravo.currency, expected.pricing.bravo.annual]]);
  assert.ok(!result.calculations.some(({ key }) => key === "difference"));
});

test("three pair directions pass from recorded public facts through independent stages and private release", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  await create("W_A");
  await create("W_B", productIds.bravo);
  const calls = [];
  const options = { now: datedNow, operationKey: "acceptance", call: modelDouble(calls) };
  const alpha = await runComparisons(deps, "W_A", [pairInput(productIds.bravo), pairInput(productIds.charlie)], options);
  await runComparisons(deps, "W_B", [pairInput(productIds.alpha)], options);
  assert.equal(calls.length, 10);
  const names = [];
  for (const workspace of ["W_A", "W_B"]) {
    const release = await readRelease(deps.ws, workspace, { now: datedNow() });
    assert.equal(release.brief.match(/^## /gm).length, 9);
    for (const competitor of release.competitors) {
      names.push(competitor.name);
      assert.equal(competitor.document.match(/^## /gm).length, 9);
      assert.deepEqual(checkCardFormat(competitor.key, competitor.cards), { empty: false, formatErrors: [] });
      assert.ok(competitor.cards[0].sources.every(({ checkedAt }) => checkedAt <= "2026-12-23"));
    }
  }
  assert.deepEqual(names.sort(), ["Lead Forensics", "Leadfeeder", "Snitcher"]);
  assert.equal(alpha.release.competitors.length, 2);
  const empty = await runComparisons(deps, "W_A", [pairInput(productIds.delta)], {
    ...options, operationKey: "incompatible", call: modelDouble(calls, { unavailable: true }),
  });
  const unavailable = empty.release.competitors.find(({ key }) => key === "mailer");
  assert.deepEqual(unavailable.cards, []);
  assert.equal(unavailable.state, "not_ready");
  assert.match(unavailable.reason, /task/);
  assert.equal(empty.release.brief.versionId, alpha.release.brief.versionId);
  assert.equal(calls.length, 12);
});

test("accepted evidence triggers a worker to add the card for a previously open CRM gap", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { deps, create, productIds } = await smallPairWorld(pools);
  const { profiles } = loadPairFixtures();
  const model = modelDouble([]);
  const aQuote = "Snitcher can create companies automatically in HubSpot.";
  const bQuote = "Leadfeeder can automatically create companies in HubSpot through built-in automations.";
  const known = async (key, claimKey, quote) => {
    const evidence = profiles.evidence[claimKey];
    evidence.quote = quote;
    profiles.pages[evidence.page].text = quote;
    const claim = profiles.claims[claimKey];
    delete claim.subject.plan;
    if (key === "bravo") {
      claim.value.condition = "through built-in automations";
    }
    const batch = buildBatch(profiles, { product: key, pages: [evidence.page], evidence: [claimKey], claims: [claimKey], events: [], gaps: [] },
      { batchId: `proof:${key}` });
    const accepted = await acceptPairBatch(deps.kb, { ...batch, productId: productIds[key] });
    assert.deepEqual(accepted.result.rejected, []);
    return accepted.result.changes.find(({ kind }) => kind === "new");
  };
  await create("W_A");
  await known("bravo", "b.hubspot.create", bQuote);
  const call = async (args) => {
    const answer = await model(args);
    if (args.stage !== "pair") return answer;
    const row = args.input.rows.find(({ key }) => key.startsWith("s6.row:integrations:hubspot:company:create-in"));
    if (!row?.seller.length) {
      const condition = args.input.conditions.find(({ side, predicate }) => side === "seller" && predicate === "integration.action");
      assert.ok(condition);
      answer.gaps.push({ topic: "integrations", feature: "", code: "missing_data", explanation: "Check which CRM action applies.", conditionKeys: [condition.key] });
      return answer;
    }
    const situation = args.input.situations.find(({ topic, key }) => topic === "integrations" && key.includes("create-in"));
    assert.ok(situation);
    const a = part(aQuote, [row.seller[0].key]);
    const b = part("Leadfeeder can create companies automatically in HubSpot through automations.", [row.competitor[0].key]);
    answer.rows.push({ key: row.key, section: 6, side: "seller", parts: [a] },
      { key: row.key, section: 6, side: "competitor", parts: [b] });
    answer.cards.push({
      situationKey: situation.key, topic: "integrations", feature: "", rowKeys: [row.key],
      title: '"Can you create companies in HubSpot?"',
      leadSays: ["Can it create companies?", "How does HubSpot work?", "Does it use an automation?", "Can it create records?", "What do I need to set up?"],
      say: [a], points: [{ parts: [a] }, { parts: [b] }], ask: [part("How would your team use company records?")],
    });
    return answer;
  };
  const questionBudget = { maxSearches: 0, maxFetches: 0, deadline: "2026-12-25T00:00:00Z" };
  const initial = await runComparisons(deps, "W_A", [pairInput(productIds.bravo)], {
    operationKey: "crm-gap", now: datedNow, call, questionBudget,
  });
  assert.ok(initial.release.competitors[0].cards.every(({ id }) => !id.includes(".integrations.")));
  const change = await known("alpha", "a.hubspot.create", aQuote);
  assert.ok(change);
  const next = () => new Date(Date.parse(profiles.pages[profiles.evidence["a.hubspot.create"].page].readAt) + 120_000);
  await dispatchChange(deps, change, { now: next() });
  const rebuilt = await processPairJob(deps, { now: next, call, questionBudget });
  assert.equal(rebuilt.state, "done", rebuilt.code);
  const release = await readRelease(deps.ws, "W_A", { now: next() });
  assert.equal(release.n, 2);
  assert.ok(release.competitors[0].cards.some(({ topic }) => topic === "integrations"));
  const { rows: [gap] } = await withWorkspace(deps.ws, "W_A", (db) =>
    db.query("SELECT resolved_at FROM ws.topic_gap WHERE topic = 'integrations'"));
  assert.ok(gap.resolved_at);
});

// False conclusions of the control situations that words alone give away. The rest
// ("has no phone numbers", "refunds unused months") need the separate verification of
// meaning and are checked with the real model at the acceptance.
test("false numbers, plans, stories and names of the control situations never pass the code", () => {
  const { profiles, scenarios } = loadPairFixtures();
  const pair = {
    names: { seller: "Snitcher", competitor: "Leadfeeder" }, sellerProductId: "alpha", competitorProductId: "bravo",
    plans: new Set(["Starter", "Scale", "Pro", "Lite", "Discover", "Activate"]), otherNames: ["Lead Forensics", "TrueReveal"],
  };
  const sides = { a: "alpha", b: "bravo" };
  const products = { Snitcher: "alpha", Leadfeeder: "bravo" };
  const basesOf = ({ supports = {}, events = [] }) => ({
    calculations: [],
    facts: Object.values(supports).flat().map((key) => ({ ...profiles.claims[key], versionId: key, productId: sides[key[0]] })),
    events: events.map((key) => ({ ...profiles.events[key], participants: profiles.events[key].participants.map((entry) => ({ ...entry, productId: products[entry.name] })) })),
  });
  for (const [key, text, problem] of [
    ["summary:shortlist", "The Snitcher API identifies companies", "method_unsupported"],
    ["price:free", "Lite keeps three months of visitor history", "number_unsupported"],
    ["price:volume", "Snitcher saves €1,440 a year", "number_unsupported"],
    ["price:volume", "Scale at $199 covers 12,000 companies", "number_unsupported"],
    ["price:volume", "1,200 credits equal 1,200 contacts", "object_unsupported"],
    ["support:support.staffing", "Leadfeeder replies in 1 hour", "number_unsupported"],
    ["reputation:customer.switched", "Waylay switched from Snitcher to Leadfeeder", "story_direction"],
    ["reputation:customer.switched", "Waylay switched from Lead Forensics", "foreign_name"],
  ]) {
    const situation = scenarios.situations.find((entry) => entry.key === key);
    assert.ok(fragmentProblems(text, basesOf(situation), pair).includes(problem), `${key}: ${text}`);
  }
  const switched = scenarios.situations.find(({ key }) => key === "reputation:customer.switched");
  assert.deepEqual(fragmentProblems("Waylay switched from Leadfeeder to Snitcher", basesOf(switched), pair), []);
  assert.ok(fragmentProblems("Adacta switched from Leadfeeder to Snitcher", basesOf({ events: ["a.adacta"] }), pair).includes("story_kind"));
});

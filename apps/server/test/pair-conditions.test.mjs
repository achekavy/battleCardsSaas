import assert from "node:assert/strict";
import test from "node:test";
import { commonArguments, comparisonRows, factsOf, jobCandidates } from "../src/pair/conditions.mjs";
import { pairEvents } from "../src/pair/events.mjs";
import { fixtureEvidence, fixtureSnapshot, loadPairFixtures } from "./helpers/pair.mjs";

const { profiles, scenarios, expected } = loadPairFixtures();
// Snapshots follow the expected snapshots: disputed versions are not in them,
// and a story is attached to every product it names.
const snapshots = Object.fromEntries(["alpha", "bravo", "charlie", "delta"].map((key) => [
  key, fixtureSnapshot(profiles, key, { claims: expected.snapshots[key].facts, events: expected.snapshots[key].events }),
]));
const ids = Object.fromEntries(Object.entries(profiles.products).map(([key, { productId }]) => [key, productId]));
const evidence = fixtureEvidence(profiles);

// The test supplies the verified brief; pair code never reads the seller profile itself.
const briefOf = (snapshot, overrides = {}) => ({ versionId: `brief:${snapshot.productId}`, facts: factsOf(snapshot), events: snapshot.events, ...overrides });
const row = (result, section, key) => result.rows.find((entry) => entry.section === section && entry.key === key);
const versions = (list) => list.map(({ versionId }) => versionId).sort();

test("rows compare the same subject and keep different actions, modes and methods apart", () => {
  const result = comparisonRows({ brief: briefOf(snapshots.alpha), competitor: snapshots.bravo });

  // Sending a company manually or automatically is not creating a company.
  const send = row(result, 4, "hubspot/company/send-to");
  assert.deepEqual(versions(send.seller), ["v:a.crm.scale", "v:a.crm.starter"]);
  assert.deepEqual(send.competitor, []);
  assert.ok(send.notes.includes("competitor_missing"));
  const create = row(result, 4, "hubspot/company/create-in");
  assert.deepEqual(create.seller, []);
  assert.deepEqual(versions(create.competitor), ["v:b.hubspot.create"]);
  assert.ok(create.notes.includes("seller_missing"));
  assert.ok(create.notes.includes("competitor_conditional"));
  // The missing side becomes a precise missing condition, not an absence.
  assert.deepEqual(result.missing.find(({ rowKey }) => rowKey === "hubspot/company/create-in"), {
    side: "seller", section: 4, rowKey: "hubspot/company/create-in", predicate: "integration.action",
    // The proven side acts automatically, so the question asks about the same way of acting.
    subject: { system: "hubspot", object: "company", action: "create-in", mode: "automatic" },
  });
  // The only proven absence on the seller side is the free plan, from a direct quote.
  assert.deepEqual(result.rows.filter(({ notes }) => notes.includes("seller_excluded")).map(({ section, key }) => [section, key]), [[2, "plan.free"]]);

  // The same capability on both sides with different conditions.
  const known = row(result, 3, "known-visitors");
  assert.deepEqual(versions(known.seller), ["v:a.known"]);
  assert.deepEqual(versions(known.competitor), ["v:b.known"]);
  assert.ok(known.notes.includes("seller_conditional") && known.notes.includes("competitor_conditional"));

  // Strength is preserved: case facts are customer experience, not rules.
  const waylay = row(result, 8, "case:waylay-case-study");
  assert.equal(waylay.seller[0].kind, "customer_experience");
  assert.ok(waylay.notes.includes("seller_not_a_rule"));
  // A case study of one vendor has no counterpart: it never asks the other side about it.
  assert.deepEqual(result.missing.filter(({ rowKey }) => rowKey.startsWith("case:")), []);
  // Disputed facts are not in the snapshot and never reach a row.
  assert.ok(!JSON.stringify(result.rows).includes("b.chat."));
});

test("manual against automatic and API against built-in are flagged inside one row", () => {
  const manual = { ...snapshots.alpha.sections[3].facts.find(({ versionId }) => versionId === "v:a.crm.starter") };
  const brief = { versionId: "brief:x", facts: [{ ...manual, section: 4 }], events: [] };
  const competitor = structuredClone(snapshots.bravo);
  competitor.sections[3].facts.push({
    ...manual, claimId: "c:b.send", versionId: "v:b.send",
    subject: { system: "hubspot", object: "company", action: "send-to", mode: "automatic", method: "api", plan: "Activate" },
  });
  const result = comparisonRows({ brief, competitor });
  const send = row(result, 4, "hubspot/company/send-to");
  assert.deepEqual(versions(send.competitor), ["v:b.send"]);
  for (const note of ["mode_differs", "method_differs", "plan_differs"]) assert.ok(send.notes.includes(note), note);

  // Plans of two vendors never match by name: the same name is still a different plan.
  const namesake = structuredClone(competitor);
  namesake.sections[3].facts.at(-1).subject = { ...manual.subject };
  const sameName = row(comparisonRows({ brief, competitor: namesake }), 4, "hubspot/company/send-to");
  assert.equal(sameName.seller[0].subject.plan, sameName.competitor[0].subject.plan);
  assert.ok(sameName.notes.includes("plan_differs"));
  assert.ok(!sameName.notes.includes("mode_differs") && !sameName.notes.includes("method_differs"));

  // An API module is its own offer: it never fills the platform row.
  const api = structuredClone(snapshots.bravo);
  api.sections[2].facts.push({
    ...api.sections[2].facts[0], claimId: "c:b.api", versionId: "v:b.api",
    subject: { capability: "known-visitors", action: "identify", module: "developer-api" },
  });
  const split = comparisonRows({ brief: briefOf(snapshots.alpha), competitor: api });
  assert.deepEqual(versions(row(split, 3, "known-visitors").competitor), ["v:b.known"]);
  assert.deepEqual(versions(row(split, 3, "known-visitors@developer-api").competitor), ["v:b.api"]);
  assert.deepEqual(row(split, 3, "known-visitors@developer-api").seller, []);
});

test("facts for another region, customer type or plan do not apply", () => {
  const competitor = structuredClone(snapshots.bravo);
  const price = competitor.sections[1].facts.find(({ versionId }) => versionId === "v:b.activate.annual");
  price.conditions = { ...price.conditions, region: "us" };
  const european = comparisonRows({ brief: briefOf(snapshots.alpha), competitor, context: { region: "eu" } });
  assert.ok(european.limitations.some(({ versionId, reason, side }) => versionId === "v:b.activate.annual" && reason === "region" && side === "competitor"));
  assert.ok(!JSON.stringify(european.rows).includes("v:b.activate.annual"));
  // Without a regional context the difference stays visible.
  const open = comparisonRows({ brief: briefOf(snapshots.alpha), competitor });
  assert.ok(JSON.stringify(open.rows).includes("v:b.activate.annual"));

  const plans = comparisonRows({ brief: briefOf(snapshots.alpha), competitor: snapshots.bravo, context: { plans: ["Scale", "Activate"] } });
  assert.ok(plans.limitations.some(({ versionId, reason }) => versionId === "v:a.crm.starter" && reason === "plan_outside_context"));
  assert.ok(plans.limitations.some(({ versionId }) => versionId === "v:b.discover.sync"));
  assert.ok(JSON.stringify(plans.rows).includes("v:a.crm.scale"));
  assert.ok(JSON.stringify(plans.rows).includes("v:a.known"), "facts without a plan apply to every plan");

  // A plan named only for the seller does not drop the competitor's plans.
  // (Fixture plans are names and both vendors have "Scale"; real plan IDs are global.)
  const sellerOnly = comparisonRows({ brief: briefOf(snapshots.alpha), competitor: snapshots.bravo, context: { plans: ["Starter"] } });
  assert.ok(sellerOnly.limitations.some(({ versionId }) => versionId === "v:a.crm.scale"));
  assert.ok(!sellerOnly.limitations.some(({ side }) => side === "competitor"));
  assert.ok(JSON.stringify(sellerOnly.rows).includes("v:b.activate.annual"));
});

test("the seller side comes only from the brief", () => {
  assert.throws(() => comparisonRows({ brief: undefined, competitor: snapshots.bravo }), /verified brief/);
  const partial = briefOf(snapshots.alpha, { facts: factsOf(snapshots.alpha).filter(({ section }) => section !== 4) });
  const result = comparisonRows({ brief: partial, competitor: snapshots.bravo });
  assert.ok(!JSON.stringify(result.rows).includes("v:a.crm"), "facts outside the brief are not used even if the profile has them");
  assert.ok(result.missing.some(({ side, section }) => side === "seller" && section === 4));
});

test("an explicit lead task wins; inferred jobs are offered as candidates", () => {
  const explicit = jobCandidates({ brief: briefOf(snapshots.alpha), competitor: snapshots.bravo, context: { leadTask: "Route visits to HubSpot" } });
  assert.deepEqual(explicit, { assumed: false, candidates: [{ key: "lead", text: "Route visits to HubSpot", seller: [], competitor: [] }] });

  const inferred = jobCandidates({ brief: briefOf(snapshots.alpha), competitor: snapshots.bravo, context: { assumed: true } });
  assert.equal(inferred.assumed, true);
  assert.deepEqual(inferred.candidates.map(({ seller, competitor }) => [seller, competitor]), [[["v:a.job"], ["v:b.job"]]]);

  const twoJobs = fixtureSnapshot(profiles, "alpha", { claims: [...profiles.products.alpha.claims, "a.job2"] });
  const rivalTwo = fixtureSnapshot(profiles, "bravo", { claims: [...profiles.products.bravo.claims, "b.job2"] });
  assert.equal(jobCandidates({ brief: briefOf(twoJobs), competitor: rivalTwo }).candidates.length, 4);

  const noJob = jobCandidates({ brief: briefOf(snapshots.alpha), competitor: fixtureSnapshot(profiles, "bravo", { claims: ["b.free"] }) });
  assert.deepEqual(noJob, { assumed: true, candidates: [], reason: "no_job_basis" });
});

test("equal jobs keep only arguments true for all of them", () => {
  const { equalWithShared, equalWithoutShared } = scenarios.jobs;
  const hubspot = equalWithShared.sharedArgument;
  const shared = commonArguments({ j1: [hubspot, "price:free", "feature:known-visitors"], j2: ["price:volume", hubspot] });
  assert.deepEqual(shared, { state: "ok", arguments: [hubspot] });

  const none = commonArguments({ j1: ["price:free"], j2: [hubspot] }, { j1: "a report", j2: "an automatic CRM handoff" });
  assert.deepEqual(none, { state: equalWithoutShared.state, arguments: [], reason: "no_common_argument", questionToLead: equalWithoutShared.questionToLead });
  assert.deepEqual(commonArguments({}), { state: "not_ready", arguments: [], reason: "no_shared_job" });
});

const storiesOf = (brief, competitor) => pairEvents({ sellerId: brief.productId, brief, competitor, evidence });
const story = (result, eventId) => result.events.find((entry) => entry.eventId === eventId);
const excludedAs = (result, eventId) => result.excluded.find((entry) => entry.eventId === eventId)?.reason;

test("Waylay keeps its direction in both pairs", () => {
  const forward = storiesOf(briefOf(snapshots.alpha, { productId: ids.alpha }), snapshots.bravo);
  const waylay = story(forward, "ev:a.waylay");
  assert.equal(waylay.kind, "switched");
  assert.equal(waylay.outcome, expected.events["a.waylay"].inAlphaBravo);
  assert.deepEqual(waylay.participants, [
    { side: "competitor", productId: ids.bravo, role: "from" },
    { side: "seller", productId: ids.alpha, role: "to" },
  ]);
  assert.deepEqual(waylay.details, { reason: ["v:a.waylay.reason"], outcome: ["v:a.waylay.outcome"], period: [] });
  // The same story attached to both snapshots counts once.
  assert.equal(forward.events.filter(({ eventId }) => eventId === "ev:a.waylay").length, 1);

  // Sold by Leadfeeder against Snitcher: a lost customer, direction unchanged, evidence kept.
  const reversed = storiesOf(briefOf(snapshots.bravo, { productId: ids.bravo }), snapshots.alpha);
  const lost = story(reversed, "ev:a.waylay");
  assert.equal(lost.outcome, expected.events["a.waylay"].inBravoAlpha);
  assert.deepEqual(lost.participants, [
    { side: "seller", productId: ids.bravo, role: "from" },
    { side: "competitor", productId: ids.alpha, role: "to" },
  ]);
  assert.deepEqual(lost.details, { reason: ["v:a.waylay.reason"], outcome: ["v:a.waylay.outcome"], period: [] });
  // Adacta stays a lost evaluation, never a switch.
  const evaluation = story(reversed, "ev:a.adacta");
  assert.equal(evaluation.kind, "chose");
  assert.equal(evaluation.outcome, "loss");
  assert.equal(evaluation.otherOptions, true);
});

test("Adacta keeps the two pair products, never names the third, and stays a choice", () => {
  const brief = briefOf(snapshots.alpha, { productId: ids.alpha });
  const adacta = story(storiesOf(brief, snapshots.bravo), "ev:a.adacta");
  assert.equal(adacta.kind, expected.events["a.adacta"].kind);
  assert.equal(adacta.outcome, "win");
  assert.equal(adacta.otherOptions, true);
  assert.deepEqual(adacta.participants.map(({ side, role }) => [side, role]), [["competitor", "considered"], ["seller", "chosen"]]);
  assert.ok(!JSON.stringify(adacta.participants).includes("Lead Forensics"));
  // The quote naming Lead Forensics stays for local verification only.
  assert.deepEqual(adacta.evidenceIds, ["e:a.adacta", "e:a.adacta.reason"]);
  assert.deepEqual(adacta.quotableEvidenceIds, ["e:a.adacta.reason"]);
  assert.deepEqual(adacta.details, { reason: ["v:a.adacta.reason"], outcome: [], period: [] });

  // Against C the same story names C and not B.
  const charlie = storiesOf(brief, snapshots.charlie);
  const againstC = story(charlie, "ev:a.adacta");
  assert.deepEqual(againstC.participants.map(({ productId }) => productId), [ids.charlie, ids.alpha]);
  assert.deepEqual(againstC.quotableEvidenceIds, ["e:a.adacta.reason"]);
  assert.equal(excludedAs(charlie, "ev:a.waylay"), "switch_outside_pair", "a switch from a product outside the pair is not used");

  // Against a product with another job neither story applies.
  assert.deepEqual(storiesOf(brief, snapshots.delta).events, []);

  // Leadfeeder against Lead Forensics: both lost to Snitcher. Narrowed to the pair the
  // story would lose its point (who was chosen), so it is not used at all.
  const losers = storiesOf(briefOf(snapshots.bravo, { productId: ids.bravo }), snapshots.charlie);
  assert.equal(excludedAs(losers, "ev:a.adacta"), "chosen_outside_pair");
  assert.equal(excludedAs(losers, "ev:a.waylay"), "switch_outside_pair");
  assert.deepEqual(losers.events, []);
});

test("logos, missing case facts and seller stories outside the brief are not evidence", () => {
  const withLogo = fixtureSnapshot(profiles, "alpha", { claims: expected.snapshots.alpha.facts, events: ["a.waylay", "a.adacta", "a.logos"] });
  const result = storiesOf(briefOf(withLogo, { productId: ids.alpha }), snapshots.bravo);
  assert.equal(excludedAs(result, "ev:a.logos"), "weak_confirmation");
  assert.ok(!result.events.some(({ eventId }) => eventId === "ev:a.logos"));

  // Without a case.outcome version there is no outcome, whatever the batch text said.
  const noOutcome = fixtureSnapshot(profiles, "alpha", {
    claims: expected.snapshots.alpha.facts.filter((key) => key !== "a.waylay.outcome"), events: expected.snapshots.alpha.events,
  });
  assert.ok(profiles.events["a.waylay"].outcome, "the batch does carry an outcome text");
  const withoutOutcome = story(storiesOf(briefOf(noOutcome, { productId: ids.alpha }), snapshots.bravo), "ev:a.waylay");
  assert.deepEqual(withoutOutcome.details, { reason: ["v:a.waylay.reason"], outcome: [], period: [] });

  // Seller case facts come only from the brief, even if the profile of A has them.
  const thinBrief = briefOf(snapshots.alpha, { productId: ids.alpha, facts: factsOf(snapshots.alpha).filter(({ section }) => section !== 8) });
  assert.deepEqual(story(storiesOf(thinBrief, snapshots.bravo), "ev:a.waylay").details, { reason: [], outcome: [], period: [] });

  // A seller story only known from the competitor side is not used.
  const outside = storiesOf(briefOf(snapshots.alpha, { productId: ids.alpha, events: [] }), { ...snapshots.bravo, events: withLogo.events });
  assert.deepEqual(outside.events, []);
  assert.deepEqual(outside.excluded.map(({ eventId, reason }) => [eventId, reason]).sort(), [
    ["ev:a.adacta", "seller_event_not_in_brief"], ["ev:a.logos", "weak_confirmation"], ["ev:a.waylay", "seller_event_not_in_brief"],
  ]);
  assert.throws(() => pairEvents({ sellerId: ids.alpha, competitor: snapshots.bravo, evidence }), /verified brief/);

  // The same story from two sites counts once.
  const copy = { ...snapshots.alpha.events[0], eventId: "ev:a.waylay.mirror" };
  const deduped = storiesOf(briefOf(snapshots.alpha, { productId: ids.alpha, events: [...snapshots.alpha.events, copy] }), snapshots.bravo);
  assert.equal(deduped.events.filter(({ kind }) => kind === "switched").length, 1);
  assert.equal(excludedAs(deduped, "ev:a.waylay.mirror"), "duplicate");
});

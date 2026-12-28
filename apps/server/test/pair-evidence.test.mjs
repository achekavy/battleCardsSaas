import assert from "node:assert/strict";
import test from "node:test";
import { factsOf } from "../src/pair/conditions.mjs";
import { parseVolume, planSideCost } from "../src/pair/pricing.mjs";
import { fragmentProblems } from "../src/verify/applicability.mjs";
import { addressKey, verifyEvidence } from "../src/verify/evidence.mjs";
import { fixtureSnapshot, loadPairFixtures } from "./helpers/pair.mjs";

const { profiles, expected } = loadPairFixtures();
const ids = Object.fromEntries(Object.entries(profiles.products).map(([key, { productId }]) => [key, productId]));
const snapshots = Object.fromEntries(["alpha", "bravo", "charlie"].map((key) => [key, fixtureSnapshot(profiles, key, { claims: expected.snapshots[key].facts, events: expected.snapshots[key].events })]));
const ev = (versionId) => {
  const snapshot = snapshots[{ a: "alpha", b: "bravo", c: "charlie" }[versionId[2]]];
  const fact = snapshot && factsOf(snapshot).find((entry) => entry.versionId === versionId);
  return (fact?.evidence ?? []).map(({ evidenceId }) => evidenceId);
};

// Seller side: the facts of the verified brief.
const brief = new Set(factsOf(snapshots.alpha).map(({ versionId }) => versionId));
const usage = parseVolume("1000 identified-company/month");
const sellerPrice = planSideCost({ plan: "Scale", facts: factsOf(snapshots.alpha).filter(({ section }) => section === 2), usage, billing: "annual" });

function bases(overrides = {}) {
  const versions = new Map();
  for (const [key, snapshot] of Object.entries(snapshots)) {
    for (const fact of factsOf(snapshot)) versions.set(fact.versionId, { productId: ids[key], status: "active", fact });
  }
  const waylay = snapshots.alpha.events.find(({ eventId }) => eventId === "ev:a.waylay");
  return {
    asOf: profiles.asOf,
    sellerProductId: ids.alpha,
    competitorProductId: ids.bravo,
    names: { seller: "Snitcher", competitor: "Leadfeeder" },
    plans: new Set(["Starter", "Scale", "Pro", "Lite", "Discover", "Activate"]),
    context: {},
    briefVersionIds: brief,
    versions,
    events: new Map([["ev:a.waylay", { ...waylay, usable: true }]]),
    usage: { amount: 1000, unit: "identified-company", period: "month" },
    evidence: new Map(),
    texts: new Map(),
    ...overrides,
  };
}

const CARD = "leadfeeder.integrations.hubspot";
function draft(theses, calculations = []) {
  return {
    draftId: "d", workspaceId: "W_A", competitorKey: "leadfeeder", cards: [], theses, calculations,
    topicGaps: [], questions: [], basis: { sellerAsOf: profiles.asOf, competitorAsOf: profiles.asOf, briefVersionId: "brief:alpha" }, state: "partial",
  };
}
// One field: text, links and the evidence each link chose.
function field(b, materialKey, base, text, links) {
  b.texts.set(addressKey(materialKey, base), text);
  return links.map(({ locator, versions = [], events, calculationKey, evidence }) => {
    const link = { materialKey, locator, claimVersionIds: versions, ...(events ? { eventIds: events } : {}), ...(calculationKey ? { calculationKey } : {}) };
    b.evidence.set(addressKey(materialKey, locator), evidence ?? [...versions.flatMap(ev), ...(events ?? []).flatMap((id) => b.events.get(id)?.evidenceIds ?? [])]);
    return link;
  });
}
const verdicts = (result) => result.map(({ locator, verdict, note }) => [locator, verdict, note]);

test("correct theses with several supports, a calculation and one story pass", () => {
  assert.equal(sellerPrice.ok, true, JSON.stringify(sellerPrice.limitation));
  const b = bases();
  const calc = { ...sellerPrice.calculation, key: "a-annual" };
  const theses = [
    ...field(b, CARD, "points[0]", "Starter: send on click; Scale: automatic send", [
      { locator: "points[0]@0-22", versions: ["v:a.crm.starter"] },
      { locator: "points[0]@24-45", versions: ["v:a.crm.scale"] },
    ]),
    ...field(b, CARD, "points[1]", "Leadfeeder automations can create companies in HubSpot on Activate", [{ locator: "points[1]", versions: ["v:b.hubspot.create", "v:b.automations"] }]),
    ...field(b, "leadfeeder.price.volume", "say", "Scale is $2,988 a year at 12,000 companies", [{ locator: "say", versions: ["v:a.scale12.price", "v:a.scale12.limit"], calculationKey: "a-annual" }]),
    ...field(b, "leadfeeder.reputation.switched", "say", "Waylay switched from Leadfeeder to Snitcher", [{ locator: "say", events: ["ev:a.waylay"] }]),
  ];
  const result = verifyEvidence(draft(theses, [calc]), b);
  assert.deepEqual(verdicts(result), [
    ["points[0]@0-22", "supported", undefined],
    ["points[0]@24-45", "supported", undefined],
    ["points[1]", "supported", undefined],
    ["say", "supported", undefined],
    ["say", "supported", undefined],
  ]);
});

test("substituted product, plan, quote and date are caught with distinct verdicts", () => {
  const verdictOf = (b, text, link, calculations) => verifyEvidence(draft(field(b, CARD, "say", text, [link]), calculations), b)[0];

  // Another product (C) and a seller fact outside the brief are foreign.
  assert.deepEqual(verdictOf(bases(), "They get a dedicated account manager", { locator: "say", versions: ["v:c.manager"] }), { materialKey: CARD, locator: "say", verdict: "foreign", note: "foreign_product" });
  const outside = bases({ briefVersionIds: new Set([...brief].filter((id) => id !== "v:a.crm.scale")) });
  assert.equal(verdictOf(outside, "Scale: automatic send", { locator: "say", versions: ["v:a.crm.scale"] }).note, "outside_brief");

  // Another plan in the words than in the fact.
  assert.equal(verdictOf(bases(), "Starter: automatic send", { locator: "say", versions: ["v:a.crm.scale"] }).note, "plan_unsupported");
  // A quote of another fact.
  assert.equal(verdictOf(bases(), "Scale: automatic send", { locator: "say", versions: ["v:a.crm.scale"], evidence: ev("v:a.crm.starter") }).note, "evidence_mismatch");
  // A date: the version is not yet effective, or was replaced.
  const scheduled = bases();
  scheduled.versions.get("v:a.crm.scale").effectiveFrom = "2027-01-01";
  assert.deepEqual(verdictOf(scheduled, "Scale: automatic send", { locator: "say", versions: ["v:a.crm.scale"] }).verdict, "stale");
  const superseded = bases();
  superseded.versions.get("v:a.crm.scale").status = "superseded";
  assert.equal(verdictOf(superseded, "Scale: automatic send", { locator: "say", versions: ["v:a.crm.scale"] }).note, "superseded_version");
  // A disputed version.
  const disputed = bases();
  disputed.versions.get("v:a.crm.scale").status = "disputed";
  assert.equal(verdictOf(disputed, "Scale: automatic send", { locator: "say", versions: ["v:a.crm.scale"] }).verdict, "disputed");
  // Unknown versions are unsupported, not foreign.
  assert.deepEqual(verdictOf(bases(), "Scale: automatic send", { locator: "say", versions: ["v:unknown"] }).verdict, "unsupported");
});

test("a changed calculation, way of acting or story direction is unsupported", () => {
  const verdictOf = (b, text, link, calculations) => verifyEvidence(draft(field(b, CARD, "say", text, [link]), calculations), b)[0];
  const calc = { ...sellerPrice.calculation, key: "a-annual" };
  const forged = { ...calc, result: { ...calc.result, value: 2390 } };
  assert.equal(verdictOf(bases(), "Scale is $2,390 a year", { locator: "say", versions: ["v:a.scale12.price"], calculationKey: "a-annual" }, [forged]).note, "calculation_result_value");
  assert.equal(verdictOf(bases(), "Scale is $2,590 a year", { locator: "say", versions: ["v:a.scale12.price"], calculationKey: "a-annual" }, [calc]).note, "number_unsupported");
  assert.equal(verdictOf(bases(), "Scale is €2,988 a year", { locator: "say", versions: ["v:a.scale12.price"], calculationKey: "a-annual" }, [calc]).note, "currency_unsupported");

  // Manual is not automatic; built in is not an API.
  assert.equal(verdictOf(bases(), "Starter sends companies automatically", { locator: "say", versions: ["v:a.crm.starter"] }).note, "mode_unsupported");
  assert.equal(verdictOf(bases(), "Leadfeeder creates HubSpot companies through its API", { locator: "say", versions: ["v:b.hubspot.create"] }).note, "method_unsupported");

  // The switch keeps its direction, and a choice is not a switch.
  assert.equal(verdictOf(bases(), "Waylay switched from Snitcher to Leadfeeder", { locator: "say", events: ["ev:a.waylay"] }).note, "story_direction");
  const adacta = bases();
  adacta.events.set("ev:a.adacta", { ...snapshots.alpha.events.find(({ eventId }) => eventId === "ev:a.adacta"), usable: true });
  assert.equal(verdictOf(adacta, "Adacta switched to Snitcher", { locator: "say", events: ["ev:a.adacta"] }).note, "story_kind");
  assert.equal(verdictOf(adacta, "Adacta chose Snitcher", { locator: "say", events: ["ev:a.adacta"] }).verdict, "supported");
  // A story excluded from the pair is foreign.
  const excluded = bases();
  excluded.events.set("ev:a.waylay", { ...excluded.events.get("ev:a.waylay"), usable: false });
  assert.equal(verdictOf(excluded, "Waylay switched from Leadfeeder to Snitcher", { locator: "say", events: ["ev:a.waylay"] }).verdict, "foreign");
});

test("foreign materials, missing texts and context are checked; foreign notes carry no text", () => {
  const b = bases();
  const theses = field(b, "other.integrations.hubspot", "say", "Secret text of another pair", [{ locator: "say", versions: ["v:a.crm.scale"] }]);
  const [result] = verifyEvidence(draft(theses), b);
  assert.equal(result.verdict, "foreign");
  assert.ok(!JSON.stringify(result).includes("Secret"));

  const missing = bases();
  const links = field(missing, CARD, "say", "Scale: automatic send", [{ locator: "say", versions: ["v:a.crm.scale"] }]);
  missing.texts.clear();
  assert.equal(verifyEvidence(draft(links), missing)[0].note, "text_missing");

  // A fact limited to another region does not apply to an EU lead.
  const regional = bases({ context: { region: "eu" } });
  regional.versions.get("v:a.crm.scale").fact = { ...regional.versions.get("v:a.crm.scale").fact, conditions: { region: "us" } };
  assert.equal(verifyEvidence(draft(field(regional, CARD, "say", "Scale: automatic send", [{ locator: "say", versions: ["v:a.crm.scale"] }])), regional)[0].note, "inapplicable_region");

  // A version without any chosen evidence is not enough.
  const bare = bases();
  const noEvidence = field(bare, CARD, "say", "Scale: automatic send", [{ locator: "say", versions: ["v:a.crm.scale"], evidence: [] }]);
  assert.equal(verifyEvidence(draft(noEvidence), bare)[0].note, "version_without_evidence");
});

test("a matching number does not prove the sentence: period, role, plan, product, object and action are checked", () => {
  const verdictOf = (b, text, link, calculations) => verifyEvidence(draft(field(b, CARD, "say", text, [link]), calculations), b)[0];
  const calc = { ...sellerPrice.calculation, key: "a-annual" };
  const price = { locator: "say", versions: ["v:a.scale12.price", "v:a.scale12.limit"], calculationKey: "a-annual" };

  // The annual total is not a monthly rate, a sum of money is not a count of companies.
  assert.equal(verdictOf(bases(), "Scale is $2,988 a month", price, [calc]).note, "period_unsupported");
  assert.equal(verdictOf(bases(), "Scale is $12,000 a year at 2,988 companies", price, [calc]).note, "number_unsupported");
  assert.equal(verdictOf(bases(), "Scale is 2,988 EUR a year", price, [calc]).note, "currency_unsupported");
  assert.equal(verdictOf(bases(), "Scale costs two hundred dollars a month", { locator: "say", versions: ["v:a.scale12.price"] }).note, "number_unsupported");
  // A calculation proves nothing without its input facts and their evidence.
  assert.equal(verdictOf(bases(), "That is $2,988 a year", { locator: "say", versions: [], calculationKey: "a-annual" }, [calc]).note, "calculation_input_unlinked");

  // Plans keep their own way of acting even inside one fragment linked to both.
  assert.equal(verdictOf(bases(), "Starter: automatic send; Scale: send on click", { locator: "say", versions: ["v:a.crm.starter", "v:a.crm.scale"] }).note, "mode_unsupported");
  // The competitor's name over a seller fact.
  assert.equal(verdictOf(bases(), "Leadfeeder Scale: automatic send", { locator: "say", versions: ["v:a.crm.scale"] }).note, "product_unsupported");
  // Companies are not contacts; sending is not syncing.
  assert.equal(verdictOf(bases(), "Scale sends contacts to HubSpot automatically", { locator: "say", versions: ["v:a.crm.scale"] }).note, "object_unsupported");
  assert.equal(verdictOf(bases(), "Scale syncs companies with HubSpot automatically", { locator: "say", versions: ["v:a.crm.scale"] }).note, "action_unsupported");
});

test("stories keep direction in other wordings, need their evidence and never name a product outside the pair", () => {
  const verdictOf = (b, text, link) => verifyEvidence(draft(field(b, CARD, "say", text, [link])), b)[0];
  const waylay = { locator: "say", events: ["ev:a.waylay"] };
  assert.equal(verdictOf(bases(), "At Waylay, Leadfeeder replaced Snitcher", waylay).note, "story_direction");
  assert.equal(verdictOf(bases(), "Waylay left Snitcher for Leadfeeder", waylay).note, "story_direction");
  assert.equal(verdictOf(bases(), "Waylay switched from Leadfeeder to Snitcher", { ...waylay, evidence: [] }).note, "event_without_evidence");

  const adacta = bases();
  adacta.events.set("ev:a.adacta", { ...snapshots.alpha.events.find(({ eventId }) => eventId === "ev:a.adacta"), usable: true });
  const story = { locator: "say", events: ["ev:a.adacta"] };
  assert.equal(verdictOf(adacta, "Adacta replaced Leadfeeder with Snitcher", story).note, "story_kind");
  const leak = verdictOf(adacta, "Adacta chose Snitcher over Lead Forensics", story);
  assert.deepEqual([leak.verdict, leak.note], ["foreign", "foreign_name"]);
  assert.equal(verdictOf(adacta, "Adacta considered Leadfeeder among other options and chose Snitcher", story).verdict, "supported");
});

test("words the accepted fact itself uses are not a contradiction", () => {
  const pair = { names: { seller: "Snitcher", competitor: "Leadfeeder" }, sellerProductId: "a", competitorProductId: "b", plans: new Set(["Starter", "Scale"]) };
  const problems = (text, fact) => fragmentProblems(text, { facts: [{ productId: "a", subject: {}, conditions: {}, ...fact }], calculations: [], events: [] }, pair);
  const exported = { predicate: "feature.action", subject: { capability: "data-export", action: "export" }, value: { type: "availability", state: "conditional", condition: "LinkedIn Ads audience export; manual on Starter" } };
  assert.deepEqual(problems("You can export company audiences. On Starter, the export is manual.", exported), []);
  assert.deepEqual(problems("On Starter, the export is automatic.", exported), ["mode_unsupported"]);
  assert.ok(problems("On Scale, the export is manual.", exported).includes("plan_unsupported"));
  assert.deepEqual(problems("The export is automatic.", { ...exported, value: { type: "text", text: "Export is not automatic" } }), ["mode_unsupported"]);
  assert.deepEqual(problems("The export is manual.", { ...exported, subject: { ...exported.subject, mode: "automatic" } }), ["mode_unsupported"], "an explicit mode wins over wording");

  // Skipping a manual step is a promise of the automatic way, and needs that basis.
  const reveal = { ...exported, subject: { ...exported.subject, mode: "automatic" } };
  assert.deepEqual(problems("Your reps skip a manual step.", reveal), []);
  assert.deepEqual(problems("Your reps skip a manual step.", { ...reveal, subject: { ...exported.subject, mode: "manual" } }), ["mode_unsupported"]);
  assert.deepEqual(problems("Your reps don't do it by hand and spend less time on manual steps.", reveal), []);
  assert.deepEqual(problems("Your reps do it by hand.", reveal), ["mode_unsupported"]);
  // The buyer is not a CRM record; the quote may list more objects than the subject.
  const create = {
    predicate: "integration.action", subject: { system: "hubspot", object: "company", action: "create-in", mode: "automatic" },
    value: { type: "availability", state: "yes" }, evidence: [{ evidenceId: "e", quote: "Automatically create companies, deals or tasks in HubSpot." }],
  };
  assert.deepEqual(problems("The lead needs deals or tasks created automatically.", create), []);
  assert.deepEqual(problems("Leads are created automatically.", create), ["object_unsupported"]);
  assert.deepEqual(problems("Contacts are created automatically.", create), ["object_unsupported"]);

  const script = { predicate: "feature.requirement", subject: { capability: "personalization" }, value: { type: "text", text: "JavaScript on the website" }, vendorWording: "a client-side JavaScript API" };
  assert.deepEqual(problems("Personalization uses a client-side JavaScript API.", script), []);
  assert.deepEqual(problems("Personalization uses an API.", { ...script, vendorWording: "a website script" }), ["method_unsupported"]);
  assert.deepEqual(problems("Personalization uses an API.", { ...script, subject: { ...script.subject, method: "connector" } }), ["method_unsupported"], "an explicit method wins over wording");

  const shared = { predicate: "support.staffing", subject: { plan: "Starter" }, value: { type: "text", text: "Shared support on Starter and Scale" } };
  assert.deepEqual(problems("Starter and Scale get shared support.", shared), []);
  assert.deepEqual(problems("Starter and Scale get shared support.", { ...shared, value: { type: "text", text: "Shared support" }, evidence: [{ quote: "Shared support on Starter and Scale." }] }), ["plan_unsupported"]);

  const price = { predicate: "plan.price", subject: { plan: "Starter" }, conditions: { volume: "[0,1200]", currency: "USD" }, value: { type: "money", amount: 49, currency: "USD", period: "month", unit: "account" } };
  assert.deepEqual(problems("Starter costs $49 per month for up to 1,200 identified companies.", price), []);
  assert.deepEqual(problems("Starter costs $49 per month for up to 120 identified companies.", price), ["number_unsupported"]);

  const outcome = { predicate: "case.outcome", value: { type: "text", text: "Identified twice as many visitors after the switch" } };
  assert.deepEqual(problems("Waylay identified twice as many visitors after the switch.", outcome), []);
  assert.ok(problems("Waylay switched from Snitcher to Leadfeeder.", outcome).includes("story_kind"), "a direction needs the story itself");
  assert.ok(problems("Waylay identified more after the switch.", { ...outcome, value: { type: "text", text: "Identified twice as many visitors" } }).includes("story_kind"));
});

test("a version applies by its interval on the release day, not by today's status", () => {
  const verdictOf = (b) => verifyEvidence(draft(field(b, CARD, "say", "Scale: automatic send", [{ locator: "say", versions: ["v:a.crm.scale"] }])), b)[0];
  // An announced version whose date has come is in force even before its status is updated.
  const arrived = bases();
  Object.assign(arrived.versions.get("v:a.crm.scale"), { status: "scheduled", effectiveFrom: "2026-12-01" });
  assert.equal(verdictOf(arrived).verdict, "supported");
  const waiting = bases();
  Object.assign(waiting.versions.get("v:a.crm.scale"), { status: "scheduled", effectiveFrom: "2027-01-01" });
  assert.deepEqual([verdictOf(waiting).verdict, verdictOf(waiting).note], ["stale", "not_yet_effective"]);
  // The old active version stops applying when its replacement starts.
  const replaced = bases();
  Object.assign(replaced.versions.get("v:a.crm.scale"), { status: "active", replacementFrom: "2026-12-01" });
  assert.equal(verdictOf(replaced).verdict, "stale");
  // Yesterday's superseded version applies on a day before its replacement.
  const history = bases({ asOf: "2026-11-15" });
  Object.assign(history.versions.get("v:a.crm.scale"), { status: "superseded", replacementFrom: "2026-12-01" });
  assert.equal(verdictOf(history).verdict, "supported");
  const refuted = bases();
  refuted.versions.get("v:a.crm.scale").status = "refuted";
  assert.equal(verdictOf(refuted).verdict, "stale");
});

test("correct wordings of prices, trials, one-click sending and stories still pass", () => {
  const verdictOf = (b, text, link, calculations) => verifyEvidence(draft(field(b, CARD, "say", text, [link]), calculations), b)[0];
  const calc = { ...sellerPrice.calculation, key: "a-annual" };
  const cases = [
    ["Starter costs $49 per month billed annually", { locator: "say", versions: ["v:a.starter.price"] }],
    ["Leadfeeder Activate starts from €369 a month", { locator: "say", versions: ["v:b.activate.annual", "v:b.activate.basis"] }],
    ["Both offer a 14-day trial", { locator: "say", versions: ["v:a.trial", "v:b.trial"] }],
    ["On Starter, reps send a company to HubSpot with one click", { locator: "say", versions: ["v:a.crm.starter"] }],
    ["Scale costs $2,988 a year for up to 12,000 identified companies", { locator: "say", versions: ["v:a.scale12.price", "v:a.scale12.limit"], calculationKey: "a-annual" }, [calc]],
  ];
  for (const [text, link, calculations] of cases) assert.equal(verdictOf(bases(), text, link, calculations).verdict, "supported", text);
});

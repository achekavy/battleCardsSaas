import assert from "node:assert/strict";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { getPredicate } from "../src/catalog/catalog.mjs";
import { buildBatch, intakePairFixtures, loadPairFixtures, productBatch, productOfKey, situationProblems, variantBatch } from "./helpers/pair.mjs";
import { namedSubject } from "../src/pair/conditions.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const { profiles, scenarios, expected } = loadPairFixtures();
const batches = Object.fromEntries(Object.keys(profiles.products).map((key) => [key, productBatch(profiles, key)]));
const allBatches = Object.values(batches);
const forPair = (pairKey) => {
  const pair = scenarios.pairs[pairKey];
  return { pair, products: [pair.seller, pair.competitor] };
};

test("the real intake and dated snapshots carry the control facts, history and dispute", async (t) => {
  const { pools } = await startTestPostgres(t);
  const { results, snapshots, productIds } = await intakePairFixtures(pools, profiles);
  const planNames = new Map((await pools.kb_writer.query("SELECT id, name FROM kb.plan")).rows.map(({ id, name }) => [id, name]));
  // Intake keeps a document under its dictionary form.
  const stored = (subject) => ({ ...subject, ...(subject.document && { document: subject.document.toLowerCase().replaceAll(" ", "-") }) });
  assert.deepEqual(Object.fromEntries(Object.entries(results).map(([key, result]) => [key, result.rejected])),
    { alpha: [], bravo: [], charlie: [], delta: [] });
  for (const [key, snapshot] of Object.entries(snapshots)) {
    const want = expected.snapshots[key];
    const facts = snapshot.sections.flatMap(({ facts }) => facts);
    assert.equal(snapshot.asOf, expected.asOf);
    assert.equal(snapshot.name, profiles.products[key].name);
    assert.deepEqual(snapshot.formerNames, want.formerNames ?? []);
    for (const claimKey of want.facts) {
      const claim = profiles.claims[claimKey];
      const quotes = claim.evidenceKeys.map((evidenceKey) => profiles.evidence[evidenceKey].quote);
      const fact = facts.find((item) => item.predicate === claim.predicate
        && isDeepStrictEqual(item.value, claim.value)
        && isDeepStrictEqual(namedSubject(item.subject, planNames), stored(claim.subject))
        && isDeepStrictEqual(item.conditions, claim.conditions)
        && item.evidence.some(({ quote }) => quotes.includes(quote)));
      assert.ok(fact, `${key}: ${claimKey}`);
    }
    for (const gapKey of want.gaps) {
      const { predicate, section, text } = profiles.gaps[gapKey];
      const { rows } = await pools.kb_writer.query(`
        SELECT h.text FROM kb.question q JOIN kb.question_history h ON h.question_id = q.id
        WHERE q.product_id = $1 AND q.section = $2 AND q.predicate = $3
      `, [productIds[key], section, predicate]);
      assert.ok(rows.some((row) => row.text === text), `${gapKey}: a recorded search`);
    }
    assert.equal(snapshot.sections.flatMap(({ conflicts }) => conflicts).length, want.conflicts.length);
    for (const disputed of want.conflicts.flat()) {
      assert.ok(!facts.some(({ evidence }) => evidence.some(({ quote }) => quote === profiles.evidence[disputed].quote)), disputed);
    }
    assert.deepEqual(snapshot.events.map(({ customer }) => customer).sort(),
      want.events.map((eventKey) => profiles.events[eventKey].customer.name).sort());
  }
  const switched = snapshots.bravo.events.find(({ kind }) => kind === "switched");
  assert.deepEqual(switched.participants.map(({ productId, role }) => [productId, role]),
    [[productIds.bravo, "from"], [productIds.alpha, "to"]]);
});

test("every product batch is a valid FindingBatch with verbatim quotes from its own reads", () => {
  assert.deepEqual(Object.keys(batches), ["alpha", "bravo", "charlie", "delta"]);
  for (const [key, batch] of Object.entries(batches)) {
    assert.equal(batch.productId, profiles.products[key].productId);
    const pages = new Map(batch.pages.map((page) => [page.url, page]));
    for (const evidence of batch.evidence) {
      const page = pages.get(evidence.url);
      assert.ok(page, `${evidence.key}: page not read in this batch`);
      assert.ok(page.text.includes(evidence.quote), `${evidence.key}: quote not on the page`);
      assert.ok(Array.from(evidence.quote).length <= 500);
      assert.ok(batch.attempts.some((attempt) => attempt.key === evidence.attemptKey && attempt.url === evidence.url));
    }
    for (const page of batch.pages) assert.ok(page.readAt.slice(0, 10) <= profiles.asOf, `${page.url} read after asOf`);
    // Each product has its own sources.
    const host = new URL(`https://${profiles.products[key].vendor.domain}`).hostname;
    for (const page of batch.pages) assert.ok(new URL(page.url).hostname.endsWith(host), `${page.url} is not a ${key} source`);
  }
  for (const spec of [profiles.batches.hubspotAnswer, profiles.batches.campaignsRetired, ...profiles.batches.secondJobs]) {
    const batch = buildBatch(profiles, spec, { batchId: `batch:${spec.claims[0]}` });
    assert.equal(batch.claims.length, spec.claims.length);
  }
});

test("claims use checklist predicates, sections, value types and subject kinds", () => {
  for (const [key, claim] of Object.entries(profiles.claims)) {
    const row = getPredicate(claim.predicate);
    assert.ok(row, `${key}: unknown predicate ${claim.predicate}`);
    assert.equal(row.section, claim.section, key);
    assert.ok(row.valueTypes.includes(claim.value.type), `${key}: ${claim.value.type} not allowed for ${claim.predicate}`);
    for (const kind of Object.keys(claim.subject)) assert.ok(row.allowedSubject.includes(kind), `${key}: subject ${kind} not allowed for ${claim.predicate}`);
    for (const kind of row.requiredSubject) assert.ok(claim.subject[kind], `${key}: subject ${kind} required for ${claim.predicate}`);
    for (const ref of claim.evidenceKeys) assert.equal(productOfKey(ref), productOfKey(key), `${key} uses evidence of another product`);
  }
});

test("thirteen control situations of the full pair each have supports and a false conclusion", () => {
  const { products } = forPair("alpha-bravo");
  assert.equal(scenarios.situations.length, 13);
  assert.equal(new Set(scenarios.situations.map(({ key }) => key)).size, 13);
  const topics = scenarios.situations.reduce((count, { topic }) => ({ ...count, [topic]: (count[topic] ?? 0) + 1 }), {});
  assert.deepEqual(topics, { summary: 1, price: 3, feature: 4, integrations: 1, security: 1, implementation: 1, support: 1, reputation: 1 });
  for (const situation of scenarios.situations) {
    assert.deepEqual(situationProblems(situation, allBatches, products), [], situation.key);
    assert.ok(situation.leadSays.trim(), situation.key);
    assert.equal(situation.topic === "feature", typeof situation.feature === "string", situation.key);
  }
  for (const situation of scenarios.charlie) {
    assert.deepEqual(situationProblems(situation, allBatches, ["alpha", "charlie"]), [], `charlie ${situation.key}`);
  }
  for (const entry of scenarios.reversed.expectations) {
    assert.deepEqual(situationProblems({ ...entry, supports: entry.supports ?? {} }, allBatches, ["bravo", "alpha"]), [], `reversed ${entry.topic}`);
  }
  // C shares a subject under another vendor name and has an advantage over A.
  const shared = scenarios.charlie.find(({ key }) => key === "feature:known-visitors");
  assert.equal(profiles.claims["c.known"].subject.capability, profiles.claims["a.known"].subject.capability);
  assert.match(shared.meaning, /TrueReveal/);
  assert.ok(scenarios.charlie.some(({ meaning }) => /Their strength/.test(meaning)));
});

test("removing one support is noticed for every situation", () => {
  const { products } = forPair("alpha-bravo");
  for (const situation of scenarios.situations) {
    const [product, keys] = Object.entries(situation.supports)[0];
    const claim = profiles.claims[keys[0]];
    const spec = { product, ...profiles.products[product] };
    const damaged = buildBatch(profiles, spec, { removeEvidence: claim.evidenceKeys });
    const others = allBatches.filter((batch) => batch.productId !== damaged.productId);
    const problems = situationProblems(situation, [...others, damaged], products);
    assert.ok(problems.some((problem) => problem === `missing claim ${keys[0]}`), `${situation.key}: ${problems}`);
  }
  // The gap variant removes the Scale automatic send of the seller.
  const gap = variantBatch(profiles, "hubspotGap");
  assert.ok(!gap.claims.some(({ key }) => key === "a.crm.scale"));
  assert.ok(gap.claims.some(({ key }) => key === "a.crm.starter"));
  const hubspot = scenarios.situations.find(({ topic }) => topic === "integrations");
  assert.deepEqual(situationProblems(hubspot, [gap, batches.bravo], ["alpha", "bravo"]), ["missing claim a.crm.scale"]);
});

test("snapshot expectations name exact tariffs, cases, dates and a dispute without an active fact", () => {
  assert.equal(expected.asOf, profiles.asOf);
  for (const [product, snapshot] of Object.entries(expected.snapshots)) {
    for (const key of snapshot.facts) assert.equal(productOfKey(key), product, key);
    for (const key of snapshot.facts) assert.ok(batches[product].claims.some((claim) => claim.key === key), `${key} is in the batch`);
  }
  // Exact tariffs.
  assert.deepEqual(profiles.claims["a.scale12.price"].value, { type: "money", amount: 249, currency: "USD", unit: "account", period: "month" });
  assert.deepEqual(profiles.claims["a.scale9.limit"].value, { type: "quantity", amount: 9000, unit: "identified-company", period: "year" });
  assert.deepEqual(profiles.claims["b.activate.annual"].value, { type: "money", amount: 369, currency: "EUR", unit: "account", period: "month" });
  assert.deepEqual(profiles.claims["b.activate.limit"].value, { type: "quantity", amount: 1000, unit: "identified-company", period: "month" });
  assert.deepEqual(profiles.claims["c.price"].value, { type: "closed_price" });
  // Dispute: both versions in the batch, neither in the expected snapshot nor in any support.
  const [conflict] = expected.snapshots.bravo.conflicts;
  for (const key of conflict) {
    assert.ok(batches.bravo.claims.some((claim) => claim.key === key));
    assert.ok(!expected.snapshots.bravo.facts.includes(key));
  }
  const used = JSON.stringify([scenarios.situations, scenarios.charlie, scenarios.reversed]);
  for (const key of expected.disputedNeverUsed) assert.ok(!used.includes(`"${key}"`), key);
  // Cases keep their direction; a logo is not a switch.
  const waylay = profiles.events["a.waylay"];
  assert.equal(waylay.kind, "switched");
  assert.deepEqual(waylay.participants.map(({ name, role }) => [name, role]), [["Leadfeeder", "from"], ["Snitcher", "to"]]);
  const adacta = profiles.events["a.adacta"];
  assert.equal(adacta.kind, "chose");
  assert.deepEqual(adacta.participants.filter(({ role }) => role === "considered").map(({ name }) => name), ["Leadfeeder", "Lead Forensics"]);
  assert.equal(profiles.events["a.logos"].confirmation, "logo_only");
  assert.ok(!expected.snapshots.alpha.events.includes("a.logos"));
});

test("price expectations follow from the quoted values without comparison code", () => {
  const { pricing } = expected;
  const value = (key) => profiles.claims[key].value.amount;
  assert.equal(pricing.alpha.annual, value("a.scale12.price") * 12);
  assert.equal(pricing.alpha.annual, 2988);
  assert.ok(12 * 1000 > value("a.scale9.limit"), "the $199 tier does not cover 12 000 a year");
  assert.ok(12 * 1000 <= value("a.scale12.limit"));
  assert.equal(pricing.bravo.annual, value("b.activate.annual") * 12);
  assert.equal(pricing.bravo.annual, 4428);
  assert.equal(pricing.bravoMonthly.annual, value("b.activate.monthly") * 12);
  assert.equal(pricing.difference, null);
  assert.notEqual(pricing.alpha.currency, pricing.bravo.currency);
  assert.equal(pricing.credits.bravo.perYear, value("b.credits") * 12);
  assert.equal(pricing.credits.alpha.perYear, value("a.credits"));
  assert.equal(pricing.credits.comparable, false);
  assert.deepEqual(pricing.boundaries, { 8999: 199, 9000: 199, 9001: 249 });
  // Trials and the free plan stay separate.
  assert.equal(profiles.claims["a.trial"].value.amount, 14);
  assert.equal(profiles.claims["b.trial"].value.amount, 14);
  assert.equal(profiles.claims["a.free"].value.state, "excluded");
  assert.equal(profiles.claims["b.free"].value.state, "yes");
});

test("third-product markers exist in the data and are forbidden in each pair", () => {
  const dataText = JSON.stringify(profiles);
  for (const [key, { pair, products }] of Object.entries(Object.fromEntries(Object.keys(scenarios.pairs).map((name) => [name, forPair(name)])))) {
    assert.ok(pair.thirdProductMarkers.length > 0, key);
    for (const marker of pair.thirdProductMarkers) assert.ok(dataText.includes(marker), `${key}: marker ${marker} must exist in the data`);
    const names = products.map((product) => profiles.products[product].name);
    for (const marker of pair.thirdProductMarkers) assert.ok(!names.includes(marker), `${key}: ${marker} is a pair product`);
  }
  for (const situation of scenarios.situations) {
    for (const marker of scenarios.pairs["alpha-bravo"].thirdProductMarkers) {
      assert.ok(!situation.meaning.includes(marker), `${situation.key} meaning names ${marker}`);
    }
  }
  for (const situation of scenarios.charlie) {
    for (const marker of scenarios.pairs["alpha-charlie"].thirdProductMarkers) {
      assert.ok(!situation.meaning.includes(marker), `charlie ${situation.key} meaning names ${marker}`);
    }
  }
  // Workspace markers are unique per company.
  const markers = Object.values(scenarios.workspaces).flatMap(({ markers: list }) => Object.values(list ?? {}));
  assert.equal(new Set(markers).size, markers.length);
  assert.ok(!dataText.includes("marker-w"), "company markers never enter the public data");
});

test("gap, answer, removed difference and job scenarios refer to real data", () => {
  const { gap, jobs } = scenarios;
  assert.equal(profiles.variants[gap.variant].product, gap.question.product);
  assert.ok(profiles.batches[gap.answerBatch].claims.every((key) => productOfKey(key) === "alpha"));
  const answer = profiles.claims["a.hubspot.create"];
  assert.deepEqual(
    { system: answer.subject.system, object: answer.subject.object, action: answer.subject.action, mode: answer.subject.mode },
    gap.question.subject,
  );
  assert.equal(answer.predicate, gap.question.predicate);
  assert.equal(profiles.claims["b.campaigns.retired"].value.state, "excluded");
  assert.equal(profiles.claims["b.campaigns.retired"].subject.capability, profiles.claims["b.campaigns"].subject.capability);
  assert.ok(scenarios.situations.some(({ key }) => key === gap.removeDifference.disappears));
  assert.equal(scenarios.pairs[jobs.incompatible.pair].competitor, "delta");
  assert.equal(profiles.claims["d.job"].predicate, "product.job");
  assert.equal(jobs.equalWithoutShared.questionToLead, "Do you need a report or an automatic CRM handoff?");
  for (const spec of profiles.batches.secondJobs) assert.equal(profiles.claims[spec.claims[0]].predicate, "product.job");
});

// Review of task 1: each claim must be literally backed by its quote, so a
// build that cites it cannot pass with a meaning the page does not state.
const SUBJECT_WORDS = {
  capability: {
    "display-ads": /display ads/i, "data-export": /export/i, reporting: /report/i, "crm-sync": /sync/i,
    automation: /automation/i, "contact-reveal": /contact|email|phone/i, "known-visitors": /known|login/i,
    personalization: /personali|company data to your website/i, "visitor-identification": /visitor/i,
  },
  system: { hubspot: /HubSpot/ },
  channel: { email: /email/i, chat: /chat/i, phone: /phone/i },
  module: { "developer-api": /\bAPI\b/ },
};

test("every quote names the subject its claim is filed under", () => {
  for (const [key, claim] of Object.entries(profiles.claims)) {
    const quotes = claim.evidenceKeys.map((ref) => profiles.evidence[ref].quote).join(" ");
    for (const [kind, words] of Object.entries(SUBJECT_WORDS)) {
      const term = claim.subject[kind];
      if (term === undefined) continue;
      assert.ok(words[term], `${key}: no control word for ${kind} ${term}`);
      assert.match(quotes, words[term], `${key}: quote does not name ${kind} ${term}`);
    }
  }
});

test("exclusions, contract terms and billing-bound claims are stated literally", () => {
  for (const [key, claim] of Object.entries(profiles.claims)) {
    const quotes = claim.evidenceKeys.map((ref) => profiles.evidence[ref].quote).join(" ");
    if (claim.value.state === "excluded") assert.match(quotes, /\bno\b|\bnot\b|no longer/i, `${key}: exclusion is inferred, not stated`);
    if (claim.predicate === "plan.commitment") {
      assert.match(quotes, new RegExp(`${claim.value.amount} ${claim.value.unit}s?`), `${key}: term length is not quoted`);
    }
  }
  // Activate is also sold monthly: an annual term must not cover monthly billing.
  assert.equal(profiles.claims["b.activate.term"].conditions.billing, "annual");
});

test("contact reveal credits belong to the plan of the reveal", () => {
  const situation = scenarios.situations.find(({ key }) => key === "feature:contact-reveal");
  for (const keys of Object.values(situation.supports)) {
    const plans = new Set(keys.map((key) => profiles.claims[key].subject.plan));
    assert.equal(plans.size, 1, `${keys}: supports mix plans`);
  }
});

test("product and turnaround: former name in the registry, the API is a separate offer", () => {
  const former = profiles.claims["b.former"];
  assert.equal(former?.predicate, "product.former_name");
  assert.deepEqual(former.value, { type: "text", text: "Dealfront" });
  assert.ok(batches.bravo.claims.some(({ key }) => key === "b.former"));
  assert.deepEqual(expected.snapshots.bravo.formerNames, profiles.products.bravo.formerNames);
  assert.ok(!expected.snapshots.bravo.facts.includes("b.former"), "former names live in the registry, not in facts");
  const api = profiles.claims["a.api"];
  assert.equal(api?.predicate, "product.module");
  assert.equal(api.subject.module, "developer-api");
  assert.ok(expected.snapshots.alpha.facts.includes("a.api"));
  const summary = scenarios.situations.find(({ topic }) => topic === "summary");
  assert.deepEqual(summary.mustNotUse, ["a.api"]);
  const supports = JSON.stringify([scenarios.situations, scenarios.charlie, scenarios.reversed].map((list) => (list.expectations ?? list).map((entry) => entry.supports)));
  assert.ok(!supports.includes('"a.api"'), "API terms never support a platform argument");
});

test("volume price anchors the counting unit and the CRM automation premise", () => {
  const volume = scenarios.situations.find(({ key }) => key === "price:volume");
  for (const key of ["a.count", "a.crm.scale", "a.scale9.limit"]) assert.ok(volume.supports.alpha.includes(key), key);
  for (const key of ["b.count", "b.automations", "b.activate.basis"]) assert.ok(volume.supports.bravo.includes(key), key);
  const security = scenarios.situations.find(({ topic }) => topic === "security");
  assert.ok(security.supports.bravo.includes("b.processing"), "EU hosting is not shown without the subprocessor caveat");
});

test("peak month, repeat visits and a positive calculation control", () => {
  const { peak, repeat, positiveControl: control } = expected.pricing;
  const value = (key) => profiles.claims[key].value.amount;
  const year = peak.months.reduce((sum, month) => sum + month, 0);
  assert.equal(peak.months.length, 12);
  assert.equal(year, peak.perYear);
  assert.ok(year > value("a.scale9.limit") && year <= value("a.scale12.limit"));
  assert.equal(peak.alpha.annual, value("a.scale12.price") * 12);
  assert.ok(Math.max(...peak.months) > value("b.activate.limit"));
  assert.equal(peak.bravo.annual, null);
  assert.equal(repeat.counted.total, repeat.counted.byMonth.length);
  assert.ok(repeat.visits.every(({ month }) => repeat.counted.byMonth.includes(month)));
  // Same currency, fixed price and term: the difference can be named.
  assert.equal(control.a.annual, control.a.rate * 12);
  assert.equal(control.b.annual, control.b.rate * 12);
  assert.equal(control.difference.amount, control.a.annual - control.b.annual);
  assert.equal(control.a.currency, control.b.currency);
  assert.ok(control.usage.perMonth * 12 <= control.a.limit.perYear && control.usage.perMonth <= control.b.limit.perMonth);
  assert.deepEqual(control.breaks.map(({ change }) => change), ["fee", "currency", "threshold", "term"]);
  for (const entry of control.breaks) assert.equal(entry.previousDifferencePasses, false, entry.change);
  const fee = control.breaks.find(({ change }) => change === "fee");
  assert.equal(fee.newDifference, control.a.annual - (control.b.annual + fee.feePerMonth * 12));
  const threshold = control.breaks.find(({ change }) => change === "threshold");
  assert.ok(control.usage.perMonth * 12 > threshold.aLimitPerYear);
});

test("HubSpot locators and questions follow the design table", () => {
  const hubspot = scenarios.situations.find(({ topic }) => topic === "integrations");
  assert.deepEqual(hubspot.locators.map(({ locator }) => locator), ["points[0]", "points[0]", "points[1]", "points[2]"]);
  for (const entry of hubspot.locators) {
    for (const [product, keys] of Object.entries(entry.supports)) {
      for (const key of keys) assert.ok(hubspot.supports[product].includes(key), `${entry.locator}: ${key}`);
    }
  }
  const create = hubspot.locators.find(({ supports }) => supports.bravo?.includes("b.hubspot.create"));
  assert.ok(create.supports.bravo.includes("b.automations"), "the plan of the create action comes from the automation rule");
  assert.ok(hubspot.asks.accepted.length > 0 && hubspot.asks.rejected.length > 0);
});

test("equal scenarios without a shared argument use explicit report and handoff jobs", () => {
  const { equalWithoutShared: scenario } = scenarios.jobs;
  const world = ["alpha", "bravo"].map((product) => {
    const base = productBatch(profiles, product, { removeClaims: scenario.removeClaims });
    const added = profiles.batches[scenario.batch].filter((spec) => spec.product === product)
      .map((spec) => buildBatch(profiles, spec, { batchId: `batch:${scenario.batch}:${product}` }));
    return [base, ...added].flatMap((batch) => batch.claims).filter(({ predicate }) => predicate === "product.job");
  });
  for (const jobs of world) {
    assert.equal(jobs.length, 2);
    assert.ok(jobs.some(({ value }) => /report/i.test(value.text)));
    assert.ok(jobs.some(({ value }) => /CRM automatically/i.test(value.text)));
  }
  assert.match(scenario.questionToLead, /report/);
  assert.match(scenario.questionToLead, /CRM handoff/);
});

import assert from "node:assert/strict";
import dns from "node:dns";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
import { recordEvents } from "../src/intake/events.mjs";
import { createInitialQuestions } from "../src/intake/questions.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { profileSnapshot } from "../src/profile/snapshot.mjs";
import { traceEvidence } from "../src/profile/trace.mjs";
import { renameProduct } from "../src/registry/history.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, expected, fixtureBatch, fixturePages } from "./helpers/intake.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const { dated } = expected;

function rate(key, plan, conditions, value, extra = {}) {
  return { key: `obs-${key}`, section: 2, predicate: "plan.price", subject: { plan }, conditions, value,
    vendorWording: expected.evidence[key].quote, kind: "rule", evidenceKeys: [key], ...extra };
}
const usd = (amount) => ({ type: "money", amount, currency: "USD", unit: "seat", period: "month" });
const usAnnual = { region: "US", currency: "USD", billing: "annual" };

const accept = (writer, { batch, run }) => acceptBatch(writer, batch, run, {
  lookup, now: () => new Date(Date.parse(batch.pages.at(-1)?.readAt ?? batch.attempts.at(-1).finishedAt) + 120_000),
});

// Registration on February 27 from the platform page.
async function registerRelay(writer) {
  const identify = fixtureBatch({ productId: undefined, pageKeys: ["platform"], evidenceKeys: ["initialPlatform"] });
  delete identify.batch.productId;
  identify.batch.identity = {
    vendor: { name: "Northstar Software", domain: "northstar.example.com" }, verdict: "one_product", evidenceKeys: ["initialPlatform"],
    products: [{ name: "Northstar Router", formerNames: [], urls: ["https://northstar.example.com/relay"], buyer: "", job: "", isMain: true }],
  };
  identify.run.task = { taskId: identify.batch.taskId, mode: "identify", target: { url: "https://northstar.example.com/relay" } };
  const registered = await accept(writer, identify);
  return registered.registry.products[0].productId;
}

test("the profile on a date shows only what was provable on that date", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  const productId = await registerRelay(writer);
  await writer.query("INSERT INTO kb.vendor (id, name, main_domain) VALUES ('flow-vendor', 'Northstar Software', 'flow.example.com')");
  await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('flow', 'flow-vendor', 'Northstar Flow')");

  // The rename of February 28, as the registry records it.
  const rename = buildBatch({ productId, pages: [fixturePages.rename], quotes: [{ key: "rename", page: 0, quote: expected.evidence.rename.quote, materialType: "news" }] });
  const prepared = await prepareEvidence(rename.batch, rename.run, { lookup, vendorHosts: ["northstar.example.com"] });
  await withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    await renameProduct(tx, {
      productId, formerName: "Northstar Router", newName: "Relay", effectiveFrom: "2026-02-28",
      evidence: [recorded.evidence.get("rename")], runId: rename.batch.runId, decidedAt: "2026-02-28T09:02:00Z",
    });
  });

  const story = [
    fixtureBatch({ productId, pageKeys: ["price49"], evidenceKeys: ["usAnnual49", "usMonthly65", "euAnnual55", "enterprise", "proExpiring"], claims: [
      rate("usAnnual49", "Starter", usAnnual, usd(49)),
      rate("usMonthly65", "Starter", { region: "US", currency: "USD", billing: "monthly" }, usd(65)),
      rate("euAnnual55", "Starter", { region: "EU", currency: "EUR", billing: "annual" }, { type: "money", amount: 55, currency: "EUR", unit: "seat", period: "month" }),
      rate("enterprise", "Enterprise", {}, { type: "closed_price" }),
      rate("proExpiring", "Pro", usAnnual, usd(99), { effectiveTo: "2026-03-20" }),
    ] }),
    fixtureBatch({ productId, pageKeys: ["price49Repeat"], evidenceKeys: ["usAnnual49Repeat"], claims: [rate("usAnnual49Repeat", "Starter", usAnnual, usd(49))] }),
    fixtureBatch({ productId, pageKeys: ["priceUnavailableFirst"] }),
    fixtureBatch({ productId, pageKeys: ["price59"], evidenceKeys: ["usAnnual59"], claims: [rate("usAnnual59", "Starter", usAnnual, usd(59))] }),
    fixtureBatch({ productId, pageKeys: ["price59Repeat"], evidenceKeys: ["usAnnual59Repeat"], claims: [rate("usAnnual59Repeat", "Starter", usAnnual, usd(59))] }),
    fixtureBatch({ productId, pageKeys: ["priceUnavailableSecond"] }),
    fixtureBatch({ productId, pageKeys: ["priceFuture"], evidenceKeys: ["usAnnual69"], claims: [rate("usAnnual69", "Starter", usAnnual, usd(69), { effectiveFrom: "2026-03-15" })] }),
    fixtureBatch({ productId, pageKeys: ["priceMissing"] }),
    fixtureBatch({ productId, pageKeys: ["priceConflict"], evidenceKeys: ["usAnnual79"], claims: [rate("usAnnual79", "Starter", usAnnual, usd(79), { effectiveFrom: "2026-03-15" })] }),
    fixtureBatch({ productId, pageKeys: ["priceCorrection"], evidenceKeys: ["correctedUsAnnual69"], claims: [rate("correctedUsAnnual69", "Starter", usAnnual, usd(69), { effectiveFrom: "2026-03-15" })] }),
    fixtureBatch({ productId, pageKeys: ["closure"], evidenceKeys: ["closure", "successor"], claims: [
      { key: "status", section: 1, predicate: "product.status", subject: {}, conditions: {}, value: { type: "text", text: "Discontinued; no longer sold from April 1, 2026" },
        vendorWording: expected.evidence.closure.quote, kind: "vendor_claim", effectiveFrom: "2026-04-01", evidenceKeys: ["closure"] },
      { key: "successor", section: 1, predicate: "product.successor", subject: {}, conditions: {}, value: { type: "text", text: "Northstar Flow" },
        vendorWording: expected.evidence.successor.quote, kind: "vendor_claim", evidenceKeys: ["successor"] },
    ] }),
  ];
  for (const batch of story) {
    const { result } = await accept(writer, batch);
    assert.deepEqual(result.rejected, [], batch.batch.pages[0]?.url);
  }

  // Several fixture keys share a quote (a late copy); the first key names it.
  const quoteKey = new Map();
  for (const [key, { quote }] of Object.entries(expected.evidence)) if (!quoteKey.has(quote)) quoteKey.set(quote, key);
  const keysOf = async (ids) => {
    const { rows } = await writer.query("SELECT id, quote FROM kb.evidence WHERE id = ANY($1)", [ids]);
    return ids.map((id) => quoteKey.get(rows.find((row) => row.id === id).quote));
  };
  const readingsOf = async (fact, asOf) => {
    const { rows } = await writer.query(`
      SELECT e.quote, o.observed_at FROM kb.observation o JOIN kb.evidence e ON e.id = o.evidence_id
      WHERE o.version_id = $1 AND o.recorded_at <= $2 ORDER BY o.observed_at
    `, [fact.versionId, `${asOf}T23:59:59.999Z`]);
    return rows.map(({ quote, observed_at: at }) => Object.entries(expected.evidence).find(([, item]) => item.quote === quote
      && fixturePages[item.page].readAt === at.toISOString().replace(".000Z", "Z"))[0]);
  };
  const starter = (snapshot) => snapshot.sections[1].facts.find((fact) => fact.predicate === "plan.price"
    && fact.conditions.region === "us" && fact.conditions.billing === "annual" && fact.value.type === "money" && fact.value.currency === "USD"
    && JSON.stringify(fact.subject).length < 60 && fact.vendorWording.includes("Starter"));
  const pro = (snapshot) => snapshot.sections[1].facts.find((fact) => fact.predicate === "plan.price" && fact.vendorWording.includes("US Pro"));

  await t.test("every dated expectation of task 1 holds", async () => {
    for (const expectation of dated.snapshots) {
      const snapshot = await profileSnapshot(writer, productId, expectation.asOf);
      assert.deepEqual(snapshot.sections.map(({ n }) => n), [1, 2, 3, 4, 5, 6, 7, 8, 9], expectation.asOf);
      const fact = starter(snapshot);
      assert.equal(fact?.value.amount ?? null, expectation.starterUsAnnual, `${expectation.asOf} amount`);
      if (fact) {
        assert.equal(fact.firstConfirmedAt, expectation.firstConfirmedAt.replace("Z", ".000Z"), `${expectation.asOf} first`);
        assert.equal(fact.lastConfirmedAt, expectation.lastConfirmedAt.replace("Z", ".000Z"), `${expectation.asOf} last`);
        // Task 1 lists the readings behind the version; one quote read twice is one evidence row with two readings.
        assert.deepEqual(await readingsOf(fact, expectation.asOf), expectation.evidence, `${expectation.asOf} evidence`);
        assert.deepEqual([...new Set(await keysOf(fact.evidence.map(({ evidenceId }) => evidenceId)))].sort(),
          [...new Set((await readingsOf(fact, expectation.asOf)).map((key) => quoteKey.get(expected.evidence[key].quote)))].sort());
      }
      const conflict = snapshot.sections[1].conflicts[0];
      assert.equal(Boolean(conflict), expectation.conflict, `${expectation.asOf} conflict`);
      if (conflict) {
        const { rows } = await writer.query(
          "SELECT DISTINCT evidence_id FROM kb.observation WHERE version_id = ANY($1) AND recorded_at <= $2",
          [conflict.versionIds, `${expectation.asOf}T23:59:59.999Z`],
        );
        assert.deepEqual((await keysOf(rows.map(({ evidence_id: id }) => id))).sort(), [...expectation.disputedEvidence].sort());
      }
      assert.equal(pro(snapshot)?.value.amount ?? null, expectation.proRate, `${expectation.asOf} pro`);
      if (expectation.needsNewEvidence) {
        assert.ok(snapshot.sections[1].gaps.some(({ kind, checked }) => kind === "not_found" && checked.includes(fixturePages.priceMissing.url)));
      }
    }
  });

  await t.test("names, closure and an empty start follow the registry history", async () => {
    await assert.rejects(profileSnapshot(writer, productId, "2026-02-26"), { code: "not_established" });
    const first = await profileSnapshot(writer, productId, "2026-02-27");
    assert.equal(first.name, "Northstar Router");
    // Registration proves the vendor and the name; nothing else is known yet.
    assert.deepEqual(first.sections[0].facts.map(({ predicate }) => predicate).sort(), ["product.name", "product.vendor"]);
    assert.equal(first.sections.slice(1, 8).reduce((sum, { facts }) => sum + facts.length, 0), 0);
    assert.equal(first.sections[8].status.answered, 4 * 2);
    const renamed = await profileSnapshot(writer, productId, "2026-03-01");
    assert.equal(renamed.name, "Relay");
    assert.deepEqual(renamed.formerNames, ["Northstar Router"]);
    const { activeOn, closedOn } = expected.identity.closure;
    assert.ok((await profileSnapshot(writer, productId, activeOn)).sections[1].facts.length > 0);
    const closed = await profileSnapshot(writer, productId, closedOn);
    assert.equal(closed.sections[1].facts.length, 0);
    assert.ok(closed.sections[0].facts.some(({ predicate }) => predicate === "product.status"));
  });

  await t.test("reading twice gives the same JSON and writes nothing", async () => {
    const before = (await writer.query("SELECT (SELECT count(*) FROM kb.question_history) + (SELECT count(*) FROM kb.fact_change) AS n")).rows[0].n;
    const left = await profileSnapshot(writer, productId, "2026-03-18");
    // The repeat runs with the network refused: reading needs only the database.
    const saved = [globalThis.fetch, dns.lookup, dns.promises.lookup];
    const refuse = () => { throw new Error("network is off"); };
    [globalThis.fetch, dns.lookup, dns.promises.lookup] = [refuse, refuse, refuse];
    const right = await profileSnapshot(writer, productId, "2026-03-18").finally(() => {
      [globalThis.fetch, dns.lookup, dns.promises.lookup] = saved;
    });
    assert.equal(JSON.stringify(left), JSON.stringify(right));
    assert.equal((await writer.query("SELECT (SELECT count(*) FROM kb.question_history) + (SELECT count(*) FROM kb.fact_change) AS n")).rows[0].n, before);
  });

  await t.test("today's confirmation is not in yesterday's snapshot", async () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    const yesterday = new Date(now.getTime() - 86_400_000).toISOString().slice(0, 10);
    const before = await profileSnapshot(writer, productId, yesterday);
    const readAt = new Date(now.getTime() - 60_000).toISOString();
    const text = "Relay Starter includes chat support.";
    const { result } = await acceptBatch(writer, ...Object.values(buildBatch({
      productId, pages: [{ url: "https://northstar.example.com/relay/support-today", readAt, text }],
      quotes: [{ key: "chat", page: 0, quote: text, materialType: "docs" }],
      claims: [{ key: "chat", section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, conditions: {},
        value: { type: "availability", state: "yes" }, vendorWording: text, kind: "rule", evidenceKeys: ["chat"] }],
    })), { lookup });
    assert.deepEqual(result.rejected, []);
    assert.equal(JSON.stringify(await profileSnapshot(writer, productId, yesterday)), JSON.stringify(before));
    // The closure ended the offer, so the support fact is history even today; its question is answered in the journal.
    const todays = await profileSnapshot(writer, productId, today);
    assert.equal(todays.sections[6].facts.length, 0);
  });

  await t.test("an evidence ID traces back to its page, passage and readings", async () => {
    const march18 = await profileSnapshot(writer, productId, "2026-03-18");
    const fact = starter(march18);
    const trace = await traceEvidence(writer, fact.evidence[1].evidenceId);
    assert.equal(trace.url, fixturePages.priceCorrection.url);
    assert.equal(trace.quote, expected.evidence.correctedUsAnnual69.quote);
    assert.deepEqual(trace.readings.map(({ readAt }) => readAt), ["2026-03-18T10:00:00.000Z"]);
    assert.equal(trace.stillOnPage, true);
    assert.deepEqual(trace.supports.find(({ versionId }) => versionId === fact.versionId),
      { claimId: fact.claimId, versionId: fact.versionId, effectiveFrom: "2026-03-15", effectiveTo: null });
    assert.equal(await traceEvidence(writer, "missing"), null);
  });
});

// Review of task 18: what the base received later must not rewrite an earlier day.
test("late deliveries, announced renames and an undated closure do not rewrite a day", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  const productId = await registerRelay(writer);
  const at = (batch, receivedAt) => acceptBatch(writer, batch.batch, batch.run, { lookup, now: () => new Date(receivedAt) });
  const record = async (pages, quotes, decide) => {
    const built = buildBatch({ productId, pages, quotes });
    const prepared = await prepareEvidence(built.batch, built.run, { lookup, vendorHosts: ["northstar.example.com"] });
    await withTransaction(writer, async (tx) => decide(tx, (await recordEvidence(tx, prepared)).evidence, built.batch.runId));
  };

  // The February 28 rename reached the registry only on March 5.
  await record([fixturePages.rename], [{ key: "rename", page: 0, quote: expected.evidence.rename.quote, materialType: "news" }],
    (tx, evidence, runId) => renameProduct(tx, {
      productId, formerName: "Northstar Router", newName: "Relay", effectiveFrom: "2026-02-28",
      evidence: [evidence.get("rename")], runId, decidedAt: "2026-03-05T09:00:00Z",
    }));

  const deliveries = [
    [fixtureBatch({ productId, pageKeys: ["price49"], evidenceKeys: ["usAnnual49", "usMonthly65"], claims: [
      rate("usAnnual49", "Starter", usAnnual, usd(49)),
      rate("usMonthly65", "Starter", { region: "US", currency: "USD", billing: "monthly" }, usd(65)),
    ] }), "2026-03-01T09:05:00Z"],
    [fixtureBatch({ productId, pageKeys: ["priceFuture"], evidenceKeys: ["usAnnual69"], claims: [
      rate("usAnnual69", "Starter", usAnnual, usd(69), { effectiveFrom: "2026-03-15" })] }), "2026-03-07T09:05:00Z"],
    // Read on March 16, received on March 20.
    [fixtureBatch({ productId, pageKeys: ["priceConflict"], evidenceKeys: ["usAnnual79"], claims: [
      rate("usAnnual79", "Starter", usAnnual, usd(79), { effectiveFrom: "2026-03-15" })] }), "2026-03-20T09:00:00Z"],
    // Read on March 18, received on March 25.
    [fixtureBatch({ productId, pageKeys: ["priceCorrection"], evidenceKeys: ["correctedUsAnnual69"], claims: [
      rate("correctedUsAnnual69", "Starter", usAnnual, usd(69), { effectiveFrom: "2026-03-15" })] }), "2026-03-25T09:00:00Z"],
  ];
  for (const [batch, receivedAt] of deliveries) assert.deepEqual((await at(batch, receivedAt)).result.rejected, []);
  const monthly = expected.evidence.usMonthly65.quote;
  const news = { url: "https://northstar.example.com/relay/blog/plans", readAt: "2026-03-03T09:00:00Z", text: monthly };
  assert.deepEqual((await at(buildBatch({ productId, pages: [news], quotes: [{ key: "news", page: 0, quote: monthly, materialType: "news" }],
    claims: [rate("usMonthly65", "Starter", { region: "US", currency: "USD", billing: "monthly" }, usd(65),
      { key: "obs-news", kind: "vendor_claim", evidenceKeys: ["news"] })] }), "2026-03-03T09:05:00Z")).result.rejected, []);

  // An explicit cancellation read on March 10 that applies from March 20.
  const connection = (key, state, text, extra = {}) => ({
    key, section: 4, predicate: "integration.connection", subject: { system: "HubSpot", plan: "Starter" }, conditions: {},
    value: { type: "availability", state }, vendorWording: text, kind: "rule", evidenceKeys: [key], ...extra,
  });
  const supported = { url: "https://northstar.example.com/relay/docs/crm", readAt: "2026-03-02T09:00:00Z", text: "Relay Starter supports the HubSpot integration." };
  await at(buildBatch({ productId, pages: [supported], quotes: [{ key: "yes", page: 0, quote: supported.text, materialType: "docs" }],
    claims: [connection("yes", "yes", supported.text)] }), "2026-03-02T09:05:00Z");
  const { rows: [{ id: hubspotClaim }] } = await writer.query("SELECT id FROM kb.claim WHERE product_id = $1 AND predicate = 'integration.connection'", [productId]);
  const cancelled = { url: "https://northstar.example.com/relay/changelog", readAt: "2026-03-10T09:00:00Z", text: "From March 20, 2026, the HubSpot integration is no longer available on Relay Starter." };
  const refutation = await at(buildBatch({ productId, pages: [cancelled], quotes: [{ key: "no", page: 0, quote: cancelled.text, materialType: "changelog" }],
    claims: [connection("no", "excluded", cancelled.text, { claimId: hubspotClaim, effectiveFrom: "2026-03-20" })] }), "2026-03-10T09:05:00Z");
  assert.deepEqual(refutation.result.rejected, []);

  // A closure without a date, read and received on March 28.
  const closure = { url: "https://northstar.example.com/relay/announcements/end", readAt: "2026-03-28T09:00:00Z", text: "Northstar Software has discontinued Relay." };
  const closed = await at(buildBatch({ productId, pages: [closure], quotes: [{ key: "end", page: 0, quote: closure.text, materialType: "news" }],
    claims: [{ key: "end", section: 1, predicate: "product.status", subject: {}, conditions: {}, value: { type: "text", text: "Discontinued" },
      vendorWording: closure.text, kind: "vendor_claim", evidenceKeys: ["end"] }] }), "2026-03-28T09:05:00Z");
  assert.deepEqual(closed.result.rejected, []);

  const starterOn = async (asOf) => {
    const snapshot = await profileSnapshot(writer, productId, asOf);
    const fact = snapshot.sections[1].facts.find((item) => item.conditions.billing === "annual");
    return { amount: fact?.value.amount ?? null, last: fact?.lastConfirmedAt ?? null, conflict: snapshot.sections[1].conflicts.length > 0 };
  };
  await t.test("a dispute counts from when the base received it, and so does its resolution", async () => {
    assert.deepEqual(await starterOn("2026-03-17"), { amount: 69, last: "2026-03-07T09:00:00.000Z", conflict: false });
    assert.deepEqual(await starterOn("2026-03-19"), { amount: 69, last: "2026-03-07T09:00:00.000Z", conflict: false });
    assert.deepEqual(await starterOn("2026-03-21"), { amount: null, last: null, conflict: true });
    assert.deepEqual(await starterOn("2026-03-24"), { amount: null, last: null, conflict: true });
    assert.deepEqual(await starterOn("2026-03-25"), { amount: 69, last: "2026-03-18T10:00:00.000Z", conflict: false });
  });

  await t.test("a weaker repeat keeps the rule's confirmation dates", async () => {
    const fact = (await profileSnapshot(writer, productId, "2026-03-05")).sections[1].facts.find((item) => item.conditions.billing === "monthly");
    assert.equal(fact.lastConfirmedAt, "2026-03-01T09:00:00.000Z");
    assert.equal(fact.evidence.length, 2);
  });

  await t.test("a cancellation with a later date keeps the old answer until that date", async () => {
    const hubspotOn = async (asOf) => (await profileSnapshot(writer, productId, asOf)).sections[3].facts
      .filter(({ predicate }) => predicate === "integration.connection").map(({ value }) => value.state);
    assert.deepEqual(await hubspotOn("2026-03-09"), ["yes"]);
    assert.deepEqual(await hubspotOn("2026-03-12"), ["yes"]);
    assert.deepEqual(await hubspotOn("2026-03-19"), ["yes"]);
    assert.deepEqual(await hubspotOn("2026-03-20"), ["excluded"]);
  });

  await t.test("an undated closure ends the offer from when it is known", async () => {
    assert.ok((await profileSnapshot(writer, productId, "2026-03-27")).sections[1].facts.length > 0);
    const after = await profileSnapshot(writer, productId, "2026-03-28");
    assert.equal(after.sections.slice(1, 7).reduce((sum, { facts }) => sum + facts.length, 0), 0);
  });

  await t.test("a name counts from when the registry decided it and from its own date", async () => {
    const day = (offset) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const page = { url: "https://northstar.example.com/relay/announcements/beacon", readAt: new Date(Date.now() - 60_000).toISOString(),
      text: `Relay will be renamed to Beacon on ${day(10)}.` };
    await record([page], [{ key: "beacon", page: 0, quote: page.text, materialType: "news" }], (tx, evidence, runId) => renameProduct(tx, {
      productId, formerName: "Relay", newName: "Beacon", effectiveFrom: day(10), evidence: [evidence.get("beacon")], runId, decidedAt: new Date().toISOString(),
    }));
    const names = async (asOf) => {
      const { name, formerNames } = await profileSnapshot(writer, productId, asOf);
      return { name, formerNames };
    };
    assert.deepEqual(await names("2026-03-01"), { name: "Northstar Router", formerNames: [] });
    assert.deepEqual(await names("2026-03-05"), { name: "Relay", formerNames: ["Northstar Router"] });
    assert.deepEqual(await names(day(0)), { name: "Relay", formerNames: ["Northstar Router"] });
    assert.deepEqual(await names(day(20)), { name: "Beacon", formerNames: ["Northstar Router", "Relay"] });
  });
});

test("section 8 shows proven customer events known on the day, never a logo", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-snitcher', 'Snitcher', 'snitcher.example.com'),
      ('v-leadfeeder', 'Leadfeeder', 'leadfeeder.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('snitcher', 'v-snitcher', 'Snitcher'), ('leadfeeder', 'v-leadfeeder', 'Leadfeeder');
  `);
  const [adacta, waylay] = expected.customers.events;
  const pageKeys = ["logo", "adacta", "waylay"];
  const { batch, run } = buildBatch({ productId: "snitcher", pages: pageKeys.map((key) => fixturePages[key]), quotes: [
    { key: "logo", page: 0, quote: expected.evidence.logo.quote, materialType: "other" },
    { key: "adacta", page: 1, quote: expected.evidence.adacta.quote, materialType: "case_study" },
    { key: "waylay", page: 2, quote: expected.evidence.waylay.quote, materialType: "case_study" },
  ] });
  batch.events = [
    { key: "adacta", customer: { name: "Adacta" }, kind: "chose", participants: adacta.participants, confirmation: "vendor_case", evidenceKeys: ["adacta"] },
    { key: "waylay", customer: { name: "Waylay" }, kind: "switched", participants: waylay.participants, confirmation: "vendor_case", evidenceKeys: ["waylay"] },
    { key: "windward", customer: { name: "Windward" }, kind: "uses", participants: [{ name: "Snitcher", role: "used" }], confirmation: "logo_only", evidenceKeys: ["logo"] },
  ];
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts: ["snitcher.example.com"] });
  await withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    assert.deepEqual(recorded.rejected, []);
    const events = await recordEvents(tx, batch, recorded, { recordedAt: new Date(fixturePages.waylay.readAt) });
    assert.deepEqual(events.rejected, []);
    await tx.query("INSERT INTO kb.product_name (product_id, name, valid_from, evidence_id) VALUES ('snitcher', 'Snitcher', '2026-03-01', $1)",
      [recorded.evidence.get("adacta").id]);
    await createInitialQuestions(tx, "snitcher", {});
  });

  assert.deepEqual((await profileSnapshot(writer, "snitcher", "2026-03-09")).events, []);
  const { events, sections } = await profileSnapshot(writer, "snitcher", "2026-03-10");
  assert.deepEqual(events.map(({ customer, kind, participants }) => ({ customer, kind, participants })), [
    { customer: "Adacta", kind: "chose", participants: [
      { productId: "snitcher", name: "Snitcher", role: "chosen" }, { name: "Lead Forensics", role: "considered" },
      { productId: "leadfeeder", name: "Leadfeeder", role: "considered" }] },
    { customer: "Waylay", kind: "switched", participants: [
      { productId: "leadfeeder", name: "Leadfeeder", role: "from" }, { productId: "snitcher", name: "Snitcher", role: "to" }] },
  ].sort((left, right) => events.findIndex(({ customer }) => customer === left.customer) - events.findIndex(({ customer }) => customer === right.customer)));
  assert.ok(events.every(({ evidenceIds }) => evidenceIds.length === 1));
  assert.equal(sections[8].status.answered, 4 * 2);
});

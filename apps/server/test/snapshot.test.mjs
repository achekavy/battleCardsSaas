import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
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

test("the profile on a date shows only what was provable on that date", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);

  // Registration on February 27 from the platform page.
  const identify = fixtureBatch({ productId: undefined, pageKeys: ["platform"], evidenceKeys: ["initialPlatform"] });
  delete identify.batch.productId;
  identify.batch.identity = {
    vendor: { name: "Northstar Software", domain: "northstar.example.com" }, verdict: "one_product", evidenceKeys: ["initialPlatform"],
    products: [{ name: "Northstar Router", formerNames: [], urls: ["https://northstar.example.com/relay"], buyer: "", job: "", isMain: true }],
  };
  identify.run.task = { taskId: identify.batch.taskId, mode: "identify", target: { url: "https://northstar.example.com/relay" } };
  const registered = await accept(writer, identify);
  const productId = registered.registry.products[0].productId;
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
    const right = await profileSnapshot(writer, productId, "2026-03-18");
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
    assert.equal(await traceEvidence(writer, "missing"), null);
  });
});

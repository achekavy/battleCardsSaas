import assert from "node:assert/strict";
import test from "node:test";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { versionAppliesOn } from "../src/intake/versions.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, deliver, expected, fixtureBatch } from "./helpers/intake.mjs";

const { delivery, dated } = expected;

// US Starter, annual billing: the condition of the six-night example.
function usStarter(evidenceKey, amount, extra = {}) {
  return {
    key: `obs-${evidenceKey}`, section: 2, predicate: "plan.price", subject: { plan: "Starter" },
    conditions: { region: "US", currency: "USD", billing: "annual" },
    value: { type: "money", amount, currency: "USD", unit: "seat", period: "month" },
    vendorWording: expected.evidence[evidenceKey].quote, kind: "rule", evidenceKeys: [evidenceKey], ...extra,
  };
}

const chatSupport = {
  key: "obs-chat", section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, conditions: {},
  value: { type: "availability", state: "yes" }, vendorWording: "Relay Starter includes chat support.", kind: "rule",
  evidenceKeys: ["chat"],
};

async function rows(writer, sql, params = []) {
  return (await writer.query(sql, params)).rows;
}

async function starterVersions(writer, productId = "relay") {
  return rows(writer, `
    SELECT v.id, v.value ->> 'amount' AS amount, v.status, v.first_confirmed_at, v.last_confirmed_at,
           v.change_detected_at, v.prev_version_id, v.replacement_from, v.effective_from, v.effective_to,
           v.recorded_at, v.replacement_recorded_at
    FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id
    WHERE c.product_id = $1 AND c.predicate = 'plan.price' AND c.conditions = '{"region":"us","currency":"USD","billing":"annual"}'
      AND c.subject = jsonb_build_object('plan', (SELECT id FROM kb.plan WHERE product_id = $1 AND name = 'Starter'))
    ORDER BY v.first_confirmed_at, v.recorded_at
  `, [productId]);
}

const iso = (value) => (value === null ? null : value.toISOString().replace(".000Z", "Z"));

test("versions follow the six-night example and the dated rules", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('northstar', 'Northstar', 'northstar.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('relay', 'northstar', 'Relay'), ('other', 'northstar', 'Other');
  `);
  const nights = delivery.priceReads.map(({ page, amount }) => {
    const key = { price49: "usAnnual49", price49Repeat: "usAnnual49Repeat", price59: "usAnnual59", price59Repeat: "usAnnual59Repeat" }[page];
    return fixtureBatch({
      productId: "relay", pageKeys: [page], evidenceKeys: key ? [key] : [], claims: key ? [usStarter(key, amount)] : [],
      collector: delivery.pricingCollector,
    });
  });
  let support;

  await t.test("six nights give 6 attempts, 4 observations, 2 versions and 1 replacement", async () => {
    support = await deliver(writer, fixtureBatch({
      productId: "relay", pageKeys: ["support"], evidenceKeys: ["chat"], claims: [chatSupport], collector: delivery.supportCollector,
    }));
    assert.deepEqual(support.rejected, []);
    const beforeAttempts = (await rows(writer, "SELECT count(*)::int AS n FROM kb.check_attempt"))[0].n;
    const changes = [];
    for (const night of nights) {
      const result = await deliver(writer, night);
      assert.deepEqual(result.rejected, []);
      changes.push(...result.applied.changes);
    }
    const versions = await starterVersions(writer);
    const attempts = (await rows(writer, "SELECT count(*)::int AS n FROM kb.check_attempt"))[0].n - beforeAttempts;
    const observations = (await rows(writer, `
      SELECT count(*)::int AS n FROM kb.observation o JOIN kb.claim c ON c.id = o.claim_id WHERE c.predicate = 'plan.price'
    `))[0].n;
    assert.deepEqual({
      attempts, observations, versions: versions.length,
      replacements: versions.filter(({ status }) => status === "superseded").length,
    }, delivery.counts);
    assert.deepEqual(versions.map((version) => ({
      amount: Number(version.amount), firstConfirmedAt: iso(version.first_confirmed_at),
      lastConfirmedAt: iso(version.last_confirmed_at), changeDetectedAt: iso(version.change_detected_at),
    })), delivery.versions.map(({ amount, firstConfirmedAt, lastConfirmedAt, changeDetectedAt }) => ({
      amount, firstConfirmedAt, lastConfirmedAt, changeDetectedAt,
    })));
    assert.equal(versions[1].prev_version_id, versions[0].id);
    assert.equal(versions[0].replacement_from, "2026-03-04");
    assert.deepEqual(changes.map(({ kind }) => kind), delivery.changeKinds);
    assert.deepEqual(changes[1], {
      ...changes[1], previousVersionId: versions[0].id, currentVersionId: versions[1].id,
      detectedAt: "2026-03-04T09:00:00.000Z", section: 2, predicate: "plan.price",
    });
    const journal = await rows(writer, "SELECT kind FROM kb.fact_change WHERE product_id = 'relay' ORDER BY detected_at");
    assert.deepEqual(journal.map(({ kind }) => kind), ["new", "new", "changed"]);
  });

  await t.test("support stays byte-for-byte unchanged while prices change", async () => {
    const supportVersion = await rows(writer, `
      SELECT v.* FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id WHERE c.predicate = 'support.channel'
    `);
    assert.equal(supportVersion.length, 1);
    assert.equal(iso(supportVersion[0].first_confirmed_at), delivery.unchangedSupport.firstConfirmedAt);
    assert.equal(iso(supportVersion[0].last_confirmed_at), delivery.unchangedSupport.lastConfirmedAt);
    support.snapshot = JSON.stringify(supportVersion);
  });

  await t.test("the same delivery again adds nothing", async () => {
    const before = await rows(writer, "SELECT (SELECT count(*) FROM kb.observation) o, (SELECT count(*) FROM kb.claim_version) v, (SELECT count(*) FROM kb.fact_change) f");
    const again = await deliver(writer, nights[3]);
    assert.deepEqual(again.applied.changes, []);
    assert.equal(again.applied.observations, 0);
    assert.deepEqual(await rows(writer, "SELECT (SELECT count(*) FROM kb.observation) o, (SELECT count(*) FROM kb.claim_version) v, (SELECT count(*) FROM kb.fact_change) f"), before);
  });

  await t.test("a late old reading goes to history and moves nothing", async () => {
    const before = await starterVersions(writer);
    const late = await deliver(writer, fixtureBatch({
      productId: "relay", pageKeys: ["priceLate"], evidenceKeys: ["usAnnual49Late"], claims: [usStarter("usAnnual49Late", 49)],
    }), { recordedAt: new Date("2026-03-06T12:00:00Z") });
    assert.deepEqual(late.applied.changes, []);
    assert.equal(late.applied.observations, 1);
    const after = await starterVersions(writer);
    assert.deepEqual(after, before);
    const retry = delivery.retries.find(({ case: name }) => name === "late_observation");
    const current = after.find(({ status }) => status === "active");
    assert.equal(Number(current.amount), retry.visibleAmount);
    assert.equal(iso(current.last_confirmed_at), retry.lastConfirmedAt);
    // The late reading is kept with the version it supports.
    const linked = await rows(writer, `
      SELECT o.version_id FROM kb.observation o JOIN kb.evidence e ON e.id = o.evidence_id
      WHERE o.observed_at = '2026-03-02T08:00:00Z'
    `);
    assert.deepEqual(linked, [{ version_id: before[0].id }]);
  });

  await t.test("a second publisher and new wording confirm the same version", async () => {
    const before = await starterVersions(writer);
    const result = await deliver(writer, buildBatch({
      productId: "relay",
      pages: [
        { url: "https://northstar.example.com/relay/plans", readAt: "2026-03-06T09:00:00Z", text: "In the US, Starter is USD 59 per seat per month, billed annually." },
        { url: "https://pricing-mirror.example.net/relay", readAt: "2026-03-06T10:00:00Z", text: "US Starter — USD 59 per seat per month, billed annually." },
      ],
      quotes: [
        { key: "wording", page: 0, quote: "In the US, Starter is USD 59 per seat per month, billed annually." },
        { key: "mirror", page: 1, quote: "US Starter — USD 59 per seat per month, billed annually.", authorType: "media", materialType: "news" },
      ],
      claims: [
        { ...usStarter("usAnnual59", 59), key: "wording", vendorWording: "In the US, Starter is USD 59 per seat per month.", evidenceKeys: ["wording"] },
        // A media page may only carry an opinion; it stays with the version but does not refresh the rule.
        { ...usStarter("usAnnual59", 59), key: "mirror", kind: "opinion", evidenceKeys: ["mirror"] },
      ],
    }));
    assert.deepEqual(result.rejected, []);
    assert.equal(result.applied.observations, 2);
    assert.deepEqual(result.applied.changes, []);
    const after = await starterVersions(writer);
    assert.equal(after.length, before.length);
    assert.equal(iso(after.at(-1).last_confirmed_at), "2026-03-06T09:00:00Z");
    const linked = await rows(writer, `
      SELECT version_id FROM kb.observation WHERE observed_at IN ('2026-03-06T09:00:00Z', '2026-03-06T10:00:00Z')
    `);
    assert.deepEqual(linked, [{ version_id: after.at(-1).id }, { version_id: after.at(-1).id }]);
  });

  await t.test("an announced future price is scheduled and the current one keeps its dates", async () => {
    const result = await deliver(writer, fixtureBatch({
      productId: "relay", pageKeys: ["priceFuture"], evidenceKeys: ["usAnnual69"],
      claims: [usStarter("usAnnual69", 69, { effectiveFrom: "2026-03-15" })],
    }));
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.applied.changes, []);
    const versions = await starterVersions(writer);
    const [current, scheduled] = versions.slice(-2);
    assert.equal(current.status, "active");
    assert.equal(iso(current.last_confirmed_at), "2026-03-06T09:00:00Z");
    assert.equal(current.replacement_from, "2026-03-15");
    assert.equal(scheduled.status, "scheduled");
    assert.equal(scheduled.prev_version_id, current.id);
    const asVersion = (row) => ({
      recordedAt: row.recorded_at, effectiveFrom: row.effective_from, effectiveTo: row.effective_to,
      firstConfirmedAt: row.first_confirmed_at, replacementFrom: row.replacement_from,
      replacementRecordedAt: row.replacement_recorded_at,
    });
    const known = "2026-03-20T00:00:00Z";
    assert.equal(versionAppliesOn(asVersion(current), "2026-03-14", known), true);
    assert.equal(versionAppliesOn(asVersion(current), "2026-03-15", known), false);
    assert.equal(versionAppliesOn(asVersion(scheduled), "2026-03-14", known), false);
    assert.equal(versionAppliesOn(asVersion(scheduled), "2026-03-15", known), true);
    // Before the announcement was recorded, the boundary is unknown.
    assert.equal(versionAppliesOn(asVersion(current), "2026-03-15", "2026-03-07T09:01:00Z"), true);
  });

  await t.test("an end date limits the version without a new one", async () => {
    const result = await deliver(writer, fixtureBatch({
      productId: "relay", pageKeys: ["price49"], evidenceKeys: ["proExpiring"],
      claims: [{
        key: "pro", section: 2, predicate: "plan.price", subject: { plan: "Pro" },
        conditions: { region: "US", currency: "USD", billing: "annual" },
        value: { type: "money", amount: 99, currency: "USD", unit: "seat", period: "month" },
        vendorWording: expected.evidence.proExpiring.quote, kind: "rule", effectiveTo: "2026-03-20", evidenceKeys: ["proExpiring"],
      }],
    }));
    assert.deepEqual(result.rejected, []);
    const [pro] = await rows(writer, `
      SELECT v.* FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id
      WHERE c.subject ->> 'plan' = (SELECT id FROM kb.plan WHERE name = 'Pro' AND product_id = 'relay')
    `);
    const version = { recordedAt: pro.recorded_at, firstConfirmedAt: pro.first_confirmed_at, effectiveTo: pro.effective_to };
    assert.equal(pro.status, "active");
    assert.equal(versionAppliesOn(version, "2026-03-20", "2026-04-01T00:00:00Z"), true);
    assert.equal(versionAppliesOn(version, "2026-03-21", "2026-04-01T00:00:00Z"), false);
    assert.equal(dated.snapshots.find(({ asOf }) => asOf === "2026-03-21").proRate, null);
  });

  await t.test("two regions are separate claims; a returning price is a new version", async () => {
    const page = (readAt, us, eu) => ({
      url: "https://northstar.example.com/other/pricing", readAt,
      text: `US Starter — USD ${us} per seat per month, billed annually.\nEU Starter — EUR ${eu} per seat per month, billed annually.`,
    });
    const claimsFor = (us, eu) => [
      { ...usStarter("usAnnual49", us), key: "us", vendorWording: `US Starter — USD ${us}`, evidenceKeys: ["us"],
        value: { type: "money", amount: us, currency: "USD", unit: "seat", period: "month" } },
      { ...usStarter("usAnnual49", eu), key: "eu", vendorWording: `EU Starter — EUR ${eu}`, evidenceKeys: ["eu"],
        conditions: { region: "EU", currency: "EUR", billing: "annual" },
        value: { type: "money", amount: eu, currency: "EUR", unit: "seat", period: "month" } },
    ];
    const quotes = (us, eu) => [
      { key: "us", page: 0, quote: `US Starter — USD ${us} per seat per month, billed annually.` },
      { key: "eu", page: 0, quote: `EU Starter — EUR ${eu} per seat per month, billed annually.` },
    ];
    for (const [readAt, us] of [["2026-03-01T09:00:00Z", 49], ["2026-03-02T09:00:00Z", 59], ["2026-03-03T09:00:00Z", 49]]) {
      const result = await deliver(writer, buildBatch({ productId: "other", pages: [page(readAt, us, 55)], quotes: quotes(us, 55), claims: claimsFor(us, 55) }));
      assert.deepEqual(result.rejected, []);
    }
    const us = await starterVersions(writer, "other");
    assert.deepEqual(us.map(({ amount, status }) => [Number(amount), status]), [[49, "superseded"], [59, "superseded"], [49, "active"]]);
    assert.equal(us[2].prev_version_id, us[1].id);
    const eu = await rows(writer, `
      SELECT v.status, v.first_confirmed_at, v.last_confirmed_at FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id
      WHERE c.product_id = 'other' AND c.conditions ->> 'region' = 'eu'
    `);
    assert.deepEqual(eu.map(({ status, first_confirmed_at: first, last_confirmed_at: last }) => [status, iso(first), iso(last)]),
      [["active", "2026-03-01T09:00:00Z", "2026-03-03T09:00:00Z"]]);
  });

  await t.test("support is still byte-for-byte the same at the end", async () => {
    const supportVersion = await rows(writer, `
      SELECT v.* FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id WHERE c.predicate = 'support.channel'
    `);
    assert.equal(JSON.stringify(supportVersion), support.snapshot);
  });
});

const spoken = { "2026-03-05": "March 5, 2026", "2026-03-15": "March 15, 2026", "2026-03-20": "March 20, 2026", "2026-04-01": "April 1, 2026" };

// One vendor price reading of US Starter, annual billing, on its own page.
function reading(productId, readAt, amount, { from, to } = {}) {
  let quote = `US Starter — USD ${amount} per seat per month, billed annually.`;
  if (from) quote = `Starting ${spoken[from]}, US Starter will cost USD ${amount} per seat per month, billed annually.`;
  if (to) quote = `US Starter — USD ${amount} per seat per month, billed annually through ${spoken[to]}, inclusive.`;
  return buildBatch({
    productId,
    // One pricing page re-read over time: a different page with another price would be a dispute (task 14).
    pages: [{ url: `https://northstar.example.com/${productId}/pricing`, readAt, text: quote }],
    quotes: [{ key: "q", page: 0, quote }],
    claims: [{
      ...usStarter("usAnnual49", amount), key: "c", vendorWording: quote, evidenceKeys: ["q"],
      ...(from && { effectiveFrom: from }), ...(to && { effectiveTo: to }),
    }],
  });
}

// Amounts that a snapshot would show on a day, with everything recorded known.
async function applying(writer, productId, asOf) {
  return (await starterVersions(writer, productId)).filter((row) => versionAppliesOn({
    recordedAt: row.recorded_at, effectiveFrom: row.effective_from, effectiveTo: row.effective_to,
    firstConfirmedAt: row.first_confirmed_at, replacementFrom: row.replacement_from,
    replacementRecordedAt: row.replacement_recorded_at,
  }, asOf, "2026-06-01T00:00:00Z")).map(({ amount }) => Number(amount));
}

test("announced prices hand over on their date and late or ended readings change nothing", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await writer.query("INSERT INTO kb.vendor (id, name, main_domain) VALUES ('northstar', 'Northstar', 'northstar.example.com')");
  for (const id of ["due", "again", "early", "moved", "late", "ended", "first"]) {
    await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ($1, 'northstar', $1)", [id]);
  }
  const send = async (batch) => {
    const result = await deliver(writer, batch);
    assert.deepEqual(result.rejected, []);
    return result.applied;
  };
  const announced = async (productId) => {
    await send(reading(productId, "2026-03-01T09:00:00Z", 59));
    await send(reading(productId, "2026-03-07T09:00:00Z", 69, { from: "2026-03-15" }));
  };

  await t.test("a plain page after the date confirms the announced price; the next change replaces it", async () => {
    await announced("due");
    const confirmed = await send(reading("due", "2026-03-16T09:00:00Z", 69));
    assert.deepEqual(confirmed.changes, []);
    let versions = await starterVersions(writer, "due");
    assert.equal(versions.length, 2);
    assert.equal(iso(versions[1].last_confirmed_at), "2026-03-16T09:00:00Z");

    const changed = await send(reading("due", "2026-03-20T09:00:00Z", 75));
    versions = await starterVersions(writer, "due");
    assert.deepEqual(changed.changes.map(({ kind, previousVersionId }) => [kind, previousVersionId]), [["changed", versions[1].id]]);
    assert.equal(versions[2].prev_version_id, versions[1].id);
    assert.deepEqual(await applying(writer, "due", "2026-03-19"), [69]);
    assert.deepEqual(await applying(writer, "due", "2026-03-21"), [75]);
  });

  await t.test("a new announcement keeps the price that already took effect", async () => {
    await announced("again");
    await send(reading("again", "2026-03-16T09:00:00Z", 79, { from: "2026-04-01" }));
    const versions = await starterVersions(writer, "again");
    assert.deepEqual(versions.map(({ status }) => status), ["active", "scheduled", "scheduled"]);
    assert.deepEqual(await applying(writer, "again", "2026-03-20"), [69]);
    assert.deepEqual(await applying(writer, "again", "2026-04-01"), [79]);
  });

  await t.test("a change before the announced date still gives way to the announced price", async () => {
    await announced("early");
    await send(reading("early", "2026-03-10T09:00:00Z", 62));
    assert.deepEqual(await applying(writer, "early", "2026-03-12"), [62]);
    assert.deepEqual(await applying(writer, "early", "2026-03-16"), [69]);
  });

  await t.test("a corrected announcement date replaces the first one", async () => {
    await announced("moved");
    await send(reading("moved", "2026-03-08T09:00:00Z", 69, { from: "2026-03-20" }));
    assert.deepEqual(await applying(writer, "moved", "2026-03-16"), [59]);
    assert.deepEqual(await applying(writer, "moved", "2026-03-21"), [69]);
  });

  await t.test("a late reading stays with the version in force at that moment", async () => {
    await send(reading("late", "2026-03-01T09:00:00Z", 49));
    await send(reading("late", "2026-03-02T09:00:00Z", 59));
    await send(reading("late", "2026-03-03T09:00:00Z", 49));
    const late = await send(reading("late", "2026-03-01T12:00:00Z", 49));
    assert.deepEqual(late.changes, []);
    const versions = await starterVersions(writer, "late");
    const [linked] = await rows(writer, "SELECT version_id FROM kb.observation WHERE observed_at = '2026-03-01T12:00:00Z'");
    assert.equal(linked.version_id, versions[0].id);
    assert.equal(iso(versions[2].first_confirmed_at), "2026-03-03T09:00:00Z");
  });

  await t.test("a price that had already ended when read leaves the current one alone", async () => {
    await send(reading("ended", "2026-03-01T09:00:00Z", 59));
    const ended = await send(reading("ended", "2026-03-10T09:00:00Z", 49, { to: "2026-03-05" }));
    assert.deepEqual(ended.changes, []);
    assert.equal(ended.observations, 1);
    const versions = await starterVersions(writer, "ended");
    assert.deepEqual(versions.map(({ amount, status }) => [Number(amount), status]), [[59, "active"]]);
    assert.deepEqual(await applying(writer, "ended", "2026-03-11"), [59]);
  });

  await t.test("a current price delivered after the announcement still hands over on the date", async () => {
    await send(reading("first", "2026-03-07T09:00:00Z", 69, { from: "2026-03-15" }));
    const current = await send(reading("first", "2026-03-05T09:00:00Z", 59));
    assert.deepEqual(current.changes.map(({ kind }) => kind), ["new"]);
    assert.deepEqual(await applying(writer, "first", "2026-03-10"), [59]);
    assert.deepEqual(await applying(writer, "first", "2026-03-16"), [69]);
  });
});

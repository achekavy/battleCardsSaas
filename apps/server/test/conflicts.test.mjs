import assert from "node:assert/strict";
import test from "node:test";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, deliver, expected, fixtureBatch, fixturePages } from "./helpers/intake.mjs";

function usStarter(evidenceKey, amount, extra = {}) {
  return {
    key: `obs-${evidenceKey}`, section: 2, predicate: "plan.price", subject: { plan: "Starter" },
    conditions: { region: "US", currency: "USD", billing: "annual" },
    value: { type: "money", amount, currency: "USD", unit: "seat", period: "month" },
    vendorWording: expected.evidence[evidenceKey].quote, kind: "rule", evidenceKeys: [evidenceKey], ...extra,
  };
}

const price = (page, key, amount, extra) => fixtureBatch({
  productId: "relay", pageKeys: [page], evidenceKeys: [key], claims: [usStarter(key, amount, extra)],
});

async function q(writer, sql, params = []) {
  return (await writer.query(sql, params)).rows;
}

const starterClaim = `
  SELECT c.id FROM kb.claim c WHERE c.product_id = $1 AND c.predicate = 'plan.price'
    AND c.conditions = '{"region":"us","currency":"USD","billing":"annual"}'
    AND c.subject = jsonb_build_object('plan', (SELECT id FROM kb.plan WHERE product_id = $1 AND name = 'Starter'))`;

async function versionsOf(writer, productId = "relay") {
  return q(writer, `
    SELECT v.id, (v.value ->> 'amount')::int AS amount, v.status, v.first_confirmed_at, v.last_confirmed_at,
           v.effective_from, v.change_detected_at
    FROM kb.claim_version v WHERE v.claim_id = (${starterClaim}) ORDER BY v.first_confirmed_at, v.recorded_at
  `, [productId]);
}

const iso = (value) => value?.toISOString().replace(".000Z", "Z") ?? null;

// Self-made pages for cases the task 1 fixtures do not cover.
const line = (amount) => `US Starter — USD ${amount} per seat per month, billed annually.`;
const page = (product, path, readAt, text) => ({ url: `https://northstar.example.com/${product}/${path}`, readAt, text });
const lineClaim = (key, amount, text = line(amount), extra = {}) => ({
  ...usStarter("usAnnual49", amount), key, vendorWording: text, evidenceKeys: [key],
  value: { type: "money", amount, currency: "USD", unit: "seat", period: "month" }, ...extra,
});
const onePage = (product, path, readAt, amount) => buildBatch({
  productId: product, pages: [page(product, path, readAt, line(amount))],
  quotes: [{ key: "k", page: 0, quote: line(amount) }], claims: [lineClaim("k", amount)],
});
const kinds = (result) => result.applied.changes.map(({ kind }) => kind);

test("disputes open on contradicting sources and close only on new evidence", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('northstar', 'Northstar', 'northstar.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('relay', 'northstar', 'Relay'), ('pair', 'northstar', 'Pair'),
      ('split', 'northstar', 'Split'), ('cancel', 'northstar', 'Cancel'), ('weak', 'northstar', 'Weak'),
      ('both', 'northstar', 'Both'), ('stale', 'northstar', 'Stale'), ('billing', 'northstar', 'Billing'),
      ('history', 'northstar', 'History');
  `);
  for (const batch of [
    price("price49", "usAnnual49", 49), price("price49Repeat", "usAnnual49Repeat", 49),
    price("price59", "usAnnual59", 59), price("price59Repeat", "usAnnual59Repeat", 59),
    price("priceFuture", "usAnnual69", 69, { effectiveFrom: "2026-03-15" }),
  ]) {
    assert.deepEqual((await deliver(writer, batch)).rejected, []);
  }

  await t.test("a lost quote on a readable page opens a question and changes nothing", async () => {
    const before = await versionsOf(writer);
    const result = await deliver(writer, fixtureBatch({ productId: "relay", pageKeys: ["priceMissing"] }));
    assert.deepEqual(result.applied.changes, []);
    assert.equal(result.questions.length, 1);
    assert.deepEqual(await versionsOf(writer), before);
    const [history] = await q(writer, `
      SELECT h.kind, h.checked, q.status FROM kb.question_history h JOIN kb.question q ON q.id = h.question_id
      WHERE q.id = $1
    `, [result.questions[0]]);
    assert.deepEqual(history, { kind: "not_found", checked: [fixturePages.priceMissing.url], status: "open" });
    // Nothing was marked as excluded.
    assert.equal((await q(writer, "SELECT count(*)::int AS n FROM kb.claim_version WHERE value ->> 'state' = 'excluded'"))[0].n, 0);
  });

  await t.test("a simple failure writes only the attempt", async () => {
    const before = await versionsOf(writer);
    const result = await deliver(writer, fixtureBatch({ productId: "relay", pageKeys: ["priceUnavailableSecond"] }));
    assert.deepEqual(result.applied.changes, []);
    assert.deepEqual(result.questions, []);
    assert.deepEqual(await versionsOf(writer), before);
  });

  let conflictId;
  await t.test("a second current source with another price opens one dispute", async () => {
    const result = await deliver(writer, price("priceConflict", "usAnnual79", 79, { effectiveFrom: "2026-03-15" }));
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.applied.changes.map(({ kind }) => kind), ["conflict_opened"]);
    const versions = await versionsOf(writer);
    const disputed = versions.filter(({ status }) => status === "disputed").map(({ amount }) => amount).sort();
    assert.deepEqual(disputed, [69, 79]);
    const [conflict] = await q(writer, "SELECT * FROM kb.conflict WHERE resolved_at IS NULL");
    conflictId = conflict.id;
    assert.equal(iso(conflict.opened_at), "2026-03-16T09:00:00Z");
    // Every version in the dispute is unavailable; the earlier 59 keeps its dates.
    const inDispute = versions.filter(({ id }) => conflict.version_ids.includes(id));
    assert.deepEqual(inDispute.map(({ status }) => status), ["disputed", "disputed"]);
    const v59 = versions.find(({ amount }) => amount === 59);
    assert.equal(iso(v59.last_confirmed_at), "2026-03-05T09:00:00Z");
    const [question] = await q(writer, `
      SELECT q.status, h.kind FROM kb.question q JOIN kb.question_history h ON h.question_id = q.id
      WHERE h.kind = 'conflict'
    `);
    assert.deepEqual(question, { status: "open", kind: "conflict" });
  });

  await t.test("another reload of the same pages does not resolve it", async () => {
    const reload = fixtureBatch({ productId: "relay", pageKeys: ["priceConflict"], evidenceKeys: ["usAnnual79"], claims: [usStarter("usAnnual79", 79, { effectiveFrom: "2026-03-15" })] });
    reload.batch.pages[0].readAt = "2026-03-17T09:00:00Z";
    reload.batch.attempts[0].startedAt = "2026-03-17T08:59:00Z";
    reload.batch.attempts[0].finishedAt = "2026-03-17T09:01:00Z";
    const result = await deliver(writer, reload);
    assert.deepEqual(result.applied.changes, []);
    assert.equal((await q(writer, "SELECT count(*)::int AS n FROM kb.conflict WHERE resolved_at IS NULL"))[0].n, 1);
    assert.equal((await q(writer, "SELECT count(*)::int AS n FROM kb.fact_change WHERE kind = 'conflict_opened'"))[0].n, 1);
  });

  await t.test("a direct correction on the same page resolves the dispute", async () => {
    const result = await deliver(writer, fixtureBatch({
      productId: "relay", pageKeys: ["priceCorrection"], evidenceKeys: ["correctedUsAnnual69"],
      claims: [usStarter("correctedUsAnnual69", 69, { effectiveFrom: "2026-03-15" })],
    }));
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.applied.changes.map(({ kind }) => kind), ["conflict_resolved"]);
    const versions = await versionsOf(writer);
    const v69 = versions.find(({ amount }) => amount === 69);
    const v79 = versions.find(({ amount }) => amount === 79);
    assert.equal(v69.status, "active");
    assert.equal(v79.status, "refuted");
    // The refuted 79 ends on its own first day, so no snapshot shows it.
    const [{ replacement_from: v79End }] = await q(writer, "SELECT replacement_from FROM kb.claim_version WHERE id = $1", [v79.id]);
    assert.equal(v79End, "2026-03-15");
    // The snapshot expectations of task 1 for March 18.
    const march18 = expected.dated.snapshots.find(({ asOf }) => asOf === "2026-03-18");
    assert.equal(iso(v69.first_confirmed_at), march18.firstConfirmedAt);
    assert.equal(iso(v69.last_confirmed_at), march18.lastConfirmedAt);
    const [conflict] = await q(writer, "SELECT resolved_at, resolution FROM kb.conflict WHERE id = $1", [conflictId]);
    assert.equal(iso(conflict.resolved_at), "2026-03-18T10:00:00Z");
    assert.equal(conflict.resolution, "corrected_by_source");
  });

  await t.test("the order of two contradicting quotes in one batch decides nothing", async () => {
    const outcomes = [];
    for (const [product, order] of [["pair", [0, 1]], ["pair2", [1, 0]]]) {
      if (product === "pair2") await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('pair2', 'northstar', 'Pair 2')");
      const pages = [
        { url: `https://northstar.example.com/${product}/pricing`, readAt: "2026-04-01T09:00:00Z", text: "US Starter — USD 49 per seat per month, billed annually." },
        { url: `https://northstar.example.com/${product}/terms`, readAt: "2026-04-01T09:00:00Z", text: "US Starter — USD 52 per seat per month, billed annually." },
      ];
      const claims = [
        { ...usStarter("usAnnual49", 49), key: "a", vendorWording: pages[0].text, evidenceKeys: ["a"] },
        { ...usStarter("usAnnual49", 52), key: "b", vendorWording: pages[1].text, evidenceKeys: ["b"],
          value: { type: "money", amount: 52, currency: "USD", unit: "seat", period: "month" } },
      ];
      const quotes = [{ key: "a", page: 0, quote: pages[0].text }, { key: "b", page: 1, quote: pages[1].text }];
      const result = await deliver(writer, buildBatch({
        productId: product, pages, quotes: order.map((index) => quotes[index]), claims: order.map((index) => claims[index]),
      }));
      assert.deepEqual(result.rejected, []);
      outcomes.push({
        changes: result.applied.changes.map(({ kind }) => kind),
        versions: (await versionsOf(writer, product)).map(({ amount, status }) => [amount, status]).sort(),
      });
    }
    assert.deepEqual(outcomes[0], outcomes[1]);
    assert.deepEqual(outcomes[0], { changes: ["conflict_opened"], versions: [[49, "disputed"], [52, "disputed"]] });
  });

  await t.test("conditions that differed all along split the dispute into separate keys", async () => {
    const broad = (amount, path) => ({
      url: `https://northstar.example.com/split/${path}`, readAt: "2026-04-02T09:00:00Z",
      text: `Starter costs USD ${amount} per seat per month, billed annually.`,
    });
    const broadClaim = (key, amount, text) => ({
      key, section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { currency: "USD", billing: "annual" },
      value: { type: "money", amount, currency: "USD", unit: "seat", period: "month" }, vendorWording: text, kind: "rule", evidenceKeys: [key],
    });
    const pages = [broad(49, "a"), broad(45, "b")];
    const first = await deliver(writer, buildBatch({
      productId: "split", pages,
      quotes: [{ key: "a", page: 0, quote: pages[0].text }, { key: "b", page: 1, quote: pages[1].text }],
      claims: [broadClaim("a", 49, pages[0].text), broadClaim("b", 45, pages[1].text)],
    }));
    assert.deepEqual(first.applied.changes.map(({ kind }) => kind), ["conflict_opened"]);

    const regional = {
      url: "https://northstar.example.com/split/regions", readAt: "2026-04-03T09:00:00Z",
      text: "US Starter — USD 49 per seat per month, billed annually.\nUK Starter — USD 45 per seat per month, billed annually.",
    };
    const usQuote = "US Starter — USD 49 per seat per month, billed annually.";
    const ukQuote = "UK Starter — USD 45 per seat per month, billed annually.";
    const second = await deliver(writer, buildBatch({
      productId: "split", pages: [regional],
      quotes: [{ key: "us", page: 0, quote: usQuote }, { key: "uk", page: 0, quote: ukQuote }],
      claims: [
        { ...broadClaim("us", 49, usQuote), conditions: { region: "US", currency: "USD", billing: "annual" } },
        { ...broadClaim("uk", 45, ukQuote), conditions: { region: "UK", currency: "USD", billing: "annual" } },
      ],
    }));
    assert.deepEqual(second.rejected, []);
    assert.deepEqual(second.applied.changes.map(({ kind }) => kind).sort(), ["conflict_resolved", "new", "new"]);
    const [conflict] = await q(writer, `
      SELECT f.resolution FROM kb.conflict f JOIN kb.claim c ON c.id = f.claim_id WHERE c.product_id = 'split'
    `);
    assert.match(conflict.resolution, /^split_conditions:/u);
    const narrowIds = conflict.resolution.split(":")[1].split(",");
    assert.equal(narrowIds.length, 2);
  });

  await t.test("an explicit cancellation of a known claim refutes it", async () => {
    const integrations = { url: "https://northstar.example.com/cancel/integrations", readAt: "2026-04-01T09:00:00Z", text: "Starter supports the HubSpot integration." };
    const connection = (key, state, text, extra = {}) => ({
      key, section: 4, predicate: "integration.connection", subject: { system: "HubSpot", plan: "Starter" }, conditions: {},
      value: { type: "availability", state }, vendorWording: text, kind: "rule", evidenceKeys: [key], ...extra,
    });
    await deliver(writer, buildBatch({
      productId: "cancel", pages: [integrations], quotes: [{ key: "yes", page: 0, quote: integrations.text, materialType: "docs" }],
      claims: [connection("yes", "yes", integrations.text)],
    }));
    const [{ id: claimId }] = await q(writer, "SELECT id FROM kb.claim WHERE product_id = 'cancel'");
    const changelog = { url: "https://northstar.example.com/cancel/changelog", readAt: "2026-04-05T09:00:00Z", text: "The HubSpot integration is no longer available on Starter." };
    const result = await deliver(writer, buildBatch({
      productId: "cancel", pages: [changelog], quotes: [{ key: "no", page: 0, quote: changelog.text, materialType: "changelog" }],
      claims: [connection("no", "excluded", changelog.text, { claimId })],
    }));
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.applied.changes.map(({ kind }) => kind), ["refuted"]);
    const versions = await q(writer, `
      SELECT value ->> 'state' AS state, status FROM kb.claim_version WHERE claim_id = $1 ORDER BY first_confirmed_at
    `, [claimId]);
    assert.deepEqual(versions, [{ state: "yes", status: "refuted" }, { state: "excluded", status: "active" }]);
  });

  await t.test("a weaker page still showing the old price does not block replacing the rule", async () => {
    const pages = [page("weak", "pricing", "2026-04-01T09:00:00Z", line(49)), page("weak", "news", "2026-04-01T09:00:00Z", line(49))];
    const first = await deliver(writer, buildBatch({
      productId: "weak", pages,
      quotes: [{ key: "a", page: 0, quote: line(49) }, { key: "b", page: 1, quote: line(49), materialType: "news" }],
      claims: [lineClaim("a", 49), lineClaim("b", 49, line(49), { kind: "vendor_claim" })],
    }));
    assert.deepEqual(first.rejected, []);
    const result = await deliver(writer, onePage("weak", "pricing", "2026-04-10T09:00:00Z", 59));
    assert.deepEqual(kinds(result), ["changed"]);
    assert.deepEqual((await versionsOf(writer, "weak")).map(({ amount, status }) => [amount, status]), [[49, "superseded"], [59, "active"]]);
  });

  await t.test("one page showing both prices at once is a dispute, not a replacement", async () => {
    await deliver(writer, onePage("both", "pricing", "2026-04-01T09:00:00Z", 49));
    const text = `${line(49)}\n${line(59)}`;
    const result = await deliver(writer, buildBatch({
      productId: "both", pages: [page("both", "pricing", "2026-04-10T09:00:00Z", text)],
      quotes: [{ key: "b", page: 0, quote: line(59) }], claims: [lineClaim("b", 59)],
    }));
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(kinds(result), ["conflict_opened"]);
    assert.deepEqual((await versionsOf(writer, "both")).map(({ status }) => status), ["disputed", "disputed"]);
  });

  await t.test("a late older read of a page opens no question about a lost quote", async () => {
    await deliver(writer, onePage("stale", "pricing", "2026-04-05T09:00:00Z", 49));
    const soon = "Pricing will be published soon.";
    const late = await deliver(writer, buildBatch({ productId: "stale", pages: [page("stale", "pricing", "2026-04-01T09:00:00Z", soon)] }));
    assert.deepEqual(late.questions, []);
    const fresh = await deliver(writer, buildBatch({ productId: "stale", pages: [page("stale", "pricing", "2026-04-06T09:00:00Z", soon)] }));
    assert.equal(fresh.questions.length, 1);
  });

  await t.test("a split needs a claim narrower than the disputed one for every value", async () => {
    const broadClaim = (key, amount, text, conditions = { currency: "USD", billing: "annual" }) => ({ ...lineClaim(key, amount, text), conditions });
    const annual = (amount) => `Starter costs USD ${amount} per seat per month, billed annually.`;
    const pages = [page("billing", "a", "2026-04-02T09:00:00Z", annual(49)), page("billing", "b", "2026-04-02T09:00:00Z", annual(45))];
    const first = await deliver(writer, buildBatch({
      productId: "billing", pages,
      quotes: [{ key: "a", page: 0, quote: annual(49) }, { key: "b", page: 1, quote: annual(45) }],
      claims: [broadClaim("a", 49, annual(49)), broadClaim("b", 45, annual(45))],
    }));
    assert.deepEqual(kinds(first), ["conflict_opened"]);
    // 45 is proven only for monthly billing, which is not a narrower case of annual billing.
    const monthly = "Starter costs USD 45 per seat per month, billed monthly.";
    const result = await deliver(writer, buildBatch({
      productId: "billing", pages: [page("billing", "regions", "2026-04-03T09:00:00Z", `${line(49)}\n${monthly}`)],
      quotes: [{ key: "us", page: 0, quote: line(49) }, { key: "m", page: 0, quote: monthly }],
      claims: [lineClaim("us", 49), broadClaim("m", 45, monthly, { currency: "USD", billing: "monthly" })],
    }));
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(kinds(result).sort(), ["new", "new"]);
    assert.equal((await q(writer, `
      SELECT count(*)::int AS n FROM kb.conflict f JOIN kb.claim c ON c.id = f.claim_id
      WHERE c.product_id = 'billing' AND f.resolved_at IS NULL
    `))[0].n, 1);
  });

  await t.test("a price in force before the dispute keeps its history when it loses", async () => {
    await deliver(writer, onePage("history", "a", "2026-01-10T09:00:00Z", 49));
    assert.deepEqual(kinds(await deliver(writer, onePage("history", "b", "2026-04-01T09:00:00Z", 52))), ["conflict_opened"]);
    // Page a now shows 52 as well: the dispute resolves for 52, and 49 held until 52 started.
    assert.deepEqual(kinds(await deliver(writer, onePage("history", "a", "2026-04-05T09:00:00Z", 52))), ["conflict_resolved"]);
    const versions = await q(writer, `
      SELECT (v.value ->> 'amount')::int AS amount, v.status, v.replacement_from
      FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id WHERE c.product_id = 'history' ORDER BY v.first_confirmed_at
    `);
    assert.deepEqual(versions, [
      { amount: 49, status: "superseded", replacement_from: "2026-04-01" },
      { amount: 52, status: "active", replacement_from: null },
    ]);
  });
});

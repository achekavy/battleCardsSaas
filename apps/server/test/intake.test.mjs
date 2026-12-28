import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { acceptBatch, BatchConflictError } from "../src/intake/accept.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, expected, fixtureBatch } from "./helpers/intake.mjs";

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];
const tables = [
  "source", "check_attempt", "evidence", "evidence_attempt", "claim", "claim_version", "observation", "plan",
  "term", "fact_change", "question", "question_history", "conflict", "customer_event", "event_participant",
  "event_evidence", "mention", "mention_address", "batch_receipt",
];

function usStarter(evidenceKey, amount) {
  return {
    key: `obs-${evidenceKey}`, section: 2, predicate: "plan.price", subject: { plan: "Starter" },
    conditions: { region: "US", currency: "USD", billing: "annual" },
    value: { type: "money", amount, currency: "USD", unit: "seat", period: "month" },
    vendorWording: expected.evidence[evidenceKey].quote, kind: "rule", evidenceKeys: [evidenceKey],
  };
}
const chat = {
  key: "obs-chat", section: 7, predicate: "support.channel", subject: { plan: "Starter", channel: "chat" }, conditions: {},
  value: { type: "availability", state: "yes" }, vendorWording: "Relay Starter includes chat support.", kind: "rule", evidenceKeys: ["chat"],
};

async function counts(writer) {
  const result = {};
  for (const table of tables) result[table] = (await writer.query(`SELECT count(*)::int AS n FROM kb.${table}`)).rows[0].n;
  return result;
}

const accept = (writer, { batch, run }, options = {}) => acceptBatch(writer, batch, run, {
  lookup, now: () => new Date(Date.parse(batch.pages.at(-1)?.readAt ?? batch.attempts[0].finishedAt) + 120_000), ...options,
});

test("one intake path: receipts, repeats, races and partial rejections", async (t) => {
  const { pools } = await startTestPostgres(t, { maxConnections: 6 });
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('northstar', 'Northstar Software', 'northstar.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('relay', 'northstar', 'Relay');
  `);
  const first = fixtureBatch({
    productId: "relay", pageKeys: ["price49"], evidenceKeys: ["usAnnual49"], claims: [usStarter("usAnnual49", 49)],
    collector: expected.delivery.pricingCollector,
  });

  await t.test("two identical deliveries at once give one receipt and the same change IDs", async () => {
    const [left, right] = await Promise.all([accept(writer, first), accept(writer, first)]);
    assert.deepEqual(left.result, right.result);
    assert.deepEqual([left.repeated, right.repeated].sort(), [false, true]);
    assert.deepEqual(left.result.accepted, { evidence: 1, observations: 1, events: 0, gaps: 0 });
    assert.deepEqual(left.result.changes.map(({ kind }) => kind), ["new"]);
    const after = await counts(writer);
    assert.equal(after.batch_receipt, 1);
    assert.equal(after.fact_change, 1);
    assert.equal(after.observation, 1);
  });

  await t.test("a later repeat changes no row and returns the stored result", async () => {
    const before = await counts(writer);
    const stored = (await writer.query("SELECT result FROM kb.batch_receipt")).rows[0].result;
    const again = await accept(writer, first, { lookup: async () => { throw new Error("no DNS on a known receipt"); } });
    assert.equal(again.repeated, true);
    assert.deepEqual(again.result, stored);
    assert.deepEqual(await counts(writer), before);
  });

  await t.test("the same batch ID with other content is refused", async () => {
    const forged = structuredClone(first);
    forged.batch.claims[0].value.amount = 59;
    await assert.rejects(accept(writer, forged), BatchConflictError);
  });

  await t.test("another batch with the same observation adds an attempt but no observation", async () => {
    const before = await counts(writer);
    const copy = fixtureBatch({
      productId: "relay", pageKeys: ["price49"], evidenceKeys: ["usAnnual49"], claims: [usStarter("usAnnual49", 49)],
      collector: expected.delivery.pricingCollector,
    });
    const result = await accept(writer, copy);
    assert.equal(result.repeated, false);
    assert.deepEqual(result.result.accepted, { evidence: 0, observations: 0, events: 0, gaps: 0 });
    assert.deepEqual(result.result.changes, []);
    const after = await counts(writer);
    assert.equal(after.check_attempt, before.check_attempt + 1);
    assert.equal(after.observation, before.observation);
    assert.equal(after.claim_version, before.claim_version);
  });

  await t.test("two collectors fill one profile without touching each other", async () => {
    const support = await accept(writer, fixtureBatch({
      productId: "relay", pageKeys: ["support"], evidenceKeys: ["chat"], claims: [chat], collector: expected.delivery.supportCollector,
    }));
    assert.deepEqual(support.result.changes.map(({ kind, predicate }) => [kind, predicate]), [["new", "support.channel"]]);
    const price = await accept(writer, fixtureBatch({
      productId: "relay", pageKeys: ["price49Repeat"], evidenceKeys: ["usAnnual49Repeat"], claims: [usStarter("usAnnual49Repeat", 49)],
      collector: expected.delivery.pricingCollector,
    }));
    assert.deepEqual(price.result.changes, []);
    const { rows } = await writer.query(`
      SELECT c.predicate, v.last_confirmed_at FROM kb.claim c JOIN kb.claim_version v ON v.claim_id = c.id ORDER BY c.predicate
    `);
    assert.deepEqual(rows.map(({ predicate, last_confirmed_at: at }) => [predicate, at.toISOString()]), [
      ["plan.price", "2026-03-02T09:00:00.000Z"], ["support.channel", "2026-03-01T12:00:00.000Z"],
    ]);
  });

  await t.test("a refused quote takes down everything resting on it, the rest is accepted", async () => {
    const batch = fixtureBatch({
      productId: "relay", pageKeys: ["price59"], evidenceKeys: ["usAnnual59", "euAnnual55Repeat"],
      claims: [usStarter("usAnnual59", 59), {
        key: "obs-eu", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "EU", currency: "EUR", billing: "annual" },
        value: { type: "money", amount: 55, currency: "EUR", unit: "seat", period: "month" }, vendorWording: "EU Starter — EUR 55",
        kind: "rule", evidenceKeys: ["euAnnual55Repeat"],
      }],
    });
    batch.batch.evidence[1].quote = "EU Starter — EUR 45 per seat per month, billed annually.";
    const result = await accept(writer, batch);
    assert.deepEqual(result.result.rejected, [
      { key: "euAnnual55Repeat", reason: "quote_not_found" }, { key: "obs-eu", reason: "missing_evidence" },
    ]);
    assert.deepEqual(result.result.changes.map(({ kind }) => kind), ["changed"]);
    assert.equal((await writer.query("SELECT count(*)::int AS n FROM kb.claim WHERE conditions ->> 'region' = 'eu'")).rows[0].n, 0);
  });

  await t.test("a failure after versions and before the receipt leaves nothing; redelivery equals one clean intake", async () => {
    const batch = fixtureBatch({
      productId: "relay", pageKeys: ["price59Repeat"], evidenceKeys: ["usAnnual59Repeat"], claims: [usStarter("usAnnual59Repeat", 59)],
    });
    const before = await counts(writer);
    await assert.rejects(accept(writer, batch, { failAfterVersions: async () => { throw new Error("crash"); } }), /crash/);
    assert.deepEqual(await counts(writer), before);
    const delivered = await accept(writer, batch);
    assert.equal(delivered.repeated, false);
    const once = await counts(writer);
    assert.equal(once.batch_receipt, before.batch_receipt + 1);
    assert.equal(once.observation, before.observation + 1);
    const again = await accept(writer, batch);
    assert.equal(again.repeated, true);
    assert.deepEqual(again.result.changes.map(({ changeId }) => changeId), delivered.result.changes.map(({ changeId }) => changeId));
    assert.deepEqual(await counts(writer), once);
  });

  const euStarter = {
    key: "obs-eu", section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region: "EU", currency: "EUR", billing: "annual" },
    value: { type: "money", amount: 55, currency: "EUR", unit: "seat", period: "month" }, vendorWording: expected.evidence.euAnnual55Repeat.quote,
    kind: "rule", evidenceKeys: ["euAnnual55Repeat"],
  };
  const pricingPage = (task) => {
    const delivery = fixtureBatch({
      productId: "relay", pageKeys: ["price59"], evidenceKeys: ["usAnnual59", "euAnnual55Repeat"], claims: [usStarter("usAnnual59", 59), euStarter],
    });
    const { sections: _all, ...base } = delivery.run.task;
    delivery.run.task = { ...base, ...task };
    return delivery;
  };

  await t.test("a recheck takes only the claims its sources support", async () => {
    const { rows: [{ id: sourceId, url }] } = await writer.query("SELECT id, url FROM kb.source WHERE url LIKE '%/relay/pricing'");
    const delivery = fixtureBatch({ productId: "relay", pageKeys: ["price59", "support"], evidenceKeys: ["usAnnual59", "chat"], claims: [usStarter("usAnnual59", 59), chat] });
    const { sections: _all, ...base } = delivery.run.task;
    delivery.run.task = { ...base, mode: "recheck", sources: [{ sourceId, url }] };
    const { result } = await accept(writer, delivery);
    // The US price rests on the pricing page and is taken; support is another page and claim.
    assert.deepEqual(result.rejected, [{ key: "obs-chat", reason: "out_of_scope" }]);
  });

  await t.test("a question takes only claims with its subject and conditions", async () => {
    const { rows: [question] } = await writer.query(`
      SELECT id FROM kb.question WHERE product_id = 'relay' AND predicate = 'plan.price' AND conditions ->> 'region' = 'us'
    `);
    const { result } = await accept(writer, pricingPage({ mode: "question", questionIds: [question.id] }));
    assert.deepEqual(result.rejected, [{ key: "obs-eu", reason: "out_of_scope" }]);
    assert.equal((await writer.query("SELECT count(*)::int AS n FROM kb.claim WHERE conditions ->> 'region' = 'eu'")).rows[0].n, 0);
  });

  await t.test("a pricing task writes no support gap and no customer event", async () => {
    const delivery = pricingPage({ mode: "research", sections: [2] });
    delivery.batch.gaps = [{
      key: "support-gap", section: 7, predicate: "support.channel", subject: {}, conditions: {}, kind: "not_applicable",
      text: "Relay offers no support channels", checked: [delivery.batch.pages[0].url], evidenceKeys: ["usAnnual59"],
    }];
    delivery.batch.events = [{
      key: "event", customer: { name: "Acme" }, kind: "uses", participants: [{ name: "Relay", role: "used" }],
      confirmation: "logo_only", evidenceKeys: ["usAnnual59"],
    }];
    const support = async () => (await writer.query(`
      SELECT q.status, count(h.id)::int AS history FROM kb.question q LEFT JOIN kb.question_history h ON h.question_id = q.id
      WHERE q.product_id = 'relay' AND q.section = 7 GROUP BY q.id ORDER BY q.id
    `)).rows;
    const before = { support: await support(), ...(await counts(writer)) };
    const { result } = await accept(writer, delivery);
    assert.deepEqual(result.rejected, [{ key: "event", reason: "out_of_scope" }, { key: "support-gap", reason: "out_of_scope" }]);
    assert.deepEqual(await support(), before.support);
    assert.equal((await counts(writer)).customer_event, before.customer_event);
  });

  await t.test("two deliveries for one product with gaps in opposite order both commit", async () => {
    const gap = (letter, url) => ({ key: `gap-${letter}`, section: 3, kind: "unclear", text: `Unclear item ${letter} on any plan`, checked: [url] });
    for (let round = 0; round < 10; round += 1) {
      const delivery = (page, letters) => {
        const built = fixtureBatch({ productId: "relay", pageKeys: [page] });
        built.batch.gaps = letters.map((letter) => gap(letter, built.batch.pages[0].url));
        return built;
      };
      const results = await Promise.all([
        accept(writer, delivery("support", ["A", "B", "C", "D"])), accept(writer, delivery("price49", ["D", "C", "B", "A"])),
      ]);
      assert.deepEqual(results.map(({ result }) => result.accepted.gaps), [4, 4]);
    }
  });

  await t.test("a gap that names nothing it checked is still recorded", async () => {
    const delivery = fixtureBatch({ productId: "relay", pageKeys: ["support"] });
    delivery.batch.gaps = [{ key: "unclear", section: 6, kind: "unclear", text: "Unclear whether onboarding is included", checked: [] }];
    const { result } = await accept(writer, delivery);
    assert.equal(result.accepted.gaps, 1);
    const { rows: [question] } = await writer.query("SELECT checked FROM kb.question WHERE text LIKE '%onboarding is included%'");
    assert.deepEqual(question.checked, []);
  });

  await t.test("a proven closure with its successor is applied by the registry, terms stay behind", async () => {
    await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('flow', 'northstar', 'Northstar Flow')");
    const closure = fixtureBatch({
      productId: "relay", pageKeys: ["closure"], evidenceKeys: ["closure", "successor"],
      claims: [
        { key: "status", section: 1, predicate: "product.status", subject: {}, conditions: {},
          value: { type: "text", text: "Discontinued; no longer sold from April 1, 2026" }, vendorWording: expected.evidence.closure.quote,
          kind: "vendor_claim", effectiveFrom: "2026-04-01", evidenceKeys: ["closure"] },
        { key: "successor", section: 1, predicate: "product.successor", subject: {}, conditions: {},
          value: { type: "text", text: "Northstar Flow" }, vendorWording: expected.evidence.successor.quote,
          kind: "vendor_claim", evidenceKeys: ["successor"] },
      ],
    });
    const result = await accept(writer, closure);
    assert.deepEqual(result.result.rejected, []);
    assert.deepEqual(result.result.changes.filter(({ kind }) => kind === "identity_changed").map(({ productId }) => productId).sort(), ["flow", "relay"]);
    const { rows: [relay] } = await writer.query("SELECT status, closed_at, successor_id FROM kb.product WHERE id = 'relay'");
    assert.deepEqual(relay, { status: "closed", closed_at: "2026-04-01", successor_id: "flow" });
    assert.equal((await writer.query("SELECT count(*)::int AS n FROM kb.claim WHERE product_id = 'flow'")).rows[0].n, 0);
  });

  await t.test("a batch must come from its own run", async () => {
    const batch = fixtureBatch({ productId: "relay", pageKeys: ["support"], evidenceKeys: ["chat"], claims: [chat] });
    await assert.rejects(acceptBatch(writer, batch.batch, { ...batch.run, id: "someone-else" }, { lookup }), { code: "batch_run_mismatch" });
  });
});

test("product mentions retain the full URL only with their own exact reading", async (t) => {
  const { pools } = await startTestPostgres(t, { applyMigrations: false });
  const writer = pools.kb_writer;
  const directory = new URL("../db/", import.meta.url);
  const earlier = (await readdir(directory)).filter((file) => /^\d+-.*\.sql$/u.test(file) && Number(file.split("-")[0]) < 23).sort();
  for (const file of earlier) await pools.migration.query(await readFile(new URL(file, directory), "utf8"));
  await writer.query("INSERT INTO kb.mention (id, name, domain) VALUES ('legacy', 'Beacon', 'suite.example.com')");
  await pools.migration.query(await readFile(new URL("023-mention-address.sql", directory), "utf8"));
  assert.deepEqual((await pools.ws_worker.query("SELECT id, name, domain, status FROM kb.mention")).rows,
    [{ id: "legacy", name: "Beacon", domain: "suite.example.com", status: "unresolved" }]);
  assert.equal((await pools.ws_worker.query("SELECT * FROM kb.mention_address")).rowCount, 0);
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('publisher', 'Publisher', 'publisher.example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('seller', 'publisher', 'Seller');
  `);
  const url = "https://suite.example.com/products/Beacon?lang=en";
  const build = (quote, { name = "Beacon", domain = url, text = quote, outcome, day = 14 } = {}) => {
    const readAt = `2026-03-${day}T09:00:00Z`;
    const source = "https://publisher.example.org/alternatives";
    const delivery = buildBatch({
      productId: "seller",
      pages: [{ url: source, readAt, text, outcome }, { url: source + "/more", readAt, text: `Beacon (${url})` }],
      quotes: [{ key: "q", page: 0, quote }, { key: "neighbor", page: 1, quote: `Beacon (${url})` }],
    });
    delivery.batch.mentions = [{ key: "m", name, domain, context: "comparison", evidenceKeys: ["q"] }];
    return delivery;
  };
  const older = build(`Beacon (${url})`, { domain: url + "#features" });
  const newer = build(`Beacon (${url})`, { day: 15 });
  const markdown = build(`[Signal](https://suite.example.com/products/Signal?page=2)`, {
    name: "Signal", domain: "https://suite.example.com/products/Signal?page=2", outcome: "partial",
  });
  for (const delivery of [newer, older, markdown]) {
    assert.deepEqual((await accept(writer, delivery)).result.rejected, []);
  }
  assert.equal((await accept(writer, newer, { lookup: async () => assert.fail("receipt must bypass DNS") })).repeated, true);
  const addresses = () => pools.ws_worker.query(`
    SELECT m.name, m.domain, a.url, a.evidence_id, a.check_attempt_id, c.batch_id, s.url AS source_url
    FROM kb.mention_address a JOIN kb.mention m ON m.id = a.mention_id
    JOIN kb.check_attempt c ON c.id = a.check_attempt_id JOIN kb.source s ON s.id = c.source_id
    JOIN kb.evidence_attempt x USING (evidence_id, check_attempt_id)
    ORDER BY m.name, c.read_at
  `);
  const { rows } = await addresses();
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => [row.name, row.domain, row.url, row.batch_id, row.source_url]), [
    ["Beacon", "suite.example.com", url, older.batch.batchId, older.batch.pages[0].url],
    ["Beacon", "suite.example.com", url, newer.batch.batchId, newer.batch.pages[0].url],
    ["Signal", "suite.example.com", markdown.batch.mentions[0].domain, markdown.batch.batchId, markdown.batch.pages[0].url],
  ]);
  assert.equal(rows[0].evidence_id, rows[1].evidence_id);
  assert.notEqual(rows[0].check_attempt_id, rows[1].check_attempt_id);
  await assert.rejects(writer.query(`
    INSERT INTO kb.mention_address (mention_id, url, evidence_id, check_attempt_id) VALUES ('legacy', $1, $2, $3)
  `, [url, rows[0].evidence_id, rows[2].check_attempt_id]), { code: "23503" });
  await assert.rejects(
    pools.ws_worker.query("DELETE FROM kb.mention_address"), { code: "42501" },
  );
  await pools.migration.query("CREATE ROLE ws_api; GRANT USAGE ON SCHEMA kb TO ws_api");
  await assert.rejects(pools.migration.query("SET LOCAL ROLE ws_api; SELECT * FROM kb.mention_address"), { code: "42501" });
  const { rows: grants } = await pools.migration.query(`
    SELECT role, privilege FROM unnest(ARRAY['kb_writer', 'ws_worker', 'ws_api', 'ops_worker', 'impact_reader']) AS role
    CROSS JOIN unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) AS privilege
    WHERE has_table_privilege(role, 'kb.mention_address', privilege)
    ORDER BY role, privilege
  `);
  assert.deepEqual(grants, [
    { role: "kb_writer", privilege: "INSERT" }, { role: "kb_writer", privilege: "SELECT" },
    { role: "ws_worker", privilege: "SELECT" },
  ]);

  for (const delivery of [
    build("Beacon"),
    build(`Beacon — see ${url}`),
    build(`Beacon and [Signal](${url})`),
    build(`Beacon (${url})`, { text: `North Beacon (${url})` }),
    build(`[Beacon](${url})`, { text: `![Beacon](${url})` }),
    build(`Beacon (${url})`, { text: "Beacon appears here." }),
    build(`Beacon (${url})`, { outcome: "unreachable" }),
    build(`Beacon (${url})`, { domain: "suite.example.com" }),
    build(`[Beacon](${url})`, { domain: "https://suite.example.com/products/beacon?lang=en" }),
    build("Beacon (https://suite.example.com/products/Beacon?internal=preview)", {
      domain: "https://suite.example.com/products/Beacon?internal=preview",
    }),
  ]) await accept(writer, delivery);
  await accept(writer, build(`Beacon (${url})`), {
    lookup: async (host) => host === "suite.example.com" ? [] : lookup(),
  });
  assert.deepEqual((await addresses()).rows, rows);
  assert.ok((await writer.query("SELECT count(*)::int AS n FROM kb.mention WHERE status = 'unresolved'")).rows[0].n > rows.length);
});

import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
import { acceptBatch } from "../src/intake/accept.mjs";
import { prepareEvidence, recordEvidence } from "../src/intake/evidence.mjs";
import { independentCases, linkEventMentions, recordEvents } from "../src/intake/events.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";
import { buildBatch, expected, fixturePages } from "./helpers/intake.mjs";

const { customers } = expected;
const [adacta, waylay] = customers.events;

const lookup = async () => [{ address: "93.184.216.34", family: 4 }];

// Pages by fixture key, quotes by evidence key, events as the collector would send them.
async function deliverEvents(writer, { productId, vendorHost, pageKeys, evidence, events }) {
  const pages = pageKeys.map((key) => fixturePages[key]);
  const quotes = evidence.map(({ key, authorType = "vendor", materialType = "case_study" }) => ({
    key, page: pageKeys.indexOf(expected.evidence[key]?.page ?? key), quote: expected.evidence[key]?.quote ?? key,
    authorType, materialType,
  }));
  const { batch, run } = buildBatch({ productId, pages, quotes });
  batch.events = events;
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts: [vendorHost] });
  return withTransaction(writer, async (tx) => {
    const recorded = await recordEvidence(tx, prepared);
    assert.deepEqual(recorded.rejected, []);
    return recordEvents(tx, batch, recorded, { recordedAt: new Date(pages.at(-1).readAt) });
  });
}

const adactaEvent = (evidenceKeys, order = [0, 1, 2]) => ({
  key: "adacta", customer: { name: "Adacta" }, kind: "chose",
  participants: order.map((index) => adacta.participants[index]), confirmation: "vendor_case",
  reason: adacta.reason, evidenceKeys,
});
const waylayEvent = (evidenceKeys, order = [0, 1]) => ({
  key: "waylay", customer: { name: "Waylay" }, kind: "switched",
  participants: order.map((index) => waylay.participants[index]), confirmation: "vendor_case",
  reason: waylay.reason, outcome: waylay.outcome, period: waylay.period, evidenceKeys,
});

async function eventsWithSides(writer) {
  const { rows } = await writer.query(`
    SELECT e.id, e.customer, e.kind, e.period, e.reason, e.outcome, e.confirmation,
      json_agg(json_build_object('name', p.name, 'role', p.role, 'product', p.product_id, 'mention', p.mention_id IS NOT NULL)
        ORDER BY p.role, p.name) AS sides
    FROM kb.customer_event e JOIN kb.event_participant p ON p.event_id = e.id
    GROUP BY e.id ORDER BY e.customer, e.period NULLS FIRST
  `);
  return rows;
}

test("customer events keep both sides, their direction and one record per case", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-snitcher', 'Snitcher', 'snitcher.example.com'),
      ('v-leadfeeder', 'Leadfeeder', 'leadfeeder.example.com'), ('v-lf', 'Lead Forensics', 'leadforensics.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('snitcher', 'v-snitcher', 'Snitcher'),
      ('leadfeeder', 'v-leadfeeder', 'Leadfeeder');
  `);

  await t.test("the vendor's case pages give two events; an unknown side stays a mention", async () => {
    const result = await deliverEvents(writer, {
      productId: "snitcher", vendorHost: "snitcher.example.com", pageKeys: ["adacta", "waylay"],
      evidence: [{ key: "adacta" }, { key: "adactaReason" }, { key: "waylay" }, { key: "waylayReason" }, { key: "waylayOutcome" }],
      events: [adactaEvent(["adacta", ...adacta.reasonEvidence]), waylayEvent(["waylay", ...waylay.reasonEvidence, ...waylay.outcomeEvidence])],
    });
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.accepted.map(({ created, unsupported }) => [created, unsupported]), [[true, []], [true, []]]);
    const events = await eventsWithSides(writer);
    assert.equal(events.length, customers.eventCount);
    const [first, second] = events;
    assert.deepEqual({ customer: first.customer, kind: first.kind, reason: first.reason, period: first.period, outcome: first.outcome },
      { customer: adacta.customer, kind: adacta.kind, reason: adacta.reason, period: adacta.period, outcome: adacta.outcome });
    assert.deepEqual(first.sides, [
      { name: "Snitcher", role: "chosen", product: "snitcher", mention: false },
      { name: "Lead Forensics", role: "considered", product: null, mention: true },
      { name: "Leadfeeder", role: "considered", product: "leadfeeder", mention: false },
    ]);
    assert.deepEqual({ kind: second.kind, reason: second.reason, period: second.period, outcome: second.outcome, confirmation: second.confirmation },
      { kind: waylay.kind, reason: waylay.reason, period: waylay.period, outcome: waylay.outcome, confirmation: waylay.confirmation });
    assert.deepEqual(second.sides.map(({ role, product }) => [role, product]), [["from", "leadfeeder"], ["to", "snitcher"]]);
    // A new case signals section 8 once per product involved.
    assert.deepEqual(result.changes.map(({ productId, predicate, section, kind }) => [kind, section, predicate, productId]), [
      ["new", 8, "customer.chose", "leadfeeder"], ["new", 8, "customer.chose", "snitcher"],
      ["new", 8, "customer.switched", "leadfeeder"], ["new", 8, "customer.switched", "snitcher"],
    ]);
  });

  await t.test("the same cases from the other side and in another order are not counted twice", async () => {
    const result = await deliverEvents(writer, {
      productId: "leadfeeder", vendorHost: "leadfeeder.example.com", pageKeys: ["adactaMirror", "waylayMirror"],
      evidence: [{ key: "adactaMirror", authorType: "customer" }, { key: "waylayMirror", authorType: "customer" }],
      events: [adactaEvent(["adactaMirror"], [2, 0, 1]), waylayEvent(["waylayMirror"], [1, 0])],
    });
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.accepted.map(({ created }) => created), [false, false]);
    assert.deepEqual(result.changes, []);
    const events = await eventsWithSides(writer);
    assert.equal(events.length, customers.eventCount);
    // A reprint of the vendor's story is one case, not two confirmations.
    for (const [event, fixture] of [[events[0], adacta], [events[1], waylay]]) {
      assert.equal(await independentCases(writer, event.id), fixture.independentCases);
      const { rows } = await writer.query("SELECT count(*)::int AS n FROM kb.event_evidence WHERE event_id = $1", [event.id]);
      // The case page, its reason and outcome quotes, and the reprint.
      assert.equal(rows[0].n, new Set([...fixture.evidence, ...fixture.reasonEvidence, ...(fixture.outcomeEvidence ?? [])]).size);
    }
  });

  await t.test("registration and a repeated case cannot resolve an older mention by name alone", async () => {
    const before = (await writer.query("SELECT dedup_key FROM kb.customer_event WHERE customer = 'Adacta'")).rows[0].dedup_key;
    await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('leadforensics', 'v-lf', 'Lead Forensics')");
    const resolved = await withTransaction(writer, (tx) => linkEventMentions(tx, "leadforensics"));
    assert.deepEqual(resolved, []);
    const [first] = await eventsWithSides(writer);
    assert.deepEqual(first.sides.find(({ name }) => name === "Lead Forensics"), {
      name: "Lead Forensics", role: "considered", product: null, mention: true,
    });
    const after = (await writer.query("SELECT dedup_key FROM kb.customer_event WHERE customer = 'Adacta'")).rows[0].dedup_key;
    assert.equal(after, before);
    // The same case delivered again still finds that one record.
    const again = await deliverEvents(writer, {
      productId: "snitcher", vendorHost: "snitcher.example.com", pageKeys: ["adacta"], evidence: [{ key: "adacta" }],
      events: [adactaEvent(["adacta"])],
    });
    assert.deepEqual(again.accepted.map(({ created }) => created), [false]);
    assert.equal((await eventsWithSides(writer)).length, customers.eventCount);
  });

  await t.test("a different proven period is a different episode", async () => {
    const page = { url: "https://snitcher.example.com/customers/waylay-2024", readAt: "2026-03-12T09:00:00Z", text: "In March 2024, Waylay switched from Leadfeeder to Snitcher for its first team." };
    const { batch, run } = buildBatch({
      productId: "snitcher", pages: [page],
      quotes: [{ key: "w2024", page: 0, quote: "In March 2024, Waylay switched from Leadfeeder to Snitcher for its first team.", materialType: "case_study" }],
    });
    batch.events = [{ ...waylayEvent(["w2024"]), period: "2024-03", reason: undefined, outcome: undefined }];
    delete batch.events[0].reason;
    delete batch.events[0].outcome;
    const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts: ["snitcher.example.com"] });
    const result = await withTransaction(writer, async (tx) => recordEvents(tx, batch, await recordEvidence(tx, prepared)));
    assert.deepEqual(result.accepted.map(({ created }) => created), [true]);
    const waylays = (await eventsWithSides(writer)).filter(({ customer }) => customer === "Waylay");
    assert.deepEqual(waylays.map(({ period }) => period), ["2024-03", "2026-02"]);
  });

  await t.test("a logo is a weak link, never a choice or a switch; forged readings are refused", async () => {
    const before = (await eventsWithSides(writer)).length;
    const result = await deliverEvents(writer, {
      productId: "snitcher", vendorHost: "snitcher.example.com", pageKeys: ["logo", "adacta", "waylay"],
      evidence: [{ key: "logo", materialType: "other" }, { key: "adacta" }, { key: "waylayOutcome" }],
      events: [
        { key: "windward-uses", customer: { name: "Windward" }, kind: "uses", participants: [{ name: "Snitcher", role: "used" }], confirmation: "logo_only", evidenceKeys: ["logo"] },
        { key: "windward-switch", customer: { name: "Windward" }, kind: "switched", participants: [{ name: "Leadfeeder", role: "from" }, { name: "Snitcher", role: "to" }], confirmation: "logo_only", evidenceKeys: ["logo"] },
        { key: "adacta-migrated", customer: { name: "Adacta" }, kind: "switched", participants: [{ name: "Leadfeeder", role: "from" }, { name: "Snitcher", role: "to" }], confirmation: "vendor_case", evidenceKeys: ["adacta"] },
        { key: "promise", customer: { name: "Waylay" }, kind: "switched", participants: [{ name: "Leadfeeder", role: "from" }, { name: "Snitcher", role: "to" }], confirmation: "vendor_case", evidenceKeys: ["waylayOutcome"] },
        { key: "no-to", customer: { name: "Waylay" }, kind: "switched", participants: [{ name: "Leadfeeder", role: "from" }], confirmation: "vendor_case", evidenceKeys: ["waylayOutcome"] },
        { key: "reversed", customer: { name: "Waylay" }, kind: "switched", participants: [{ name: "Snitcher", role: "from" }, { name: "Leadfeeder", role: "to" }], confirmation: "vendor_case", evidenceKeys: ["adacta"] },
      ],
    });
    assert.deepEqual(Object.fromEntries(result.rejected.map(({ key, reason }) => [key, reason])), {
      "windward-switch": "logo_cannot_prove",
      "adacta-migrated": "kind_not_supported",
      promise: "participant_not_supported",
      "no-to": "missing_role",
      reversed: "customer_not_supported",
    });
    assert.deepEqual(result.accepted.map(({ key }) => key), ["windward-uses"]);
    // The weak logo link gives no "new case" signal.
    assert.deepEqual(result.changes, []);
    const windward = (await eventsWithSides(writer)).find(({ customer }) => customer === "Windward");
    assert.equal(windward.confirmation, "logo_only");
    assert.equal((await eventsWithSides(writer)).length, before + 1);
  });

  await t.test("the direction must be written, not inferred from a choice", async () => {
    const result = await deliverEvents(writer, {
      productId: "snitcher", vendorHost: "snitcher.example.com", pageKeys: ["waylay"], evidence: [{ key: "waylay" }],
      events: [{ ...waylayEvent(["waylay"]), key: "turned", participants: [{ name: "Snitcher", role: "from" }, { name: "Leadfeeder", role: "to" }] }],
    });
    assert.deepEqual(result.rejected, [{ key: "turned", reason: "direction_not_supported" }]);
  });
});

// One page, one quote: a synthetic case as the collector would send it.
let page = 0;
async function sendCase(writer, { productId = "snitcher", vendorHost = "snitcher.example.com", host = vendorHost, authorType = "vendor", text, events }) {
  page += 1;
  const read = { url: `https://${host}/cases/${page}`, readAt: "2026-03-14T09:00:00Z", text };
  const { batch, run } = buildBatch({ productId, pages: [read], quotes: [{ key: "q", page: 0, quote: text, authorType, materialType: "case_study" }] });
  batch.events = events.map((event) => ({ evidenceKeys: ["q"], confirmation: "vendor_case", ...event }));
  const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts: [vendorHost] });
  return withTransaction(writer, async (tx) => recordEvents(tx, batch, await recordEvidence(tx, prepared)));
}
const switched = (customer, extra = {}) => ({
  key: customer.name, customer, kind: "switched", participants: [{ name: "Leadfeeder", role: "from" }, { name: "Snitcher", role: "to" }], ...extra,
});
const casesOf = async (writer, customer) => (await writer.query(
  "SELECT id, confirmation, period, reason, outcome FROM kb.customer_event WHERE customer = $1 ORDER BY period NULLS FIRST", [customer],
)).rows;

test("one case from both sides, proven details, the logo rule and registry links", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v-snitcher', 'Snitcher', 'snitcher.example.com'),
      ('v-leadfeeder', 'Leadfeeder', 'leadfeeder.example.com'), ('v-other', 'Other', 'other.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('snitcher', 'v-snitcher', 'Snitcher'), ('leadfeeder', 'v-leadfeeder', 'Leadfeeder');
  `);
  const media = { host: "news.example.org", authorType: "media" };

  await t.test("a customer domain known on one side only is still one customer", async () => {
    await sendCase(writer, { text: "Omega switched from Leadfeeder to Snitcher.", events: [switched({ name: "Omega" })] });
    const again = await sendCase(writer, { ...media, text: "Omega switched from Leadfeeder to Snitcher.", events: [switched({ name: "Omega", domain: "omega.example.org" })] });
    assert.deepEqual(again.accepted.map(({ created }) => created), [false]);
    assert.equal((await casesOf(writer, "Omega")).length, 1);
  });

  await t.test("the other side naming fewer candidates is the same choice, not a second win", async () => {
    await sendCase(writer, {
      text: "Beta evaluated Leadfeeder and Lead Forensics and selected Snitcher.",
      events: [{ key: "b", customer: { name: "Beta" }, kind: "chose", participants: [{ name: "Snitcher", role: "chosen" }, { name: "Leadfeeder", role: "considered" }, { name: "Lead Forensics", role: "considered" }] }],
    });
    const again = await sendCase(writer, {
      ...media, text: "Beta selected Snitcher over Leadfeeder.",
      events: [{ key: "b", customer: { name: "Beta" }, kind: "chose", participants: [{ name: "Snitcher", role: "chosen" }, { name: "Leadfeeder", role: "considered" }] }],
    });
    assert.deepEqual(again.accepted.map(({ created }) => created), [false]);
    assert.deepEqual(again.changes, []);
    const [beta] = await casesOf(writer, "Beta");
    const { rows } = await writer.query("SELECT count(*)::int AS n FROM kb.event_participant WHERE event_id = $1", [beta.id]);
    assert.equal(rows[0].n, 3);
  });

  await t.test("a logo link becomes a confirmed case only when a case arrives, and then signals once", async () => {
    const logo = await sendCase(writer, { text: "Logos: Gamma.", events: [{ key: "g", customer: { name: "Gamma" }, kind: "uses", participants: [{ name: "Snitcher", role: "used" }], confirmation: "logo_only" }] });
    assert.deepEqual(logo.changes, []);
    const confirmed = await sendCase(writer, { text: "Gamma uses Snitcher to see visiting accounts.", events: [{ key: "g", customer: { name: "Gamma" }, kind: "uses", participants: [{ name: "Snitcher", role: "used" }] }] });
    assert.deepEqual(confirmed.changes.map(({ kind, section, predicate, productId }) => [kind, section, predicate, productId]), [["new", 8, "customer.uses", "snitcher"]]);
    assert.deepEqual((await casesOf(writer, "Gamma")).map(({ confirmation }) => confirmation), ["vendor_case"]);
    const repeat = await sendCase(writer, { ...media, text: "Gamma uses Snitcher to see visiting accounts.", events: [{ key: "g", customer: { name: "Gamma" }, kind: "uses", participants: [{ name: "Snitcher", role: "used" }], confirmation: "independent" }] });
    assert.deepEqual(repeat.changes, []);
  });

  await t.test("reason, outcome and period are kept only when the event's quotes contain them", async () => {
    const result = await sendCase(writer, {
      text: "Delta switched from Leadfeeder to Snitcher.",
      events: [switched({ name: "Delta" }, { reason: "Cheaper", outcome: "Tripled pipeline", period: "2019-05" })],
    });
    assert.deepEqual(result.accepted.map(({ unsupported }) => unsupported), [["period", "reason", "outcome"]]);
    assert.deepEqual((await casesOf(writer, "Delta")).map(({ period, reason, outcome }) => [period, reason, outcome]), [[null, null, null]]);
  });

  await t.test("an unproven period does not make another episode", async () => {
    await sendCase(writer, { text: "Eps switched from Leadfeeder to Snitcher in May 2025.", events: [switched({ name: "Eps" }, { period: "2025-05" })] });
    const again = await sendCase(writer, { ...media, text: "Eps switched from Leadfeeder to Snitcher.", events: [switched({ name: "Eps" }, { period: "2024-01" })] });
    assert.deepEqual(again.accepted.map(({ created }) => created), [false]);
    assert.deepEqual((await casesOf(writer, "Eps")).map(({ period }) => period), ["2025-05"]);
  });

  await t.test("a case without a period between two episodes is kept as evidence, not counted", async () => {
    await sendCase(writer, { text: "Zeta switched from Leadfeeder to Snitcher in May 2025.", events: [switched({ name: "Zeta" }, { period: "2025-05" })] });
    await sendCase(writer, { text: "Zeta switched from Leadfeeder to Snitcher in June 2023.", events: [switched({ name: "Zeta" }, { period: "2023-06" })] });
    const unclear = await sendCase(writer, { ...media, text: "Zeta switched from Leadfeeder to Snitcher.", events: [switched({ name: "Zeta" })] });
    assert.deepEqual(unclear.rejected, [{ key: "Zeta", reason: "ambiguous_case" }]);
    assert.deepEqual(unclear.changes, []);
    assert.equal((await casesOf(writer, "Zeta")).length, 2);
  });

  await t.test("namesakes stay a mention on a third-party page and when a former name is shared", async () => {
    await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('snitcher-other', 'v-other', 'Snitcher')");
    await sendCase(writer, { ...media, text: "Eta switched from Leadfeeder to Snitcher.", events: [switched({ name: "Eta" })] });
    const { rows: eta } = await writer.query(`
      SELECT p.role, p.product_id, p.mention_id IS NOT NULL AS mention FROM kb.event_participant p
      JOIN kb.customer_event e ON e.id = p.event_id WHERE e.customer = 'Eta' ORDER BY p.role
    `);
    assert.deepEqual(eta, [{ role: "from", product_id: "leadfeeder", mention: false }, { role: "to", product_id: null, mention: true }]);
    await writer.query("UPDATE kb.product SET status = 'merged', merged_into_id = 'snitcher' WHERE id = 'snitcher-other'");

    await sendCase(writer, {
      text: "Theta evaluated Vizi and selected Snitcher.",
      events: [{ key: "t", customer: { name: "Theta" }, kind: "chose", participants: [{ name: "Snitcher", role: "chosen" }, { name: "Vizi", role: "considered" }] }],
    });
    const { rows: [evidence] } = await writer.query("SELECT id FROM kb.evidence ORDER BY id LIMIT 1");
    await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('renamed', 'v-other', 'Renamed'), ('vizi', 'v-other', 'Vizi')");
    await writer.query(`
      INSERT INTO kb.product_name (product_id, name, valid_from, valid_to, evidence_id, is_current)
      VALUES ('renamed', 'Vizi', '2020-01-01', '2025-01-01', $1, false)
    `, [evidence.id]);
    assert.deepEqual(await withTransaction(writer, (tx) => linkEventMentions(tx, "vizi")), []);
    const { rows: vizi } = await writer.query("SELECT product_id, mention_id IS NOT NULL AS mention FROM kb.event_participant WHERE name = 'Vizi'");
    assert.deepEqual(vizi, [{ product_id: null, mention: true }]);
  });

  await t.test("two batches with the same customers in opposite order do not deadlock", async () => {
    const text = "Kappa and Lambda switched from Leadfeeder to Snitcher.";
    const deliverSlowly = async (order, host) => {
      page += 1;
      const read = { url: `https://${host}/cases/${page}`, readAt: "2026-03-15T09:00:00Z", text };
      const { batch, run } = buildBatch({ productId: "snitcher", pages: [read], quotes: [{ key: "q", page: 0, quote: text, authorType: "media", materialType: "case_study" }] });
      batch.events = order.map((name) => ({ ...switched({ name }), evidenceKeys: ["q"], confirmation: "independent" }));
      const prepared = await prepareEvidence(batch, run, { lookup, vendorHosts: ["snitcher.example.com"] });
      return withTransaction(writer, async (tx) => {
        const recorded = await recordEvidence(tx, prepared);
        // Each lock is held a while, so the two transactions interleave.
        const slow = { query: async (...args) => {
          const result = await tx.query(...args);
          if (/advisory/u.test(args[0])) await new Promise((resolve) => { setTimeout(resolve, 100); });
          return result;
        } };
        return recordEvents(slow, batch, recorded);
      });
    };
    const results = await Promise.all([deliverSlowly(["Kappa", "Lambda"], "a.example.org"), deliverSlowly(["Lambda", "Kappa"], "b.example.org")]);
    assert.deepEqual(results.flatMap(({ rejected }) => rejected), []);
    assert.equal((await casesOf(writer, "Kappa")).length + (await casesOf(writer, "Lambda")).length, 2);
  });
});

test("exact addresses belong to the unresolved side and to that case's reading", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('v', 'Seller', 'seller.example.org');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('seller', 'v', 'Seller');
  `);
  const a = "https://suite.example.com/products/Beacon?lang=en";
  const b = "https://suite.example.com/products/Signal";
  const url = "https://publisher.example.org/cases/switch";
  const make = (customer, text, { day = 14, domains = [a, b], outcome, quote = text } = {}) => {
    const readAt = `2026-03-${day}T09:00:00Z`;
    const delivery = buildBatch({
      productId: "seller", pages: [{ url, readAt, text, outcome }, { url: url + "/neighbor", readAt, text: `[Beacon](${a})` }],
      quotes: [
        { key: "case", page: 0, quote, authorType: "other", materialType: "case_study" },
        { key: "other", page: 1, quote: `[Beacon](${a})`, authorType: "other" },
      ],
    });
    delivery.batch.events = [{
      key: "switch", customer: { name: customer }, kind: "switched", confirmation: "vendor_case",
      participants: [{ name: "Beacon", role: "from", ...(domains[0] && { domain: domains[0] }) },
        { name: "Signal", role: "to", ...(domains[1] && { domain: domains[1] }) }],
      evidenceKeys: ["case"],
    }];
    return delivery;
  };
  const deliver = ({ batch, run }, dns = lookup) => acceptBatch(writer, batch, run, { lookup: dns });
  const text = `Harbor switched from [Beacon](${a}) to Signal (${b}).`;
  const original = make("Harbor", "Harbor switched from Beacon to Signal.", { domains: ["suite.example.com"] });
  const newer = make("Harbor", text, { day: 16 });
  const older = make("Harbor", text, { day: 15 });
  assert.equal((await deliver(original)).result.accepted.events, 1);
  for (const delivery of [newer, older]) {
    const { result } = await deliver(delivery);
    assert.deepEqual(result.rejected, []);
    assert.equal(result.accepted.events, 0);
  }
  assert.equal((await deliver(newer)).repeated, true);
  const addresses = () => writer.query(`
    SELECT e.customer, p.role, p.name, p.mention_id, a.url, a.evidence_id, a.check_attempt_id, c.batch_id
    FROM kb.mention_address a JOIN kb.event_participant p USING (mention_id)
    JOIN kb.customer_event e ON e.id = p.event_id JOIN kb.check_attempt c ON c.id = a.check_attempt_id
    JOIN kb.event_evidence ee ON ee.event_id = e.id AND ee.evidence_id = a.evidence_id AND ee.check_attempt_id = c.id
    ORDER BY e.customer, p.role, c.read_at
  `);
  const { rows } = await addresses();
  assert.deepEqual(rows.map((row) => [row.customer, row.role, row.name, row.url, row.batch_id]), [
    ["Harbor", "from", "Beacon", a, older.batch.batchId], ["Harbor", "from", "Beacon", a, newer.batch.batchId],
    ["Harbor", "to", "Signal", b, older.batch.batchId], ["Harbor", "to", "Signal", b, newer.batch.batchId],
  ]);
  assert.equal(rows[0].mention_id, rows[1].mention_id);
  assert.equal(rows[0].evidence_id, rows[1].evidence_id);
  assert.notEqual(rows[0].check_attempt_id, rows[1].check_attempt_id);

  const negatives = [
    make("Birch", "Birch switched from Beacon to Signal."),
    make("Cedar", `Cedar switched from Beacon to [Signal](${a}).`, { domains: [a] }),
    make("Elm", `Elm switched from Beacon to Signal. Website: ${a}`, { domains: [a] }),
    make("Fir", "Fir switched from Beacon to Signal.", { quote: `Fir switched from Beacon (${a}) to Signal.`, domains: [a] }),
    make("Pine", `Pine switched from Beacon (${a}) to Signal.`, { outcome: "unreachable", domains: [a] }),
  ];
  const nearby = make("Alder", "Alder switched from Beacon to Signal.", { domains: [a] });
  nearby.batch.events[0].evidenceKeys.push("other");
  negatives.push(nearby);
  const neighboringCase = make("Cypress",
    `Cypress switched from Beacon to Signal.\n\nGrove switched from [Beacon](${a}) to Signal.`, { domains: [a] });
  neighboringCase.batch.evidence[0].quote = "Cypress switched from Beacon to Signal.";
  neighboringCase.batch.evidence.push({
    ...neighboringCase.batch.evidence[0], key: "grove", quote: `Grove switched from [Beacon](${a}) to Signal.`,
  });
  neighboringCase.batch.events[0].evidenceKeys.push("grove");
  negatives.push(neighboringCase);
  const wrongRole = make("Willow", `Willow considered [Beacon](${a}) and selected Signal.`, { domains: [a] });
  wrongRole.batch.events[0].kind = "chose";
  wrongRole.batch.events[0].participants[0].role = "chosen";
  wrongRole.batch.events[0].participants[1].role = "considered";
  negatives.push(wrongRole);
  for (const delivery of negatives) await deliver(delivery);
  await deliver(make("Oak", `Oak switched from Beacon (${a}) to Signal.`, { domains: [a] }),
    async (host) => host === "suite.example.com" ? [] : lookup());
  assert.deepEqual((await addresses()).rows, rows);

  const register = async (name, target) => {
    const quote = `${name} by Suite Corp`;
    const { batch, run } = buildBatch({
      pages: [{ url: target, readAt: "2026-03-18T09:00:00Z", text: quote }],
      quotes: [{ key: "q", page: 0, quote, materialType: "about" }],
    });
    delete batch.productId;
    run.task = { taskId: batch.taskId, mode: "identify", target: { url: target } };
    batch.identity = {
      vendor: { name: "Suite Corp", domain: new URL(target).hostname },
      verdict: "one_product", evidenceKeys: ["q"],
      products: [{ name, urls: [target], formerNames: [], buyer: "", job: "", isMain: true }],
    };
    const { registry } = await deliver({ batch, run });
    assert.equal(registry.state, "registered");
    return registry.products[0].productId;
  };
  const from = async (customer) => (await writer.query(`
    SELECT p.product_id, p.mention_id FROM kb.event_participant p JOIN kb.customer_event e ON e.id = p.event_id
    WHERE e.customer = $1 AND p.role = 'from'
  `, [customer])).rows[0];

  const other = "https://suite.example.com/alternate/Beacon";
  for (const [customer, targets] of [["Maple", [a, other]], ["Spruce", [other, a]]]) {
    for (const target of targets) {
      await deliver(make(customer, `${customer} switched from Beacon (${target}) to Signal.`, { domains: [target] }));
    }
    const side = await from(customer);
    assert.deepEqual((await writer.query("SELECT DISTINCT url FROM kb.mention_address WHERE mention_id = $1 ORDER BY url", [side.mention_id])).rows,
      [{ url: other }, { url: a }]);
  }

  await register("Beacon", "https://namesake.example.org/products/Beacon");
  await register("Beacon", "https://suite.example.com/");
  assert.equal((await from("Harbor")).product_id, null);
  const established = await register("Beacon", a);
  assert.deepEqual(await from("Harbor"), { product_id: established, mention_id: null });
  for (const customer of ["Maple", "Spruce", "Birch", "Oak"]) assert.equal((await from(customer)).product_id, null);
  await deliver(make("Larch", `Larch switched from Beacon (${a}) to Signal.`, { domains: [a] }));
  assert.deepEqual(await from("Larch"), { product_id: established, mention_id: null });
  await deliver(make("Aspen", `Aspen switched from Beacon (${other}) to Signal.`, { domains: [other] }));
  assert.equal((await from("Aspen")).product_id, null);
});

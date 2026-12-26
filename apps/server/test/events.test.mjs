import assert from "node:assert/strict";
import test from "node:test";
import { withTransaction } from "../src/db/pool.mjs";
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
      events: [adactaEvent(["adacta", "adactaReason"]), waylayEvent(["waylay", "waylayOutcome"])],
    });
    assert.deepEqual(result.rejected, []);
    assert.deepEqual(result.accepted.map(({ created }) => created), [true, true]);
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
    assert.deepEqual({ kind: second.kind, period: second.period, outcome: second.outcome, confirmation: second.confirmation },
      { kind: waylay.kind, period: waylay.period, outcome: waylay.outcome, confirmation: waylay.confirmation });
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
      assert.equal(rows[0].n, 3);
    }
  });

  await t.test("a mention becomes the product once the product is registered", async () => {
    const before = (await writer.query("SELECT dedup_key FROM kb.customer_event WHERE customer = 'Adacta'")).rows[0].dedup_key;
    await writer.query("INSERT INTO kb.product (id, vendor_id, name) VALUES ('leadforensics', 'v-lf', 'Lead Forensics')");
    const resolved = await withTransaction(writer, (tx) => linkEventMentions(tx, "leadforensics"));
    assert.equal(resolved.length, 1);
    const [first] = await eventsWithSides(writer);
    assert.deepEqual(first.sides.find(({ name }) => name === "Lead Forensics"), {
      name: "Lead Forensics", role: "considered", product: "leadforensics", mention: false,
    });
    const after = (await writer.query("SELECT dedup_key FROM kb.customer_event WHERE customer = 'Adacta'")).rows[0].dedup_key;
    assert.notEqual(after, before);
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

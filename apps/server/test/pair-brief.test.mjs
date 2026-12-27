import assert from "node:assert/strict";
import test from "node:test";
import { BRIEF_SECTIONS, briefInput, briefRows, buildBrief, planBriefUpdate, renderBrief } from "../src/pair/brief.mjs";
import { validateModelResponse } from "../src/pair/model-schemas.mjs";
import { fixtureSnapshot, loadPairFixtures } from "./helpers/pair.mjs";

const { profiles, expected } = loadPairFixtures();
const sellerId = profiles.products.alpha.productId;
const part = (text, supportKeys = [], extra = {}) => ({ text, supportKeys, calculationKey: "", assumption: "", ...extra });

function seller(changes = {}) {
  const snapshot = fixtureSnapshot(profiles, "alpha", { claims: expected.snapshots.alpha.facts, events: expected.snapshots.alpha.events });
  snapshot.sections[6].gaps.push({ questionId: "q-chat-time", text: "Chat listed on every plan; response time not published", kind: "not_found", checked: [] });
  if (changes.scalePrice) {
    const fact = snapshot.sections[1].facts.find(({ versionId }) => versionId === "v:a.scale12.price");
    fact.versionId = "v:a.scale12.price.2";
    fact.value = { ...fact.value, amount: changes.scalePrice };
  }
  return snapshot;
}

// A stand-in model: one sentence per offered row, resting on all of its supports,
// and one gap per offered condition. Validated like the real adapter does.
function fakeModel({ calls, override } = {}) {
  return async ({ stage, input, allowed }) => {
    calls?.push(structuredClone(input));
    const rows = input.rows.map((row) => ({
      section: row.section, key: row.key, side: "seller",
      parts: [part(`${row.key} is confirmed`, row.supports.map(({ key }) => key))],
    }));
    if (input.events.length > 0) {
      rows.push({ section: 8, key: "s8.row:events", side: "seller", parts: input.events.map((event, index) => part(`${index ? "; " : ""}${event.customer} ${event.kind}`, [event.key])) });
    }
    const gaps = input.conditions.map((condition) => ({ section: condition.section, code: "missing_data", explanation: condition.text, conditionKeys: [condition.key] }));
    const value = override ? override({ rows, gaps }) : { rows, gaps };
    validateModelResponse(stage, value, allowed);
    return value;
  };
}

const build = (options) => buildBrief({ sellerProductId: sellerId, draftId: "draft-brief", workspaceId: "W_A", ...options });

test("the brief is built from the seller snapshot alone", async () => {
  const calls = [];
  const snapshot = seller();
  // A fact filed under section 9 is never offered: sources are code, not model text.
  snapshot.sections[8].facts.push({ ...snapshot.sections[0].facts[0], claimId: "c:s9", versionId: "v:a.sources" });
  const result = await build({ snapshot, call: fakeModel({ calls }) });
  assert.equal(calls.length, 1);
  const [input] = calls;
  assert.equal(input.stage, "brief");
  assert.deepEqual(input.product, { name: "Snitcher", vendor: "Snitcher B.V." });
  // No competitor, market, lead task or workspace data in the request.
  const text = JSON.stringify(input);
  for (const forbidden of ["Lead Forensics", "Leadfeeder", "prod-leadfeeder", "W_A", "leadTask", "market", "competitor"]) assert.ok(!text.includes(forbidden), forbidden);
  assert.deepEqual(input.events.find(({ customer }) => customer === "Waylay").participants, [{ name: "another product", role: "from" }, { name: "Snitcher", role: "to" }]);
  assert.ok(input.rows.every(({ section }) => section >= 1 && section <= 8), "the model is never asked for section 9");
  assert.equal(input.rows.flatMap(({ supports }) => supports).length, snapshot.sections.slice(0, 8).flatMap(({ facts }) => facts).length);
  assert.ok(!input.sections.includes(9));
  assert.ok(input.rows.every(({ supports }) => supports.every(({ key }) => /^k\d+$/.test(key))));

  const { draft } = result;
  assert.equal(draft.brief.sections.length, 8);
  assert.ok(!("competitorKey" in draft) && !("cards" in draft) && !("document" in draft));
  assert.deepEqual(draft.basis, { sellerAsOf: profiles.asOf });
  assert.ok(draft.theses.every(({ materialKey }) => materialKey === "brief"));
  assert.ok(draft.theses.every(({ claimVersionIds, eventIds }) => claimVersionIds.every((id) => id.startsWith("v:a.")) && (eventIds ?? []).every((id) => id.startsWith("ev:a."))));
  assert.ok(draft.theses.every(({ claimVersionIds }) => !claimVersionIds.includes("v:a.sources")));
  assert.equal(draft.state, "partial", "the open chat question keeps the brief partial");
  assert.deepEqual(result.openConditions.map(({ questionId }) => questionId), ["q-chat-time"]);
});

test("nine sections at output, exclusions and gaps kept apart", async () => {
  const { rows, gaps } = await build({ snapshot: seller(), call: fakeModel() });
  const markdown = renderBrief(rows, gaps, "- [S1] https://snitcher.example.com/pricing (public, checked 2026-12-21)");
  const headings = markdown.split("\n").filter((line) => line.startsWith("## "));
  assert.deepEqual(headings, Object.entries(BRIEF_SECTIONS).map(([n, title]) => `## ${n}. ${title}`));
  // The proven absence of a free plan is a pricing fact and stays in section 2.
  const section2 = markdown.split("## 3.")[0].split("## 2.")[1];
  assert.match(section2, /s2\.row:plan\.free is confirmed/);
  const section7 = markdown.split("## 8.")[0].split("## 7.")[1];
  assert.match(section7, /Gap: Chat listed on every plan; response time not published/);
  assert.match(markdown.split("## 9.")[1], /\[S1\]/);

  // A proven feature exclusion goes into the separate block of section 3.
  const snapshot = seller();
  snapshot.sections[2].facts.push({ ...snapshot.sections[2].facts[0], claimId: "c:x", versionId: "v:a.no-ads", subject: { capability: "ad-placement" }, value: { type: "availability", state: "excluded" } });
  const withExclusion = await build({ snapshot, call: fakeModel() });
  const section3 = withExclusion.draft.brief.sections.find(({ n }) => n === 3).markdown;
  assert.match(section3, /Confirmed exclusions and limits:\n- s3\.row:ad-placement is confirmed/);
});

test("adding a competitor cannot change the request; one changed condition rewrites one row", async () => {
  const first = await build({ snapshot: seller(), call: fakeModel() });
  const again = [];
  await build({ snapshot: seller(), call: fakeModel({ calls: again }) });
  const once = [];
  await build({ snapshot: seller(), call: fakeModel({ calls: once }) });
  assert.deepEqual(again, once, "the same snapshot gives the same request");

  // Nothing changed: no call at all.
  const none = [];
  assert.deepEqual(await build({ snapshot: seller(), current: first, call: fakeModel({ calls: none }) }), { unchanged: true });
  assert.equal(none.length, 0);

  // The Scale price changes: only its row is sent and rewritten.
  const calls = [];
  const update = await build({ snapshot: seller({ scalePrice: 259 }), current: first, call: fakeModel({ calls }) });
  assert.deepEqual(update.changed, ["s2.row:plan.price"]);
  assert.deepEqual(calls[0].rows.map(({ key }) => key), ["s2.row:plan.price"]);
  assert.deepEqual(calls[0].events, []);
  assert.deepEqual(update.draft.brief.sections.map(({ n }) => n), [2]);
  assert.deepEqual(calls[0].conditions, [], "open questions of untouched sections are not resent");
  assert.ok(update.draft.theses.every(({ locator }) => locator === "s2.row:plan.price"));
  // The other rows keep their text and links byte for byte.
  for (const row of first.rows.filter(({ locator }) => locator !== "s2.row:plan.price")) {
    assert.deepEqual(update.rows.find(({ locator }) => locator === row.locator), row);
  }
  assert.ok(update.rows.find(({ locator }) => locator === "s2.row:plan.price").versionIds.includes("v:a.scale12.price.2"));
});

test("supports of another product and wrong rows are rejected", async () => {
  // The snapshot of another product is not the seller.
  await assert.rejects(build({ snapshot: fixtureSnapshot(profiles, "bravo"), call: fakeModel() }), { code: "foreign_product" });

  // A response citing a key the server never issued fails before any link.
  const borrowed = fakeModel({ override: (value) => {
    value.rows[0].parts[0].supportKeys = ["k999"];
    return value;
  } });
  await assert.rejects(build({ snapshot: seller(), call: borrowed }), { name: "ModelResponseError" });

  // A competitor-side row is not allowed in a brief.
  const sided = fakeModel({ override: (value) => {
    value.rows[0].side = "competitor";
    return value;
  } });
  await assert.rejects(build({ snapshot: seller(), call: sided }), { name: "ModelResponseError" });

  // A row written under another section is rejected.
  const moved = fakeModel({ override: (value) => {
    value.rows[0].section = 5;
    return value;
  } });
  await assert.rejects(build({ snapshot: seller(), call: moved }), { code: "wrong_section" });
});

test("rows, offered keys and the not-ready state", async () => {
  const rows = briefRows(seller());
  assert.ok(rows.some(({ locator }) => locator === "s4.row:hubspot:company:send-to"));
  assert.ok(rows.some(({ locator }) => locator === "s8.row:events"));
  assert.deepEqual(planBriefUpdate(undefined, rows).changed.length, rows.length);
  const { allowed } = briefInput(seller());
  assert.ok(allowed.rowKeys.includes("s8.row:events"));
  assert.deepEqual(allowed.conditionKeys, ["q7.1"]);

  // No usable support at all: not ready with a reason.
  const empty = fakeModel({ override: () => ({ rows: [], gaps: [{ section: 1, code: "missing_data", explanation: "Nothing confirmed yet.", conditionKeys: [] }] }) });
  const { draft } = await build({ snapshot: seller(), call: empty });
  assert.equal(draft.state, "not_ready");
  assert.equal(typeof draft.notReadyReason, "string");
});

const scalePriceSupport = (input) => input.rows.find(({ key }) => key === "s2.row:plan.price").supports.find(({ value }) => value.amount === 249);

test("an update never keeps text whose bases changed or left the snapshot", async () => {
  const first = await build({ snapshot: seller(), call: fakeModel() });
  // The model leaves out the changed row: the old $249 text goes, it is not kept.
  const omitted = await build({ snapshot: seller({ scalePrice: 259 }), current: first, call: fakeModel({ override: (value) => ({ ...value, rows: value.rows.filter(({ key }) => key !== "s2.row:plan.price") }) }) });
  assert.equal(omitted.rows.find(({ locator }) => locator === "s2.row:plan.price"), undefined);
  assert.ok(omitted.rows.every(({ links }) => links.every(({ claimVersionIds }) => !claimVersionIds.includes("v:a.scale12.price"))));
  assert.deepEqual(omitted.draft.brief.sections.map(({ n }) => n), [2]);

  // A row that also cites a fact of another row is written again when that fact changes.
  const withCitation = await build({ snapshot: seller(), call: async (request) => {
    const value = await fakeModel()(request);
    value.rows.find(({ key }) => key === "s2.row:plan.free").parts.push(part("; Scale is $249", [scalePriceSupport(request.input).key]));
    return value;
  } });
  const calls = [];
  await build({ snapshot: seller({ scalePrice: 259 }), current: withCitation, call: fakeModel({ calls }) });
  assert.deepEqual(calls[0].rows.map(({ key }) => key), ["s2.row:plan.free", "s2.row:plan.price"]);

  // A stored row resting on a version outside this snapshot (another product) is not kept.
  const foreign = structuredClone(first);
  foreign.rows.find(({ locator }) => locator === "s4.row:hubspot:company:send-to").links[0].claimVersionIds.push("v:b.crm");
  const rebuilt = [];
  const fixed = await build({ snapshot: seller(), current: foreign, call: fakeModel({ calls: rebuilt }) });
  assert.deepEqual(rebuilt[0].rows.map(({ key }) => key), ["s4.row:hubspot:company:send-to"]);
  assert.ok(fixed.rows.every(({ links }) => links.every(({ claimVersionIds }) => !claimVersionIds.includes("v:b.crm"))));
});

test("no paid call without rows to write", async () => {
  // A row the model left out is not offered again while its bases stay the same.
  const first = await build({ snapshot: seller(), call: fakeModel({ override: (value) => ({ ...value, rows: value.rows.filter(({ key }) => key !== "s5.row:iso-27001") }) }) });
  const none = [];
  assert.deepEqual(await build({ snapshot: seller(), current: first, call: fakeModel({ calls: none }) }), { unchanged: true });
  assert.equal(none.length, 0);

  // A removed fact only drops its row: no call, the section is re-rendered.
  const snapshot = seller();
  snapshot.sections[4].facts = snapshot.sections[4].facts.filter(({ versionId }) => versionId !== "v:a.hosting");
  const removedRow = first.rows.find(({ versionIds }) => versionIds.includes("v:a.hosting")).locator;
  const calls = [];
  const update = await build({ snapshot, current: first, call: fakeModel({ calls }) });
  assert.equal(calls.length, 0);
  assert.deepEqual(update.removed, [removedRow]);
  assert.ok(!update.rows.some(({ locator }) => locator === removedRow));
  assert.deepEqual(update.draft.brief.sections.map(({ n }) => n), [5]);
  assert.deepEqual(update.draft.theses, []);
});

test("open conditions survive a partial update and gaps stay in their sections", async () => {
  const first = await build({ snapshot: seller(), call: fakeModel() });
  const update = await build({ snapshot: seller({ scalePrice: 259 }), current: first, call: fakeModel() });
  assert.deepEqual(update.openConditions.map(({ questionId }) => questionId), ["q-chat-time"]);
  assert.match(update.gaps.find(({ section }) => section === 7).explanation, /response time not published/);

  // A gap for a section the model was not shown would wipe its gaps: rejected.
  const unseen = fakeModel({ override: (value) => ({ ...value, gaps: [{ section: 7, code: "missing_data", explanation: "Nothing about chat.", conditionKeys: [] }] }) });
  await assert.rejects(build({ snapshot: seller({ scalePrice: 259 }), current: first, call: unseen }), { code: "wrong_section" });
  // A question of section 7 cannot back a gap of section 2.
  const misplaced = fakeModel({ override: (value) => ({ ...value, gaps: [{ section: 2, code: "missing_data", explanation: "Chat time.", conditionKeys: ["q7.1"] }] }) });
  await assert.rejects(build({ snapshot: seller(), call: misplaced }), { code: "wrong_section" });

  // A question closed in the profile is no longer reported as open.
  const closed = seller({ scalePrice: 259 });
  closed.sections[6].gaps = [];
  const after = await build({ snapshot: closed, current: first, call: fakeModel() });
  assert.deepEqual(after.openConditions, []);
});

import assert from "node:assert/strict";
import test from "node:test";
import { seedCatalogTerms } from "../src/db/terms.mjs";
import { withWorkspace } from "../src/db/workspace.mjs";
import { cardSources, labelSources, loadSourceHistory, sourceEntries, sourcesSection } from "../src/release/sources.mjs";
import { buildBatch, deliver } from "./helpers/intake.mjs";
import { startTestPostgres } from "./helpers/postgres.mjs";

const PRICING = "https://snitcher.example.com/pricing";
const CRM = "https://snitcher.example.com/docs/hubspot";
const CASE = "https://snitcher.example.com/customers/waylay";
const RIVAL = "https://leadfeeder.example.com/pricing";
const row = (basis, evidenceId, url, at, recordedAt = at, materialType = "pricing") => ({ basis, evidenceId, url, at, recordedAt, materialType });

// Confirmation history: two versions on one pricing page confirmed on different
// days, a CRM page, a customer story, the competitor's page and a later reread.
const history = [
  row("v-scale", "e-scale", PRICING, "2026-12-21T09:00:00Z"),
  row("v-scale", "e-scale", PRICING, "2026-12-23T09:00:00Z"),
  row("v-starter", "e-starter", PRICING, "2026-12-21T09:05:00Z"),
  row("v-crm", "e-crm", CRM, "2026-12-22T10:00:00Z", "2026-12-22T10:02:00Z", "docs"),
  row("ev-waylay", "e-waylay", CASE, "2026-12-18T12:00:00Z", "2026-12-18T12:01:00Z", "case_study"),
  row("v-activate", "e-activate", RIVAL, "2026-12-22T08:05:00Z"),
  // Recorded on the 25th: invisible to a release made on the 24th.
  row("v-scale", "e-scale", PRICING, "2026-12-24T23:00:00Z", "2026-12-25T01:00:00Z"),
];
const link = (materialKey, locator, versions, events) => ({ materialKey, locator, claimVersionIds: versions, ...(events ? { eventIds: events } : {}) });
const choose = (materialKey, locator, evidenceIds) => ({ materialKey, locator, evidenceIds });

test("one URL shows the earliest of the last confirmations of the versions it supports", () => {
  const links = [link("c.price.volume", "points[0]@0-10", ["v-scale"]), link("c.price.volume", "points[0]@12-30", ["v-starter"])];
  const chosen = [choose("c.price.volume", "points[0]@0-10", ["e-scale"]), choose("c.price.volume", "points[0]@12-30", ["e-starter"])];
  // Scale was last confirmed on the 23rd, Starter on the 21st: the page shows the 21st.
  assert.deepEqual(cardSources({ links, chosen, history, day: "2026-12-24" }), [{ url: PRICING, checkedAt: "2026-12-21", kind: "public" }]);
  // With Scale alone, the 23rd.
  assert.deepEqual(cardSources({ links: [links[0]], chosen: [chosen[0]], history, day: "2026-12-24" }), [{ url: PRICING, checkedAt: "2026-12-23", kind: "public" }]);
});

test("a second URL with its own basis, a customer story and the other side", () => {
  const links = [link("c.integrations.hubspot", "say", ["v-crm"]), link("c.integrations.hubspot", "points[0]", ["v-activate"]), link("c.integrations.hubspot", "points[1]", [], ["ev-waylay"])];
  const chosen = [choose("c.integrations.hubspot", "say", ["e-crm"]), choose("c.integrations.hubspot", "points[0]", ["e-activate"]), choose("c.integrations.hubspot", "points[1]", ["e-waylay"])];
  const entries = sourceEntries({ links, chosen, history, day: "2026-12-24" });
  assert.deepEqual(entries.map(({ url, checkedAt }) => [url, checkedAt]), [[RIVAL, "2026-12-22"], [CASE, "2026-12-18"], [CRM, "2026-12-22"]]);

  const sides = new Map([["v-crm", "seller"], ["ev-waylay", "seller"], ["v-activate", "competitor"]]);
  const { markdown, labels } = labelSources({
    markdown: "Scale sends automatically[[e:e-crm]]; Activate creates companies[[e:e-activate]]; Waylay switched[[e:e-waylay]]; again[[e:e-crm]]",
    history, sides, names: { seller: "Snitcher", competitor: "Leadfeeder" },
  });
  assert.equal(markdown, "Scale sends automatically[S1]; Activate creates companies[L1]; Waylay switched[S2]; again[S1]");
  assert.equal(sourcesSection(labels, entries), [
    `- [S1] ${CRM} — docs, public, checked 2026-12-22`,
    `- [L1] ${RIVAL} — pricing, public, checked 2026-12-22`,
    `- [S2] ${CASE} — case_study, public, checked 2026-12-18`,
  ].join("\n"));
});

test("a failed attempt, another page or a newer record never refreshes a date", () => {
  const links = [link("c.price.volume", "say", ["v-scale"])];
  const chosen = [choose("c.price.volume", "say", ["e-scale"])];
  // A failed reread leaves no confirmation row, so the date stays.
  const failed = [...history];
  assert.equal(cardSources({ links, chosen, history: failed, day: "2026-12-24" })[0].checkedAt, "2026-12-23");
  // A confirmation on another URL of the same version does not refresh this page.
  const moved = [...history, row("v-scale", "e-scale-new", "https://snitcher.example.com/plans", "2026-12-24T08:00:00Z")];
  assert.equal(cardSources({ links, chosen, history: moved, day: "2026-12-24" })[0].checkedAt, "2026-12-23");
  // Choosing the confirmed evidence of the new address shows the new address.
  assert.deepEqual(cardSources({ links, chosen: [choose("c.price.volume", "say", ["e-scale-new"])], history: moved, day: "2026-12-24" }),
    [{ url: "https://snitcher.example.com/plans", checkedAt: "2026-12-24", kind: "public" }]);
});

test("an old release replays its own dates; preliminary and final sources match on the same data", () => {
  const links = [link("c.price.volume", "say", ["v-scale"])];
  const chosen = [choose("c.price.volume", "say", ["e-scale"])];
  assert.equal(cardSources({ links, chosen, history, day: "2026-12-22" })[0].checkedAt, "2026-12-21");
  assert.equal(cardSources({ links, chosen, history, day: "2026-12-24" })[0].checkedAt, "2026-12-23", "the reread recorded on the 25th is not yet known");
  assert.equal(cardSources({ links, chosen, history, day: "2026-12-25" })[0].checkedAt, "2026-12-24");
  const preliminary = cardSources({ links, chosen, history, day: "2026-12-24" });
  const final = cardSources({ links, chosen, history: [...history], day: "2026-12-24" });
  assert.deepEqual(final, preliminary);
  assert.equal(cardSources({ links, chosen, history, asOf: "2026-12-23T08:59:59Z" })[0].checkedAt, "2026-12-21");
  assert.equal(cardSources({ links, chosen, history, asOf: "2026-12-23T09:00:00Z" })[0].checkedAt, "2026-12-23");
  const laterQuote = row("v-scale", "e-later", PRICING, "2026-12-23T09:00:00Z");
  assert.throws(() => cardSources({ links, chosen: [choose("c.price.volume", "say", ["e-later"])],
    history: [...history, laterQuote], asOf: "2026-12-23T08:59:59Z" }), { code: "unconfirmed_on_day" });
});

test("a stronger proof on another URL preserves the originally checked source", () => {
  const links = [link("c.price.volume", "say", ["v-scale"])];
  const chosen = [choose("c.price.volume", "say", ["e-scale"])];
  const rows = [
    { ...row("v-scale", "e-scale", PRICING, "2026-12-21T09:00:00Z"), strength: 2 },
    { ...row("v-scale", "e-new", CRM, "2026-12-24T09:00:00Z"), strength: 3 },
    { ...row("v-scale", "e-weak", PRICING, "2026-12-25T09:00:00Z"), strength: 1 },
  ];
  const expected = [{ url: PRICING, checkedAt: "2026-12-21", kind: "public" }];
  assert.deepEqual(cardSources({ links, chosen, history: rows, day: "2026-12-23" }), expected);
  assert.deepEqual(cardSources({ links, chosen, history: rows, day: "2026-12-26" }), expected);
});

test("a source used by both sides has one label and one section 9 entry", () => {
  const { markdown, labels } = labelSources({
    markdown: "Price[[e:e-scale]], other price[[e:e-starter]]",
    history, sides: new Map([["v-scale", "seller"], ["v-starter", "competitor"]]),
    names: { seller: "Snitcher", competitor: "Leadfeeder" },
  });
  assert.equal(markdown, "Price[S1], other price[S1]");
  assert.equal(labels.length, 1);
});

test("empty, unconfirmed or foreign evidence gives no source", () => {
  const links = [link("c.price.volume", "say", ["v-scale"])];
  assert.throws(() => cardSources({ links, chosen: [choose("c.price.volume", "say", [])], history, day: "2026-12-24" }), { code: "no_sources" });
  assert.throws(() => cardSources({ links, chosen: [choose("c.price.volume", "say", ["e-missing"])], history, day: "2026-12-24" }), { code: "unknown_evidence" });
  assert.throws(() => cardSources({ links, chosen: [choose("c.price.volume", "say", ["e-crm"])], history, day: "2026-12-24" }), { code: "evidence_not_for_link" });
  assert.throws(() => cardSources({ links, chosen: [choose("c.price.volume", "say", ["e-scale"])], history, day: "2026-12-20" }), { code: "unconfirmed_on_day" });
});

test("the history loader reads real observations of the profile intake", async (t) => {
  const { pools } = await startTestPostgres(t);
  const writer = pools.kb_writer;
  await seedCatalogTerms(writer);
  await writer.query(`
    INSERT INTO kb.vendor (id, name, main_domain) VALUES ('northstar', 'Northstar Software', 'northstar.example.com');
    INSERT INTO kb.product (id, vendor_id, name) VALUES ('relay', 'northstar', 'Relay');
  `);
  const page = (readAt) => ({ url: "https://northstar.example.com/relay/pricing", readAt, text: "US Starter — USD 49 per seat per month, billed annually.\nEU Starter — EUR 55 per seat per month, billed annually." });
  const price = (key, region, currency, amount, wording) => ({
    key, section: 2, predicate: "plan.price", subject: { plan: "Starter" }, conditions: { region, currency, billing: "annual" },
    value: { type: "money", amount, currency, unit: "seat", period: "month" }, vendorWording: wording, kind: "rule", evidenceKeys: [key],
  });
  const us = price("us", "US", "USD", 49, "US Starter — USD 49");
  const eu = price("eu", "EU", "EUR", 55, "EU Starter — EUR 55");
  const quote = (key, text) => ({ key, page: 0, quote: text });
  // First read confirms both; a later read confirms only the US price.
  const first = await deliver(writer, buildBatch({ productId: "relay", pages: [page("2026-12-21T09:00:00Z")], quotes: [quote("us", "US Starter — USD 49 per seat per month, billed annually."), quote("eu", "EU Starter — EUR 55 per seat per month, billed annually.")], claims: [us, eu] }), { recordedAt: new Date("2026-12-21T09:05:00Z") });
  assert.deepEqual(first.rejected, []);
  await deliver(writer, buildBatch({ productId: "relay", pages: [page("2026-12-23T09:00:00Z")], quotes: [quote("us", "US Starter — USD 49 per seat per month, billed annually.")], claims: [us] }), { recordedAt: new Date("2026-12-23T09:05:00Z") });
  await deliver(writer, buildBatch({ productId: "relay", pages: [page("2026-12-24T09:00:00Z")], quotes: [quote("us", "US Starter — USD 49 per seat per month, billed annually.")], claims: [{ ...us, kind: "vendor_claim" }] }), { recordedAt: new Date("2026-12-24T09:05:00Z") });

  const { rows: versions } = await writer.query(`SELECT v.id, c.conditions ->> 'currency' AS currency FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id ORDER BY 2`);
  const ids = Object.fromEntries(versions.map(({ id, currency }) => [currency, id]));
  // Workspace code reads the history under its own role.
  await pools.migration.query("INSERT INTO ws.workspace (id, workspace_id, kind, name) VALUES ('W_A', 'W_A', 'company', 'A')");
  const loaded = await withWorkspace(pools.ws_worker, "W_A", (client) => loadSourceHistory(client, { versionIds: [ids.USD, ids.EUR] }));
  assert.equal(loaded.filter(({ basis, strength }) => basis === ids.USD && strength === 3).length, 2);
  assert.equal(loaded.filter(({ basis, strength }) => basis === ids.USD && strength === 2).length, 1);
  assert.equal(loaded.filter(({ basis }) => basis === ids.EUR).length, 1);

  const evidenceOf = (versionId) => loaded.find(({ basis }) => basis === versionId).evidenceId;
  const links = [link("c.price.volume", "points[0]@0-5", [ids.USD]), link("c.price.volume", "points[0]@7-12", [ids.EUR])];
  const chosen = [choose("c.price.volume", "points[0]@0-5", [evidenceOf(ids.USD)]), choose("c.price.volume", "points[0]@7-12", [evidenceOf(ids.EUR)])];
  assert.deepEqual(cardSources({ links, chosen, history: loaded, day: "2026-12-24" }), [{ url: "https://northstar.example.com/relay/pricing", checkedAt: "2026-12-21", kind: "public" }]);
  assert.deepEqual(cardSources({ links: [links[0]], chosen: [chosen[0]], history: loaded, day: "2026-12-24" })[0].checkedAt, "2026-12-23");
});

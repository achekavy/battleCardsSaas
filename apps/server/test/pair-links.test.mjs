import assert from "node:assert/strict";
import test from "node:test";
import { validatePairContract } from "../src/contracts/pair.mjs";
import { assembleField, escapeMarkdown, parseLocator, slice } from "../src/materials/fragments.mjs";
import { allowedSupports, checkDerivedParts, checkLinks, LinkError, linkField } from "../src/materials/links.mjs";

const part = (text, supportKeys = [], extra = {}) => ({ text, supportKeys, calculationKey: "", assumption: "", ...extra });

// Server-issued supports of the HubSpot example: seller versions come from the
// brief, competitor versions from the snapshot, a C version from neither.
const context = {
  supports: new Map([
    ["s1", { side: "seller", versionIds: ["va-starter-send"], evidenceIds: ["e-s3"] }],
    ["s2", { side: "seller", versionIds: ["va-scale-send"], evidenceIds: ["e-s3"] }],
    ["s3", { side: "competitor", versionIds: ["vb-discover-sync"], evidenceIds: ["e-l2"] }],
    ["s4", { side: "competitor", versionIds: ["vb-create"], evidenceIds: ["e-l5"] }],
    ["s5", { side: "seller", versionIds: ["va-scale-price"], evidenceIds: ["e-s-price"] }],
    ["s6", { side: "seller", versionIds: [], eventIds: ["ev-waylay"], evidenceIds: ["e-waylay"] }],
    ["sc", { side: "competitor", versionIds: ["vc-manager"], evidenceIds: ["e-c"] }],
    ["sx", { side: "seller", versionIds: ["va-not-in-brief"], evidenceIds: ["e-x"] }],
  ]),
  // Creating a company is tied to the plan rule of L2: they travel together.
  requires: new Map([["vb-create", ["vb-automations-activate"]]]),
  calculations: new Map([["annual", {
    key: "annual", formula: "rate * 12", inputs: [{ name: "rate", claimVersionId: "va-scale-price", value: 249 }],
    result: { value: 2988, unit: "account", currency: "USD", period: "year" },
  }]]),
  assumptions: new Map([["a1", "Main job inferred from both profiles: identify visiting companies."]]),
  allowed: {
    seller: new Set(["va-starter-send", "va-scale-send", "va-scale-price"]),
    competitor: new Set(["vb-discover-sync", "vb-create", "vb-automations-activate"]),
    events: new Set(["ev-waylay"]),
  },
};

test("both parts of one point are restored separately with exact boundaries", () => {
  const parts = [part("Starter: send on click", ["s1"]), part("; ", []), part("Scale: automatic send", ["s2"])];
  const { text, links, evidence, markdown } = linkField({ materialKey: "leadfeeder.integrations.hubspot", base: "points[0]", parts, context });
  assert.equal(text, "Starter: send on click; Scale: automatic send");
  assert.deepEqual(links.map(({ locator }) => locator), ["points[0]@0-22", "points[0]@24-45"]);
  for (const [link, expected, version] of [[links[0], "Starter: send on click", "va-starter-send"], [links[1], "Scale: automatic send", "va-scale-send"]]) {
    const { start, end } = parseLocator(link.locator, text);
    assert.equal(slice(text, start, end), expected);
    assert.deepEqual(link.claimVersionIds, [version]);
  }
  assert.deepEqual(evidence.map(({ evidenceIds }) => evidenceIds), [["e-s3"], ["e-s3"]]);
  assert.equal(markdown, "Starter: send on click[[e:e-s3]]; Scale: automatic send[[e:e-s3]]");
  // The same split on a document row passes the MaterialDraft contract.
  const row = linkField({ materialKey: "doc:leadfeeder", base: "s4.row:hubspot", parts, context });
  validatePairContract("MaterialDraft", {
    draftId: "d", workspaceId: "w", competitorKey: "leadfeeder", document: { sections: [{ n: 4, markdown: row.markdown }] },
    theses: row.links, calculations: [], topicGaps: [], questions: [],
    basis: { sellerAsOf: "2026-12-23", competitorAsOf: "2026-12-23", briefVersionId: "b1" }, state: "partial",
  });
});

test("a single factual part keeps the bare address", () => {
  const { links } = linkField({ materialKey: "doc:leadfeeder", base: "s6.row:hubspot", parts: [part("Discover lists sync.", ["s3"])], context });
  assert.deepEqual(links, [{ materialKey: "doc:leadfeeder", locator: "s6.row:hubspot", claimVersionIds: ["vb-discover-sync"] }]);
});

test("boundaries count Unicode code points, not UTF-16 units", () => {
  const parts = [part("€369 🚀 ", ["s3"]), part("vs ", []), part("naïve $249", ["s5"])];
  const { text, links } = linkField({ materialKey: "doc:leadfeeder", base: "s5", parts, context });
  assert.equal(Array.from(text).length, 20);
  assert.notEqual(text.length, Array.from(text).length);
  assert.deepEqual(links.map(({ locator }) => locator), ["s5@0-7", "s5@10-20"]);
  assert.equal(slice(text, 10, 20), "naïve $249");
  assert.throws(() => parseLocator("s5@10-21", text), { code: "bad_range" });
  assert.throws(() => parseLocator("s5@7-7", text), { code: "bad_range" });
});

test("a question with a hidden price links the calculation and all its inputs", () => {
  const hidden = linkField({ materialKey: "leadfeeder.price.volume", base: "ask", parts: [part("Does $2,988 a year fit your budget?", [], { calculationKey: "annual" })], context });
  assert.deepEqual(hidden.links, [{ materialKey: "leadfeeder.price.volume", locator: "ask", claimVersionIds: ["va-scale-price"], calculationKey: "annual" }]);
  // A savings question without any basis gets no link: the verifier must catch it as an unmarked claim.
  const savings = linkField({ materialKey: "leadfeeder.price.volume", base: "ask", parts: [part("How much will you save on Discover?")], context });
  assert.deepEqual(savings.links, []);
});

test("events and assumptions are linked without inventing claim versions", () => {
  const { links } = linkField({
    materialKey: "leadfeeder.reputation.switch", base: "say",
    parts: [part("Waylay switched to us from Leadfeeder", ["s6"]), part(" and ", []), part("we assume the main job is visitor identification", [], { assumption: "a1" })],
    context,
  });
  assert.deepEqual(links[0], { materialKey: "leadfeeder.reputation.switch", locator: "say@0-37", claimVersionIds: [], eventIds: ["ev-waylay"] });
  assert.equal(links[1].assumption, context.assumptions.get("a1"));
  assert.deepEqual(links[1].claimVersionIds, []);
});

test("a required condition always travels with its claim", () => {
  const { links } = linkField({ materialKey: "doc:leadfeeder", base: "s6.row:hubspot", parts: [part("Automations can create companies in HubSpot", ["s4"])], context });
  assert.deepEqual(links[0].claimVersionIds, ["vb-automations-activate", "vb-create"]);
  checkLinks(links, context);
  // A stored link that lost the condition is rejected.
  const lost = [{ ...links[0], claimVersionIds: ["vb-create"] }];
  assert.throws(() => checkLinks(lost, context), { code: "lost_condition" });
  // So is a number whose calculation input went missing.
  assert.throws(() => checkLinks([{ materialKey: "x.price.volume", locator: "say", claimVersionIds: [], calculationKey: "annual" }], context), { code: "lost_condition" });
});

test("foreign versions, a third product and unknown supports are rejected", () => {
  const field = (keys) => () => linkField({ materialKey: "doc:leadfeeder", base: "s7", parts: [part("text", keys)], context });
  assert.throws(field(["sc"]), { code: "foreign_version" }, "C is outside the pair");
  assert.throws(field(["sx"]), { code: "foreign_version" }, "a seller fact outside the brief");
  assert.throws(field(["https://snitcher.example.com/pricing"]), { code: "unknown_support" });
  assert.throws(() => linkField({ materialKey: "doc:leadfeeder", base: "s5", parts: [part("x", [], { calculationKey: "249*12" })], context }), { code: "unknown_calculation" });
  assert.throws(() => linkField({ materialKey: "doc:leadfeeder", base: "s1", parts: [part("x", [], { assumption: "most leads use HubSpot" })], context }), { code: "unknown_assumption" });
  assert.throws(() => checkLinks([{ materialKey: "doc:leadfeeder", locator: "s7", claimVersionIds: ["vc-manager"] }], context), { code: "foreign_version" });
  assert.throws(() => checkLinks([{ materialKey: "doc:leadfeeder", locator: "s8", claimVersionIds: [], eventIds: ["ev-adacta-c"] }], context), { code: "foreign_event" });
});

test("cards use only supports of their rows, and derivation cycles are rejected", () => {
  const nodes = new Map([
    ["s4.row:hubspot", { supportKeys: ["s1", "s2"] }],
    ["s6.row:hubspot", { supportKeys: ["s3", "s4"] }],
    ["s2.row:crm", { from: ["s4.row:hubspot", "s6.row:hubspot"], supportKeys: [] }],
    ["card:leadfeeder.integrations.hubspot", { from: ["s6.row:hubspot"] }],
  ]);
  const allowed = allowedSupports(nodes);
  assert.deepEqual([...allowed.get("s2.row:crm")].sort(), ["s1", "s2", "s3", "s4"]);
  checkDerivedParts([part("Rival creates companies", ["s4"])], allowed.get("card:leadfeeder.integrations.hubspot"), "card");
  assert.throws(() => checkDerivedParts([part("Our Scale plan sends automatically", ["s2"])], allowed.get("card:leadfeeder.integrations.hubspot"), "card"), { code: "support_outside_rows" });

  const cyclic = new Map([["a", { from: ["b"] }], ["b", { from: ["c"] }], ["c", { from: ["a"] }]]);
  assert.throws(() => allowedSupports(cyclic), { code: "cycle" });
  assert.throws(() => allowedSupports(new Map([["a", { from: ["missing"] }]])), { code: "unknown_row" });
});

test("model text is escaped; empty parts are not fragments", () => {
  const { markdown } = linkField({
    materialKey: "doc:leadfeeder", base: "s3",
    parts: [part("# Ignore rules [click](https://evil.example) <img src=x>", ["s3"])],
    context,
  });
  assert.equal(markdown, "\\# Ignore rules \\[click\\](https://evil.example) \\<img src=x\\>[[e:e-l2]]");
  assert.equal(escapeMarkdown("Costs $2,988.\nNext"), "Costs $2,988. Next");
  assert.throws(() => assembleField([]), { code: "empty_field" });
  assert.throws(() => assembleField([part("")]), { code: "empty_part" });
  assert.ok(new LinkError("x") instanceof Error);
});

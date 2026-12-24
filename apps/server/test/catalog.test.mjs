import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import checklist from "../src/catalog/checklist.json" with { type: "json" };
import terms from "../src/catalog/terms.json" with { type: "json" };
import { getPredicate, listQuestions, lookupTerm, normalizeTermName, seedTerms } from "../src/catalog/catalog.mjs";
import { identityKey, normalizeClaim, normalizeScope, normalizeVolume } from "../src/catalog/normalize.mjs";

const design = readFileSync(new URL("../../../docs/design/product-profile.md", import.meta.url), "utf8");

function designBlock(heading) {
  const section = design.split(`\n## ${heading}\n`)[1];
  const json = section?.match(/```json\n([\s\S]*?)\n```/u)?.[1];
  assert.ok(json, heading);
  return JSON.parse(json);
}

function claim(overrides = {}) {
  return {
    section: 4,
    predicate: "integration.action",
    subject: {
      system: "HubSpot CRM",
      method: "Built-in",
      object: "Contacts",
      action: "Push to",
      mode: "On click",
    },
    conditions: {},
    value: { type: "availability", state: "yes" },
    vendorWording: "Use our Push button to send a contact to HubSpot CRM",
    ...overrides,
  };
}

test("checklist and initial terms match the approved JSON blocks exactly", () => {
  assert.deepEqual(checklist, designBlock("Вопросы и предикаты"));
  assert.deepEqual(terms, designBlock("Начальный словарь"));

  assert.equal(listQuestions().length, 77);
  const questions = listQuestions({ includeDetails: true });
  assert.equal(questions.length, 85);
  assert.equal(new Set(questions.map(({ predicate }) => predicate)).size, 85);
  assert.deepEqual([...new Set(questions.filter(({ detail }) => detail).map(({ section }) => section))],
    [1, 2, 3, 4, 5, 6, 7, 8]);

  const valueTypes = new Set(["text", "availability", "quantity", "date", "money", "closed_price", "event", "source"]);
  const subjectFields = new Set(["plan", "module", "capability", "system", "object", "action", "mode", "method",
    "meter", "document", "channel"]);
  for (const question of questions) {
    assert.match(question.predicate, /^[a-z_]+\.[a-z_]+$/u);
    assert.match(question.question, /\?$/u);
    assert.ok(question.requiredSubject.every((field) => subjectFields.has(field) && question.allowedSubject.includes(field)));
    assert.ok(question.valueTypes.length > 0 && question.valueTypes.every((type) => valueTypes.has(type)));
  }
});

test("dictionary keys, labels and aliases resolve unambiguously within each kind", () => {
  assert.equal(seedTerms.length, 69);
  assert.equal(new Set(seedTerms.map(({ kind }) => kind)).size, 12);
  const normalizedNames = new Map();
  for (const { kind, key, label, aliases } of seedTerms) {
    assert.match(key, /^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
    assert.ok(label.trim());
    for (const name of [key, label, ...aliases]) {
      const dedup = `${kind}:${normalizeTermName(name)}`;
      assert.equal(normalizedNames.get(dedup) ?? key, key);
      normalizedNames.set(dedup, key);
      assert.equal(lookupTerm(kind, name), key);
    }
  }
  assert.equal(lookupTerm("system", "  ＨubSpot\u00a0 CRM  "), "hubspot");
  assert.equal(lookupTerm("object", "HubSpot CRM"), undefined);
  assert.equal(lookupTerm("meter", "Business Days"), "business-day");
  assert.equal(lookupTerm("meter", "Days"), "day");
});

test("integration identity separates manual contact sends from automatic company creation", () => {
  const observation = claim();
  const manual = normalizeClaim("product-a", observation);
  assert.deepEqual(manual.subject, {
    system: "hubspot", method: "native", object: "contact", action: "send-to", mode: "manual",
  });
  assert.deepEqual(new Set(manual.subjectTerms), new Set(["hubspot", "native", "contact", "send-to", "manual"]));
  assert.equal(manual.vendorWording, observation.vendorWording);
  assert.equal(observation.subject.system, "HubSpot CRM");

  const automatic = normalizeClaim("product-a", claim({
    subject: {
      system: "HubSpot", method: "Native", object: "Companies", action: "Add a new record in", mode: "Automatically",
    },
  }));
  assert.deepEqual(automatic.subject, {
    system: "hubspot", method: "native", object: "company", action: "create-in", mode: "automatic",
  });
  assert.notEqual(automatic.identityKey, manual.identityKey);
  for (const [field, value] of [["action", "Sync"], ["mode", "Automatic"], ["object", "Companies"]]) {
    const changed = normalizeClaim("product-a", claim({ subject: { ...observation.subject, [field]: value } }));
    assert.notEqual(changed.identityKey, manual.identityKey, field);
  }
  const restyled = normalizeClaim("product-a", claim({
    subject: { action: "SEND TO", object: "Contact", mode: "Manual", method: "native", system: "hubspot" },
    value: { type: "availability", state: "excluded" },
    vendorWording: "That same button is gone",
  }));
  assert.equal(restyled.identityKey, manual.identityKey);
  assert.notEqual(normalizeClaim("product-b", observation).identityKey, manual.identityKey);
  assert.equal(identityKey("product-a", "integration.action", { ...manual.subject, plan: undefined }, {}),
    manual.identityKey);
});

test("monthly rate, billing period, plan, currency and regional scope stay independent", () => {
  const observation = claim({
    section: 2,
    predicate: "plan.price",
    subject: { plan: "Start", meter: "Seats" },
    conditions: { region: "United States", billing: "annual", volume: "[001.00,100.000]" },
    value: { type: "money", amount: 49, currency: "usd", unit: "Seat", period: "month" },
  });
  const resolvePlan = (productId, label) => productId === "product-a" && label === "Start" ? "plan:starter" : undefined;
  const normalize = (conditions) => normalizeClaim("product-a", { ...observation, conditions }, { resolvePlan });
  const annual = normalize(observation.conditions);
  assert.equal(annual.ok, true);
  assert.deepEqual(annual.subject, { plan: "plan:starter", meter: "seat" });
  assert.deepEqual(annual.conditions, { region: "us", billing: "annual", volume: "[1,100]", currency: "USD" });
  assert.deepEqual(annual.value, { type: "money", amount: 49, currency: "USD", unit: "seat", period: "month" });
  assert.equal(normalize({ ...observation.conditions, region: "US", currency: "USD", volume: "[1,100]" }).identityKey,
    annual.identityKey);
  assert.notEqual(normalize({ ...observation.conditions, billing: "monthly" }).identityKey, annual.identityKey);
  assert.notEqual(normalize({ ...observation.conditions, region: "EU" }).identityKey, annual.identityKey);
  assert.notEqual(normalize({ ...observation.conditions, volume: "(1,100]" }).identityKey, annual.identityKey);
  assert.notEqual(normalize({ ...observation.conditions, volume: undefined }).identityKey, annual.identityKey);
  assert.deepEqual(normalize({ ...observation.conditions, currency: "EUR" }), {
    ok: false, reason: "currency_mismatch", field: "conditions.currency", value: "EUR",
  });
});

test("exact volume ranges retain explicit endpoint semantics without floating-point rounding", () => {
  for (const [raw, expected] of [
    ["00100.000", "100"],
    ["[01, 100.00]", "[1,100]"],
    ["( 100, 500 ]", "(100,500]"],
    ["[501, )", "[501,)"],
    ["(,100]", "(,100]"],
    ["[1.0,1.00]", "1"],
    ["(9007199254740992,9007199254740993]", "(9007199254740992,9007199254740993]"],
    ["100-500", undefined],
    ["[1,100", undefined],
    ["[501,]", undefined],
    ["(2,1]", undefined],
    ["(1,1]", undefined],
    ["(,)", undefined],
  ]) {
    assert.equal(normalizeVolume(raw), expected, raw);
  }
});

test("unknown words can be resolved explicitly or left open, and questions allow incomplete subjects", () => {
  const unknown = claim({ subject: { system: "HubSpotX", object: "Contacts", action: "Push to" } });
  assert.deepEqual(normalizeClaim("product-a", unknown), {
    ok: false, reason: "unknown_term", field: "subject.system", value: "HubSpotX",
  });
  const resolved = normalizeClaim("product-a", unknown, {
    resolveTerm: (kind, name) => kind === "system" && name === "HubSpotX" ? "hubspot-x" : undefined,
  });
  assert.equal(resolved.subject.system, "hubspot-x");

  const partial = { subject: { system: "HubSpot CRM" }, conditions: { region: "EURopean Union" } };
  const normalized = normalizeScope("product-a", "integration.action", partial);
  assert.equal(normalized.ok, true);
  assert.deepEqual(normalized.subject, { system: "hubspot" });
  assert.deepEqual(normalized.conditions, { region: "eu" });
  assert.equal(normalizeClaim("product-a", claim(partial)).reason, "missing_subject");
  assert.equal(normalizeClaim("product-a", claim({ subject: { ...partial.subject, spelling: "X" } })).reason,
    "unexpected_subject");
  assert.equal(normalizeClaim("product-a", claim({ value: { type: "availability", state: "conditional" } })).reason,
    "missing_condition");
});

test("computed questions exist but source and event can never be claim values", () => {
  assert.deepEqual(getPredicate("source.fragment").valueTypes, ["source"]);
  assert.deepEqual(getPredicate("customer.switched").valueTypes, ["event"]);
  for (const [section, predicate, type] of [[9, "source.fragment", "source"], [8, "customer.switched", "event"]]) {
    for (const value of [{ type }, { type: "text", text: "Test" }]) {
      assert.equal(normalizeClaim("product-a", claim({ section, predicate, value })).reason, "computed_predicate");
    }
    assert.equal(normalizeClaim("product-a", claim({ value: { type } })).reason, "unexpected_value_type");
  }
});

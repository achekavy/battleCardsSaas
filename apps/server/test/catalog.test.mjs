import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import checklist from "../src/catalog/checklist.json" with { type: "json" };
import terms from "../src/catalog/terms.json" with { type: "json" };
import { getPredicate, listQuestions, lookupTerm, seedTerms } from "../src/catalog/catalog.mjs";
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
  const approvedTerms = designBlock("Начальный словарь");
  assert.equal(seedTerms.length, 69);
  assert.equal(new Set(seedTerms.map(({ kind }) => kind)).size, 12);
  for (const [kind, entries] of Object.entries(approvedTerms)) {
    for (const [key, [label, ...aliases]] of Object.entries(entries)) {
      assert.match(key, /^[a-z0-9]+(?:-[a-z0-9]+)*$/u);
      assert.ok(label.trim());
      assert.deepEqual(seedTerms.find((term) => term.kind === kind && term.key === key), {
        kind, key, label, aliases,
      });
      for (const name of [key, label, ...aliases]) {
        assert.equal(lookupTerm(kind, name), key, `${kind}: ${name}`);
      }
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
  // SHA-256 of the canonical tuple with subject keys in alphabetical order and empty conditions.
  const manualKey = "ed32c0fb146de7e8b5d33a2dfd7d9bb2dc9ba818d92d1c91ac5f13490fb5489c";
  assert.equal(manual.identityKey, manualKey);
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
  assert.notEqual(identityKey("product-a", "integration.mode", manual.subject, {}), manualKey);
  assert.equal(identityKey("product-a", "integration.action", { ...manual.subject, plan: undefined }, {}),
    manualKey);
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

test("a volume condition needs a meter in both questions and claims", () => {
  const missingMeter = { ok: false, reason: "missing_volume_meter", field: "subject.meter" };
  const question = { subject: {}, conditions: { volume: "[1,100]" } };
  assert.deepEqual(normalizeScope("product-a", "plan.price", question), missingMeter);
  assert.deepEqual(normalizeClaim("product-a", claim({
    section: 2, predicate: "plan.trial", ...question,
  })), missingMeter);

  const scopedQuestion = normalizeScope("product-a", "plan.price", {
    ...question, subject: { meter: "Seats" },
  });
  assert.equal(scopedQuestion.ok, true);
  assert.deepEqual(scopedQuestion.subject, { meter: "seat" });
  assert.deepEqual(scopedQuestion.conditions, { volume: "[1,100]" });
});

test("money and scope accept ISO 4217 codes and reject unassigned codes", () => {
  const normalize = (currency) => normalizeClaim("product-a", claim({
    section: 2, predicate: "plan.minimum", subject: { plan: "Starter" },
    value: { type: "money", amount: 20, currency, unit: "Seat", period: "month" },
  }), { resolvePlan: () => "plan:starter" });
  assert.deepEqual(normalize("ZZZ"), {
    ok: false, reason: "invalid_currency", field: "value.currency", value: "ZZZ",
  });
  assert.deepEqual(normalizeScope("product-a", "plan.price", { conditions: { currency: "ZZZ" } }), {
    ok: false, reason: "invalid_condition", field: "conditions.currency", value: "ZZZ",
  });
  assert.equal(normalize("xcg").conditions.currency, "XCG");
  assert.equal(normalize("dem").conditions.currency, "DEM");
});

test("a per-period plan allowance needs a period and a rollout duration does not", () => {
  const value = { type: "quantity", amount: 100, unit: "API calls" };
  const allowance = claim({
    section: 2, predicate: "plan.limit", subject: { plan: "Starter", meter: "API calls" }, value,
  });
  const resolvePlan = () => "plan:starter";
  assert.deepEqual(normalizeClaim("product-a", allowance, { resolvePlan }), {
    ok: false, reason: "missing_period", field: "value.period",
  });
  const monthly = normalizeClaim("product-a", { ...allowance, value: { ...value, period: "month" } }, { resolvePlan });
  assert.deepEqual(monthly.value, { type: "quantity", amount: 100, unit: "api-call", period: "month" });

  const duration = normalizeClaim("product-a", claim({
    section: 6, predicate: "implementation.duration", subject: { action: "Install" },
    value: { type: "quantity", amount: 3, unit: "Business days" },
  }));
  assert.deepEqual(duration.value, { type: "quantity", amount: 3, unit: "business-day" });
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

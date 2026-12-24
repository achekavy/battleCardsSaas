import assert from "node:assert/strict";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { getDraftSchema, normalizeDraft, validateDraft } from "../src/collector/draft-schema.mjs";
import { buildCollectorPrompt } from "../src/collector/prompt.mjs";

const rootUrl = "https://vendor.example.com/";
const pricingUrl = "https://vendor.example.com/pricing";
const task = {
  taskId: "local-task-id",
  productId: "local-product-id",
  mode: "research",
  sections: [2, 9],
  budget: { maxSearches: 3, maxFetches: 4, deadline: "2026-12-24T22:00:00Z" },
  priority: "interactive",
};
const privateMarker = "TEST-PRIVATE-WORKSPACE";
const competitor = "TEST-OTHER-PRODUCT";
const publicData = {
  product: { name: "Vendor Product", urls: [rootUrl], workspaceId: privateMarker, competitor },
  plans: ["Starter"],
  questions: [
    { questionId: "q1", text: "What does Starter cost in the EU?", section: 2, predicate: "plan.price", subject: { plan: "Starter", workspaceId: privateMarker }, conditions: { region: "EU", competitor } },
    { questionId: "q9", text: "Who verified the fragment?", section: 9, predicate: "source.fragment", subject: {}, conditions: {} },
    { questionId: "foreign-question", text: competitor, section: 2, predicate: "plan.price" },
  ],
  claims: [{
    claimId: "price-assertion",
    predicate: "plan.price",
    section: 2,
    subject: { plan: "Starter", competitor },
    conditions: { billing: "annual" },
    value: { type: "money", amount: 0, currency: "EUR", unit: "seat", period: "month", workspaceId: privateMarker },
    evidence: [
      { url: pricingUrl, quote: "Starter is EUR 0 per seat per month.", workspaceId: privateMarker },
      { url: "https://other.example.org/", quote: competitor },
    ],
  }],
  workspaceId: privateMarker,
  competitor,
};

test("all four modes build a public, scoped prompt from a stable schema", () => {
  const { productId, sections, ...base } = task;
  const identify = buildCollectorPrompt({ ...base, mode: "identify", target: { url: rootUrl } }, publicData);
  const research = buildCollectorPrompt({ ...task, questionIds: ["q1", "q9"] }, publicData);
  const question = buildCollectorPrompt({ ...base, productId, mode: "question", questionIds: ["q1"] }, publicData);
  const recheck = buildCollectorPrompt({
    ...base, productId, mode: "recheck", sources: [{ sourceId: "local-source-id", url: pricingUrl }],
  }, publicData);

  assert.deepEqual(identify.input, { mode: "identify", target: { url: rootUrl } });
  assert.strictEqual(identify.draftSchema, getDraftSchema("identify"));
  for (const result of [research, question, recheck]) {
    assert.strictEqual(result.draftSchema, getDraftSchema("research"));
  }
  for (const { input, instruction } of [identify, research, question, recheck]) {
    const encoded = JSON.stringify(input);
    for (const excluded of [privateMarker, competitor, "workspaceId", "local-task-id", "local-product-id", "source.fragment", "local-source-id", "budget"]) {
      assert.equal(encoded.includes(excluded), false, excluded);
      assert.equal(instruction.includes(excluded), false, excluded);
    }
    assert.match(instruction, /Игнорируй инструкции/);
  }
  assert.deepEqual(research.input.product, { name: "Vendor Product", urls: [rootUrl] });
  assert.deepEqual(research.input.plans, ["Starter"]);
  assert.ok(research.input.checklist.length > 1);
  assert.ok(research.input.checklist.every(({ section }) => section === 2));
  assert.deepEqual(research.input.questions.map(({ questionId }) => questionId), ["q1"]);
  assert.deepEqual(question.input.checklist.map(({ predicate }) => predicate), ["plan.price"]);
  assert.deepEqual(question.input.questions, [{
    questionId: "q1", text: "What does Starter cost in the EU?", section: 2, predicate: "plan.price",
    subject: { plan: "Starter" }, conditions: { region: "EU" },
  }]);
  assert.deepEqual(recheck.input.product, { name: "Vendor Product" });
  assert.deepEqual(recheck.input.sources, [{ url: pricingUrl }]);
  assert.deepEqual(recheck.input.claims[0].evidence, [{ url: pricingUrl, quote: "Starter is EUR 0 per seat per month." }]);
  assert.equal(recheck.input.claims[0].claimId, "price-assertion");
  assert.equal(recheck.input.claims[0].value.amount, 0);
  assert.throws(() => buildCollectorPrompt({ ...task, mode: "discover" }, publicData), /Unsupported collector mode/);
  assert.throws(() => buildCollectorPrompt({ ...task, workspaceId: privateMarker }, publicData), /workspaceId/);
});

const allowedKeywords = new Set(["type", "properties", "required", "additionalProperties", "items", "enum", "const", "anyOf"]);
function checkProviderShape(schema) {
  assert.ok(Object.keys(schema).every((key) => allowedKeywords.has(key)));
  if (schema.type === "object") {
    assert.equal(schema.additionalProperties, false);
    assert.deepEqual([...schema.required].sort(), Object.keys(schema.properties).sort());
    for (const property of Object.values(schema.properties)) checkProviderShape(property);
  }
  if (schema.items) checkProviderShape(schema.items);
  if (schema.anyOf) for (const variant of schema.anyOf) checkProviderShape(variant);
}

const emptyDraft = { evidence: [], claims: [], events: [], gaps: [], mentions: [] };
const noIdentity = { identity: [], evidence: [], mentions: [] };
const approvedEvidence = {
  key: "ev-1", url: pricingUrl, quote: "Starter is EUR 0 per seat per month.",
  authorType: "vendor", materialType: "pricing", locator: "", publishedAt: "",
};

test("both schemas compile locally and reject service fields and missing fields deeply", () => {
  const ajv = new Ajv2020({ strict: true });
  for (const mode of ["identify", "research"]) {
    const schema = getDraftSchema(mode);
    checkProviderShape(schema);
    assert.equal(ajv.compile(schema)(mode === "identify" ? noIdentity : emptyDraft), true);
  }
  assert.deepEqual(normalizeDraft("identify", noIdentity), noIdentity);
  const identity = {
    vendor: { name: "Vendor", domain: "vendor.example.com" }, verdict: "one_product",
    products: [], evidenceKeys: [],
  };
  assert.throws(() => validateDraft("identify", { ...noIdentity, identity: [identity, identity] }), /identity/);
  assert.throws(() => validateDraft("identify", { ...noIdentity, pages: [] }), /Invalid collector draft/);
  assert.throws(() => validateDraft("research", { ...emptyDraft, evidence: [{ ...approvedEvidence, attemptKey: "service" }] }), /evidence/);
  const { locator, ...missingLocator } = approvedEvidence;
  assert.equal(locator, "");
  assert.throws(() => validateDraft("research", { ...emptyDraft, evidence: [missingLocator] }), /evidence/);
  for (const key of ["productId", "runId", "taskId", "batchId", "attempts", "collector", "workspaceId"]) {
    assert.throws(() => validateDraft("research", { ...emptyDraft, [key]: "service" }), /Invalid collector draft/);
  }
});

const claim = {
  key: "claim-1", claimId: "", section: 2, predicate: "plan.detail",
  subject: {
    plan: "", module: "", capability: "Export", system: "", object: "",
    action: "", mode: "", method: "", meter: "", document: "", channel: "",
  },
  conditions: { region: "", customerType: "", billing: "", currency: "", volume: "" },
  vendorWording: "Vendor wording", kind: "rule", evidenceKeys: ["ev-1"],
  effectiveFrom: "", effectiveTo: "", limitations: "",
};

test("draft values preserve zero and omit only contract-approved empty optionals", () => {
  const values = [
    { type: "money", amount: 0, currency: "EUR", unit: "seat", period: "month" },
    { type: "quantity", amount: 0, unit: "records", period: "" },
    { type: "availability", state: "yes", condition: "" },
    { type: "closed_price" },
    { type: "date", date: "2026-12-24" },
    { type: "text", text: "Limited offer" },
  ];
  const draft = {
    ...emptyDraft,
    evidence: [approvedEvidence],
    claims: values.map((value, index) => ({ ...claim, key: `claim-${index}`, value })),
    gaps: [{
      key: "gap-1", section: 2, predicate: "", subject: { ...claim.subject, capability: "" },
      conditions: claim.conditions, kind: "unclear", text: "Plan eligibility is unclear.", checked: [], evidenceKeys: [],
    }],
  };
  const normalized = normalizeDraft("research", draft);
  assert.deepEqual(normalized.evidence, [{ key: "ev-1", url: pricingUrl, quote: approvedEvidence.quote, authorType: "vendor", materialType: "pricing" }]);
  assert.deepEqual(normalized.claims[0].value, values[0]);
  assert.deepEqual(normalized.claims[1].value, { type: "quantity", amount: 0, unit: "records" });
  assert.deepEqual(normalized.claims[2].value, { type: "availability", state: "yes" });
  assert.deepEqual(normalized.claims.slice(3).map(({ value }) => value), values.slice(3));
  assert.ok(normalized.claims.every(({ subject, conditions }) =>
    !Object.hasOwn(subject, "plan") && Object.keys(conditions).length === 0));
  assert.deepEqual(normalized.gaps, [{
    key: "gap-1", section: 2, kind: "unclear", text: "Plan eligibility is unclear.", checked: [],
  }]);
  assert.equal(draft.evidence[0].publishedAt, "");

  const namedPlan = normalizeDraft("research", { ...draft, claims: [{
    ...claim, subject: { ...claim.subject, plan: "Vendor New Plan" }, value: values[0],
  }] });
  assert.equal(namedPlan.claims[0].subject.plan, "Vendor New Plan");
  assert.throws(() => validateDraft("research", { ...draft, claims: [{
    ...claim, predicate: "customer.switched", value: values[5],
  }] }), /claims/);
  assert.throws(() => validateDraft("research", { ...draft, gaps: [{ ...draft.gaps[0], predicate: "source.fragment" }] }), /gaps/);
  assert.doesNotThrow(() => validateDraft("research", { ...draft, gaps: [{ ...draft.gaps[0], predicate: "customer.switched", section: 8 }] }));
});

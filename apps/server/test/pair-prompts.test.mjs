import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import Ajv2020 from "ajv/dist/2020.js";
import { editorialRules, getInstruction, STAGES } from "../src/pair/instructions.mjs";
import {
  GAP_CODES,
  getModelSchema,
  MODEL_STAGES,
  SCHEMA_KEYWORDS,
  validateModelResponse,
} from "../src/pair/model-schemas.mjs";

const manual = readFileSync(new URL("../../../agents/battlecard-generator/instructions.md", import.meta.url), "utf8");
const researchSection = manual.split(/^## /m).find((block) => block.startsWith("Исследование"));

const allowed = {
  supportKeys: ["k1", "k2", "k3", "k4"],
  calculationKeys: ["c1"],
  assumptionKeys: ["a1"],
  conditionKeys: ["q1"],
  rowKeys: ["product", "plan-volume", "hubspot", "switch"],
  scenarioKeys: ["j1", "j2"],
  situations: [
    { key: "integrations:hubspot/company/create-in", topic: "integrations" },
    { key: "feature:known-visitors", topic: "feature", feature: "known-visitors" },
  ],
  addresses: [{ materialKey: "rival.integrations.hubspot", locator: "say" }, { materialKey: "doc:rival", locator: "s5" }],
};

const part = (text, supportKeys = ["k1"], extra = {}) => ({ text, supportKeys, calculationKey: "", assumption: "", ...extra });

const briefResponse = {
  rows: [
    { section: 2, key: "plan-volume", side: "seller", parts: [part("Scale costs $249 a month for 1,000 companies", ["k1"])] },
    { section: 4, key: "hubspot", side: "seller", parts: [part("Starter sends records to HubSpot on click", ["k2"]), part(", ", []), part("Scale sends them automatically", ["k3"])] },
  ],
  gaps: [{ section: 7, code: "missing_data", explanation: "Support response times are not published.", conditionKeys: ["q1"] }],
};

const pairResponse = {
  scenarios: [{ key: "j1", supportKeys: ["k1", "k4"] }],
  rows: [
    { section: 1, key: "product", side: "competitor", parts: [part("Rival identifies companies visiting a site", ["k4"]), part("assumed main job", [], { assumption: "a1" })] },
    { section: 5, key: "plan-volume", side: "both", parts: [part("$2,988 a year for 1,000 companies a month", ["k1"], { calculationKey: "c1" })] },
    { section: 6, key: "hubspot", side: "seller", parts: [part("Automatic send on Scale", ["k3"])] },
    { section: 6, key: "hubspot", side: "competitor", parts: [part("Creates companies through automations", ["k4"])] },
  ],
  cards: [{
    situationKey: "integrations:hubspot/company/create-in",
    topic: "integrations",
    feature: "",
    rowKeys: ["hubspot"],
    title: "\"Rival creates HubSpot companies for us.\"",
    leadSays: ["a", "b", "c", "d", "e"],
    say: [part("Our Scale plan sends companies to HubSpot automatically", ["k3"])],
    points: [{ parts: [part("Starter: send on click", ["k2"])] }, { parts: [part("Rival: automations create companies", ["k4"])] }],
    ask: [part("Which plan did they quote?", [])],
  }],
  gaps: [
    { topic: "feature", feature: "known-visitors", code: "no_difference", explanation: "Both identify known visitors the same way.", conditionKeys: [] },
    { topic: "security", feature: "", code: "missing_data", explanation: "No security documents for the seller.", conditionKeys: ["q1"] },
  ],
};

const verifyResponse = {
  reviews: [
    { materialKey: "rival.integrations.hubspot", locator: "say", fragments: [{ text: "sends companies to HubSpot automatically", supportKeys: ["k3"], calculationKey: "", verdict: "supported" }], usable: true, problem: "" },
    { materialKey: "doc:rival", locator: "s5", fragments: [{ text: "$2,988 a year", supportKeys: ["k1"], calculationKey: "c1", verdict: "supported" }, { text: "you will save", supportKeys: [], calculationKey: "", verdict: "unsupported" }], usable: false, problem: "Implies savings without a calculation." },
  ],
};

const clone = (value) => structuredClone(value);
const rejectsAt = (stage, value, path) => assert.throws(() => validateModelResponse(stage, value, allowed), (error) => {
  assert.equal(error.name, "ModelResponseError");
  assert.equal(error.path, path);
  return true;
});

test("editorial sections are extracted and the research section is not", () => {
  const rules = editorialRules();
  for (const [part, heading] of [["brief", "Справка о нас"], ["document", "Документ по конкуренту"], ["cards", "Карточки на звонок"]]) {
    assert.ok(rules[part].startsWith(`## ${heading}\n\n`));
    assert.ok(rules[part].length > heading.length + 200, `${heading} must not be empty`);
  }
  assert.throws(() => editorialRules("# Title\n\n## Справка о нас\n\nText\n\n## Документ по конкуренту\n\n"), /missing or empty/);

  assert.ok(researchSection, "the manual instruction still has its research section");
  for (const stage of STAGES) {
    const instruction = getInstruction(stage);
    assert.ok(!instruction.includes(researchSection.trim().split("\n").slice(1).join("\n").trim()), `${stage} must not include research`);
    assert.ok(!instruction.includes("product-research.md"), `${stage} must not link the research rules`);
    assert.doesNotMatch(instruction, /web_search|web_fetch|## Исследование/);
  }
});

test("each stage gets its server rules and the needed editorial parts", () => {
  const brief = getInstruction("brief");
  const pair = getInstruction("pair");
  const verify = getInstruction("verify");
  assert.ok(brief.startsWith("# Сборка справки и сравнения из профилей"));
  assert.ok(pair.startsWith("# Сборка справки и сравнения из профилей"));
  assert.ok(verify.startsWith("# Независимая сверка текста с доказательствами"));
  assert.match(brief, /## Справка о нас/);
  assert.doesNotMatch(brief, /## Карточки на звонок/);
  assert.match(pair, /## Документ по конкуренту[\s\S]*## Карточки на звонок/);
  for (const heading of ["Справка о нас", "Документ по конкуренту", "Карточки на звонок"]) assert.match(verify, new RegExp(`## ${heading}`));
  assert.throws(() => getInstruction("research"), /Unknown pair stage/);

  // Build forbids tools and model-assigned structure; verify looks for unmarked claims.
  assert.match(pair, /Сайты не открывай, поиск не выполняй/);
  assert.match(pair, /ID карточек[^.]*назначает код/);
  assert.match(pair, /Раздел 9[^.]*добавит код/);
  assert.match(verify, /неразмеченные утверждения/);
  assert.match(verify, /скрытые предпосылки вопросов/);
  assert.match(verify, /ровно одна запись на каждый переданный адрес/);

  // A third product is hidden only as a participant: integration systems stay
  // nameable, and a plain plan price is not mistaken for a calculation.
  assert.match(pair, /Системы интеграций[^.]*называй/);
  assert.match(verify, /Система интеграции[^.]*не делает фрагмент чужим/);
  assert.match(pair, /Значение из опоры[^.]*приводи как в опоре/);
  assert.match(verify, /ключ пересчитанного результата/);
});

test("model schemas compile and use only supported strict constructs", () => {
  const ajv = new Ajv2020({ strict: true });
  for (const stage of MODEL_STAGES) {
    const schema = getModelSchema(stage);
    ajv.compile(schema);
    const walk = (node, path) => {
      for (const key of Object.keys(node)) assert.ok(SCHEMA_KEYWORDS.includes(key), `${stage}${path}: ${key} is not allowed`);
      if (node.type === "object") {
        assert.equal(node.additionalProperties, false, `${stage}${path}`);
        assert.deepEqual([...node.required].sort(), Object.keys(node.properties).sort(), `${stage}${path}`);
        for (const [name, child] of Object.entries(node.properties)) walk(child, `${path}/${name}`);
      }
      if (node.items) walk(node.items, `${path}[]`);
      for (const variant of node.anyOf ?? []) walk(variant, path);
    };
    walk(schema, "");
    // No pair data or server keys are baked into the schema.
    assert.doesNotMatch(JSON.stringify(schema), /hubspot|rival|leadfeeder|snitcher|https?:/i);
  }
  assert.deepEqual(MODEL_STAGES, ["brief", "pair", "verify"]);
  assert.ok(GAP_CODES.includes("no_shared_job"));
});

test("examples of every part are accepted unchanged", () => {
  for (const [stage, response] of [["brief", briefResponse], ["pair", pairResponse], ["verify", verifyResponse]]) {
    const copy = clone(response);
    assert.equal(validateModelResponse(stage, copy, allowed), copy);
    assert.deepEqual(copy, response);
  }
});

test("arbitrary fields are rejected", () => {
  const extraCard = clone(pairResponse);
  extraCard.cards[0].id = "rival.integrations.hubspot";
  rejectsAt("pair", extraCard, "/cards/0/id");

  const extraPart = clone(pairResponse);
  extraPart.rows[0].parts[0].url = "https://rival.example/pricing";
  rejectsAt("pair", extraPart, "/rows/0/parts/0/url");

  const sources = clone(pairResponse);
  sources.cards[0].sources = [];
  rejectsAt("pair", sources, "/cards/0/sources");

  const briefCards = { ...clone(briefResponse), cards: [] };
  rejectsAt("brief", briefCards, "/cards");

  const missing = clone(verifyResponse);
  delete missing.reviews[0].problem;
  rejectsAt("verify", missing, "/reviews/0");
});

test("URLs cannot stand in for server-issued supports", () => {
  const url = clone(pairResponse);
  url.cards[0].say[0].supportKeys = ["https://seller.example/pricing"];
  rejectsAt("pair", url, "/cards/0/say/0/supportKeys/0");

  const verifyUrl = clone(verifyResponse);
  verifyUrl.reviews[0].fragments[0].supportKeys = ["https://seller.example/pricing"];
  rejectsAt("verify", verifyUrl, "/reviews/0/fragments/0/supportKeys/0");

  const scenarioUrl = clone(pairResponse);
  scenarioUrl.scenarios[0].supportKeys = ["seller.example/about"];
  rejectsAt("pair", scenarioUrl, "/scenarios/0/supportKeys/0");
});

test("the model cannot assign IDs, rows or keys of its own", () => {
  const ownId = clone(pairResponse);
  ownId.cards[0].situationKey = "rival.integrations.hubspot";
  rejectsAt("pair", ownId, "/cards/0/situationKey");

  const ownRow = clone(pairResponse);
  ownRow.rows[2].key = "salesforce";
  rejectsAt("pair", ownRow, "/rows/2/key");

  const ownCalculation = clone(pairResponse);
  ownCalculation.rows[1].parts[0].calculationKey = "249*12";
  rejectsAt("pair", ownCalculation, "/rows/1/parts/0/calculationKey");

  const ownAssumption = clone(pairResponse);
  ownAssumption.rows[0].parts[1].assumption = "Most leads need CRM sync";
  rejectsAt("pair", ownAssumption, "/rows/0/parts/1/assumption");

  const ownQuestion = clone(pairResponse);
  ownQuestion.gaps[1].conditionKeys = ["On which plans is SSO available?"];
  rejectsAt("pair", ownQuestion, "/gaps/1/conditionKeys/0");

  const ownFeature = clone(pairResponse);
  ownFeature.gaps[0].feature = "sso";
  rejectsAt("pair", ownFeature, "/gaps/0/feature");

  const verifyCalculation = clone(verifyResponse);
  verifyCalculation.reviews[1].fragments[0].calculationKey = "249*12";
  rejectsAt("verify", verifyCalculation, "/reviews/1/fragments/0/calculationKey");

  const wrongTopic = clone(pairResponse);
  wrongTopic.cards[0].topic = "feature";
  rejectsAt("pair", wrongTopic, "/cards/0/topic");

  const foreignAddress = clone(verifyResponse);
  foreignAddress.reviews[0].materialKey = "other.integrations.hubspot";
  rejectsAt("verify", foreignAddress, "/reviews/0");

  const sellerOnly = clone(briefResponse);
  sellerOnly.rows[0].side = "competitor";
  rejectsAt("brief", sellerOnly, "/rows/0/side");

  const ninth = clone(pairResponse);
  ninth.rows[0].section = 9;
  rejectsAt("pair", ninth, "/rows/0/section");
});

test("duplicates and inconsistent gaps are rejected", () => {
  const twice = clone(pairResponse);
  twice.cards.push(clone(twice.cards[0]));
  rejectsAt("pair", twice, "/cards/1");

  const rowTwice = clone(pairResponse);
  rowTwice.rows.push(clone(rowTwice.rows[2]));
  rejectsAt("pair", rowTwice, "/rows/4");

  const reviewTwice = clone(verifyResponse);
  reviewTwice.reviews.push(clone(reviewTwice.reviews[0]));
  rejectsAt("verify", reviewTwice, "/reviews/2");

  const featureGap = clone(pairResponse);
  featureGap.gaps[1].feature = "sso";
  rejectsAt("pair", featureGap, "/gaps/1/feature");

  const emptyText = clone(pairResponse);
  emptyText.cards[0].say[0].text = "  ";
  rejectsAt("pair", emptyText, "/cards/0/say/0/text");
});

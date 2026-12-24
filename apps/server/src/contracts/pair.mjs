import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

// Pair contracts live beside the profile contracts but use their own registry,
// so the profile validator stays untouched. Card is defined only by the
// generator schema in agents/; it has no $id, so we register it under one.
const schemaBase = "https://schemas.battlecards.example/";
const cardSchemaUrl = new URL("../../../../agents/battlecard-generator/battlecard.schema.json", import.meta.url);

const contracts = new Map([
  ["ComparisonRequest", "comparison-request"],
  ["MaterialDraft", "material-draft"],
  ["VerificationResult", "verification-result"],
  ["Release", "release"],
  ["RebuildJob", "rebuild-job"],
]);

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);

const readJson = (url) => JSON.parse(readFileSync(url, "utf8"));
ajv.addSchema(readJson(cardSchemaUrl), `${schemaBase}battlecard.schema.json`);
for (const name of ["common", "research-question", ...contracts.values()]) {
  ajv.addSchema(readJson(new URL(`./${name}.schema.json`, import.meta.url)));
}

export class PairContractError extends TypeError {
  constructor(contract, issues) {
    super(`${contract}: ${issues.map(({ path, message }) => `${path} ${message}`).join("; ")}`);
    this.name = "ContractError";
    this.contract = contract;
    this.issues = issues;
  }
}

function pointerPart(value) {
  return String(value).replaceAll("~", "~0").replaceAll("/", "~1");
}

function validationIssue(error) {
  const property = error.params.missingProperty ?? error.params.additionalProperty;
  const suffix = property === undefined ? "" : `/${pointerPart(property)}`;
  return { path: `${error.instancePath}${suffix}` || "/", message: error.message };
}

// Returns the first repeated key among items, as a JSON pointer issue.
function duplicateIssue(items, keyOf, path, field) {
  const seen = new Set();
  for (const [index, item] of (items ?? []).entries()) {
    const key = keyOf(item);
    if (seen.has(key)) return { path: `${path}/${index}${field ? `/${field}` : ""}`, message: "must be unique" };
    seen.add(key);
  }
  return null;
}

const address = (item) => `${item.materialKey}\u0000${item.locator}`;

// Returns an issue when a value is not in the allowed set.
const memberIssue = (allowed, value, path, message) => (allowed(value) ? null : { path, message });

// A "@start-end" suffix is a half-open range of one claim, so it cannot be empty.
function spanIssues(items, path) {
  return (items ?? []).flatMap((item, index) => {
    const located = item.locator === undefined
      ? (item.locators ?? []).map((locator, n) => [locator, `${path}/${index}/locators/${n}`])
      : [[item.locator, `${path}/${index}/locator`]];
    return located.map(([locator, at]) => {
      const span = /@(\d+)-(\d+)$/.exec(locator);
      return span && Number(span[1]) >= Number(span[2]) ? { path: at, message: "must be a non-empty range" } : null;
    });
  });
}

// Cards of a pair carry its competitor key as their id prefix.
const ownCard = (competitorKey) => (id) => id.startsWith(`${competitorKey}.`);

// A pair request reads or rebuilds only the shared brief and this pair.
function pairMaterial(competitorKey) {
  return (key) => key === "brief" || key === `doc:${competitorKey}` || ownCard(competitorKey)(key);
}

// Links, calculations and questions refer only to parts of the same draft.
function draftReferenceIssues(draft) {
  const materials = new Set([
    ...(draft.brief ? ["brief"] : []),
    ...(draft.document ? [`doc:${draft.competitorKey}`] : []),
    ...(draft.cards ?? []).map((card) => card.id),
  ]);
  const calculations = new Set(draft.calculations.map((calculation) => calculation.key));
  const questions = new Set(draft.questions.map((question) => question.key));
  return [
    ...(draft.cards ?? []).map((card, index) =>
      memberIssue(ownCard(draft.competitorKey), card.id, `/cards/${index}/id`, "must start with the competitor key")),
    ...draft.theses.flatMap((thesis, index) => [
      memberIssue((key) => materials.has(key), thesis.materialKey, `/theses/${index}/materialKey`, "must name a material of this draft"),
      thesis.calculationKey === undefined ? null : memberIssue((key) => calculations.has(key), thesis.calculationKey,
        `/theses/${index}/calculationKey`, "must name a calculation of this draft"),
    ]),
    ...draft.topicGaps.flatMap((gap, index) => gap.questionKeys.map((key, n) =>
      memberIssue((value) => questions.has(value), key, `/topicGaps/${index}/questionKeys/${n}`, "must name a question of this draft"))),
  ];
}

const extraChecks = {
  ComparisonRequest: (message) => [
    duplicateIssue(message.current?.cards, (card) => card.id, "/current/cards", "id"),
    duplicateIssue(message.targets, (target) => target.materialKey, "/targets", "materialKey"),
    ...(message.current?.cards ?? []).map((card, index) => memberIssue(ownCard(message.competitor.key), card.id,
      `/current/cards/${index}/id`, "must start with the competitor key")),
    ...(message.targets ?? []).map((target, index) => memberIssue(pairMaterial(message.competitor.key), target.materialKey,
      `/targets/${index}/materialKey`, "must name the brief or a material of this pair")),
    ...spanIssues(message.targets, "/targets"),
  ],
  MaterialDraft: (message) => [
    duplicateIssue(message.brief?.sections, (section) => section.n, "/brief/sections", "n"),
    duplicateIssue(message.document?.sections, (section) => section.n, "/document/sections", "n"),
    duplicateIssue(message.cards, (card) => card.id, "/cards", "id"),
    duplicateIssue(message.theses, address, "/theses", "locator"),
    duplicateIssue(message.calculations, (calculation) => calculation.key, "/calculations", "key"),
    ...message.calculations.map((calculation, index) =>
      duplicateIssue(calculation.inputs, (input) => input.name, `/calculations/${index}/inputs`, "name")),
    duplicateIssue(message.questions, (question) => question.key, "/questions", "key"),
    ...draftReferenceIssues(message),
    ...spanIssues(message.theses, "/theses"),
  ],
  VerificationResult: (message) => [
    duplicateIssue(message.theses, address, "/theses", "locator"),
    ...spanIssues(message.theses, "/theses"),
  ],
  Release: (message) => [
    duplicateIssue(message.competitors, (competitor) => competitor.key, "/competitors", "key"),
    ...message.competitors.map((competitor, index) =>
      duplicateIssue(competitor.cards, (card) => card.id, `/competitors/${index}/cards`, "id")),
    ...message.competitors.flatMap((competitor, index) => competitor.cards.map((card, n) => memberIssue(ownCard(competitor.key),
      card.id, `/competitors/${index}/cards/${n}/id`, "must start with the competitor key"))),
  ],
  RebuildJob: (message) => [
    duplicateIssue(message.targets, (target) => target.materialKey, "/targets", "materialKey"),
    ...spanIssues(message.targets, "/targets"),
    ...spanIssues(message.unsafe, "/unsafe"),
  ],
};

// Validates without coercion, defaults or field removal: the same object is
// returned on success, otherwise a ContractError lists JSON pointer paths.
export function validatePairContract(contract, message) {
  const name = contracts.get(contract);
  if (!name) throw new TypeError(`Unknown contract: ${contract}`);

  const validate = ajv.getSchema(`${schemaBase}${name}.schema.json`);
  if (!validate(message)) throw new PairContractError(contract, validate.errors.map(validationIssue));

  const issues = extraChecks[contract](message).filter(Boolean);
  if (issues.length > 0) throw new PairContractError(contract, issues);
  return message;
}

export const validateComparisonRequest = (message) => validatePairContract("ComparisonRequest", message);
export const validateMaterialDraft = (message) => validatePairContract("MaterialDraft", message);
export const validateVerificationResult = (message) => validatePairContract("VerificationResult", message);
export const validateRelease = (message) => validatePairContract("Release", message);
export const validateRebuildJob = (message) => validatePairContract("RebuildJob", message);

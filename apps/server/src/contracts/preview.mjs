import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const schemaBase = "https://schemas.battlecards.example/";
const contracts = new Map([
  ["PreviewRequest", "preview-request"],
  ["PreviewCreated", "preview-created"],
  ["PreviewChoice", "preview-choice"],
  ["PreviewStatus", "preview-status"],
]);

const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);

function readJson(url) {
  return JSON.parse(readFileSync(url, "utf8"));
}

for (const name of ["common", ...contracts.values()]) {
  ajv.addSchema(readJson(new URL(`./${name}.schema.json`, import.meta.url)));
}
// The generator schema is the only definition of Card; it has no $id, so register it under one.
ajv.addSchema(
  readJson(new URL("../../../../agents/battlecard-generator/battlecard.schema.json", import.meta.url)),
  `${schemaBase}battlecard.schema.json`,
);

export class PreviewContractError extends TypeError {
  constructor(contract, issues) {
    super(`${contract}: ${issues.map(({ path, message }) => `${path} ${message}`).join("; ")}`);
    this.name = "ContractError";
    this.issues = issues;
  }
}

function pointerPart(value) {
  return value.replaceAll("~", "~0").replaceAll("/", "~1");
}

function validationIssue(error) {
  const property = error.params.missingProperty ?? error.params.additionalProperty;
  const suffix = property === undefined ? "" : `/${pointerPart(property)}`;
  return { path: `${error.instancePath}${suffix}` || "/", message: error.message };
}

function statusIssue(status) {
  const keys = new Set();
  const cardIds = new Set();
  for (const [index, competitor] of status.competitors.entries()) {
    if (keys.has(competitor.key)) return { path: `/competitors/${index}/key`, message: "must be unique" };
    keys.add(competitor.key);
    for (const [cardIndex, card] of competitor.cards.entries()) {
      if (cardIds.has(card.id)) {
        return { path: `/competitors/${index}/cards/${cardIndex}/id`, message: "must be unique" };
      }
      cardIds.add(card.id);
    }
  }
  const { firstCardMs, threeCompetitorsMs } = status.timings;
  if (threeCompetitorsMs !== undefined && (firstCardMs === undefined || threeCompetitorsMs < firstCardMs)) {
    return { path: "/timings/threeCompetitorsMs", message: "must not precede firstCardMs" };
  }
  return null;
}

export function validatePreviewContract(contract, message) {
  const name = contracts.get(contract);
  if (!name) throw new TypeError(`Unknown contract: ${contract}`);
  const validate = ajv.getSchema(`${schemaBase}${name}.schema.json`);
  if (!validate(message)) throw new PreviewContractError(contract, validate.errors.map(validationIssue));
  if (contract === "PreviewStatus") {
    const issue = statusIssue(message);
    if (issue) throw new PreviewContractError(contract, [issue]);
  }
  return message;
}

export const validatePreviewRequest = (message) => validatePreviewContract("PreviewRequest", message);
export const validatePreviewCreated = (message) => validatePreviewContract("PreviewCreated", message);
export const validatePreviewChoice = (message) => validatePreviewContract("PreviewChoice", message);
export const validatePreviewStatus = (message) => validatePreviewContract("PreviewStatus", message);

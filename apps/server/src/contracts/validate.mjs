import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

const schemaBase = "https://schemas.battlecards.example/";
const contracts = new Map([
  ["ResearchTask", "research-task"],
  ["FindingBatch", "finding-batch"],
  ["FactChanged", "fact-changed"],
  ["IntakeResult", "intake-result"],
  ["ProfileSnapshot", "profile-snapshot"],
  ["ResearchQuestion", "research-question"],
  ["UsageRecord", "usage-record"],
  ["NightReport", "night-report"],
  ["Triage", "triage"],
]);

// Conditional subschemas require properties defined in their parent object.
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);

for (const name of ["common", ...contracts.values()]) {
  const location = new URL(`./${name}.schema.json`, import.meta.url);
  ajv.addSchema(JSON.parse(readFileSync(location, "utf8")));
}

class ContractError extends TypeError {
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

function duplicateIssue(items, field, path) {
  const seen = new Set();
  for (const [index, item] of items.entries()) {
    if (seen.has(item[field])) return { path: `/${path}/${index}/${field}`, message: "must be unique" };
    seen.add(item[field]);
  }
  return null;
}

export function validateContract(contract, message) {
  const name = contracts.get(contract);
  if (!name) throw new TypeError(`Unknown contract: ${contract}`);

  const validate = ajv.getSchema(`${schemaBase}${name}.schema.json`);
  if (!validate(message)) throw new ContractError(contract, validate.errors.map(validationIssue));

  if (contract === "FindingBatch") {
    for (const field of ["attempts", "evidence", "claims", "events", "gaps", "mentions"]) {
      const issue = duplicateIssue(message[field], "key", field);
      if (issue) throw new ContractError(contract, [issue]);
    }
  }
  if (contract === "ProfileSnapshot") {
    const issue = duplicateIssue(message.sections, "n", "sections");
    if (issue) throw new ContractError(contract, [issue]);
  }
  return message;
}

export const validateResearchTask = (message) => validateContract("ResearchTask", message);
export const validateFindingBatch = (message) => validateContract("FindingBatch", message);
export const validateFactChanged = (message) => validateContract("FactChanged", message);
export const validateIntakeResult = (message) => validateContract("IntakeResult", message);
export const validateProfileSnapshot = (message) => validateContract("ProfileSnapshot", message);
export const validateResearchQuestion = (message) => validateContract("ResearchQuestion", message);
export const validateUsageRecord = (message) => validateContract("UsageRecord", message);
export const validateNightReport = (message) => validateContract("NightReport", message);
export const validateTriage = (message) => validateContract("Triage", message);

import Ajv2020 from "ajv/dist/2020.js";
import { listQuestions } from "../catalog/catalog.mjs";
import common from "../contracts/common.schema.json" with { type: "json" };
import findingBatch from "../contracts/finding-batch.schema.json" with { type: "json" };

const catalog = listQuestions({ includeDetails: true }).filter(({ section }) => section !== 9);
const claimPredicates = catalog
  .filter(({ valueTypes }) => !valueTypes.includes("event"))
  .map(({ predicate }) => predicate);
const gapPredicates = catalog.map(({ predicate }) => predicate);
const definitions = findingBatch.$defs;

const draftContract = {
  identify: {
    identity: { type: "array", items: findingBatch.properties.identity },
    evidence: findingBatch.properties.evidence,
    mentions: findingBatch.properties.mentions,
  },
  findings: Object.fromEntries(
    ["evidence", "claims", "events", "gaps", "mentions"].map((field) =>
      [field, findingBatch.properties[field]]),
  ),
};

function resolve(schema, document) {
  if (!schema.$ref) return { schema, document };
  const [file, pointer] = schema.$ref.split("#/$defs/");
  const referenced = !file ? document : file === "common.schema.json" ? common : null;
  if (!referenced?.$defs[pointer]) throw new Error("Unknown finding contract reference");
  return resolve(referenced.$defs[pointer], referenced);
}

function objectSchema(properties) {
  return { type: "object", additionalProperties: false, properties, required: Object.keys(properties) };
}

function providerSchema(raw, context = findingBatch, optional = false) {
  const { schema, document } = resolve(raw, context);
  if (schema.anyOf) {
    return { anyOf: schema.anyOf.map((variant) => providerSchema(variant, document)) };
  }
  if (schema.type === "object") {
    const properties = {};
    for (const [name, property] of Object.entries(schema.properties)) {
      if (schema === definitions.evidence && name === "attemptKey") continue;
      if (name === "predicate" && schema === definitions.claimObservation) {
        properties[name] = { type: "string", enum: claimPredicates };
      } else if (name === "predicate" && schema === definitions.gap) {
        properties[name] = { type: "string", enum: ["", ...gapPredicates] };
      } else {
        properties[name] = providerSchema(property, document, !schema.required?.includes(name));
      }
    }
    return objectSchema(properties);
  }
  if (schema.type === "array") {
    return { type: "array", items: providerSchema(schema.items, document) };
  }
  if (schema.enum) return { type: schema.type, enum: optional ? ["", ...schema.enum] : schema.enum };
  if (Object.hasOwn(schema, "const")) return { const: schema.const };
  return { type: schema.type };
}

function restoreOptionals(value, raw, context = findingBatch) {
  const { schema, document } = resolve(raw, context);
  if (schema.anyOf) {
    const variant = schema.anyOf.find((entry) => entry.properties.type.const === value.type);
    return restoreOptionals(value, variant, document);
  }
  if (schema.type === "array") return value.map((entry) => restoreOptionals(entry, schema.items, document));
  if (schema.type !== "object") return value;

  const restored = {};
  for (const [name, field] of Object.entries(value)) {
    const normalized = restoreOptionals(field, schema.properties[name], document);
    const empty = normalized === "" ||
      (Array.isArray(normalized) && normalized.length === 0) ||
      (normalized !== null && typeof normalized === "object" && Object.keys(normalized).length === 0);
    if (!empty || schema.required?.includes(name)) restored[name] = normalized;
  }
  return restored;
}

const ajv = new Ajv2020({ allErrors: true });
const schemas = new Map();
const validators = new Map();
for (const [name, fields] of Object.entries(draftContract)) {
  const schema = objectSchema(Object.fromEntries(Object.entries(fields).map(([field, raw]) =>
    [field, providerSchema(raw)])));
  schemas.set(name, schema);
  validators.set(name, ajv.compile(schema));
}

function schemaName(mode) {
  if (mode === "identify") return mode;
  if (["research", "question", "recheck"].includes(mode)) return "findings";
  throw new TypeError("Unsupported collector mode");
}

export function getDraftSchema(mode) {
  return schemas.get(schemaName(mode));
}

export function validateDraft(mode, value) {
  const validate = validators.get(schemaName(mode));
  if (!validate(value)) {
    const first = validate.errors[0];
    throw new TypeError(`Invalid collector draft at ${first.instancePath || "/"}`);
  }
  if (mode === "identify" && value.identity.length > 1) {
    throw new TypeError("Invalid collector draft at /identity");
  }
  return value;
}

export function normalizeDraft(mode, value) {
  validateDraft(mode, value);
  const fields = draftContract[schemaName(mode)];
  return Object.fromEntries(Object.entries(value).map(([field, entries]) =>
    [field, restoreOptionals(entries, fields[field])]));
}

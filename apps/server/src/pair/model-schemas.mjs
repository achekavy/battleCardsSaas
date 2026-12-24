import Ajv2020 from "ajv/dist/2020.js";
import { TOPICS } from "./situations.mjs";

// Closed response schemas for the Claude adapter of the pair stages.
// They follow the profile rules for strict structured output: only the
// whitelisted keywords, every property required, additionalProperties false,
// "" for a missing optional string and [] for a missing list. They carry no
// names or data of a particular pair: keys offered by the server are checked
// locally after parsing.

export const SCHEMA_KEYWORDS = ["type", "properties", "required", "additionalProperties", "items", "enum", "const", "anyOf"];

export const GAP_CODES = ["missing_data", "conflict", "not_applicable", "no_difference", "no_shared_job", "deal_detail"];
export const VERDICTS = ["supported", "unsupported", "stale", "disputed", "foreign"];
const SIDES = ["seller", "competitor", "both"];
const SECTIONS = [1, 2, 3, 4, 5, 6, 7, 8];

const string = { type: "string" };
const strings = { type: "array", items: string };
const object = (properties) => ({ type: "object", additionalProperties: false, properties, required: Object.keys(properties) });

const part = object({ text: string, supportKeys: strings, calculationKey: string, assumption: string });
const parts = { type: "array", items: part };

const row = (sides) => object({
  section: { type: "integer", enum: SECTIONS },
  key: string,
  side: { type: "string", enum: sides },
  parts,
});

const schemas = {
  brief: object({
    rows: { type: "array", items: row(["seller"]) },
    gaps: {
      type: "array",
      items: object({ section: { type: "integer", enum: SECTIONS }, code: { type: "string", enum: GAP_CODES }, explanation: string, conditionKeys: strings }),
    },
  }),
  pair: object({
    scenarios: { type: "array", items: object({ key: string, supportKeys: strings }) },
    rows: { type: "array", items: row(SIDES) },
    cards: {
      type: "array",
      items: object({
        situationKey: string,
        topic: { type: "string", enum: TOPICS },
        feature: string,
        rowKeys: strings,
        title: string,
        leadSays: strings,
        say: parts,
        points: { type: "array", items: object({ parts }) },
        ask: parts,
      }),
    },
    gaps: {
      type: "array",
      items: object({
        topic: { type: "string", enum: TOPICS },
        feature: string,
        code: { type: "string", enum: GAP_CODES },
        explanation: string,
        conditionKeys: strings,
      }),
    },
  }),
  verify: object({
    reviews: {
      type: "array",
      items: object({
        materialKey: string,
        locator: string,
        fragments: { type: "array", items: object({ text: string, supportKeys: strings, calculationKey: string, verdict: { type: "string", enum: VERDICTS } }) },
        usable: { type: "boolean" },
        problem: string,
      }),
    },
  }),
};

export const MODEL_STAGES = Object.keys(schemas);

const ajv = new Ajv2020({ allErrors: true, strict: true });
const validators = new Map(Object.entries(schemas).map(([stage, schema]) => [stage, ajv.compile(schema)]));

export class ModelResponseError extends TypeError {
  constructor(path, message) {
    super(`Invalid model response at ${path}: ${message}`);
    this.name = "ModelResponseError";
    this.path = path;
  }
}

export function getModelSchema(stage) {
  const schema = schemas[stage];
  if (!schema) throw new TypeError(`Unknown pair stage: ${stage}`);
  return structuredClone(schema);
}

// `allowed` lists what the server offered for this call:
// supportKeys, calculationKeys, assumptionKeys, conditionKeys, rowKeys,
// scenarioKeys, situations: [{ key, topic, feature? }], addresses: [{ materialKey, locator }].
export function validateModelResponse(stage, value, allowed = {}) {
  const validate = validators.get(stage);
  if (!validate) throw new TypeError(`Unknown pair stage: ${stage}`);
  if (!validate(value)) {
    const [first] = validate.errors;
    const extra = first.params.additionalProperty;
    throw new ModelResponseError(`${first.instancePath}${extra ? `/${extra}` : ""}` || "/", first.message);
  }

  const offered = (name) => new Set(allowed[name] ?? []);
  const supports = offered("supportKeys");
  const calculations = offered("calculationKeys");
  const assumptions = offered("assumptionKeys");
  const conditions = offered("conditionKeys");
  const rowKeys = offered("rowKeys");
  const scenarios = offered("scenarioKeys");
  const situations = new Map((allowed.situations ?? []).map((situation) => [situation.key, situation]));
  // A feature key comes from the server, like every other key: the model may
  // name only a feature of an offered situation, even in a gap.
  const features = new Set([...situations.values()].map((situation) => situation.feature).filter(Boolean));
  const addresses = new Set((allowed.addresses ?? []).map(({ materialKey, locator }) => `${materialKey}\u0000${locator}`));

  const known = (set, key, path) => {
    if (!set.has(key)) throw new ModelResponseError(path, "unknown key");
  };
  const checkKeys = (set, keys, path) => keys.forEach((key, index) => known(set, key, `${path}/${index}`));
  const checkParts = (list, path) => list.forEach((entry, index) => {
    const at = `${path}/${index}`;
    if (!entry.text.trim()) throw new ModelResponseError(`${at}/text`, "must not be empty");
    checkKeys(supports, entry.supportKeys, `${at}/supportKeys`);
    if (entry.calculationKey !== "") known(calculations, entry.calculationKey, `${at}/calculationKey`);
    if (entry.assumption !== "") known(assumptions, entry.assumption, `${at}/assumption`);
  });
  const unique = (list, keyOf, path) => {
    const seen = new Set();
    list.forEach((entry, index) => {
      const key = keyOf(entry);
      if (seen.has(key)) throw new ModelResponseError(`${path}/${index}`, "must be unique");
      seen.add(key);
    });
  };

  if (stage === "verify") {
    value.reviews.forEach((review, index) => {
      const at = `/reviews/${index}`;
      known(addresses, `${review.materialKey}\u0000${review.locator}`, at);
      review.fragments.forEach((fragment, position) => {
        if (!fragment.text.trim()) throw new ModelResponseError(`${at}/fragments/${position}/text`, "must not be empty");
        checkKeys(supports, fragment.supportKeys, `${at}/fragments/${position}/supportKeys`);
        if (fragment.calculationKey !== "") known(calculations, fragment.calculationKey, `${at}/fragments/${position}/calculationKey`);
      });
    });
    unique(value.reviews, (review) => `${review.materialKey}\u0000${review.locator}`, "/reviews");
    return value;
  }

  value.rows.forEach((entry, index) => {
    known(rowKeys, entry.key, `/rows/${index}/key`);
    checkParts(entry.parts, `/rows/${index}/parts`);
  });
  unique(value.rows, (entry) => `${entry.section}\u0000${entry.key}\u0000${entry.side}`, "/rows");
  value.gaps.forEach((gap, index) => {
    checkKeys(conditions, gap.conditionKeys, `/gaps/${index}/conditionKeys`);
    if (!gap.explanation.trim()) throw new ModelResponseError(`/gaps/${index}/explanation`, "must not be empty");
    if (stage === "pair" && (gap.feature !== "") !== (gap.topic === "feature")) {
      throw new ModelResponseError(`/gaps/${index}/feature`, "must be set only for the feature topic");
    }
    if (stage === "pair" && gap.feature !== "") known(features, gap.feature, `/gaps/${index}/feature`);
  });
  if (stage === "brief") return value;

  value.scenarios.forEach((scenario, index) => {
    known(scenarios, scenario.key, `/scenarios/${index}/key`);
    checkKeys(supports, scenario.supportKeys, `/scenarios/${index}/supportKeys`);
  });
  value.cards.forEach((card, index) => {
    const at = `/cards/${index}`;
    const situation = situations.get(card.situationKey);
    if (!situation) throw new ModelResponseError(`${at}/situationKey`, "unknown key");
    if (card.topic !== situation.topic) throw new ModelResponseError(`${at}/topic`, "does not match the situation");
    if (card.feature !== (situation.feature ?? "")) throw new ModelResponseError(`${at}/feature`, "does not match the situation");
    checkKeys(rowKeys, card.rowKeys, `${at}/rowKeys`);
    checkParts(card.say, `${at}/say`);
    card.points.forEach((point, position) => checkParts(point.parts, `${at}/points/${position}/parts`));
    checkParts(card.ask, `${at}/ask`);
  });
  unique(value.cards, (card) => card.situationKey, "/cards");
  return value;
}

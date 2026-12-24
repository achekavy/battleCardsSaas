import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";

// Server-side twin of agents/battlecard-generator/scripts/validate.py: the
// original card schema plus the validator's extra rules, without Python.
// Order matches the validator: schema errors first, extra rules only after a
// clean schema pass.
const schemaUrl = new URL("../../../../agents/battlecard-generator/battlecard.schema.json", import.meta.url);
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);
const validateCards = ajv.compile(JSON.parse(readFileSync(schemaUrl, "utf8")));

function schemaIssue(error) {
  const property = error.params.missingProperty ?? error.params.additionalProperty;
  const path = `${error.instancePath}${property === undefined ? "" : `/${property}`}` || "/";
  return `${path} ${error.message}`;
}

// competitorKey is the file stem the validator compares with the first ID part.
// Returns { empty: true, formatErrors: [] } for an empty array: the schema
// allows [], but the set is not ready and must never count as a passed set.
export function checkCardFormat(competitorKey, cards) {
  if (!validateCards(cards)) return { empty: false, formatErrors: validateCards.errors.map(schemaIssue) };
  if (cards.length === 0) return { empty: true, formatErrors: [] };

  const formatErrors = [];
  const seen = new Set();
  cards.forEach((card, index) => {
    const [competitor, topic] = card.id.split(".");
    if (competitor !== competitorKey || topic !== card.topic) {
      formatErrors.push(`/${index}/id does not match the competitor key or topic`);
    }
    if (seen.has(card.id)) formatErrors.push(`/${index}/id is repeated`);
    seen.add(card.id);
    card.sources.forEach((source, position) => {
      if (source.kind !== "public") formatErrors.push(`/${index}/sources/${position}/kind must be public`);
    });
  });
  if (cards.filter((card) => card.topic === "summary").length > 1) formatErrors.push("/ has more than one summary card");
  return { empty: false, formatErrors };
}

import Ajv2020 from "ajv/dist/2020.js";

// Strict answer of the job-fit assessment of one candidate. Keys point into the input only;
// the model gives no URLs and no rank.
export const FIT_VERDICTS = Object.freeze(["direct", "indirect", "narrow", "none", "unclear"]);
const keys = { type: "array", items: { type: "string" } };

export const fitSchema = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    fit: { type: "string", enum: FIT_VERDICTS },
    buyerKeys: keys,
    jobKeys: keys,
    limitKeys: keys,
    evidenceKeys: keys,
    scenario: { type: "string" },
  },
  required: ["fit", "buyerKeys", "jobKeys", "limitKeys", "evidenceKeys", "scenario"],
});

const validateShape = new Ajv2020({ allErrors: true, strict: true }).compile(fitSchema);

export class FitResponseError extends TypeError {
  constructor(path) {
    super(`Invalid fit response at ${path}`);
    this.name = "FitResponseError";
    this.path = path;
  }
}

/** Shape check plus: every key exists in the input and appears once per list. */
export function validateFitResponse(value, allowedKeys) {
  if (!validateShape(value)) throw new FitResponseError(validateShape.errors[0].instancePath || "/");
  for (const field of ["buyerKeys", "jobKeys", "limitKeys", "evidenceKeys"]) {
    const seen = new Set();
    for (const [index, key] of value[field].entries()) {
      if (!allowedKeys.has(key) || seen.has(key)) throw new FitResponseError(`/${field}/${index}`);
      seen.add(key);
    }
  }
  return value;
}

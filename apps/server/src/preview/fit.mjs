import { createHash } from "node:crypto";
import { callModelStage, PairCallError } from "../pair/messages.mjs";
import { fitSchema, validateFitResponse } from "./fit-schema.mjs";

// Does candidate B solve the same buyer job as seller A? One model call per unchanged basis,
// no web; the code then checks every reference and downgrades anything unsupported to `unclear`.

const BUYER = new Set(["product.buyer"]);
const JOB = new Set(["product.job", "feature.action", "integration.action"]);
const LIMIT = new Set(["product.market", "plan.eligibility", "plan.limit", "feature.limit", "feature.requirement", "security.restriction"]);
const CONTEXT = new Set(["product.module", "product.positioning", "product.status"]);
const FIT_PREDICATES = new Set([...BUYER, ...JOB, ...LIMIT, ...CONTEXT]);

export const FIT_INSTRUCTION = [
  "You compare two software products for one buyer job. Use only the facts given; each fact has a key.",
  "Decide whether the candidate replaces the seller for that job:",
  "direct — same buyer and same job; indirect — same buyer and job solved another way;",
  "narrow — a replacement only under a stated limit (region, segment, built-in module): cite the candidate's limiting facts in limitKeys;",
  "none — a different job or buyer: cite the candidate facts that show it in evidenceKeys; unclear — the facts do not decide.",
  "buyerKeys and jobKeys must cite facts of both products. evidenceKeys are the facts that carry the decision.",
  "Same category, shared integrations or similar words prove nothing. Never assume a limit extends to other regions.",
  "scenario: one short sentence, when a buyer would choose between them. No URLs, no ranking, no knowledge beyond the facts.",
].join("\n");

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sideFacts(snapshot, prefix) {
  const facts = snapshot.sections.flatMap((section) => section.facts)
    .filter((fact) => FIT_PREDICATES.has(fact.predicate))
    .map((fact) => ({ fact, sort: canonical([fact.predicate, fact.subject, fact.conditions, fact.claimId]) }))
    .sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
  return facts.map(({ fact }, index) => ({
    key: `${prefix}${index + 1}`,
    fact,
    input: {
      key: `${prefix}${index + 1}`,
      predicate: fact.predicate,
      subject: fact.subject,
      conditions: fact.conditions,
      value: fact.value,
      vendorWording: fact.vendorWording,
    },
  }));
}

/** Model input with local keys, the key index back to versions, and a fingerprint of the basis. */
export function buildFitInput({ seller, candidate, job }) {
  if (typeof job !== "string" || !job.trim()) throw new TypeError("A confirmed buyer job is required");
  const a = sideFacts(seller, "a");
  const b = sideFacts(candidate, "b");
  const input = {
    job,
    seller: { name: seller.name, facts: a.map((entry) => entry.input) },
    candidate: { name: candidate.name, facts: b.map((entry) => entry.input) },
  };
  const index = new Map([
    ...a.map((entry) => [entry.key, { side: "seller", fact: entry.fact }]),
    ...b.map((entry) => [entry.key, { side: "candidate", fact: entry.fact }]),
  ]);
  const fingerprint = createHash("sha256").update(canonical(input)).digest("hex");
  return { input, index, fingerprint };
}

// A fact limited to a region proves nothing outside it, and nothing at all while the context region is unknown.
function appliesTo(fact, region) {
  const own = fact.conditions?.region;
  return !own || (!!region && own.toLowerCase() === region.toLowerCase());
}

function refs(keys, index) {
  return keys.map((key) => {
    const { side, fact } = index.get(key);
    return { side, claimId: fact.claimId, versionId: fact.versionId };
  });
}

/** Code checks of a schema-valid answer. Returns the verified result or `unclear` with a reason. */
export function checkFit(answer, index, { region = null } = {}) {
  const unclear = (reason) => ({ fit: "unclear", reason });
  if (answer.fit === "unclear") return unclear("model_unclear");
  const entries = (keys) => keys.map((key) => index.get(key));
  const fromCandidate = (keys) => entries(keys).some((entry) => entry.side === "candidate");
  // Excluding a candidate also needs a basis: a fact of the candidate itself.
  if (answer.fit === "none") {
    if (!fromCandidate(answer.evidenceKeys)) return unclear("no_evidence");
    return { fit: "none", scenario: answer.scenario, witnesses: { buyer: [], job: [], limit: [], evidence: refs(answer.evidenceKeys, index) }, modules: [] };
  }

  const kindOk = (keys, set) => entries(keys).every(({ fact }) => set.has(fact.predicate));
  if (!kindOk(answer.buyerKeys, BUYER) || !kindOk(answer.jobKeys, JOB) || !kindOk(answer.limitKeys, LIMIT)) {
    return unclear("wrong_key_kind");
  }
  const bothSides = (keys) => ["seller", "candidate"].every((side) => entries(keys).some((entry) => entry.side === side));
  if (!bothSides(answer.buyerKeys)) return unclear("no_buyer_witness");
  if (!bothSides(answer.jobKeys)) return unclear("no_job_witness");
  if (answer.evidenceKeys.length === 0) return unclear("no_evidence");

  const cited = entries([...answer.buyerKeys, ...answer.jobKeys]);
  const witnesses = cited.filter((entry) => entry.side === "candidate");
  if (answer.fit === "narrow") {
    // The reserve condition is a limit of the candidate, not of the seller.
    if (!fromCandidate(answer.limitKeys)) return unclear("narrow_without_limit");
  } else if (cited.some(({ fact }) => !appliesTo(fact, region)) || answer.limitKeys.length > 0) {
    // A full replacement cannot rest on a witness of either side limited to another region or on a stated limit.
    return unclear("limit_not_applied");
  }

  const modules = [...new Set(witnesses.map(({ fact }) => fact.subject?.module).filter(Boolean))].sort();
  return {
    fit: answer.fit,
    scenario: answer.scenario,
    witnesses: {
      buyer: refs(answer.buyerKeys, index),
      job: refs(answer.jobKeys, index),
      limit: refs(answer.limitKeys, index),
      evidence: refs(answer.evidenceKeys, index),
    },
    modules,
  };
}

const INVALID_ANSWER = new Set(["schema_error", "invalid_json", "refusal", "max_tokens", "unexpected_stop_reason", "tool_use"]);

/**
 * Assess one candidate inside a preview. `previous` is the stored result of this candidate;
 * an unchanged basis reuses its answer without a call, checked again against the current fact versions
 * and region. Transport, budget and configuration failures throw.
 */
export async function evaluateFit({ seller, candidate, job, region = null, previous = null, call }) {
  const { input, index, fingerprint } = buildFitInput({ seller, candidate, job });
  if (previous?.fingerprint === fingerprint) {
    if (!previous.answer) return previous;
    return { ...checkFit(previous.answer, index, { region }), fingerprint, callId: previous.callId, answer: previous.answer };
  }
  let answer;
  let callId = null;
  try {
    const result = await callModelStage({
      ...call,
      purpose: "build",
      productId: candidate.productId,
      system: () => FIT_INSTRUCTION,
      schema: () => fitSchema,
      validate: (value) => validateFitResponse(value, index),
      input,
    });
    answer = result.value;
    callId = result.callId;
  } catch (error) {
    if (error instanceof PairCallError && INVALID_ANSWER.has(error.code)) {
      return { fit: "unclear", reason: "invalid_response", fingerprint, callId: error.callId ?? null };
    }
    throw error;
  }
  // The checked answer is kept for reuse; only the verified fields above it are results.
  return { ...checkFit(answer, index, { region }), fingerprint, callId, answer };
}

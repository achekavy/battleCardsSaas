import { createHash } from "node:crypto";
import { getPredicate, lookupTerm, normalizeTermName } from "./catalog.mjs";

const conditionFields = new Set(["region", "customerType", "billing", "currency", "volume"]);
const termKeyPattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const decimalPattern = /^\d+(?:\.\d+)?$/u;
const intervalPattern = /^([[(])([^,]*),([^,]*)([\])])$/u;

function failure(reason, field, value) {
  return { ok: false, reason, field, ...(value === undefined ? {} : { value }) };
}

function sortedFields(fields) {
  return Object.fromEntries(Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)));
}

export function identityKey(productId, predicate, subject, conditions) {
  const identity = [productId, predicate, sortedFields(subject), sortedFields(conditions)];
  return createHash("sha256").update(JSON.stringify(identity), "utf8").digest("hex");
}

function canonicalDecimal(input) {
  if (!decimalPattern.test(input)) return undefined;
  const [digits, fraction = ""] = input.split(".");
  const integer = digits.replace(/^0+(?=\d)/u, "");
  const trimmedFraction = fraction.replace(/0+$/u, "");
  return trimmedFraction ? `${integer}.${trimmedFraction}` : integer;
}

function compareDecimals(left, right) {
  const [leftInteger, leftFraction = ""] = left.split(".");
  const [rightInteger, rightFraction = ""] = right.split(".");
  if (leftInteger.length !== rightInteger.length) return leftInteger.length - rightInteger.length;
  if (leftInteger !== rightInteger) return leftInteger < rightInteger ? -1 : 1;
  const length = Math.max(leftFraction.length, rightFraction.length);
  const a = leftFraction.padEnd(length, "0");
  const b = rightFraction.padEnd(length, "0");
  return a === b ? 0 : a < b ? -1 : 1;
}

export function normalizeVolume(volume) {
  const input = normalizeTermName(volume);
  const point = canonicalDecimal(input);
  if (point !== undefined) return point;

  const interval = intervalPattern.exec(input);
  if (!interval) return undefined;
  const [, start, lowerText, upperText, end] = interval;
  const lower = lowerText.trim();
  const upper = upperText.trim();
  const lowerBound = lower ? canonicalDecimal(lower) : "";
  const upperBound = upper ? canonicalDecimal(upper) : "";
  if (lowerBound === undefined || upperBound === undefined) return undefined;
  if ((!lower && !upper) || (!lower && start !== "(") || (!upper && end !== ")")) {
    return undefined;
  }
  if (lower && upper) {
    const order = compareDecimals(lowerBound, upperBound);
    if (order > 0) return undefined;
    if (order === 0) return start === "[" && end === "]" ? lowerBound : undefined;
  }
  return `${start}${lowerBound},${upperBound}${end}`;
}

function normalizeCurrency(value) {
  const code = normalizeTermName(value).toUpperCase();
  return /^[A-Z]{3}$/u.test(code) ? code : undefined;
}

function termFrom(kind, input, resolveTerm) {
  if (typeof input !== "string" || !normalizeTermName(input)) return undefined;
  const key = lookupTerm(kind, input) ?? resolveTerm?.(kind, input);
  return typeof key === "string" && termKeyPattern.test(key) ? key : undefined;
}

function normalizeSubject(productId, entry, subject, { resolveTerm, resolvePlan }) {
  const normalized = {};
  for (const [field, name] of Object.entries(subject)) {
    if (!entry.allowedSubject.includes(field)) return failure("unexpected_subject", `subject.${field}`, name);
    if (name === undefined || name === "") continue;
    const key = field === "plan"
      ? resolvePlan?.(productId, name)
      : termFrom(field, name, resolveTerm);
    if (typeof key !== "string" || !key.trim()) {
      return failure("unknown_term", `subject.${field}`, name);
    }
    normalized[field] = key;
  }
  return normalized;
}

function normalizeConditions(conditions, { resolveTerm }) {
  const normalized = {};
  for (const [field, input] of Object.entries(conditions)) {
    if (!conditionFields.has(field)) return failure("unexpected_condition", `conditions.${field}`, input);
    if (input === undefined) continue;
    if (typeof input !== "string") return failure("invalid_condition", `conditions.${field}`, input);
    if (!normalizeTermName(input)) continue;

    let value;
    switch (field) {
      case "billing":
        if (input === "monthly" || input === "annual") value = input;
        break;
      case "currency":
        value = normalizeCurrency(input);
        break;
      case "volume":
        value = normalizeVolume(input);
        break;
      default:
        value = termFrom(field, input, resolveTerm);
        if (value === undefined) return failure("unknown_term", `conditions.${field}`, input);
    }
    if (value === undefined) return failure("invalid_condition", `conditions.${field}`, input);
    normalized[field] = value;
  }
  return normalized;
}

function scopeResult(productId, predicate, subject, conditions) {
  return {
    ok: true,
    subject,
    conditions,
    identityKey: identityKey(productId, predicate, subject, conditions),
    subjectTerms: [...new Set(Object.entries(sortedFields(subject))
      .filter(([field]) => field !== "plan")
      .map(([, key]) => key))],
  };
}

export function normalizeScope(productId, predicate, { subject = {}, conditions = {}, section } = {}, resolvers = {}) {
  const entry = getPredicate(predicate);
  if (!entry || (section !== undefined && entry.section !== section)) {
    return failure("unknown_predicate", "predicate", predicate);
  }
  const normalizedSubject = normalizeSubject(productId, entry, subject, resolvers);
  if (normalizedSubject.ok === false) return normalizedSubject;
  const normalizedConditions = normalizeConditions(conditions, resolvers);
  if (normalizedConditions.ok === false) return normalizedConditions;
  return scopeResult(productId, predicate, normalizedSubject, normalizedConditions);
}

export function normalizeClaim(productId, observation, resolvers = {}) {
  const { predicate, value, vendorWording } = observation;
  const entry = getPredicate(predicate);
  if (!entry || entry.section !== observation.section) {
    return failure("unknown_predicate", "predicate", predicate);
  }
  if (["event", "source"].some((type) => entry.valueTypes.includes(type))) {
    return failure("computed_predicate", "predicate", predicate);
  }
  if (!entry.valueTypes.includes(value?.type)) {
    return failure("unexpected_value_type", "value.type", value?.type);
  }

  const scope = normalizeScope(productId, predicate, observation, resolvers);
  if (!scope.ok) return scope;
  const { subject, conditions } = scope;
  for (const field of entry.requiredSubject) {
    if (!Object.hasOwn(subject, field)) return failure("missing_subject", `subject.${field}`);
  }

  const normalizedValue = { ...value };
  if (value.type === "money" || value.type === "quantity") {
    if (!Number.isFinite(value.amount)) return failure("invalid_amount", "value.amount", value.amount);
    const unit = termFrom("meter", value.unit, resolvers.resolveTerm);
    if (!unit) return failure("unknown_term", "value.unit", value.unit);
    normalizedValue.amount = value.amount === 0 ? 0 : value.amount;
    normalizedValue.unit = unit;
  }
  if (value.type === "money") {
    const currency = typeof value.currency === "string" && normalizeCurrency(value.currency);
    if (!currency) return failure("invalid_currency", "value.currency", value.currency);
    if (conditions.currency && conditions.currency !== currency) {
      return failure("currency_mismatch", "conditions.currency", conditions.currency);
    }
    normalizedValue.currency = currency;
    conditions.currency = currency;
  }
  if (value.type === "availability" && value.state === "conditional" && !value.condition?.trim()) {
    return failure("missing_condition", "value.condition");
  }
  if (conditions.volume && !subject.meter) {
    return failure("missing_volume_meter", "subject.meter");
  }

  return {
    ...scopeResult(productId, predicate, subject, conditions),
    value: normalizedValue,
    vendorWording,
  };
}

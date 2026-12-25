import { seedTerms } from "../catalog/catalog.mjs";
import { normalizeClaim } from "../catalog/normalize.mjs";

const sourcesForRules = new Set(["pricing", "terms", "docs", "changelog", "security"]);
const commercialSources = new Set(["pricing", "terms"]);
const opinionAuthors = new Set(["customer", "analyst", "reviewer", "media"]);
const termIndex = new Map(seedTerms.map((term) => [`${term.kind}:${term.key}`, term]));

const exclusion = /\b(?:not (?:available|included|supported|offered|enabled)|unavailable|unsupported|disabled|discontinued|does not (?:include|offer|support|allow)|cannot|can.t (?:create|send|use|export|connect)|do(?:es)? not (?:create|send|export)|no longer (?:available|supported|includes?|supports?|creates?))\b/iu;
const aspiration = /\b(?:aim|strive|hope|intend|target|try)\s+to\b/iu;
const available = /\b(?:can|available|includ(?:e|es|ed)|support(?:s|ed)?|offer(?:s|ed)?|provide(?:s|d)?|sync(?:s|ed|ing)?|click|enable|allows?|integrates?)\b/iu;
const standardSla = /\b(?:guarantee[ds]?|will respond within|service[ -]level agreement|sla)\b/iu;
const closedPrice = /\b(?:pric(?:e|es|ing)\s+(?:(?:is|are)\s+)?(?:available\s+)?on request|(?:request|contact (?:us|sales) for|ask (?:us|sales) for) (?:a quote|a price|pricing)|custom (?:pricing|quote))\b/iu;
const lowerBound = /\b(?:from|starts?\s+at|starting\s+(?:at|from)|as low as|at least)\s+(?:(?:[A-Z]{3}\s*)?[\p{Sc}]\s*\d|[A-Z]{3}\s+\d|\d+(?:[.,]\d+)?\s+[A-Z]{3}\b)/iu;
const preservedBound = /\b(?:from|starts?\s+at|starting\s+(?:at|from)|as low as|at least)\b/iu;
const discount = /\b(?:discount|off|saves?|saving[s]?)\b/iu;
const periods = {
  day: /\b(?:per|each|every|a)\s+day\b|\/\s*day\b|\bdaily\b/iu,
  month: /\b(?:per|each|every|a)\s+month\b|\/\s*(?:month|mo)\b|\bmonthly (?:rate|price)\b/iu,
  year: /\b(?:per|each|every|a)\s+year\b|\/\s*(?:year|yr)\b|\b(?:annual|yearly) (?:rate|price)\b/iu,
  one_time: /\b(?:once|one[ -]time|one[ -]off)\b/iu,
};
const billingPhrases = {
  annual: /\b(?:billed annually|billed yearly|billed (?:once )?per year|annual(?: |-)billing|annual payment|paid annually|paid yearly|pay annually|pay yearly|annual subscription)\b/iu,
  monthly: /\b(?:billed monthly|billed (?:once )?per month|monthly(?: |-)billing|monthly payment|paid monthly|pay monthly|monthly subscription|month[ -]to[ -]month)\b/iu,
};
const actionPhrases = {
  "create-in": /\b(?:creat(?:e|es|ed|ing)|add(?:s|ed|ing)?\s+(?:an?\s+)?new)\b/iu,
  "send-to": /\b(?:send(?:s|ing)?|sent|push(?:es|ed|ing)?)\b/iu,
  "read-from": /\b(?:read(?:s|ing)?|fetch(?:es|ed|ing)?|retriev(?:e|es|ed|ing))\b/iu,
  "update-in": /\bupdat(?:e|es|ed|ing)\b/iu,
  "import-from": /\bimport(?:s|ed|ing)?\b/iu,
  export: /\bexport(?:s|ed|ing)?\b/iu,
  sync: /\bsync(?:s|ed|ing|hroni[sz]e[sd]?)?\b/iu,
};
const modePhrases = {
  manual: /\b(?:manual(?:ly)?|when (?:a |the )?user clicks|when you click|on click)\b/iu,
  automatic: /\bautomatic(?:ally)?\b/iu,
};
const explicitCurrency = {
  USD: "USD|US\\s*\\$|U\\.S\\. dollars?",
  EUR: "EUR|€|euros?",
  GBP: "GBP|(?<![\\p{L}])£|pounds? sterling",
  CAD: "CAD|CA\\s*\\$|C\\$|Canadian dollars?",
  AUD: "AUD|AU\\s*\\$|A\\$|Australian dollars?",
};
const currencyAmount = "[+-]?(?:\\d{1,3}(?:[,.\\u00a0\\u202f ]\\d{3})+|\\d+)(?:[.,]\\d+)?";

function escaped(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function words(text, value) {
  if (typeof value !== "string" || !value.trim()) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped(value.trim()).replace(/\s+/gu, "\\s+")}(?![\\p{L}\\p{N}])`, "iu").test(text);
}

function containsTerm(text, kind, key, original) {
  const term = termIndex.get(`${kind}:${key}`);
  const names = term ? [term.label, ...term.aliases, original] : [original, key];
  return names.some((name) => words(text, name));
}

function inScope(scope, section, predicate) {
  if (scope === undefined) return true;
  const numeric = scope.filter((item) => /^[1-9]$/u.test(item));
  const predicates = scope.filter((item) => !/^[1-9]$/u.test(item));
  return scope.length > 0 && (!numeric.length || numeric.includes(String(section))) &&
    (!predicates.length || predicates.includes(predicate));
}

function approvedClaimId(claimId, expected, productId, key) {
  if (claimId === undefined) return true;
  if (typeof expected === "string") return expected === claimId;
  return expected?.id === claimId && expected.productId === productId && expected.identityKey === key;
}

function allowableSource(productId, observation, item, isOfficial) {
  const official = isOfficial?.(productId, item) ?? item.isOfficial === true;
  switch (observation.kind) {
    case "rule":
      return official && sourcesForRules.has(item.materialType) &&
        (!observation.predicate.startsWith("plan.price") || commercialSources.has(item.materialType));
    case "vendor_claim":
      return official && item.authorType === "vendor" && item.materialType !== "case_study";
    case "customer_experience":
      return (item.materialType === "case_study" && ["vendor", "customer"].includes(item.authorType)) ||
        item.authorType === "customer" && item.materialType !== "review";
    case "opinion":
      return opinionAuthors.has(item.authorType) && item.materialType !== "case_study";
    default:
      return false;
  }
}

function parsedNumber(token) {
  const digits = token.replace(/[\u00a0\u202f ]/gu, "");
  if (/^[+-]?\d{1,3}(?:,\d{3})+(?:\.\d+)?$/u.test(digits)) return Number(digits.replaceAll(",", ""));
  if (/^[+-]?\d{1,3}(?:\.\d{3})+,\d+$/u.test(digits)) {
    return Number(digits.replaceAll(".", "").replace(",", "."));
  }
  return Number(digits.replace(",", "."));
}

// Other currencies written with a dollar sign. A bare "$" means USD only when none of them is present.
const otherDollar = /\b(?:CAD|AUD|NZD|SGD|HKD|MXN|ARS|CLP|COP|TWD)\b|\b(?:CA|AU|NZ|S|HK|MX|NT)\s*\$|\bC\$|\bA\$|\b(?:Canadian|Australian|New Zealand|Singapore|Hong Kong) dollars?\b/iu;

function hasMoney(text, { amount, currency }) {
  let marker = explicitCurrency[currency] ?? escaped(currency);
  if (currency === "USD" && !otherDollar.test(text)) marker = `${marker}|(?<![\\p{L}])\\$`;
  const pattern = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:(?:${marker})\\s*(${currencyAmount})|(${currencyAmount})\\s*(?:${marker}))(?![\\p{L}\\p{N}]|[.,]\\d)`,
    "giu",
  );
  return Array.from(text.matchAll(pattern), (match) => parsedNumber(match[1] ?? match[2])).includes(amount);
}

function hasQuantity(text, { amount, unit }) {
  const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${currencyAmount}(?![\\p{L}\\p{N}])`, "gu");
  return Array.from(text.matchAll(pattern)).some((match) => parsedNumber(match[0]) === amount &&
    containsTerm(text.slice(match.index + match[0].length, match.index + match[0].length + 28), "meter", unit));
}

function hasDate(text, date) {
  const timestamp = Date.parse(`${date}T00:00:00Z`);
  if (!Number.isFinite(timestamp)) return false;
  const namedDate = new Intl.DateTimeFormat("en-US", {
    timeZone: "UTC", year: "numeric", month: "long", day: "numeric",
  }).format(timestamp);
  return words(text, date) || words(text, namedDate);
}

function qualifierIssue(text, observation, normalized) {
  const { subject, conditions } = normalized;
  if (subject.plan && !words(text, observation.subject.plan)) return "plan_not_supported";
  // Every word of the subject is part of the claim key, so the quote must name each of them.
  for (const field of ["module", "capability", "system", "object", "method", "document", "channel"]) {
    if (subject[field] && !containsTerm(text, field, subject[field], observation.subject[field])) {
      return "subject_not_supported";
    }
  }
  if (subject.meter && !containsTerm(text, "meter", subject.meter, observation.subject.meter)) return "unit_not_supported";
  if (subject.action && !supportsAction(text, subject.action, observation.subject.action)) return "action_not_supported";
  if (subject.mode && !supportsMode(text, subject.mode, observation.subject.mode)) return "mode_not_supported";
  if (conditions.region && !containsTerm(text, "region", conditions.region, observation.conditions.region)) {
    return "region_not_supported";
  }
  if (conditions.customerType && !containsTerm(text, "customerType", conditions.customerType, observation.conditions.customerType)) {
    return "customer_type_not_supported";
  }
  if (conditions.billing && !billingPhrases[conditions.billing].test(text)) return "billing_not_supported";
  if (conditions.volume && !words(text, observation.conditions.volume) && !words(text, conditions.volume)) {
    return "volume_not_supported";
  }
  for (const date of [observation.effectiveFrom, observation.effectiveTo]) {
    if (date && !hasDate(text, date)) return "date_not_supported";
  }

  const limitations = observation.limitations?.trim();
  if (limitations) {
    const displayed = [
      observation.vendorWording, observation.value.text, observation.value.condition,
      ...Object.values(observation.conditions), ...Object.values(observation.subject),
    ].filter(Boolean).join(" ");
    if (!words(text, limitations) || !words(displayed, limitations)) return "limitation_not_supported";
  }
  return null;
}

function supportsAction(text, action, original) {
  return actionPhrases[action]?.test(text) || containsTerm(text, "action", action, original);
}

function supportsMode(text, mode, original) {
  return modePhrases[mode]?.test(text) || containsTerm(text, "mode", mode, original);
}

function actionIssue(text, observation, { subject }) {
  if (!observation.predicate.startsWith("integration.") && !observation.predicate.startsWith("feature.")) return null;
  for (const field of ["system", "object", "capability", "method"]) {
    if (subject[field] && !containsTerm(text, field, subject[field], observation.subject[field])) {
      return "action_not_supported";
    }
  }
  if (subject.action && !supportsAction(text, subject.action, observation.subject.action)) return "action_not_supported";
  if (subject.mode && !supportsMode(text, subject.mode, observation.subject.mode)) return "mode_not_supported";
  if (subject.object && subject.action) {
    const passages = text.split(/(?<=[.!?])\s+|[\n;]/u);
    const matchesObjectAction = passages.some((passage) =>
      containsTerm(passage, "object", subject.object, observation.subject.object) &&
      supportsAction(passage, subject.action, observation.subject.action) &&
      (!subject.mode || supportsMode(passage, subject.mode, observation.subject.mode)));
    if (!matchesObjectAction) return "action_not_supported";
  }
  return null;
}

function valueIssue(text, observation, normalized) {
  const { value, conditions } = normalized;
  if (observation.kind === "rule" && aspiration.test(text)) return "aspiration_not_rule";
  if (observation.predicate === "support.sla" && (observation.kind !== "rule" || !standardSla.test(text))) {
    return "missing_sla_guarantee";
  }
  if (observation.predicate === "plan.discount" && !discount.test(text)) return "discount_not_supported";

  switch (value.type) {
    case "closed_price":
      return closedPrice.test(text) ? null : "closed_price_not_supported";
    case "money":
      if (!hasMoney(text, value)) return "amount_or_currency_not_supported";
      if (!containsTerm(text, "meter", value.unit, observation.value.unit)) return "unit_not_supported";
      if (!periods[value.period].test(text)) return "period_not_supported";
      if (!conditions.billing && Object.values(billingPhrases).some((pattern) => pattern.test(text))) {
        return "missing_billing_condition";
      }
      if (lowerBound.test(text) && !preservedBound.test(observation.vendorWording)) return "missing_price_bound";
      return null;
    case "quantity":
      if (!hasQuantity(text, value)) return "quantity_not_supported";
      return !value.period || periods[value.period].test(text) ? null : "period_not_supported";
    case "availability":
      if ((value.state === "excluded") !== exclusion.test(text)) return "availability_not_supported";
      if (value.state !== "excluded" && !available.test(text)) return "availability_not_supported";
      if (value.state === "conditional" && !words(text, value.condition)) return "condition_not_supported";
      return null;
    case "date":
      return hasDate(text, value.date) ? null : "date_not_supported";
    default:
      return null;
  }
}

function evidenceGroups(items) {
  const groups = new Map();
  for (const item of items) {
    const key = JSON.stringify([item.url, item.observedAt]);
    const group = groups.get(key) ?? [];
    group.push(item.quote);
    groups.set(key, group);
  }
  return groups.values();
}

// Quote checks are conservative. Intake supplies the product, scope and read provenance.
export function checkClaim(productId, observation, evidenceMap, options = {}) {
  const { resolveTerm, resolvePlan, isOfficial, allowedScope, expectedClaimId, getAttemptScope } = options;
  const normalized = normalizeClaim(productId, observation, { resolveTerm, resolvePlan });
  if (!normalized.ok) {
    return { ok: false, reason: normalized.reason, field: normalized.field };
  }

  const { evidenceKeys, section, predicate, kind, effectiveFrom, effectiveTo } = observation;
  if (!approvedClaimId(observation.claimId, expectedClaimId, productId, normalized.identityKey)) {
    return { ok: false, reason: "claim_id_mismatch", field: "claimId" };
  }
  if (effectiveFrom && effectiveTo && effectiveTo < effectiveFrom) return { ok: false, reason: "invalid_effective_range" };
  if (!evidenceKeys?.length) return { ok: false, reason: "missing_evidence" };

  const evidence = [];
  for (const key of evidenceKeys) {
    const item = evidenceMap.get(key);
    if (!item?.quote?.trim()) return { ok: false, reason: "missing_evidence" };
    const scope = item.scope ?? getAttemptScope?.(item.attemptKey);
    if (!inScope(scope, section, predicate)) return { ok: false, reason: "out_of_scope" };
    if (!allowableSource(productId, observation, item, isOfficial)) {
      return { ok: false, reason: "unsupported_source" };
    }
    evidence.push(item);
  }

  const scoped = typeof allowedScope === "function"
    ? allowedScope(observation, normalized, evidence)
    : inScope(allowedScope, section, predicate);
  if (!scoped) return { ok: false, reason: "out_of_scope" };

  for (const quotes of evidenceGroups(evidence)) {
    const text = quotes.join("\n");
    const reason = qualifierIssue(text, observation, normalized) ||
      actionIssue(text, observation, normalized) || valueIssue(text, observation, normalized);
    if (reason) return { ok: false, reason };
  }

  return {
    ...normalized, kind, evidence, ...(effectiveFrom && { effectiveFrom }), ...(effectiveTo && { effectiveTo }),
  };
}

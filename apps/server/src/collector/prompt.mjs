import { readFileSync } from "node:fs";
import { getPredicate, listQuestions, seedTerms } from "../catalog/catalog.mjs";
import common from "../contracts/common.schema.json" with { type: "json" };
import { validateResearchTask } from "../contracts/validate.mjs";
import { alternativesInstruction } from "./alternatives.mjs";
import { getDraftSchema } from "./draft-schema.mjs";

const instruction = readFileSync(new URL(
  "../../../../agents/battlecard-generator/product-research.md", import.meta.url,
), "utf8");
const subjectFields = Object.keys(common.$defs.subject.properties);
const conditionFields = Object.keys(common.$defs.conditions.properties);
const catalog = listQuestions({ includeDetails: true }).filter(({ section }) => section !== 9);
const modeInstructions = {
  identify: "Исследуй только идентичность продуктов по переданному адресу.",
  research: "Проверь только вопросы и разделы из входа. Раздел 9 рассчитает код.",
  question: "Проверь только перечисленные вопросы и их условия.",
  recheck: "Перечитай только перечисленные источники. Веб-поиск в этом режиме не используется.",
};

function requiredText(value, field) {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`Missing public ${field}`);
  return value;
}

function pickStrings(source, fields) {
  return Object.fromEntries(fields
    .filter((field) => typeof source?.[field] === "string" && source[field] !== "")
    .map((field) => [field, source[field]]));
}

function relevantTerms(rows, subjects) {
  const kinds = new Set(rows.flatMap(({ allowedSubject }) => allowedSubject));
  if (rows.some(({ section }) => section >= 2 && section <= 7)) {
    kinds.add("region");
    kinds.add("customerType");
  }
  for (const { subject, conditions } of subjects) {
    for (const kind of [...Object.keys(subject), ...Object.keys(conditions)]) kinds.add(kind);
  }
  return seedTerms
    .filter(({ kind }) => kinds.has(kind))
    .map(({ kind, key, label, aliases }) => ({ kind, key, label, aliases }));
}

function publicQuestions(requestedIds, questions) {
  const byId = new Map(questions.map((question) => [question.questionId, question]));
  return requestedIds.map((questionId) => {
    const row = byId.get(questionId);
    if (!row || !Number.isInteger(row.section) || row.section < 1 || row.section > 9) {
      throw new TypeError("Requested public question is unavailable");
    }
    return {
      questionId,
      text: requiredText(row.text, "question text"),
      section: row.section,
      ...(getPredicate(row.predicate)?.section === row.section && { predicate: row.predicate }),
      subject: pickStrings(row.subject, subjectFields),
      conditions: pickStrings(row.conditions, conditionFields),
    };
  }).filter(({ section }) => section !== 9);
}

function publicClaims(claims, sourceUrls) {
  return claims.flatMap((claim) => {
    const row = getPredicate(claim.predicate);
    if (!row || row.section === 9 || row.section !== claim.section) return [];

    const evidence = claim.evidence
      .filter(({ url }) => sourceUrls.has(url))
      .map(({ url, quote }) => ({ url, quote: requiredText(quote, "recheck quote") }));
    if (!evidence.length) return [];

    const variant = common.$defs.value.anyOf.find(({ properties }) => properties.type.const === claim.value?.type);
    if (!variant) throw new TypeError("Unknown public claim value");
    const value = pickStrings(claim.value, Object.keys(variant.properties));
    if (typeof claim.value.amount === "number" && Number.isFinite(claim.value.amount)) value.amount = claim.value.amount;

    return [{
      claimId: requiredText(claim.claimId, "claim ID"),
      section: claim.section,
      predicate: claim.predicate,
      subject: pickStrings(claim.subject, subjectFields),
      conditions: pickStrings(claim.conditions, conditionFields),
      value,
      ...pickStrings(claim, ["vendorWording", "kind", "limitations", "effectiveFrom", "effectiveTo"]),
      evidence,
    }];
  });
}

// publicData is projected from the already verified public profile in the worker.
export function buildCollectorPrompt(task, publicData = {}) {
  validateResearchTask(task);
  const { mode } = task;
  const draftSchema = getDraftSchema(mode);
  const system = `${instruction}\n${modeInstructions[mode]}${alternativesInstruction(task)}`;
  if (mode === "identify") {
    return { instruction: system, input: { mode, target: { url: task.target.url } }, draftSchema };
  }

  const { product, questions = [], claims = [], plans = [] } = publicData;
  const name = requiredText(product?.name, "product name");
  const input = { mode, product: { name } };

  if (mode === "recheck") {
    input.sources = task.sources.map(({ url }) => ({ url }));
    const sourceUrls = new Set(input.sources.map(({ url }) => url));
    input.claims = publicClaims(claims, sourceUrls);
    input.terms = relevantTerms(input.claims.map(({ predicate }) => getPredicate(predicate)), input.claims);
  } else {
    input.product.urls = product.urls.map((url) => requiredText(url, "product URL"));
    input.plans = plans.map((plan) => requiredText(plan, "plan name"));
    input.questions = publicQuestions(task.questionIds ?? [], questions);
    if (mode === "question" && !input.questions.length) {
      throw new TypeError("No public collector questions in the requested scope");
    }
    const sections = new Set(task.sections);
    const predicates = new Set(input.questions.map(({ predicate }) => predicate));
    const rows = catalog.filter(({ section, predicate }) => sections.has(section) || predicates.has(predicate));
    input.checklist = rows.map(({ section, predicate, question, requiredSubject, valueTypes }) =>
      ({ section, predicate, question, requiredSubject, valueTypes }));
    input.terms = relevantTerms(rows, input.questions);
  }

  return { instruction: system, input, draftSchema };
}

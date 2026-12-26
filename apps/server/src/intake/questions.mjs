import { randomUUID } from "node:crypto";
import { getPredicate, listQuestions } from "../catalog/catalog.mjs";
import { identityKey, normalizeScope } from "../catalog/normalize.mjs";
import { validateResearchQuestion } from "../contracts/validate.mjs";

const subjectLabels = {
  plan: "plan",
  module: "module",
  capability: "capability",
  system: "system",
  object: "object",
  action: "action",
  mode: "mode",
  method: "method",
  meter: "unit",
  document: "document",
  channel: "channel",
};
const conditionLabels = {
  region: "region",
  customerType: "customer type",
  billing: "billing period",
  currency: "currency",
  volume: "volume",
};
const askSuffix = {
  availability: " Is it available?",
  plans: " Which plans apply?",
  value: " What value applies?",
  conditions: " What conditions or exceptions apply?",
};
const termConditions = new Set(["region", "customerType"]);

export class PublicQuestionError extends Error {
  constructor(code, field) {
    super(`Public question rejected (${code})`);
    this.name = "PublicQuestionError";
    this.code = code;
    if (field) this.field = field;
  }
}

export function defaultQuestionAsk(entry) {
  return entry.valueTypes.length === 1 && entry.valueTypes[0] === "availability"
    ? "availability"
    : "value";
}

function describe(fields, values) {
  return Object.entries(fields).flatMap(([field, label]) =>
    Object.hasOwn(values, field) ? [`${label} ${values[field]}`] : []);
}

// Internal records use canonical keys. Labels are supplied only for the canonical scope.
export function makeQuestion({
  productId, section, predicate, subject = {}, conditions = {}, ask,
}, labels = {}) {
  const entry = getPredicate(predicate);
  if (!entry || entry.section !== section) throw new PublicQuestionError("unknown_predicate", "predicate");

  const defaultAsk = defaultQuestionAsk(entry);
  const actualAsk = ask ?? defaultAsk;
  if (!Object.hasOwn(askSuffix, actualAsk)) throw new PublicQuestionError("unknown_ask", "ask");
  const scope = [
    ...describe(subjectLabels, labels.subject ?? {}),
    ...describe(conditionLabels, labels.conditions ?? {}),
  ];
  const request = actualAsk === defaultAsk ? "" : askSuffix[actualAsk];
  const automaticCompany = predicate === "integration.action" && actualAsk === "plans"
    && subject.object === "company" && subject.action === "create-in" && subject.mode === "automatic"
    && labels.subject?.system && Object.keys(subject).length === 4 && Object.keys(conditions).length === 0;
  const text = automaticCompany
    ? `On which plans can a company be created automatically in ${labels.subject.system}?`
    : `${entry.question}${request}${scope.length ? ` For ${scope.join(", ")}.` : ""}`;
  const key = identityKey(productId, predicate, subject, conditions);

  return {
    productId, section, predicate, subject, conditions, ask: actualAsk,
    questionKey: `${key}:${section}:${actualAsk}`,
    text,
  };
}

export function listInitialQuestions(productId) {
  return listQuestions().map(({ section, predicate }) => makeQuestion({ productId, section, predicate }));
}

export function checkQuestionShape(request) {
  try {
    validateResearchQuestion(request);
  } catch (error) {
    if (error.name !== "ContractError") throw error;
    // Contract errors must not disclose fields or values sent from a workspace.
    throw new PublicQuestionError("invalid_shape");
  }
}

export async function prepareResearchQuestion(request, { getTerm, getPlan, hasPublicVolume } = {}) {
  checkQuestionShape(request);
  const { productId, section, predicate, subject, conditions = {}, ask } = request;
  const entry = getPredicate(predicate);
  if (!entry || entry.section !== section) throw new PublicQuestionError("unknown_predicate", "predicate");
  if (section === 9) throw new PublicQuestionError("computed_question", "predicate");
  if (entry.detail && !subject.capability) throw new PublicQuestionError("missing_capability", "subject.capability");

  const terms = new Map();
  const labels = { subject: {}, conditions: {} };
  for (const [field, value] of Object.entries(subject)) {
    if (!entry.allowedSubject.includes(field)) {
      throw new PublicQuestionError("unexpected_subject", `subject.${field}`);
    }
    if (field === "plan") {
      const plan = await getPlan?.(productId, value);
      if (plan?.id !== value || !plan.name?.trim()) throw new PublicQuestionError("unknown_plan", "subject.plan");
      labels.subject.plan = plan.name;
    } else {
      const term = await getTerm?.(field, value);
      if (term?.key !== value || !term.label?.trim()) {
        throw new PublicQuestionError("unknown_term", `subject.${field}`);
      }
      terms.set(field, term.key);
      labels.subject[field] = term.label;
    }
  }

  for (const [field, value] of Object.entries(conditions)) {
    if (!termConditions.has(field)) continue;
    const term = await getTerm?.(field, value);
    if (term?.key !== value || !term.label?.trim()) {
      throw new PublicQuestionError("unknown_term", `conditions.${field}`);
    }
    terms.set(field, term.key);
    labels.conditions[field] = term.label;
  }

  const scope = normalizeScope(productId, predicate, { section, subject, conditions }, {
    resolvePlan: () => subject.plan,
    resolveTerm: (kind) => terms.get(kind),
  });
  if (!scope.ok) throw new PublicQuestionError(scope.reason, scope.field);
  for (const field of Object.keys(conditions)) {
    const value = scope.conditions[field];
    if (value === undefined) throw new PublicQuestionError("invalid_condition", `conditions.${field}`);
    // A volume must come from a scale the product already publishes, never from a deal.
    if (field === "volume" && !(await hasPublicVolume?.(productId, scope.subject.meter, value))) {
      throw new PublicQuestionError("unknown_condition", "conditions.volume");
    }
    labels.conditions[field] ??= value;
  }

  return makeQuestion({
    productId, section, predicate, subject: scope.subject, conditions: scope.conditions, ask,
  }, labels);
}

// Insert or reuse a question by its public key. Under READ COMMITTED a concurrent insert
// of the same key waits for the other transaction, then the follow-up SELECT sees its row.
export async function saveQuestion(tx, question, { createId = randomUUID, createdAt = new Date() } = {}) {
  const { rows } = await tx.query(`
    INSERT INTO kb.question (id, product_id, section, predicate, subject, conditions, text, ask, question_key, created_at)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (question_key) DO NOTHING
    RETURNING id
  `, [
    createId(), question.productId, question.section, question.predicate,
    question.subject, question.conditions, question.text, question.ask, question.questionKey, createdAt,
  ]);
  if (rows.length) return rows[0].id;
  const existing = await tx.query("SELECT id FROM kb.question WHERE question_key = $1", [question.questionKey]);
  return existing.rows[0].id;
}

// Called by product registration inside its transaction.
export async function createInitialQuestions(tx, productId, options) {
  const ids = [];
  for (const question of listInitialQuestions(productId)) {
    ids.push(await saveQuestion(tx, question, options));
  }
  return ids;
}

const fixedConditionFields = new Set(["billing", "currency", "volume"]);

// Public labels for canonical subject and condition keys, from the dictionary and the product's plans.
export async function questionLabels(tx, productId, subject, conditions) {
  const labels = { subject: {}, conditions: {} };
  for (const [field, key] of Object.entries(subject)) {
    const { rows } = field === "plan"
      ? await tx.query("SELECT name AS label FROM kb.plan WHERE id = $1 AND product_id = $2", [key, productId])
      : await tx.query("SELECT label FROM kb.term WHERE kind = $1 AND key = $2", [field, key]);
    if (rows[0]) labels.subject[field] = rows[0].label;
  }
  for (const [field, value] of Object.entries(conditions)) {
    if (fixedConditionFields.has(field)) {
      labels.conditions[field] = value;
      continue;
    }
    const { rows } = await tx.query("SELECT label FROM kb.term WHERE kind = $1 AND key = $2", [field, value]);
    labels.conditions[field] = rows[0]?.label ?? value;
  }
  return labels;
}

// The question in the exact context of a claim: a variant of the general catalog question.
export async function claimQuestion(tx, claim, options) {
  const labels = await questionLabels(tx, claim.productId, claim.subject, claim.conditions);
  const question = makeQuestion({
    productId: claim.productId, section: claim.section, predicate: claim.predicate,
    subject: claim.subject, conditions: claim.conditions,
  }, labels);
  return saveQuestion(tx, question, options);
}

// After versions of a batch are written: each claim with a usable version answers its question.
// question_answered is signalled once, and not when "new" or "conflict_resolved" already said it.
export async function markAnswered(tx, claimIds, changes, { recordedAt = new Date(), createId = randomUUID } = {}) {
  const { recordChange } = await import("./changes.mjs");
  const signals = [];
  for (const claimId of [...new Set(claimIds)].sort()) {
    const { rows: [claim] } = await tx.query(`
      SELECT c.*, v.id AS version_id, array_agg(DISTINCT o.evidence_id) AS evidence_ids
      FROM kb.claim c JOIN kb.claim_version v ON v.claim_id = c.id AND v.status = 'active'
      JOIN kb.observation o ON o.version_id = v.id
      WHERE c.id = $1 GROUP BY c.id, v.id ORDER BY v.id LIMIT 1
    `, [claimId]);
    if (!claim) continue;
    const scope = {
      productId: claim.product_id, section: claim.section, predicate: claim.predicate,
      subject: claim.subject, conditions: claim.conditions,
    };
    const questionId = await claimQuestion(tx, scope, { createId, createdAt: recordedAt });
    const { rows: [question] } = await tx.query("SELECT status, text FROM kb.question WHERE id = $1 FOR UPDATE", [questionId]);
    if (question.status === "answered") continue;
    await tx.query("UPDATE kb.question SET status = 'answered' WHERE id = $1", [questionId]);
    await tx.query(`
      INSERT INTO kb.question_history (id, question_id, recorded_at, status, text, evidence_ids)
      VALUES ($1, $2, $3, 'answered', $4, $5)
    `, [createId(), questionId, recordedAt, question.text, claim.evidence_ids]);
    const said = changes.some((change) => change.claimId === claimId && ["new", "conflict_resolved"].includes(change.kind));
    if (said) continue;
    const { rows: [terms] } = await tx.query(
      "SELECT subject_terms FROM kb.fact_change WHERE claim_id = $1 AND subject_terms IS NOT NULL ORDER BY detected_at DESC LIMIT 1",
      [claimId],
    );
    signals.push(await recordChange(tx, {
      kind: "question_answered", productId: claim.product_id, claimId, currentVersionId: claim.version_id,
      section: claim.section, predicate: claim.predicate, subjectTerms: terms?.subject_terms ?? undefined,
      detectedAt: new Date(recordedAt).toISOString(),
    }, { createId }));
  }
  return signals;
}

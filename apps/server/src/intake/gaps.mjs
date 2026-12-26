import { createHash, randomUUID } from "node:crypto";
import { getPredicate, normalizeTermName } from "../catalog/catalog.mjs";
import { normalizeScope } from "../catalog/normalize.mjs";
import { findTerm } from "../db/terms.mjs";
import { claimQuestion, saveQuestion } from "./questions.mjs";

function fingerprint(text) {
  return createHash("sha256").update(normalizeTermName(text)).digest("hex").slice(0, 32);
}

async function resolvers(tx, productId, gap) {
  const terms = new Map();
  for (const [field, name] of Object.entries(gap.subject ?? {})) {
    if (field === "plan" || typeof name !== "string") continue;
    const term = await findTerm(tx, field, name).catch(() => undefined);
    if (term) terms.set(`${field}:${normalizeTermName(name)}`, term.key);
  }
  for (const field of ["region", "customerType"]) {
    const name = gap.conditions?.[field];
    if (typeof name !== "string") continue;
    const term = await findTerm(tx, field, name).catch(() => undefined);
    if (term) terms.set(`${field}:${normalizeTermName(name)}`, term.key);
  }
  const { rows: plans } = await tx.query("SELECT id, name, former_names FROM kb.plan WHERE product_id = $1", [productId]);
  return {
    resolveTerm: (kind, name) => terms.get(`${kind}:${normalizeTermName(name)}`),
    resolvePlan: (_, name) => plans.find((plan) => [plan.name, ...plan.former_names]
      .some((label) => normalizeTermName(label) === normalizeTermName(name)))?.id,
  };
}

// The question a gap is about: its structural variant, or a separate one for the section that
// keeps a fingerprint of the public text. Free wording never closes a catalog question.
async function questionFor(tx, productId, gap, createId, createdAt) {
  // Section 9 is computed from evidence links; no gap, structural or not, adds a question there.
  if (gap.section === 9) return { reason: "computed_question" };
  if (gap.predicate) {
    const entry = getPredicate(gap.predicate);
    if (!entry || entry.section !== gap.section) return { reason: "unknown_predicate" };
    if (entry.valueTypes.includes("source")) return { reason: "computed_question" };
    const scope = normalizeScope(productId, gap.predicate, { section: gap.section, subject: gap.subject, conditions: gap.conditions },
      await resolvers(tx, productId, gap));
    if (!scope.ok) return { reason: scope.reason };
    const id = await claimQuestion(tx, {
      productId, section: gap.section, predicate: gap.predicate, subject: scope.subject, conditions: scope.conditions,
    }, { createId, createdAt });
    return { id };
  }
  const id = await saveQuestion(tx, {
    productId, section: gap.section, predicate: null, subject: {}, conditions: {}, ask: "value",
    text: gap.text.trim(), questionKey: `${productId}:${gap.section}:gap:${fingerprint(gap.text)}`,
  }, { createId, createdAt });
  return { id };
}

// Gaps of one batch -> question history. "Checked" keeps only addresses this run really read
// and its search queries; not_found needs a real attempt, not_applicable a verifiable basis.
export async function recordGaps(tx, batch, recorded, { productId = batch.productId, recordedAt = new Date(), createId = randomUUID } = {}) {
  const accepted = [];
  const rejected = [];
  const attempts = [...recorded.attempts.values()];
  const attemptUrls = new Map(attempts.filter(({ url }) => url).map((attempt) => [attempt.url, attempt]));
  for (const gap of batch.gaps) {
    let checked = [];
    let attempt;
    for (const entry of gap.checked) {
      if (/^https?:\/\//iu.test(entry)) {
        const match = attempts.find((item) => item.url === entry) ?? attemptUrls.get(entry.replace(/#.*$/u, ""));
        if (!match) continue;
        attempt ??= match;
        checked.push(match.url);
      } else if (attempts.some(({ url }) => !url)) {
        // A search query is kept only when the run made a search attempt.
        checked.push(entry);
      }
    }
    checked = [...new Set(checked)];
    const evidence = (gap.evidenceKeys ?? []).map((key) => recorded.evidence.get(key));
    if (evidence.some((item) => !item)) {
      rejected.push({ key: gap.key, reason: "rejected_dependency" });
      continue;
    }
    if (gap.kind === "not_found" && !checked.length) {
      rejected.push({ key: gap.key, reason: "not_found_without_attempt" });
      continue;
    }
    if (gap.kind === "not_applicable" && !evidence.length) {
      rejected.push({ key: gap.key, reason: "not_applicable_without_basis" });
      continue;
    }
    const question = await questionFor(tx, productId, gap, createId, recordedAt);
    if (!question.id) {
      rejected.push({ key: gap.key, reason: question.reason });
      continue;
    }
    const { rows: [current] } = await tx.query("SELECT status, checked FROM kb.question WHERE id = $1 FOR UPDATE", [question.id]);
    // A gap, not_applicable included, does not take back an answer; a conflict gap alone changes no value.
    const status = current.status === "answered" ? "answered" : gap.kind === "not_applicable" ? "not_applicable" : "open";
    await tx.query(`
      UPDATE kb.question SET status = $2, checked = coalesce((SELECT array_agg(DISTINCT x) FROM unnest(checked || $3::text[]) x), '{}'),
        last_attempt_at = greatest(last_attempt_at, $4)
      WHERE id = $1
    `, [question.id, status, checked, attempt?.finishedAt ?? null]);
    await tx.query(`
      INSERT INTO kb.question_history (id, question_id, recorded_at, status, kind, text, checked, check_attempt_id, evidence_ids)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
    `, [createId(), question.id, recordedAt, status, gap.kind, gap.text.trim(), checked, attempt?.id ?? null, evidence.map(({ id }) => id)]);
    accepted.push({ key: gap.key, questionId: question.id });
  }
  return { accepted, rejected };
}

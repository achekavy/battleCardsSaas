import { getPredicate } from "../catalog/catalog.mjs";
import { identityKey } from "../catalog/normalize.mjs";
import { defaultQuestionAsk } from "../intake/questions.mjs";

const gapKinds = new Set(["not_found", "unclear", "conflict"]);
const emptyStatus = () => ({ answered: 0, limited: 0, gaps: 0, conflicts: 0, unchecked: 0 });

function isEmpty(object) {
  return !object || Object.keys(object).length === 0;
}

function time(value) {
  return value instanceof Date ? value.getTime() : Date.parse(value);
}

// Limited answers: a proven exclusion, a quote-only price, an attributed claim or a stated limitation.
// For identity facts the vendor is the primary source about itself: its own statement answers the question.
// Positioning and other marketing stay attributed claims.
const identityPredicates = new Set([
  "product.vendor", "product.name", "product.former_name", "product.domain", "product.module", "product.status",
  "product.successor", "product.market", "product.buyer", "product.job",
]);

function limited(fact) {
  return fact.value.type === "closed_price"
    || (fact.value.type === "availability" && fact.value.state !== "yes")
    || (fact.kind !== "rule" && !(fact.kind === "vendor_claim" && identityPredicates.has(fact.predicate)))
    || Boolean(fact.limitations);
}

function byOrder(left, right) {
  return left.questionId < right.questionId ? -1 : left.questionId > right.questionId ? 1 : 0;
}

// Per section: the five counters, the gaps and the conflicts of a product's questions at a moment.
// facts and conflicts are what the snapshot selected for that date; events feed section 9.
export async function sectionCoverage(db, productId, { knowledgeAt, facts = [], conflicts = [], events = [] }) {
  const known = new Date(knowledgeAt).toISOString();
  const { rows: questions } = await db.query(`
    SELECT id, section, predicate, subject, conditions, text, ask, created_at FROM kb.question
    WHERE product_id = $1
    ORDER BY section, predicate NULLS LAST, id
  `, [productId]);
  const { rows: history } = await db.query(`
    SELECT DISTINCT ON (h.question_id) h.question_id, h.status, h.kind, h.text, h.checked
    FROM kb.question_history h JOIN kb.question q ON q.id = h.question_id
    WHERE q.product_id = $1 AND h.recorded_at <= $2
    ORDER BY h.question_id, h.recorded_at DESC, h.id DESC
  `, [productId, known]);
  const latest = new Map(history.map((row) => [row.question_id, row]));
  const claimIds = [...new Set([...facts, ...conflicts].map(({ claimId }) => claimId))];
  const { rows: claims } = claimIds.length
    ? await db.query("SELECT id, identity_key FROM kb.claim WHERE id = ANY($1)", [claimIds])
    : { rows: [] };
  const keyOf = new Map(claims.map(({ id, identity_key: key }) => [id, key]));
  const factByKey = new Map(facts.map((fact) => [keyOf.get(fact.claimId), fact]));
  // Section 8: a selected customer event answers the customer.* question of its kind.
  const eventKinds = new Set(events.map(({ kind }) => `customer.${kind}`));
  const conflictByKey = new Map(conflicts.map((conflict) => [keyOf.get(conflict.claimId), conflict]));

  // Catalog questions exist from registration; variants and gap questions from when they were recorded.
  // A general scope with another ask (a question from a pair) is a variant, not a second catalog question.
  const general = (question) => question.predicate && isEmpty(question.subject) && isEmpty(question.conditions)
    && question.ask === defaultQuestionAsk(getPredicate(question.predicate));
  const visible = questions.filter((question) => general(question) || time(question.created_at) <= time(known));
  const narrowed = new Set(visible.filter((question) => question.predicate && !general(question)).map(({ predicate }) => predicate));

  const sections = Array.from({ length: 9 }, (_, index) => ({ n: index + 1, status: emptyStatus(), gaps: [], conflicts: [] }));
  for (const question of visible) {
    if (question.section === 9) continue;
    // Variants count instead of their general question, never both.
    if (general(question) && narrowed.has(question.predicate)) continue;
    const section = sections[question.section - 1];
    const key = question.predicate ? identityKey(productId, question.predicate, question.subject, question.conditions) : null;
    const conflict = key && conflictByKey.get(key);
    const fact = key && factByKey.get(key);
    const last = latest.get(question.id);
    if (conflict) {
      section.status.conflicts += 1;
      section.conflicts.push({ claimId: conflict.claimId, versionIds: [...conflict.versionIds].sort() });
    } else if (last?.status === "open" && gapKinds.has(last.kind)) {
      section.status.gaps += 1;
      section.gaps.push({ questionId: question.id, text: last.text, kind: last.kind, checked: [...last.checked].sort() });
    } else if (fact) {
      section.status[limited(fact) ? "limited" : "answered"] += 1;
    } else if (eventKinds.has(question.predicate)) {
      section.status.answered += 1;
    } else if (last?.status === "not_applicable") {
      section.status.limited += 1;
      section.gaps.push({ questionId: question.id, text: last.text, kind: "not_applicable", checked: [...last.checked].sort() });
    } else {
      section.status.unchecked += 1;
      section.gaps.push({ questionId: question.id, text: question.text, kind: "unchecked", checked: [] });
    }
  }

  // Section 9: four checks of every distinct link between an answer or an event and its evidence.
  const links = new Set([
    ...facts.flatMap(({ claimId, evidence }) => evidence.map(({ evidenceId }) => `c:${claimId}:${evidenceId}`)),
    ...events.flatMap(({ eventId, evidenceIds }) => evidenceIds.map((id) => `e:${eventId}:${id}`)),
  ]);
  const sourceQuestions = visible.filter((question) => question.section === 9);
  if (links.size) {
    sections[8].status.answered = sourceQuestions.length * links.size;
  } else {
    for (const question of sourceQuestions) {
      sections[8].status.unchecked += 1;
      sections[8].gaps.push({ questionId: question.id, text: question.text, kind: "unchecked", checked: [] });
    }
  }
  for (const section of sections) {
    section.gaps.sort(byOrder);
    section.conflicts.sort((left, right) => (left.claimId < right.claimId ? -1 : left.claimId > right.claimId ? 1 : 0));
  }
  return sections;
}

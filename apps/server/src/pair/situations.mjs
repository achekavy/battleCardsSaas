// Situation keys and stable card IDs for one pair.
// Pure code: no database access, and the model never chooses an ID.

export const TOPICS = ["summary", "price", "feature", "integrations", "security", "implementation", "support", "reputation"];

// Price situations are named after the kind of pricing objection, never after
// a plan name or an amount. Trial and the continuing free plan stay separate.
export const PRICE_KINDS = ["free", "trial", "volume", "renewal", "commitment", "extras", "minimum", "discount"];

// Subject terms that identify the requirement for the remaining topics, in
// priority order. Plan, mode, method and meter never enter a key: a new plan or
// a different way to do the same thing is the same situation.
const REQUIREMENT_TERMS = ["document", "channel", "capability", "module", "system", "object", "action"];

const slugPattern = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// Dictionary predicate such as "support.staffing" or "event.switched".
const predicatePattern = /^[a-z]+(\.[a-z][a-z0-9_]*)+$/;
const cardIdPattern = /^[a-z0-9]+(-[a-z0-9]+)*\.[a-z]+\.[a-z0-9]+(-[a-z0-9]+)*$/;

export class SituationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SituationError";
    this.code = code;
  }
}

function slug(value) {
  return String(value)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[.'’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function term(subject, kind, required) {
  const value = subject?.[kind];
  if (value === undefined) {
    if (required) throw new SituationError("missing_subject", `Subject term "${kind}" is required`);
    return undefined;
  }
  if (typeof value !== "string" || !slugPattern.test(value)) {
    throw new SituationError("bad_term", `Subject term "${kind}" must be a dictionary key`);
  }
  return value;
}

// Competitor key: set once when the competitor is added to a workspace and
// never changed afterwards. `taken` holds the keys already used in this
// workspace; the caller holds the workspace lock.
export function competitorKey(name, taken = []) {
  const used = new Set(taken);
  const base = slug(name ?? "");
  if (base === "") {
    for (let n = 1; ; n += 1) if (!used.has(`product-${n}`)) return `product-${n}`;
  }
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
}

// Need key of one situation inside a pair, plus the short names that may become
// the last part of the card ID, most preferred first.
export function situationKey(situation) {
  const { topic, subject = {}, priceKind, predicate } = situation ?? {};
  if (!TOPICS.includes(topic)) throw new SituationError("bad_topic", `Unknown topic: ${topic}`);

  if (topic === "summary") return { key: "summary:shortlist", topic, names: ["shortlist"] };

  if (topic === "price") {
    if (!PRICE_KINDS.includes(priceKind)) throw new SituationError("bad_price_kind", `Unknown price objection: ${priceKind}`);
    return { key: `price:${priceKind}`, topic, names: [priceKind] };
  }

  if (topic === "feature") {
    const capability = term(subject, "capability", true);
    return { key: `feature:${capability}`, topic, feature: capability, names: [capability] };
  }

  if (topic === "integrations") {
    const system = term(subject, "system", true);
    const action = term(subject, "action", true);
    const object = term(subject, "object", false);
    // Short name: the system, refined by the action, then by a numeric suffix.
    return { key: `integrations:${system}/${object ?? "-"}/${action}`, topic, names: [system, `${system}-${action}`] };
  }

  const found = REQUIREMENT_TERMS.find((kind) => term(subject, kind, false) !== undefined);
  if (found) {
    const value = subject[found];
    return { key: `${topic}:${found}=${value}`, topic, names: [value] };
  }
  if (typeof predicate !== "string" || !predicatePattern.test(predicate)) {
    throw new SituationError("missing_subject", `Topic ${topic} needs a dictionary term or a predicate`);
  }
  const name = slug(predicate.split(".").at(-1));
  return { key: `${topic}:${predicate}`, topic, names: [name] };
}

function idTopic(id) {
  return id.split(".")[1];
}

// Assign card IDs for the planned situations of one pair.
// `history` lists every saved key → ID binding of this pair, including cards
// that later disappeared; an ID once used is never given to another situation.
export function assignSituationIds({ competitorKey: key, situations, history = [] }) {
  if (!slugPattern.test(key ?? "")) throw new SituationError("bad_competitor", "Competitor key is not valid");

  const byKey = new Map();
  const taken = new Set();
  for (const binding of history) {
    if (typeof binding?.id !== "string" || !cardIdPattern.test(binding.id) || typeof binding.key !== "string") {
      throw new SituationError("bad_history", "History binding is malformed");
    }
    if (!binding.id.startsWith(`${key}.`)) {
      throw new SituationError("foreign_history", "History belongs to another pair");
    }
    if (byKey.has(binding.key) && byKey.get(binding.key) !== binding.id) {
      throw new SituationError("ambiguous_history", "One situation is bound to two IDs");
    }
    if (taken.has(binding.id) && byKey.get(binding.key) !== binding.id) {
      throw new SituationError("ambiguous_history", "One ID is bound to two situations");
    }
    if (idTopic(binding.id) !== binding.key.split(":")[0]) {
      throw new SituationError("ambiguous_history", "ID topic does not match its situation");
    }
    byKey.set(binding.key, binding.id);
    taken.add(binding.id);
  }

  const planned = situations.map(situationKey);
  const seen = new Set();
  for (const situation of planned) {
    if (seen.has(situation.key)) {
      const code = situation.topic === "summary" ? "two_summaries" : "duplicate_situation";
      throw new SituationError(code, `Situation planned twice: ${situation.key}`);
    }
    seen.add(situation.key);
  }

  const ids = new Map();
  for (const situation of planned) if (byKey.has(situation.key)) ids.set(situation.key, byKey.get(situation.key));

  // New situations get IDs in key order, so the input order never changes them.
  const fresh = planned.filter((situation) => !ids.has(situation.key)).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  for (const situation of fresh) {
    const prefix = `${key}.${situation.topic}.`;
    let id = situation.names.map((name) => prefix + name).find((candidate) => !taken.has(candidate));
    for (let n = 2; id === undefined; n += 1) {
      const candidate = `${prefix}${situation.names.at(-1)}-${n}`;
      if (!taken.has(candidate)) id = candidate;
    }
    taken.add(id);
    ids.set(situation.key, id);
  }

  return planned.map((situation) => ({
    key: situation.key,
    topic: situation.topic,
    id: ids.get(situation.key),
    ...(situation.feature ? { feature: situation.feature } : {}),
  }));
}

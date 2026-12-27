// Comparison rows of one pair. Seller facts come only from the verified brief,
// competitor facts from its snapshot. Rows compare the same subject under the
// same conditions; a different action, mode, method, module or region is kept
// visible instead of being merged into a false equivalence.

const SECTIONS = [1, 2, 3, 4, 5, 6, 7, 8];

// Snapshots carry plan IDs. Texts, prompts and word checks use the vendor's plan
// name; planNames: Map plan ID → name. IDs without a name stay as they are.
export function namedSubject(subject = {}, planNames) {
  const name = subject.plan && planNames?.get(subject.plan);
  return name ? { ...subject, plan: name } : subject;
}

export function factsOf(snapshot) {
  return snapshot.sections
    .filter(({ n }) => n !== 9)
    .flatMap(({ n, facts }) => facts.map((fact) => ({ ...fact, section: n })));
}

// Subject key of a row inside its section. Plan, mode and method never enter it:
// they are compared inside the row. Module separates a platform from an API offer.
export function rowKey({ section, predicate, subject = {} }) {
  const module = subject.module ? `@${subject.module}` : "";
  switch (section) {
    case 3:
      return subject.capability ? `${subject.capability}${module}` : `${predicate}${module}`;
    case 4:
      return subject.system ? `${subject.system}/${subject.object ?? "-"}/${subject.action ?? "-"}${module}` : `${predicate}${module}`;
    case 5:
      return subject.document ?? predicate;
    case 7:
      return subject.channel ? `${predicate}:${subject.channel}` : predicate;
    case 8:
      return subject.document ? `case:${subject.document}` : predicate;
    default:
      return `${predicate}${module}`;
  }
}

function basis(fact, side) {
  return {
    side,
    claimId: fact.claimId,
    versionId: fact.versionId,
    predicate: fact.predicate,
    subject: fact.subject ?? {},
    conditions: fact.conditions ?? {},
    value: fact.value,
    kind: fact.kind,
    evidenceIds: (fact.evidence ?? []).map(({ evidenceId }) => evidenceId),
  };
}

// Plans of the request that belong to one side. A side without a requested plan
// keeps all its plans: a seller plan never narrows the competitor.
function requestedPlans(facts, context) {
  const requested = new Set(context.plans ?? []);
  return new Set(facts.map(({ subject }) => subject?.plan).filter((plan) => plan && requested.has(plan)));
}

// Why a fact does not apply to this pair's context, or null.
function inapplicable(fact, context, plans) {
  const region = fact.conditions?.region;
  if (region && context.region && region !== context.region) return "region";
  // A named market we could not map must not silently receive another region's terms.
  if (region && context.marketUnresolved) return "market_unresolved";
  const customerType = fact.conditions?.customerType;
  if (customerType && context.customerType && customerType !== context.customerType) return "customer_type";
  const plan = fact.subject?.plan;
  if (plan && plans.size > 0 && !plans.has(plan)) return "plan_outside_context";
  return null;
}

const distinct = (facts, field) => new Set(facts.map(({ subject }) => subject?.[field]).filter(Boolean));
const sameSet = (left, right) => left.size === right.size && [...left].every((value) => right.has(value));

function rowNotes(a, b) {
  const notes = [];
  if (a.length === 0) notes.push("seller_missing");
  if (b.length === 0) notes.push("competitor_missing");
  if (a.length > 0 && b.length > 0) {
    for (const field of ["mode", "method"]) {
      const left = distinct(a, field);
      const right = distinct(b, field);
      if ((left.size > 0 || right.size > 0) && !sameSet(left, right)) notes.push(`${field}_differs`);
    }
    // Plans belong to their vendor: the same name on both sides is still not the same plan.
    if (distinct(a, "plan").size > 0 || distinct(b, "plan").size > 0) notes.push("plan_differs");
    const regions = (facts) => new Set(facts.map(({ conditions }) => conditions?.region).filter(Boolean));
    if (!sameSet(regions(a), regions(b)) && (regions(a).size > 0 || regions(b).size > 0)) notes.push("region_differs");
  }
  for (const [side, facts] of [["seller", a], ["competitor", b]]) {
    if (facts.some(({ value }) => value?.type === "availability" && value.state === "excluded")) notes.push(`${side}_excluded`);
    if (facts.some(({ value }) => value?.type === "availability" && value.state === "conditional")) notes.push(`${side}_conditional`);
    if (facts.length > 0 && facts.every(({ kind }) => kind !== "rule")) notes.push(`${side}_not_a_rule`);
  }
  return notes;
}

// brief: { versionId, facts: [fact with section], events } — verified seller bases.
// competitor: ProfileSnapshot of B. context: lead task, region, customer type, plan IDs.
export function comparisonRows({ brief, competitor, context = {} }) {
  if (!brief?.versionId || !Array.isArray(brief.facts)) throw new TypeError("A verified brief is required for the seller side");
  const sellerFacts = brief.facts.filter(({ section }) => SECTIONS.includes(section));
  const competitorFacts = factsOf(competitor);
  const plans = { seller: requestedPlans(sellerFacts, context), competitor: requestedPlans(competitorFacts, context) };
  const limitations = [];
  const rows = new Map();
  const add = (fact, side) => {
    const reason = inapplicable(fact, context, plans[side]);
    if (reason) {
      limitations.push({ side, versionId: fact.versionId, reason });
      return;
    }
    const key = `s${fact.section}:${rowKey(fact)}`;
    if (!rows.has(key)) rows.set(key, { key: rowKey(fact), section: fact.section, seller: [], competitor: [] });
    rows.get(key)[side].push(basis(fact, side));
  };
  for (const fact of sellerFacts) add(fact, "seller");
  for (const fact of competitorFacts) add(fact, "competitor");

  const result = [...rows.values()]
    .map((row) => ({ ...row, notes: rowNotes(row.seller, row.competitor) }))
    .sort((left, right) => left.section - right.section || (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));

  // A side without a basis is a missing condition, never a proven absence.
  // A case study belongs to one vendor and has no counterpart to ask about.
  const missing = result
    .filter((row) => (row.seller.length === 0 || row.competitor.length === 0) && !row.key.startsWith("case:"))
    .map((row) => {
      const side = row.seller.length === 0 ? "seller" : "competitor";
      const known = side === "seller" ? row.competitor : row.seller;
      const [present] = known;
      // The way of acting is part of the question only when the other side proves a single one.
      const modes = distinct(known, "mode");
      return {
        side,
        section: row.section,
        rowKey: row.key,
        predicate: present.predicate,
        subject: {
          ...Object.fromEntries(Object.entries(present.subject).filter(([field]) => !["plan", "mode", "method"].includes(field))),
          ...(modes.size === 1 && known.every(({ subject }) => subject.mode) && { mode: [...modes][0] }),
        },
      };
    });
  return { rows: result, limitations, missing };
}

export function assumedJobVersions(facts, task) {
  return facts.filter(({ predicate, value, subject, conditions, kind }) => predicate === "product.job"
    && value.text?.trim() === task && ["rule", "vendor_claim"].includes(kind)
    && !Object.keys(subject).length && !Object.keys(conditions).length).map(({ versionId }) => versionId);
}

// Candidate jobs for an inferred scenario. An explicit lead task wins and is
// never replaced by a more convenient one; the model only picks among keys.
export function jobCandidates({ brief, competitor, context = {} }) {
  if (context.leadTask && !context.assumed) {
    return { assumed: false, candidates: [{ key: "lead", text: context.leadTask, seller: [], competitor: [] }] };
  }
  if (context.leadTask) {
    const seller = assumedJobVersions(brief.facts, context.leadTask);
    return { assumed: true, candidates: seller.length ? [{ key: "lead", text: context.leadTask, seller, competitor: [] }] : [] };
  }
  const jobs = (facts, side) => facts.filter(({ predicate }) => predicate === "product.job").map((fact) => basis(fact, side));
  const seller = jobs(brief.facts, "seller");
  const rival = jobs(factsOf(competitor), "competitor");
  if (seller.length === 0 || rival.length === 0) return { assumed: true, candidates: [], reason: "no_job_basis" };
  const candidates = [];
  for (const a of seller) {
    for (const b of rival) candidates.push({ key: `j${candidates.length + 1}`, seller: [a.versionId], competitor: [b.versionId], text: [a.value?.text, b.value?.text] });
  }
  return { assumed: true, candidates };
}

// With several equally likely jobs, keep only the arguments true for all of them.
// argumentsByJob: { jobKey: [argumentKey] } after verification.
export function commonArguments(argumentsByJob, labels = {}) {
  const jobs = Object.keys(argumentsByJob);
  if (jobs.length === 0) return { state: "not_ready", arguments: [], reason: "no_shared_job" };
  const [first, ...rest] = jobs.map((job) => new Set(argumentsByJob[job]));
  const shared = [...first].filter((key) => rest.every((set) => set.has(key))).sort();
  if (shared.length > 0) return { state: "ok", arguments: shared };
  const names = jobs.map((job) => labels[job] ?? job);
  const question = names.length === 2 ? `Do you need ${names[0]} or ${names[1]}?` : `Which of these do you need: ${names.join(", ")}?`;
  return { state: "not_ready", arguments: [], reason: "no_common_argument", questionToLead: question };
}

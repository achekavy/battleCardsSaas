// Private order of alternatives for one preview («Пригодность и порядок», «Кого показываем»).
// Pure: the same evidence gives the same order whatever order answers arrived in.
// Group 1 — proven joint evaluation or a real switch between seller A and candidate B (either way).
// Group 2 — confirmed buyer and job on both sides plus an explicit vendor comparison.
// `narrow` fits and unconfirmed candidates go to the reserve with a checkable condition.

const REPLACEMENTS = new Set(["direct", "indirect"]);
const JOINT = new Set(["evaluated", "chose"]);
const HYPOTHESIS = "Hypothesis: not yet confirmed as an alternative for this buyer job.";

function byId(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Events that tie A and B, each counted once, with logos and aggregates left out. */
function pairEvents(events, sellerId, productId) {
  const seen = new Map();
  for (const event of events) {
    if (event.confirmation === "logo_only" || !event.customer) continue;
    const roles = (id) => event.participants.filter((p) => p.productId === id).map((p) => p.role);
    const seller = roles(sellerId);
    const other = roles(productId);
    if (seller.length === 0 || other.length === 0) continue;
    let basis = null;
    let direction = null;
    if (event.kind === "switched") {
      if (seller.includes("from") && other.includes("to")) [basis, direction] = ["switch", { from: sellerId, to: productId }];
      else if (other.includes("from") && seller.includes("to")) [basis, direction] = ["switch", { from: productId, to: sellerId }];
    } else if (JOINT.has(event.kind)) {
      // Choosing one of several considered products is a joint evaluation, never a switch.
      basis = "joint";
    }
    if (!basis) continue;
    // One case found on both sides is one event; its sources from every copy are kept.
    const known = seen.get(event.eventId);
    if (!known) {
      seen.set(event.eventId, { event: { ...event, evidenceIds: [...event.evidenceIds], origins: [...(event.origins ?? [])] }, basis, direction });
      continue;
    }
    for (const id of event.evidenceIds) if (!known.event.evidenceIds.includes(id)) known.event.evidenceIds.push(id);
    for (const origin of event.origins ?? []) {
      if (!known.event.origins.some((item) => item.evidenceId === origin.evidenceId)) known.event.origins.push(origin);
    }
  }
  return [...seen.values()].sort((a, b) => byId(a.event.eventId, b.event.eventId));
}

function originsOf(items) {
  const parents = [];
  const byPublisher = new Map();
  const byOriginKey = new Map();

  function root(index) {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]];
      index = parents[index];
    }
    return index;
  }

  // A reprint can link two previously separate sets of supports.
  for (const { publisher, originKey } of items.flatMap((item) => item.origins ?? [])) {
    if (!publisher && !originKey) continue;
    const index = parents.length;
    parents.push(index);
    for (const [key, firstSeen] of [[publisher, byPublisher], [originKey, byOriginKey]]) {
      if (!key) continue;
      if (firstSeen.has(key)) parents[root(index)] = root(firstSeen.get(key));
      else firstSeen.set(key, index);
    }
  }
  return parents.filter((parent, index) => parent === index).length;
}

function mergeCandidates(candidates) {
  // One canonical product, one entry: a former name or a second domain arrives as the same productId.
  const merged = new Map();
  for (const candidate of candidates) {
    const id = candidate.productId ?? `mention:${candidate.mentionId}`;
    const current = merged.get(id);
    // Name and address come from the registry, so entries of one product must agree.
    if (current && (current.name !== candidate.name || current.url !== candidate.url)) {
      throw new TypeError(`Candidates of ${id} disagree on the registry name or address`);
    }
    // Task 12 gives one checked fit per product and basis; keeping either one would depend on arrival order.
    const verdict = (value) => JSON.stringify([value.fit, value.witnesses, value.modules]);
    if (current?.fit && candidate.fit && verdict(current.fit) !== verdict(candidate.fit)) {
      throw new TypeError(`Candidates of ${id} disagree on the checked fit`);
    }
    if (!current) {
      merged.set(id, { ...candidate, comparisons: [...(candidate.comparisons ?? [])], limitTexts: { ...candidate.limitTexts } });
      continue;
    }
    Object.assign(current.limitTexts, candidate.limitTexts);
    const known = new Set(current.comparisons.map((comparison) => comparison.evidenceId));
    current.comparisons.push(...(candidate.comparisons ?? []).filter((comparison) => !known.has(comparison.evidenceId)));
    current.coverage = Math.max(current.coverage ?? 0, candidate.coverage ?? 0);
    if (!current.fit && candidate.fit) current.fit = candidate.fit;
  }
  return [...merged.values()];
}

function whyText(seller, candidate, group, cases) {
  // The replacement type stays visible in every reason («Тип замены виден в причине»).
  const way = candidate.fit.fit === "indirect" ? "solves the same buyer job another way" : "serves the same buyer and job";
  if (group === 1) {
    const switches = cases.filter((item) => item.basis === "switch");
    const toSeller = switches.filter((item) => item.direction.to === seller.productId).length;
    const fromSeller = switches.length - toSeller;
    const joint = cases.length - switches.length;
    const parts = [];
    if (toSeller) parts.push(`${toSeller} confirmed switch${toSeller > 1 ? "es" : ""} from ${candidate.name} to ${seller.name}`);
    if (fromSeller) parts.push(`${fromSeller} confirmed switch${fromSeller > 1 ? "es" : ""} from ${seller.name} to ${candidate.name}`);
    if (joint) parts.push(`${joint} confirmed evaluation${joint > 1 ? "s" : ""} of both products`);
    return `${candidate.name} ${way}: ${parts.join("; ")}.`;
  }
  return `${candidate.name} ${way}; a vendor comparison of both products is public.`;
}

/**
 * @param seller { productId, name }
 * @param candidates [{ productId?, mentionId?, name, url?, fit, comparisons: [{ evidenceId, origins }], coverage, limitTexts }]
 *   `name` and `url` are the registry's current values; `fit` is the checked result of task 12; `limitTexts` maps limit version IDs to their public wording.
 * @param events public customer events with participants and evidence origins.
 * @param objections [{ kind: "build" | "status_quo", condition, evidenceIds }] — at most one per kind.
 * @returns { main, reserve, objections } — `main` in rank order (the caller shows up to four).
 */
export function rankAlternatives({ seller, candidates, events = [], objections = [] }) {
  const main = [];
  const reserve = [];
  for (const candidate of mergeCandidates(candidates)) {
    if (candidate.productId === seller.productId) continue;
    const fit = candidate.fit?.fit;
    if (fit === "none") continue;

    if (!candidate.productId) {
      // A name without a confirmed product cannot get a pair: never guess a domain from a name.
      reserve.push({ productId: null, mentionId: candidate.mentionId, name: candidate.name, url: candidate.url, hypothesis: true, when: HYPOTHESIS, basis: [] });
      continue;
    }

    if (fit === "narrow") {
      // The reserve condition is a limit of the candidate, not of the seller (task 12).
      const basis = candidate.fit.witnesses.limit.filter((ref) => ref.side === "candidate" && candidate.limitTexts?.[ref.versionId]);
      const limits = basis.map((ref) => candidate.limitTexts[ref.versionId]);
      if (limits.length === 0) continue; // A reserve condition must be checkable.
      reserve.push({ productId: candidate.productId, name: candidate.name, url: candidate.url, hypothesis: false, when: `Narrower fit; consider when the buyer matches this public limit: ${limits.join("; ")}`, basis });
      continue;
    }

    const cases = pairEvents(events, seller.productId, candidate.productId);
    const replacement = REPLACEMENTS.has(fit);
    const group = replacement && cases.length > 0 ? 1 : replacement && candidate.comparisons.length > 0 ? 2 : null;
    if (group === null) {
      // A catalog name or a possible alternative without proof stays a marked hypothesis outside the first three.
      reserve.push({ productId: candidate.productId, name: candidate.name, url: candidate.url, hypothesis: true, when: HYPOTHESIS, basis: [] });
      continue;
    }
    main.push({
      productId: candidate.productId,
      name: candidate.name,
      url: candidate.url,
      hypothesis: false,
      group,
      fit,
      cases: cases.length,
      origins: originsOf(group === 1 ? cases.map((item) => item.event) : candidate.comparisons),
      coverage: candidate.coverage ?? 0,
      eventIds: cases.map((item) => item.event.eventId),
      directions: cases.filter((item) => item.direction).map((item) => ({ eventId: item.event.eventId, ...item.direction })),
      evidenceIds: group === 1
        ? [...new Set(cases.flatMap((item) => item.event.evidenceIds))].sort(byId)
        : [...new Set(candidate.comparisons.map((comparison) => comparison.evidenceId))].sort(byId),
      why: whyText(seller, candidate, group, cases),
    });
  }

  main.sort((a, b) => a.group - b.group || b.cases - a.cases || b.origins - a.origins || b.coverage - a.coverage || byId(a.productId, b.productId));
  main.forEach((entry, index) => { entry.rank = index + 1; });
  const shown = new Set(main.map((entry) => entry.productId));
  const reserveOnce = reserve
    .filter((entry) => !entry.productId || !shown.has(entry.productId))
    .sort((a, b) => Number(a.hypothesis) - Number(b.hypothesis) || Number(!a.productId) - Number(!b.productId)
      || byId(a.productId ?? a.name, b.productId ?? b.name) || byId(a.mentionId ?? "", b.mentionId ?? ""));

  // One context per kind: its key is part of card IDs. Sorted so arrival order does not matter.
  const kinds = objections.map((objection) => objection.kind);
  if (new Set(kinds).size !== kinds.length) throw new TypeError("At most one objection context per kind");
  const objectionEntries = [...objections].sort((a, b) => byId(a.kind, b.kind)).map((objection) => ({
    key: objection.kind === "build" ? "build" : "status-quo",
    kind: objection.kind,
    objectionContext: objection.condition,
    hypothesis: objection.evidenceIds.length === 0,
    evidenceIds: [...objection.evidenceIds].sort(byId),
  }));
  return { main, reserve: reserveOnce, objections: objectionEntries };
}

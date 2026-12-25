// Preview timings («Измерение»). Times are a pure function of the start, the immutable release
// history and recorded waits, so a repeated, late or recovered run computes the same first moments.

export const TARGET_MS = 120_000;

function ms(from, to) {
  return Math.max(0, Date.parse(to) - Date.parse(from));
}

/** Canonical products that have at least one card in one release; hypotheses and objections have no productId or cards. */
export function productsWithCards(release) {
  return [...new Set(release.competitors.filter((c) => c.productId && c.cards.length > 0).map((c) => c.productId))].sort();
}

/**
 * @param receivedAt server receipt of the POST, before the anti-bot check.
 * @param releases every Release of the preview (any order).
 * @param waits [{ kind: "choice" | "deferred", from, to? }] — human and night waits, stored separately.
 * @param completedAt first moment the planned scope was fully checked (see outcome.markComplete), or null.
 */
export function computeTimings({ receivedAt, releases, waits = [], completedAt = null }) {
  const ordered = [...releases].sort((a, b) => a.n - b.n);
  const deadline = Date.parse(receivedAt) + TARGET_MS;
  let firstCard = null;
  let threeCompetitors = null;
  let at120 = { release: null, products: [] };
  for (const release of ordered) {
    const products = productsWithCards(release);
    const point = { at: release.createdAt, release: release.n, ms: ms(receivedAt, release.createdAt) };
    if (!firstCard && products.length >= 1) firstCard = point;
    // Three products must be present in the same release; withdrawn cards are not added up.
    if (!threeCompetitors && products.length >= 3) threeCompetitors = point;
    if (Date.parse(release.createdAt) <= deadline) at120 = { release: release.n, products };
  }
  const closed = waits.filter((wait) => wait.to);
  const waited = (kind) => closed.filter((wait) => wait.kind === kind).reduce((sum, wait) => sum + ms(wait.from, wait.to), 0);
  // Intervals before the first choice request and after the last answered choice, measured separately.
  const choices = waits.filter((wait) => wait.kind === "choice");
  const choiceEnd = choices.length > 0 && choices.every((wait) => wait.to)
    ? choices.map((wait) => wait.to).reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b))
    : null;
  const afterChoice = {};
  for (const [name, point] of [["firstCardMs", firstCard], ["threeCompetitorsMs", threeCompetitors]]) {
    if (choiceEnd && point && Date.parse(point.at) >= Date.parse(choiceEnd)) afterChoice[name] = ms(choiceEnd, point.at);
  }
  return {
    receivedAt,
    firstCard,
    threeCompetitors,
    complete: completedAt ? { at: completedAt, ms: ms(receivedAt, completedAt) } : null,
    at120,
    waits: {
      choiceMs: waited("choice"),
      deferredMs: waited("deferred"),
      open: waits.some((wait) => !wait.to),
      beforeChoiceMs: choices.length > 0 ? Math.min(...choices.map((wait) => ms(receivedAt, wait.from))) : null,
      afterChoice: choiceEnd ? afterChoice : null,
    },
    // Only an unambiguous run without deferral is compared with the 120-second target.
    comparable: waits.length === 0,
  };
}

/** The three optional durations of PreviewStatus; a field is absent until its event happened. */
export function statusTimings(timings) {
  const result = {};
  if (timings.firstCard) result.firstCardMs = timings.firstCard.ms;
  if (timings.threeCompetitors) result.threeCompetitorsMs = timings.threeCompetitors.ms;
  if (timings.complete) result.completeMs = timings.complete.ms;
  return result;
}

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
  const ordered = [...releases].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.n - b.n);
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

// Called while the selection writer holds the preview root. Store transitions
// even if the release did not change, for a later agreed snapshot at 120s.
export async function recordSelection(client, workspaceId) {
  await client.query(`
    WITH selected AS (
      SELECT coalesce(jsonb_agg(key ORDER BY key), '[]') AS keys
      FROM ws.competitor WHERE workspace_id = $1 AND status = 'active'
        AND selection = 'main' AND kind = 'product' AND NOT hypothesis
    )
    UPDATE ws.preview_run AS run
    SET timings = jsonb_set(timings, '{selection}',
      coalesce(timings->'selection', '[]') ||
      jsonb_build_array(jsonb_build_object('at', clock_timestamp(), 'keys', selected.keys)))
    FROM selected
    WHERE workspace_id = $1 AND (timings->'selection'->-1->'keys') IS DISTINCT FROM selected.keys
  `, [workspaceId]);
}

// Release assembly can start before a lock wait. Use the publication writer's
// clock near commit for the moment when this envelope became available.
export async function recordReleaseVisibility(client, workspaceId, releaseN) {
  await client.query(`
    UPDATE ws.preview_run
    SET timings = jsonb_set(timings, '{releaseVisibility}', coalesce(timings->'releaseVisibility', '{}') ||
      jsonb_build_object($2::text, clock_timestamp()))
    WHERE workspace_id = $1
  `, [workspaceId, releaseN]);
}

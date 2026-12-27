import { validatePreviewStatus } from "../contracts/preview.mjs";
import { normalizePublicUrl, PublicUrlError } from "../intake/public-url.mjs";
import { canonicalProduct } from "../pair/request.mjs";
import { liveBases, releaseMaterials, validLinks } from "../release/read.mjs";
import { loadSourceHistory, sourceEntries, SourceError } from "../release/sources.mjs";
import { withPreviewAccess } from "./access.mjs";
import { readPreviewRun } from "./store.mjs";
import { computeTimings, statusTimings, TARGET_MS } from "./timings.mjs";

const hypothesisReason = "Hypothesis: consider only after the exact product and its fit for this buyer job are confirmed.";
const unconfirmed = "No verified comparison is available for this product.";
const stale = "Some sources or conditions are no longer confirmed.";
const partial = "The first answer is ready. Some comparison topics still need support.";
const reasonsByCode = new Map([
  ["site_unreachable", "We could not reach the product website."],
  ["site_blocked", "The product website blocked access."],
  ["unsafe_address", "The address could not be verified as a public website."],
  ["product_not_identified", "We could not identify a product from the public website."],
  ["identify_failed", "We could not finish checking which product this is."],
  ["seller_closed", "The seller's product is confirmed closed."],
  ["seller_unavailable", "The seller's product or its public address is no longer confirmed."],
  ["no_candidates", "Public evidence did not confirm enough suitable alternatives."],
  ["deadline", "The research time limit was reached."],
  ["budget_spent", "The available research allowance was used."],
  ["failed", "Some checks could not be completed."],
  ["incomplete", "Some evidence or comparison topics could not be checked."],
]);

function publicUrl(value) {
  if (typeof value !== "string" || !/^https?:\/\//.test(value)) return undefined;
  try {
    const url = normalizePublicUrl(value);
    // A changed URL is not the exact page whose identity or fact was checked.
    return url === value ? url : undefined;
  } catch (error) {
    if (!(error instanceof PublicUrlError)) throw error;
    return undefined;
  }
}

async function readProduct(client, productId, at) {
  const canonicalId = await canonicalProduct(client, productId, at.slice(0, 10));
  const { rows } = await client.query(`
    SELECT p.name, d.url FROM kb.product p JOIN kb.product_domain d ON d.product_id = p.id
    WHERE p.id = $1 AND d.valid_from <= $2 AND (d.valid_to IS NULL OR d.valid_to > $2)
    ORDER BY d.is_main DESC, d.url
  `, [canonicalId, at]);
  const row = rows.find(({ url }) => publicUrl(url));
  return row ? { id: canonicalId, name: row.name, url: row.url } : null;
}

async function readSelection(client, workspaceId, at) {
  const { rows } = await client.query(`
    SELECT c.key, c.kind, c.selection, c.rank, c.reason, c.hypothesis, c.product_id,
      cmp.state AS comparison_state, p.name, d.url
    FROM ws.competitor c
    LEFT JOIN ws.comparison cmp ON (cmp.workspace_id, cmp.competitor_id) = (c.workspace_id, c.id)
    LEFT JOIN kb.product p ON p.id = c.product_id
    LEFT JOIN LATERAL (
      SELECT url FROM kb.product_domain
      WHERE product_id = p.id AND valid_from <= $2 AND (valid_to IS NULL OR valid_to > $2)
      ORDER BY is_main DESC, url LIMIT 1
    ) d ON true
    WHERE c.workspace_id = $1 AND c.status = 'active' AND c.selection IS NOT NULL
      AND (c.kind <> 'product' OR (p.status <> 'merged' AND (p.closed_at IS NULL OR p.closed_at > ($2::timestamptz AT TIME ZONE 'UTC')::date)
        AND (p.status <> 'closed' OR p.closed_at IS NOT NULL)))
    ORDER BY c.rank NULLS LAST, c.hypothesis, c.key
  `, [workspaceId, at]);
  return rows;
}

async function unresolvedReserve(client, outcome) {
  const ids = (outcome?.selectionHypotheses ?? []).map(({ mentionId }) => mentionId);
  if (!ids.length) return [];
  const { rows } = await client.query(`
    SELECT DISTINCT name FROM kb.mention WHERE id = ANY($1::text[]) AND status = 'unresolved'
    ORDER BY name
  `, [ids]);
  return rows.map(({ name }) => ({ name, when: hypothesisReason }));
}

async function cardEvidence(client, materials) {
  const cards = [...materials.values()].filter(({ kind }) => kind === "card");
  const links = cards.flatMap((card) => card.links);
  const versionIds = [...new Set(links.flatMap((link) => link.claim_version_ids))];
  const eventIds = [...new Set(links.flatMap((link) => link.event_ids))];
  const history = await loadSourceHistory(client, { versionIds, eventIds });
  const { rows } = await client.query(`
    SELECT v.id AS basis, c.product_id, NULL::timestamptz AS recorded_at
    FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id WHERE v.id = ANY($1::text[])
    UNION ALL
    SELECT event_id, product_id, recorded_at FROM kb.event_participant WHERE event_id = ANY($2::text[])
  `, [versionIds, eventIds]);
  const owners = new Map();
  for (const row of rows) {
    if (!owners.has(row.basis)) owners.set(row.basis, []);
    owners.get(row.basis).push(row);
  }
  return { history, owners };
}

function readCard(material, pair, id, { at, evidence, active, sellerId, revoked }) {
  if (material?.kind !== "card" || material.key !== id || material.competitor_key !== pair.key
    || !["published", "withdrawn"].includes(material.status)
    || material.basis.competitorProductId !== pair.productId || !material.basis.sellerProductId) return null;
  if (!validLinks(material, active)) return null;
  if (revoked && (material.status !== "published" || revoked.has(material.id) || material.basis.sellerProductId !== sellerId)) return null;

  const { topic, feature, title, leadSays, say, points, ask } = material.content;
  if ([title, ...leadSays, say, ...points, ask].some((value) => value.includes("[[e:"))) return null;
  const links = material.links.map((link) => ({
    materialKey: id, locator: link.locator, claimVersionIds: link.claim_version_ids, eventIds: link.event_ids,
  }));
  const chosen = material.links.map((link) => ({ materialKey: id, locator: link.locator, evidenceIds: link.evidence_ids }));
  let entries;
  try {
    entries = sourceEntries({ links, chosen, history: evidence.history, asOf: at });
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return null;
  }
  // A release can contain an answer about only one side. Preview only shows
  // comparisons with a dateable public source for both products.
  if (entries.some(({ url }) => !publicUrl(url))) return null;
  const checkedAt = new Date(at);
  const products = new Set(entries.flatMap(({ bases }) => bases.flatMap((basis) =>
    (evidence.owners.get(basis) ?? []).filter(({ recorded_at }) => !recorded_at || recorded_at <= checkedAt)
      .map(({ product_id }) => product_id))));
  if (!products.has(material.basis.sellerProductId) || !products.has(pair.productId)) return null;
  return {
    id, topic, ...(feature !== undefined && { feature }), title, leadSays, say, points, ask,
    sources: entries.map(({ url, checkedAt }) => ({ url, checkedAt, kind: "public" })),
  };
}

async function readReleases(client, workspaceId, sellerId, at, selection, run, includeHistory = true) {
  const { rows } = await client.query(`
    SELECT content, material_version_ids
    FROM ws.release WHERE workspace_id = $1 AND created_at <= $2 ORDER BY n DESC LIMIT $3
  `, [workspaceId, at, includeHistory ? null : 1]);
  rows.reverse();
  const latest = rows.at(-1);
  if (!latest) return { history: [], current: new Map() };

  const materials = await releaseMaterials(client, workspaceId, [...new Set(rows.flatMap((row) => row.material_version_ids))]);
  const evidence = await cardEvidence(client, materials);
  const currentMaterials = new Map(latest.material_version_ids.map((id) => [id, materials.get(id)])
    .filter(([, value]) => value));
  const active = await liveBases(client, currentMaterials, at.slice(0, 10));
  const { rows: inactiveLinks } = await client.query(`
    SELECT DISTINCT material_version_id FROM ws.thesis_link
    WHERE workspace_id = $1 AND material_version_id = ANY($2::text[]) AND NOT current
  `, [workspaceId, latest.material_version_ids]);
  const revoked = new Set(inactiveLinks.map(({ material_version_id }) => material_version_id));
  const cardsOf = (pair, allowed, options) => pair.cards.flatMap(({ id, versionId }) => {
    const card = readCard(allowed.has(versionId) ? materials.get(versionId) : null, pair, id, { evidence, ...options });
    return card ? [card] : [];
  });

  const ineligible = new Set(selection.filter((row) => row.selection !== "main" || row.hypothesis).map(({ key }) => key));
  const transitions = run.timings.selection ?? [];
  const cutoff = new Date(+run.receivedAt + TARGET_MS).toISOString();
  const visibility = ({ content }) => {
    const recorded = run.timings.releaseVisibility?.[content.n];
    return recorded ? new Date(recorded).toISOString() : content.createdAt;
  };
  const points = [...new Set([
    ...rows.map(visibility),
    ...transitions.map(({ at: changed }) => new Date(changed).toISOString()),
    ...(cutoff <= at && !run.timings.at120 ? [cutoff] : []),
  ])].filter((point) => point <= at).sort();
  const history = [];
  for (const point of includeHistory ? points : []) {
    const row = rows.findLast((release) => visibility(release) <= point);
    if (!row) continue;
    const { content, material_version_ids: ids } = row;
    const allowed = new Set(ids);
    const selected = transitions.findLast(({ at: changed }) => Date.parse(changed) <= Date.parse(point));
    const candidates = content.competitors.filter(({ key, productId, cards }) =>
      productId && productId !== sellerId && cards.length
      && (transitions.length ? selected?.keys.includes(key) : !ineligible.has(key)));
    const versions = candidates.flatMap(({ cards }) => cards.map(({ versionId }) => versionId));
    const historicalMaterials = new Map(versions.filter((id) => allowed.has(id) && materials.has(id))
      .map((id) => [id, materials.get(id)]));
    // A newer release can carry earlier editions without checking their bases again.
    const day = point.slice(0, 10);
    const bases = await liveBases(client, historicalMaterials, day, { knownAt: point });
    const competitors = candidates.flatMap((pair) => {
      const rival = bases.snapshots.get(pair.productId);
      if (!rival?.domains.some(publicUrl) || (rival.closedAt && rival.closedAt <= day)) return [];
      const cards = cardsOf(pair, allowed, { at: point, active: bases });
      return [{ productId: pair.productId, cards }];
    });
    history.push({ n: content.n, createdAt: point, competitors });
  }
  const current = new Map(latest.content.competitors.map((pair) => {
    const cards = cardsOf(pair, currentMaterials, { at, sellerId, active, revoked });
    const document = currentMaterials.get(pair.documentVersionId);
    const lostSupport = cards.length !== pair.cards.length || (document &&
      (document.status !== "published" || revoked.has(document.id) || !validLinks(document, active)));
    return [pair.key, {
      productId: pair.productId, cards, lostSupport,
      state: lostSupport && cards.length ? "partial" : pair.state,
    }];
  }));
  const hasCutoffHistory = !rows.some((release) => visibility(release) <= cutoff)
    || transitions.some(({ at: changed }) => Date.parse(changed) <= Date.parse(cutoff));
  return { current, history, hasCutoffHistory };
}

export async function previewCoverage(client, run, at, { includeHistory = true } = {}) {
  const selection = await readSelection(client, run.workspaceId, at);
  const { history, current, hasCutoffHistory = true } = await readReleases(client, run.workspaceId, run.productId, at, selection, run, includeHistory);
  if (!includeHistory) return {
    hasCard: selection.some((row) => row.kind === "product" && row.product_id !== run.productId
      && row.selection === "main" && competitor(row, current.get(row.key), false).cards.length),
  };
  const { at120, ...timings } = computeTimings({ receivedAt: run.receivedAt.toISOString(), releases: history,
    completedAt: run.outcome?.completedAt, waits: run.timings.waits });
  // Older releases before the first recorded selection may have shown a
  // different set at the cutoff. Current selection cannot prove that slice.
  return { ...timings, at120: run.timings.at120 ?? (hasCutoffHistory ? at120 : undefined) };
}

function competitor(row, pair, stopped) {
  const { key, kind } = row;
  if (kind !== "product") {
    const name = kind === "build" ? "Build in-house" : "Keep the current process";
    const reason = row.reason ?? "This is a possible buyer objection.";
    return { key, name, kind, hypothesis: row.hypothesis, why: reason, state: "not_ready", reason, cards: [] };
  }
  const url = publicUrl(row.url);
  const hypothesis = row.hypothesis || !url;
  const why = hypothesis ? hypothesisReason : row.reason ?? "A potential alternative for the same buyer job.";
  const base = { key, name: row.name, ...(url && { url }), kind, hypothesis, why };
  const cards = !hypothesis && pair?.productId === row.product_id ? pair.cards : [];
  if (cards.length) {
    const reason = pair.lostSupport ? stale : pair.state === "partial" || row.comparison_state === "partial" ? partial : null;
    return { ...base, state: "ready", ...(reason && { reason }), cards };
  }
  if (hypothesis || stopped || row.comparison_state === "not_ready" || pair?.state === "not_ready" || pair?.lostSupport) {
    return { ...base, state: "not_ready", reason: hypothesis ? hypothesisReason : pair?.lostSupport ? stale : unconfirmed, cards };
  }
  return { ...base, state: "researching", cards };
}

function statusReasons(run, state, followUp, ready, competitors) {
  if (state === "deferred") {
    const at = run.deferredUntil?.toISOString().replace(".000Z", "Z");
    return [at ? `Research is scheduled to start at ${at} (UTC).` : "Research is scheduled for the next nightly window at 02:00 UTC."];
  }
  if (!["failed", "partial"].includes(state)) return [];
  const result = [...run.reasons, followUp?.reason].flatMap((code) => reasonsByCode.get(code) ?? []);
  if (state === "failed") {
    if (run.productId || !result.length) result.push("No verified comparison is available.");
    if (competitors?.some(({ reason }) => reason === stale)) result.push(stale);
  } else {
    if (ready < 3) result.push(`Verified answers are available for ${ready} of the 3 target products.`);
    if (competitors.some(({ kind, reason }) => kind === "product" && reason)) {
      result.push("Some comparison topics or products still lack verified answers.");
    }
    if (!result.length) result.push("The planned checks are still in progress.");
  }
  return [...new Set(result)];
}

/** Verify the link and project only this preview's public result in the same RLS snapshot. */
export function readPreviewStatus(pool, access, { now = null, open = false, onIdle } = {}) {
  return withPreviewAccess(pool, access, { now, open, repeatableRead: true }, async (client, { workspaceId, previewId }, checkedAt) => {
    const run = await readPreviewRun(client);
    const at = checkedAt.toISOString();
    const empty = { previewId, state: run.state, competitors: [], reserve: [], reasons: [], timings: {} };
    const nightDeadline = run.timings.nightDeadline ?? (run.deferredUntil
      && run.state === "deferred" ? new Date(+run.deferredUntil + 4 * 3_600_000).toISOString() : null);
    const delayed = nightDeadline && at >= nightDeadline && !run.outcome?.followUp?.finishedAt
      && !["failed", "done"].includes(run.state);
    const nightReason = delayed ? ["The overnight research is taking longer than expected."] : [];
    if (run.state === "identifying") return validatePreviewStatus({ ...empty, reasons: nightReason });
    if (run.state === "deferred") {
      return validatePreviewStatus({ ...empty, reasons: [...statusReasons(run, "deferred"), ...nightReason] });
    }
    if (run.state === "needs_choice") {
      const choice = run.choices.filter(({ url }) => publicUrl(url)).map(({ name, url }) => ({ name, url }));
      return validatePreviewStatus(choice.length ? { ...empty, choice, reasons: nightReason }
        : { ...empty, state: "failed", reasons: [reasonsByCode.get("identify_failed")] });
    }

    let sellerFailure = "seller_unavailable";
    const seller = run.productId && await readProduct(client, run.productId, at).catch((error) => {
      if (error.code === "product_closed") sellerFailure = "seller_closed";
      else if (error.code !== "product_unavailable") throw error;
      return null;
    });
    if (!seller) {
      const reasons = run.productId ? [reasonsByCode.get(sellerFailure)] : statusReasons(run, "failed");
      return validatePreviewStatus({ ...empty, state: "failed", reasons });
    }
    const selection = (await readSelection(client, workspaceId, at)).filter((row) => row.product_id !== seller.id);
    const { current, history } = await readReleases(client, workspaceId, seller.id, at, selection, run);
    const followUp = run.outcome?.followUp;
    const stopped = followUp ? Boolean(followUp.finishedAt)
      : ["failed", "done"].includes(run.state) || (run.state === "partial" && run.stage === "selection_complete");
    const main = selection.filter(({ selection }) => selection === "main");
    const competitors = main.map((row) => competitor(row, current.get(row.key), stopped));
    const reserve = selection.filter(({ selection }) => selection === "reserve").map((row) => {
      const url = publicUrl(row.url);
      const replacement = "Consider if a selected alternative cannot be verified.";
      const when = row.hypothesis || !url ? hypothesisReason : row.rank ? replacement : row.reason ?? replacement;
      return { name: row.name, ...(url && { url }), when };
    });
    reserve.push(...await unresolvedReserve(client, run.outcome));

    const products = competitors.filter(({ kind }) => kind === "product");
    const ready = products.filter(({ state }) => state === "ready").length;
    const done = ready >= 3 && products.every(({ state, reason }) => state === "ready" && !reason)
      && run.outcome?.completedAt && followUp?.finishedAt && followUp.reason === "done";
    let state = "searching";
    if (ready) state = done ? "done" : "partial";
    else if (stopped) state = "failed";
    else if (run.state === "building" || products.some(({ state }) => state === "researching")) state = "building";

    if (stopped && state === "partial") onIdle?.();
    const computed = computeTimings({
      receivedAt: run.receivedAt.toISOString(), releases: history, completedAt: run.outcome?.completedAt, waits: run.timings.waits,
    });
    const timings = statusTimings({ ...computed, firstCard: run.timings.firstCard ?? computed.firstCard,
      threeCompetitors: run.timings.threeCompetitors ?? computed.threeCompetitors });
    const reasons = statusReasons(run, state, followUp, ready, competitors);
    if (ready === 0 && computed.comparable && checkedAt - run.receivedAt >= TARGET_MS) {
      if (products.every(({ hypothesis }) => hypothesis) && !reasons.includes(reasonsByCode.get("no_candidates"))) {
        reasons.unshift(reasonsByCode.get("no_candidates"));
      }
      if (!stopped) reasons.push("No verified comparison is available yet. Research is still in progress after the 120-second target.");
    }
    return validatePreviewStatus({
      previewId, state, product: { name: seller.name, url: seller.url }, competitors, reserve,
      reasons: [...reasons, ...nightReason], timings,
    });
  });
}

import { withWorkspace } from "../db/workspace.mjs";
import { ComparisonError } from "../materials/context.mjs";
import { BRIEF_SECTIONS } from "../pair/brief.mjs";
import { DOCUMENT_SECTIONS } from "../pair/document.mjs";
import { readProfileSnapshot } from "../profile/snapshot.mjs";
import { identityAt } from "../registry/history.mjs";
import { loadSourceHistory, cardSources, labelSources, sourceEntries, sourcesSection, SourceError } from "./sources.mjs";

export async function readReleaseRow(client, workspaceId, { number, operationKey } = {}) {
  const { rows: [row] } = await client.query(`
    SELECT n, content, material_version_ids, created_at FROM ws.release
    WHERE workspace_id = $1 AND ($2::integer IS NULL OR n = $2) AND ($3::text IS NULL OR operation_key = $3)
    ORDER BY n DESC LIMIT 1
  `, [workspaceId, number ?? null, operationKey ?? null]);
  return row ?? null;
}

export async function releaseMaterials(client, workspaceId, versionIds) {
  const { rows } = await client.query(`
    SELECT v.id,v.status,v.content,v.basis,m.kind,m.key,m.id AS material_id,m.competitor_key
    FROM ws.material_version v JOIN ws.material m ON (m.workspace_id,m.id) = (v.workspace_id,v.material_id)
    WHERE v.workspace_id = $1 AND v.id = ANY($2::text[])
  `, [workspaceId, versionIds]);
  const { rows: links } = await client.query(`
    SELECT t.material_version_id, t.locator, t.claim_version_ids, t.event_ids, t.evidence_ids, c.key AS calculation_key
    FROM ws.thesis_link t LEFT JOIN ws.calculation c ON (c.workspace_id,c.id) = (t.workspace_id,t.calculation_id)
    WHERE t.workspace_id = $1 AND t.material_version_id = ANY($2::text[]) ORDER BY t.locator
  `, [workspaceId, versionIds]);
  return new Map(rows.map((row) => [row.id, {
    ...row, links: links.filter(({ material_version_id: id }) => id === row.id),
  }]));
}

export async function liveBases(client, materials, day, { knownAt } = {}) {
  const products = new Set([...materials.values()].flatMap(({ basis }) =>
    [basis.sellerProductId, basis.competitorProductId].filter(Boolean)));
  const versions = new Set();
  const events = new Set();
  const snapshots = new Map();
  for (const productId of products) {
    if (knownAt) {
      if ((await identityAt(client, productId, knownAt)).mergedInto) continue;
    } else {
      const { rows: [identity] } = await client.query("SELECT status FROM kb.product WHERE id = $1", [productId]);
      if (identity?.status === "merged") continue;
    }
    const snapshot = await readProfileSnapshot(client, productId, day, { knownAt });
    snapshots.set(productId, snapshot);
    for (const section of snapshot.sections) for (const fact of section.facts) versions.add(fact.versionId);
    for (const event of snapshot.events) events.add(event.eventId);
  }
  return { versions, events, snapshots };
}

function validLink(link, active) {
  return link.claim_version_ids.every((id) => active.versions.has(id)) && link.event_ids.every((id) => active.events.has(id));
}

export function validLinks(material, active) {
  return material.links.every((link) => validLink(link, active));
}

function omitStaleRows(material, active) {
  if (!active) return material;
  const stale = material.links.filter((link) => !validLink(link, active));
  if (!stale.length) return material;
  if (material.kind === "card") return null;
  const staleAddresses = new Set(stale.map(({ locator }) => locator.split("@")[0]));
  const staleRows = (material.basis.artifact?.rows ?? []).filter(({ locator }) => staleAddresses.has(locator));
  if (staleRows.length !== staleAddresses.size) return null;
  const staleCalculations = new Set(stale.map(({ calculation_key: key }) => key).filter(Boolean));
  const sections = material.content.sections.map(({ n, markdown }) => {
    let safe = markdown;
    for (const row of staleRows.filter(({ section }) => section === n)) safe = safe.replaceAll(row.markdown, "No longer confirmed.");
    safe = safe.split("\n").filter((line) => ![...staleCalculations].some((key) => line.startsWith(`Calculation ${key}:`))).join("\n");
    return { n, markdown: safe };
  });
  return {
    ...material, content: { sections },
    links: material.links.filter(({ locator }) => !staleAddresses.has(locator.split("@")[0])),
  };
}

async function render(client, material, names, asOf, active) {
  if (!material) return null;
  material = omitStaleRows(material, active);
  if (!material) return null;
  const materialKey = material.kind === "document" ? `doc:${material.key}` : material.key;
  const links = material.links.map((row) => ({
    materialKey, locator: row.locator, claimVersionIds: row.claim_version_ids, eventIds: row.event_ids,
  }));
  const chosen = material.links.map((row) => ({ materialKey, locator: row.locator, evidenceIds: row.evidence_ids }));
  const versionIds = [...new Set(links.flatMap(({ claimVersionIds }) => claimVersionIds))];
  const eventIds = [...new Set(links.flatMap(({ eventIds: events }) => events))];
  const history = await loadSourceHistory(client, { versionIds, eventIds });
  const args = { links, chosen, history, asOf };
  try {
    if (material.kind === "card") return { ...material.content, sources: cardSources(args) };
    const headings = material.kind === "brief" ? BRIEF_SECTIONS : DOCUMENT_SECTIONS;
    const sections = new Map(material.content.sections.map(({ n, markdown }) => [n, markdown]));
    const body = Object.entries(headings).filter(([n]) => n !== "9").map(([n, title]) =>
      `## ${n}. ${title}\n\n${sections.get(Number(n)) ?? "No confirmed comparison yet."}`).join("\n\n");
    const { rows: sideRows } = await client.query(`
      SELECT v.id, c.product_id FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id WHERE v.id = ANY($1::text[])
    `, [versionIds]);
    const sides = new Map(sideRows.map(({ id, product_id: productId }) =>
      [id, productId === material.basis.sellerProductId ? "seller" : "competitor"]));
    for (const id of eventIds) sides.set(id, "seller");
    const labels = labelSources({ markdown: body, history, sides, names });
    const sources = sourcesSection(labels.labels, sourceEntries(args));
    return `${labels.markdown}\n\n## 9. ${headings[9]}\n\n${sources || "No confirmed sources."}\n`;
  } catch (error) {
    if (!(error instanceof SourceError)) throw error;
    return null;
  }
}

export function readRelease(pool, workspaceId, { number, now = new Date() } = {}) {
  return withWorkspace(pool, workspaceId, async (client) => {
    const row = await readReleaseRow(client, workspaceId, { number });
    if (!row) throw new ComparisonError("release_unavailable");
    const materials = await releaseMaterials(client, workspaceId, row.material_version_ids);
    const asOf = (number === undefined ? now : row.created_at).toISOString();
    const active = number === undefined ? await liveBases(client, materials, asOf.slice(0, 10)) : null;
    const seller = row.content.brief && materials.get(row.content.brief.versionId);
    const sellerId = seller?.basis.sellerProductId;
    const { rows: [product] } = await client.query("SELECT name FROM kb.product WHERE id = $1", [sellerId ?? null]);
    const name = seller?.basis.artifact?.sellerName ?? product?.name ?? "Seller";
    const brief = await render(client, seller, { seller: name }, asOf, active);
    const competitors = [];
    for (const pair of row.content.competitors) {
      const names = { seller: name, competitor: pair.name };
      const document = await render(client, materials.get(pair.documentVersionId), names, asOf, active);
      const cards = [];
      for (const { versionId } of pair.cards) {
        const card = await render(client, materials.get(versionId), names, asOf, active);
        if (card) cards.push(card);
      }
      const missing = cards.length !== pair.cards.length || (pair.documentVersionId && !document);
      const state = !cards.length ? "not_ready" : missing ? "partial" : pair.state;
      competitors.push({
        key: pair.key, name: pair.name, document, cards, state,
        ...(missing || pair.reason ? { reason: pair.reason ?? "Some conditions are no longer confirmed." } : {}),
      });
    }
    return { n: row.n, createdAt: row.content.createdAt, brief, competitors };
  }, { repeatableRead: true });
}

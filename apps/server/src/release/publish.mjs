import { isDeepStrictEqual } from "node:util";
import { validateRelease } from "../contracts/pair.mjs";
import { ComparisonError, withComparisonWorkspace } from "../materials/context.mjs";
import { liveBases, readReleaseRow, releaseMaterials, validLinks } from "./read.mjs";

function versionIdsOf(release) {
  return [...new Set([
    release.brief?.versionId,
    ...release.competitors.flatMap((pair) => [pair.documentVersionId, ...pair.cards.map(({ versionId }) => versionId)]),
  ].filter(Boolean))];
}

function requireMaterial(materials, id, kind, key) {
  const material = materials.get(id);
  if (material?.kind !== kind || material.key !== key || !["verified", "published"].includes(material.status)) {
    throw new ComparisonError("version_unavailable");
  }
  return material;
}

async function checkCandidate(client, release, materials, asOf, previous) {
  const brief = release.brief && requireMaterial(materials, release.brief.versionId, "brief", "brief");
  const seller = brief?.basis.sellerProductId;
  const briefVersions = new Set((brief?.links ?? []).flatMap(({ claim_version_ids: ids }) => ids));
  const active = await liveBases(client, materials, asOf);
  for (const pair of release.competitors) {
    const { rows: [row] } = await client.query(`
      SELECT id,product_id FROM ws.competitor WHERE workspace_id = $1 AND key = $2 AND status = 'active'
    `, [release.workspaceId, pair.key]);
    if (!row || row.product_id !== pair.productId) throw new ComparisonError("competitor_unavailable");
    const items = [
      ...(pair.documentVersionId ? [requireMaterial(materials, pair.documentVersionId, "document", pair.key)] : []),
      ...pair.cards.map(({ id, versionId }) => requireMaterial(materials, versionId, "card", id)),
    ];
    const rival = active.snapshots.get(row.product_id);
    if (rival && rival.name !== pair.name) throw new ComparisonError("inputs_changed");
    for (const material of items) {
      if (material.basis.sellerProductId !== seller || material.basis.competitorProductId !== row.product_id) {
        throw new ComparisonError("foreign_support");
      }
      const sellerSnapshot = active.snapshots.get(seller);
      const sellerFacts = new Set(sellerSnapshot?.sections.flatMap(({ facts }) => facts.map(({ versionId }) => versionId)) ?? []);
      if (material.links.some(({ claim_version_ids: ids }) => ids.some((id) => sellerFacts.has(id) && !briefVersions.has(id)))) {
        throw new ComparisonError("brief_changed");
      }
    }
  }
  const oldIds = new Set(previous?.material_version_ids ?? []);
  for (const material of materials.values()) {
    // A newly verified edition must use the current day and current bases.
    // Existing unchanged editions retain their original provenance.
    if (!oldIds.has(material.id) && (material.basis.sellerAsOf !== asOf
      || (material.kind !== "brief" && material.basis.competitorAsOf !== asOf))) throw new ComparisonError("inputs_changed");
    if (!validLinks(material, active)) throw new ComparisonError("inputs_changed");
  }
}

export function publishRelease(pool, workspaceId, {
  operationKey, expectedReleaseN, briefVersionId, competitors = [], changeIds = [], reason, now = new Date(), checkInputs,
}) {
  if (!operationKey) throw new ComparisonError("missing_operation");
  return withComparisonWorkspace(pool, workspaceId, async (client) => {
    const priorOperation = await readReleaseRow(client, workspaceId, { operationKey });
    if (priorOperation) return { release: priorOperation.content, repeated: true, changed: false };
    const previous = await readReleaseRow(client, workspaceId);
    if ((previous?.n ?? 0) !== expectedReleaseN) throw new ComparisonError("release_changed");
    const pairs = new Map((previous?.content.competitors ?? []).map((pair) => [pair.key, pair]));
    if (new Set(competitors.map(({ key }) => key)).size !== competitors.length) throw new ComparisonError("duplicate_competitor");
    for (const pair of competitors) pairs.set(pair.key, pair);
    const brief = briefVersionId ? { versionId: briefVersionId } : previous?.content.brief;
    const candidate = { ...(brief && { brief }), competitors: [...pairs.values()].sort((a, b) => a.key.localeCompare(b.key)) };
    if (previous && isDeepStrictEqual(candidate, {
      ...(previous.content.brief && { brief: previous.content.brief }), competitors: previous.content.competitors,
    })) return { release: previous.content, changed: false, repeated: false };
    const createdAt = now.toISOString();
    const release = validateRelease({ workspaceId, n: expectedReleaseN + 1, createdAt, reason, changeIds, ...candidate });
    const versionIds = versionIdsOf(release);
    const materials = await releaseMaterials(client, workspaceId, versionIds);
    if (materials.size !== versionIds.length) throw new ComparisonError("version_unavailable");
    await checkCandidate(client, release, materials, createdAt.slice(0, 10), previous);
    await checkInputs?.(client);
    await client.query(`
      INSERT INTO ws.release (workspace_id,n,operation_key,created_at,reason,change_ids,content,material_version_ids)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    `, [workspaceId, release.n, operationKey, createdAt, reason, changeIds, release, versionIds]);
    await client.query("UPDATE ws.material SET current_version_id = NULL WHERE workspace_id = $1 AND current_version_id IS NOT NULL AND NOT current_version_id = ANY($2::text[])",
      [workspaceId, versionIds]);
    await client.query(`
      UPDATE ws.material m SET current_version_id = v.id FROM ws.material_version v
      WHERE (m.workspace_id,m.id) = (v.workspace_id,v.material_id) AND m.workspace_id = $1
        AND v.id = ANY($2::text[]) AND m.current_version_id IS DISTINCT FROM v.id
    `, [workspaceId, versionIds]);
    await client.query(`
      UPDATE ws.thesis_link SET current = (material_version_id = ANY($2::text[]))
      WHERE workspace_id = $1 AND current IS DISTINCT FROM (material_version_id = ANY($2::text[]))
    `, [workspaceId, versionIds]);
    await client.query("UPDATE ws.material_version SET status = 'published' WHERE workspace_id = $1 AND id = ANY($2::text[]) AND status = 'verified'",
      [workspaceId, versionIds]);
    for (const pair of competitors) {
      await client.query(`
        UPDATE ws.comparison cmp SET state = $3, reason = $4, updated_at = $5
        FROM ws.competitor c WHERE (cmp.workspace_id,cmp.competitor_id) = (c.workspace_id,c.id)
          AND c.workspace_id = $1 AND c.key = $2
      `, [workspaceId, pair.key, pair.state, pair.reason ?? null, createdAt]);
      await client.query(`
        UPDATE ws.topic_gap g SET resolved_at = $4
        FROM ws.competitor c
        WHERE (g.workspace_id,g.competitor_id) = (c.workspace_id,c.id)
          AND g.workspace_id = $1 AND c.key = $2 AND g.resolved_at IS NULL
          AND cardinality(g.question_ids) > 0 AND NOT EXISTS (
            SELECT 1 FROM kb.question q WHERE q.id = ANY(g.question_ids) AND NOT EXISTS (
              SELECT 1 FROM ws.thesis_link t
              JOIN ws.material m ON (m.workspace_id,m.id) = (t.workspace_id,t.material_id)
              JOIN kb.claim_version v ON v.id = ANY(t.claim_version_ids)
              JOIN kb.claim f ON f.id = v.claim_id
              WHERE t.workspace_id = $1 AND t.material_version_id = ANY($3::text[])
                AND split_part(m.key, '.', 2) = g.topic
                AND (g.feature IS NULL OR m.key LIKE '%.' || g.feature)
                AND f.product_id = q.product_id AND f.predicate = q.predicate
                AND f.subject @> q.subject AND f.conditions = q.conditions
                AND (NOT f.subject ? 'plan' OR q.subject ? 'plan')
                AND q.ask <> 'plans'
            )
          )
      `, [workspaceId, pair.key, pair.cards.map(({ versionId }) => versionId), createdAt]);
    }
    return { release, changed: true, repeated: false };
  });
}

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { validateMaterialDraft, validateVerificationResult } from "../contracts/pair.mjs";
import { passed } from "../pair/repair.mjs";
import { ComparisonError, withComparisonWorkspace } from "./context.mjs";

export const address = (materialKey, locator) => JSON.stringify([materialKey, locator]);
const ids = (values) => [...new Set(values)];

// An edition stores row addresses independently of the rendered Markdown.
export function overlayFragments(previous, patch, replaced = []) {
  const remove = new Set(replaced);
  const changes = new Map(patch.map((row) => [row.locator, row]));
  if (changes.size !== patch.length) throw new ComparisonError("duplicate_fragment");
  const rows = previous.flatMap((row) => {
    const replacement = changes.get(row.locator);
    changes.delete(row.locator);
    if (replacement) return [replacement];
    return remove.has(row.locator) ? [] : [row];
  });
  return [...rows, ...changes.values()];
}

async function scopeOf(client, workspaceId, draft) {
  const { rows: [owner] } = await client.query(`
    SELECT c.id AS competitor_id, c.product_id AS competitor, seller.seller_product_id AS seller
    FROM ws.sales_context seller
    LEFT JOIN ws.competitor c ON c.workspace_id = seller.workspace_id AND c.key = $2 AND c.status = 'active'
    WHERE seller.workspace_id = $1
  `, [workspaceId, draft.competitorKey ?? null]);
  if (!owner || (draft.competitorKey && !owner.competitor_id)) throw new ComparisonError("material_unavailable");
  if (draft.competitorKey) {
    const { rowCount } = await client.query(`
      SELECT 1 FROM ws.material_version v JOIN ws.material m
        ON (m.workspace_id, m.id) = (v.workspace_id, v.material_id)
      WHERE v.workspace_id = $1 AND v.id = $2 AND m.kind = 'brief'
        AND v.status IN ('verified', 'published') AND v.basis->>'sellerProductId' = $3
    `, [workspaceId, draft.basis.briefVersionId, owner.seller]);
    if (rowCount !== 1) throw new ComparisonError("version_unavailable");
  }
  return owner;
}

async function verifiedSupports(client, workspaceId, draft, chosen, owner) {
  const versions = ids(draft.theses.flatMap(({ claimVersionIds }) => claimVersionIds));
  const events = ids(draft.theses.flatMap(({ eventIds = [] }) => eventIds));
  const { rows: claims } = await client.query(`
    SELECT v.id, v.claim_id, c.product_id FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id
    WHERE v.id = ANY($1::text[]) AND c.product_id = ANY($2::text[])
  `, [versions, [owner.seller, ...(owner.competitor ? [owner.competitor] : [])]]);
  const { rows: participants } = await client.query(`
    SELECT DISTINCT e.id FROM kb.customer_event e JOIN kb.event_participant p ON p.event_id = e.id
    WHERE e.id = ANY($1::text[]) AND p.product_id = ANY($2::text[]) AND e.confirmation <> 'logo_only'
  `, [events, [owner.seller, ...(owner.competitor ? [owner.competitor] : [])]]);
  if (versions.length !== claims.length || events.length !== participants.length) throw new ComparisonError("foreign_support");
  if (owner.competitor) {
    const sellerVersions = claims.filter(({ product_id: productId }) => productId === owner.seller).map(({ id }) => id);
    const { rows: [{ found }] } = await client.query(`
      SELECT COALESCE(array_agg(DISTINCT version_id), '{}') AS found
      FROM ws.thesis_link t CROSS JOIN LATERAL unnest(t.claim_version_ids) AS version_id
      WHERE t.workspace_id = $1 AND t.material_version_id = $2 AND version_id = ANY($3::text[])
    `, [workspaceId, draft.basis.briefVersionId, sellerVersions]);
    if (found.length !== sellerVersions.length) throw new ComparisonError("foreign_support");
  }
  const { rows: evidence } = await client.query(`
    SELECT DISTINCT version_id AS basis, evidence_id FROM kb.observation WHERE version_id = ANY($1::text[])
    UNION
    SELECT DISTINCT event_id, evidence_id FROM kb.event_evidence WHERE event_id = ANY($2::text[])
  `, [versions, events]);
  const claimOf = new Map(claims.map(({ id, claim_id: claimId }) => [id, claimId]));
  const proof = new Set(evidence.map(({ basis, evidence_id: id }) => address(basis, id)));
  const evidenceByLink = new Map(chosen.map(({ materialKey, locator, evidenceIds }) => [address(materialKey, locator), ids(evidenceIds)]));
  for (const link of draft.theses) {
    const key = address(link.materialKey, link.locator);
    const bases = [...link.claimVersionIds, ...(link.eventIds ?? [])];
    const list = evidenceByLink.get(key) ?? [];
    if (list.some((id) => !bases.some((basis) => proof.has(address(basis, id))))) throw new ComparisonError("foreign_evidence");
    evidenceByLink.delete(key);
  }
  if (evidenceByLink.size) throw new ComparisonError("unknown_address");
  return claimOf;
}

function candidates(draft) {
  if (draft.brief) return [{ kind: "brief", key: "brief", addressKey: "brief", content: draft.brief }];
  return [
    ...(draft.document || !draft.cards?.length ? [{
      kind: "document", key: draft.competitorKey, addressKey: `doc:${draft.competitorKey}`,
      content: draft.document ?? { sections: [] },
    }] : []),
    ...(draft.cards ?? []).map((card) => ({ kind: "card", key: card.id, addressKey: card.id, content: card })),
  ];
}

async function insertCandidate(client, workspaceId, owner, artifact, stageKey, item, claimOf, time) {
  const { draft, evidence = [] } = artifact;
  const { rows: [material] } = await client.query(`
    INSERT INTO ws.material (workspace_id, id, kind, key, competitor_id, competitor_key)
    VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (workspace_id, kind, key) DO UPDATE SET key = EXCLUDED.key
    RETURNING id, current_version_id
  `, [workspaceId, randomUUID(), item.kind, item.key, owner.competitor_id, draft.competitorKey ?? null]);
  const id = randomUUID();
  const basis = { ...draft.basis, stageKey, sellerProductId: owner.seller, ...(owner.competitor && { competitorProductId: owner.competitor }) };
  const { rows: [version] } = await client.query(`
    INSERT INTO ws.material_version (workspace_id, id, material_id, n, draft_id, content, basis, status, prev_version_id, created_at)
    SELECT $1,$2,$3,coalesce(max(n),0)+1,$4,$5,$6,'draft',$7,$8
    FROM ws.material_version WHERE workspace_id = $1 AND material_id = $3
    RETURNING id, n
  `, [workspaceId, id, material.id, draft.draftId, item.content, basis, material.current_version_id, time]);
  const links = draft.theses.filter(({ materialKey }) => materialKey === item.addressKey);
  const calculationIds = new Map();
  for (const calculation of draft.calculations.filter(({ key }) => links.some(({ calculationKey }) => calculationKey === key))) {
    const calculationId = randomUUID();
    await client.query(`
      INSERT INTO ws.calculation (workspace_id,id,material_version_id,key,formula,inputs,result) VALUES ($1,$2,$3,$4,$5,$6,$7)
    `, [workspaceId, calculationId, id, calculation.key, calculation.formula, JSON.stringify(calculation.inputs), calculation.result]);
    calculationIds.set(calculation.key, calculationId);
  }
  for (const link of links) {
    const chosen = evidence.find(({ materialKey, locator }) => materialKey === item.addressKey && locator === link.locator);
    await client.query(`
      INSERT INTO ws.thesis_link (workspace_id,id,material_version_id,material_id,material_key,locator,
        claim_version_ids,claim_ids,event_ids,evidence_ids,calculation_id,assumption)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    `, [workspaceId, randomUUID(), id, material.id, item.key, link.locator, link.claimVersionIds,
      ids(link.claimVersionIds.map((versionId) => claimOf.get(versionId))), link.eventIds ?? [], chosen?.evidenceIds ?? [],
      calculationIds.get(link.calculationKey) ?? null, link.assumption ?? null]);
  }
  return { id: version.id, n: version.n, key: item.addressKey, status: "draft" };
}

export async function loadMaterialStage(client, workspaceId, stageKey) {
  const { rows } = await client.query(`
    SELECT v.id, v.n, v.status, v.verification, v.basis->'artifact' AS artifact,
      CASE m.kind WHEN 'document' THEN 'doc:' || m.key ELSE m.key END AS key
    FROM ws.material_version v JOIN ws.material m ON (m.workspace_id, m.id) = (v.workspace_id, v.material_id)
    WHERE v.workspace_id = $1 AND v.basis->>'stageKey' = $2
    ORDER BY m.kind, m.key
  `, [workspaceId, stageKey]);
  const stored = rows.find(({ artifact }) => artifact);
  return stored ? {
    artifact: stored.artifact, verification: stored.verification,
    versions: rows.map(({ id, n, key, status }) => ({ id, n, key, status })),
  } : null;
}

export function saveMaterialDraft(pool, workspaceId, stageKey, artifact, { now = new Date() } = {}) {
  if (!stageKey) throw new ComparisonError("missing_stage");
  const { draft, evidence = [] } = artifact;
  validateMaterialDraft(draft);
  if (draft.workspaceId !== workspaceId) throw new ComparisonError("workspace_mismatch");
  return withComparisonWorkspace(pool, workspaceId, async (client) => {
    const existing = await loadMaterialStage(client, workspaceId, stageKey);
    if (existing) {
      if (!isDeepStrictEqual(existing.artifact, JSON.parse(JSON.stringify(artifact)))) throw new ComparisonError("stage_conflict");
      return existing;
    }
    const owner = await scopeOf(client, workspaceId, draft);
    const claimOf = await verifiedSupports(client, workspaceId, draft, evidence, owner);
    const versions = [];
    for (const item of candidates(draft)) {
      versions.push(await insertCandidate(client, workspaceId, owner, artifact, stageKey, item, claimOf, now));
    }
    await client.query(`
      UPDATE ws.material_version SET basis = basis || jsonb_build_object('artifact', $3::jsonb)
      WHERE workspace_id = $1 AND id = $2
    `, [workspaceId, versions[0].id, JSON.stringify(artifact)]);
    return loadMaterialStage(client, workspaceId, stageKey);
  }, { repeatableRead: false });
}

export function saveMaterialVerification(pool, workspaceId, stageKey, verification) {
  validateVerificationResult(verification);
  return withComparisonWorkspace(pool, workspaceId, async (client) => {
    const stored = await loadMaterialStage(client, workspaceId, stageKey);
    if (!stored || stored.artifact.draft.draftId !== verification.draftId) throw new ComparisonError("version_unavailable");
    if (stored.verification) {
      if (!isDeepStrictEqual(stored.verification, verification)) throw new ComparisonError("stage_conflict");
      return stored;
    }
    const draft = stored.artifact.draft;
    const addresses = new Set(verification.theses.map(({ materialKey, locator }) => address(materialKey, locator)));
    if (draft.theses.some(({ materialKey, locator }) => !addresses.has(address(materialKey, locator)))
        || (verification.pass && addresses.size !== draft.theses.length)) {
      throw new ComparisonError("incomplete_verification");
    }
    await client.query(`
      UPDATE ws.material_version SET verification = $3, status = $4
      WHERE workspace_id = $1 AND id = ANY($2::text[]) AND status = 'draft'
    `, [workspaceId, stored.versions.map(({ id }) => id), verification, passed(verification, draft) ? "verified" : "failed"]);
    return loadMaterialStage(client, workspaceId, stageKey);
  }, { repeatableRead: false });
}

export async function loadStageFailure(client, workspaceId, stageKey, phase) {
  const { rows: [row] } = await client.query(`
    SELECT outcome->'firstStageFailures'->$2->>$3 AS code FROM ws.preview_run WHERE workspace_id = $1
  `, [workspaceId, stageKey, phase]);
  return row?.code;
}

export function saveStageFailure(pool, workspaceId, stageKey, phase, code) {
  return withComparisonWorkspace(pool, workspaceId, async (client) => {
    const { rowCount } = await client.query(`
      UPDATE ws.preview_run SET outcome = coalesce(outcome, '{}') || jsonb_build_object(
        'firstStageFailures', coalesce(outcome->'firstStageFailures', '{}') || jsonb_build_object(
          $2::text, coalesce(outcome->'firstStageFailures'->$2::text, '{}') || jsonb_build_object($3::text, $4::text)
        )
      ) WHERE workspace_id = $1
    `, [workspaceId, stageKey, phase, code]);
    if (!rowCount) throw new ComparisonError("workspace_unavailable");
  }, { repeatableRead: false });
}

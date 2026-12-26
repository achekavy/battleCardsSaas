import { withWorkspace } from "../db/workspace.mjs";
import { ComparisonError } from "./context.mjs";
import { parseLocator, slice } from "./fragments.mjs";
import { loadSourceHistory, sourceEntries } from "../release/sources.mjs";

// Bound to a release and its own version, even when a newer version uses the
// same address. No raw collector task, run, question or private foreign key.
export function traceFragment(pool, workspaceId, releaseN, materialKey, locator) {
  return withWorkspace(pool, workspaceId, async (client) => {
    const { rows: [fragment] } = await client.query(`
      SELECT r.created_at, v.id AS version_id, v.content, v.basis, t.claim_version_ids, t.event_ids, t.evidence_ids, t.assumption,
        c.key AS calculation_key, c.formula, c.inputs, c.result
      FROM ws.release r
      JOIN ws.material_version v ON v.workspace_id = r.workspace_id AND v.id = ANY(r.material_version_ids)
      JOIN ws.material m ON (m.workspace_id, m.id) = (v.workspace_id, v.material_id)
      JOIN ws.thesis_link t ON (t.workspace_id, t.material_version_id) = (v.workspace_id, v.id)
      LEFT JOIN ws.calculation c ON (c.workspace_id, c.id) = (t.workspace_id, t.calculation_id)
      WHERE r.workspace_id = $1 AND r.n = $2 AND t.locator = $4
        AND CASE m.kind WHEN 'document' THEN 'doc:' || m.key ELSE m.key END = $3
    `, [workspaceId, releaseN, materialKey, locator]);
    if (!fragment) throw new ComparisonError("material_unavailable");
    const { rows: facts } = await client.query(`
      SELECT c.product_id AS "productId", c.predicate, c.subject, c.conditions, v.id AS "versionId",
        v.value, v.effective_from AS "effectiveFrom", v.effective_to AS "effectiveTo"
      FROM kb.claim_version v JOIN kb.claim c ON c.id = v.claim_id WHERE v.id = ANY($1::text[])
      ORDER BY c.product_id, c.predicate, v.id
    `, [fragment.claim_version_ids]);
    const { rows: evidence } = await client.query(`
      SELECT e.id AS "evidenceId", s.url, e.quote, e.material_type AS "materialType"
      FROM kb.evidence e JOIN kb.source s ON s.id = e.source_id WHERE e.id = ANY($1::text[])
      ORDER BY s.url, e.id
    `, [fragment.evidence_ids]);
    const link = { materialKey, locator, claimVersionIds: fragment.claim_version_ids, eventIds: fragment.event_ids };
    const history = await loadSourceHistory(client, { versionIds: link.claimVersionIds, eventIds: link.eventIds });
    const sources = sourceEntries({
      links: [link], chosen: [{ materialKey, locator, evidenceIds: fragment.evidence_ids }],
      history, asOf: fragment.created_at.toISOString(),
    }).map(({ url, checkedAt, materialType }) => ({ url, checkedAt, materialType }));
    const base = locator.split("@")[0];
    const field = /^(points|leadSays)\[(\d+)\]$/.exec(base);
    const whole = fragment.basis.artifact?.rows?.find((row) => row.locator === base)?.text
      ?? fragment.assumption ?? (field ? fragment.content[field[1]]?.[Number(field[2])] : fragment.content[base]);
    const range = typeof whole === "string" ? parseLocator(locator, whole) : null;
    return {
      versionId: fragment.version_id, materialKey, locator, releasedAt: fragment.created_at.toISOString(), facts, evidence, sources,
      ...(range && { text: slice(whole, range.start, range.end) }),
      ...(fragment.calculation_key && { calculation: {
        key: fragment.calculation_key, formula: fragment.formula, inputs: fragment.inputs, result: fragment.result,
      } }),
      ...(fragment.assumption && { assumption: fragment.assumption }),
    };
  }, { repeatableRead: true });
}

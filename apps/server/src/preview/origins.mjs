// Accepted evidence only. Workspace readers can see the quote and its provenance,
// but retrieving cached page bodies and forwarding source instructions is outside this boundary.
export async function readOrigins(db, evidenceIds) {
  if (evidenceIds.length === 0) return new Map();
  const { rows } = await db.query(`
    SELECT e.id AS "evidenceId", e.origin_key AS "originKey", s.url, s.publisher,
      e.author_type AS "authorType", e.material_type AS "materialType", e.quote,
      ARRAY(SELECT DISTINCT a.product_id FROM kb.evidence_attempt ea
        JOIN kb.check_attempt a ON a.id = ea.check_attempt_id
        WHERE ea.evidence_id = e.id AND a.product_id IS NOT NULL ORDER BY a.product_id) AS "productIds"
    FROM kb.evidence e JOIN kb.source s ON s.id = e.source_id
    WHERE e.id = ANY($1::text[]) ORDER BY e.id
  `, [evidenceIds]);
  return new Map(rows.map((row) => [row.evidenceId, row]));
}

export function originOf({ evidenceId, originKey, url, publisher }) {
  return { evidenceId, originKey, url, publisher };
}

const day = (value) => (value ? new Date(value).toISOString().slice(0, 10) : null);

// Evidence ID -> where it came from: page, passage, author, dates and every reading that saw it.
// A service command for local checks: no client API, no network, no writes.
export async function traceEvidence(db, evidenceId) {
  const { rows: [evidence] } = await db.query(`
    SELECT e.id, e.locator, e.quote, e.author_type, e.material_type, e.published_at, e.first_seen_at, e.origin_key,
      s.url, s.publisher, s.last_text, s.last_read_at, s.last_read_outcome
    FROM kb.evidence e JOIN kb.source s ON s.id = e.source_id WHERE e.id = $1
  `, [evidenceId]);
  if (!evidence) return null;
  const { rows: readings } = await db.query(`
    SELECT a.id, a.run_id, a.batch_id, a.read_at, a.finished_at, a.outcome, a.scope
    FROM kb.evidence_attempt ea JOIN kb.check_attempt a ON a.id = ea.check_attempt_id
    WHERE ea.evidence_id = $1 ORDER BY a.read_at, a.id
  `, [evidenceId]);
  const { rows: claims } = await db.query(`
    SELECT DISTINCT o.claim_id, o.version_id, v.effective_from, v.effective_to
    FROM kb.observation o LEFT JOIN kb.claim_version v ON v.id = o.version_id
    WHERE o.evidence_id = $1 ORDER BY o.claim_id, o.version_id
  `, [evidenceId]);
  const normalize = (text) => (text ?? "").replace(/\s+/gu, " ").trim();
  return {
    evidenceId: evidence.id,
    url: evidence.url,
    publisher: evidence.publisher,
    locator: evidence.locator,
    quote: evidence.quote,
    authorType: evidence.author_type,
    materialType: evidence.material_type,
    publishedAt: evidence.published_at,
    firstSeenAt: evidence.first_seen_at.toISOString(),
    originKey: evidence.origin_key,
    readings: readings.map((row) => ({
      attemptId: row.id, runId: row.run_id, batchId: row.batch_id,
      readAt: row.read_at?.toISOString() ?? null, outcome: row.outcome, scope: row.scope,
    })),
    supports: claims.map(({ claim_id: claimId, version_id: versionId, effective_from: from, effective_to: to }) => ({
      claimId, versionId, effectiveFrom: day(from), effectiveTo: day(to),
    })),
    // Whether the latest stored text of the page still contains the quote.
    stillOnPage: normalize(evidence.last_text).includes(normalize(evidence.quote)),
    lastReadAt: evidence.last_read_at?.toISOString() ?? null,
    lastReadOutcome: evidence.last_read_outcome,
  };
}

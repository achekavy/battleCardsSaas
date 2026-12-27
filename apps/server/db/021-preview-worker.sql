CREATE FUNCTION ops.clean_preview_jobs(cutoff timestamptz DEFAULT clock_timestamp()) RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
  WITH removed AS (
    DELETE FROM ops.job
    WHERE kind IN ('preview', 'preview_cleanup') AND status IN ('done', 'failed')
      AND finished_at <= least(cutoff, clock_timestamp()) - interval '2160 hours'
    RETURNING 1
  )
  SELECT count(*)::integer FROM removed
$$;
REVOKE ALL ON FUNCTION ops.clean_preview_jobs(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.clean_preview_jobs(timestamptz) TO ops_worker;

ALTER TABLE ops.pair_attempt ADD COLUMN reserved_usd numeric CHECK (reserved_usd >= 0);
GRANT UPDATE (reserved_usd) ON ops.pair_attempt TO ops_worker;

CREATE INDEX usage_preview_workspace ON ops.usage ((record->>'workspaceId')) WHERE record ? 'workspaceId';

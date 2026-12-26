-- Older deployments already applied the shared private-job migration 015.
ALTER TABLE ops.job DROP CONSTRAINT job_kind_check;
ALTER TABLE ops.job DROP CONSTRAINT job_private_payload_check;
ALTER TABLE ops.job ADD CONSTRAINT job_kind_check CHECK (kind IN ('research', 'preview', 'preview_cleanup', 'rebuild'));
ALTER TABLE ops.job ADD CONSTRAINT job_private_payload_check CHECK (
    kind = 'research'
    OR (kind = 'rebuild' AND payload ?& ARRAY['changeIds','targets','reconsider','unsafe']
        AND (payload - ARRAY['changeIds','targets','reconsider','unsafe']) = '{}'::jsonb)
    OR (kind IN ('preview', 'preview_cleanup') AND payload ?& ARRAY['step', 'action']
        AND (payload - 'step' - 'action') = '{}'::jsonb
        AND jsonb_typeof(payload -> 'step') = 'number' AND jsonb_typeof(payload -> 'action') = 'string')
);
CREATE UNIQUE INDEX rebuild_one_running ON ops.job (workspace_id) WHERE kind = 'rebuild' AND status = 'running';
CREATE UNIQUE INDEX rebuild_one_waiting ON ops.job (workspace_id) WHERE kind = 'rebuild' AND status = 'queued';

CREATE FUNCTION ops.clean_rebuild_jobs() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    WITH removed AS (
        DELETE FROM ops.job WHERE kind = 'rebuild' AND status IN ('done','failed')
            AND finished_at < CURRENT_TIMESTAMP - interval '90 days'
        RETURNING 1
    )
    SELECT count(*)::integer FROM removed
$$;
REVOKE ALL ON FUNCTION ops.clean_rebuild_jobs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.clean_rebuild_jobs() TO ops_worker;

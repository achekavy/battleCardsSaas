ALTER TABLE ops.job ADD COLUMN rebuild_workspace_kind text;

-- The owner needs this only while backfilling existing jobs under forced RLS.
CREATE POLICY rebuild_routing_backfill ON ws.workspace FOR SELECT TO CURRENT_USER USING (true);
UPDATE ops.job AS job SET rebuild_workspace_kind = workspace.kind
FROM ws.workspace AS workspace
WHERE job.kind = 'rebuild' AND job.workspace_id = workspace.id;
DROP POLICY rebuild_routing_backfill ON ws.workspace;

UPDATE ops.job
SET status = 'failed', lease_until = NULL, finished_at = clock_timestamp(), error = 'workspace_unavailable'
WHERE kind = 'rebuild' AND rebuild_workspace_kind IS NULL AND status IN ('queued', 'running');

ALTER TABLE ops.job ADD CONSTRAINT job_rebuild_routing_check CHECK (
    CASE WHEN kind = 'rebuild'
      THEN COALESCE(rebuild_workspace_kind IN ('company', 'preview'), status IN ('done', 'failed'))
      ELSE rebuild_workspace_kind IS NULL
    END
);

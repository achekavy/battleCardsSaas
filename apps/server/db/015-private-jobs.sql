-- Private jobs of a workspace in the same queue (architecture «Служебная зона ops»):
-- public research keeps no workspace; a preview step or cleanup always carries its trusted workspace ID.
-- The payload of a private job holds only the step and the action, never free text or workspace data.
ALTER TABLE ops.job DROP CONSTRAINT job_kind_check;
ALTER TABLE ops.job DROP CONSTRAINT job_workspace_id_check;
ALTER TABLE ops.job ADD CONSTRAINT job_kind_check CHECK (kind IN ('research', 'preview', 'preview_cleanup'));
ALTER TABLE ops.job ADD CONSTRAINT job_workspace_id_check CHECK ((kind = 'research') = (workspace_id IS NULL));
ALTER TABLE ops.job ADD CONSTRAINT job_private_payload_check CHECK (
    kind = 'research'
    OR (payload ?& ARRAY['step', 'action'] AND (payload - 'step' - 'action') = '{}'::jsonb
        AND jsonb_typeof(payload -> 'step') = 'number' AND jsonb_typeof(payload -> 'action') = 'string')
);
CREATE INDEX ready_jobs_by_kind ON ops.job (kind, priority, run_after, id) WHERE status = 'queued';

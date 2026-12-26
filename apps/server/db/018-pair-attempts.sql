ALTER TABLE ops.job DROP CONSTRAINT job_kind_check;
ALTER TABLE ops.job DROP CONSTRAINT job_private_payload_check;
ALTER TABLE ops.job ADD CONSTRAINT job_kind_check CHECK (
    kind IN ('research', 'preview', 'preview_cleanup', 'rebuild', 'pair_build')
);
ALTER TABLE ops.job ADD CONSTRAINT job_private_payload_check CHECK (
    kind = 'research'
    OR (kind = 'pair_build' AND payload = '{}'::jsonb)
    OR (kind = 'rebuild' AND payload ?& ARRAY['changeIds','targets','reconsider','unsafe']
        AND (payload - ARRAY['changeIds','targets','reconsider','unsafe']) = '{}'::jsonb)
    OR (kind IN ('preview', 'preview_cleanup') AND payload ?& ARRAY['step','action']
        AND (payload - 'step' - 'action') = '{}'::jsonb
        AND jsonb_typeof(payload -> 'step') = 'number' AND jsonb_typeof(payload -> 'action') = 'string')
);

-- An unresolved paid attempt survives the worker, its lease and any input
-- change. Keys identify a saved stage without copying private input or text.
CREATE TABLE ops.pair_attempt (
    workspace_id text PRIMARY KEY CHECK (workspace_id <> ''),
    id text NOT NULL UNIQUE CHECK (id <> ''),
    operation_id text NOT NULL CHECK (operation_id <> ''),
    stage_key text NOT NULL CHECK (stage_key <> ''),
    phase text NOT NULL CHECK (phase IN ('build','verify')),
    started_at timestamptz NOT NULL
);
REVOKE ALL ON ops.pair_attempt FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON ops.pair_attempt TO ops_worker;

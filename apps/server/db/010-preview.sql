-- Private rows of a domain preview: the secret link and the run state.
-- Both belong to a workspace root of kind 'preview'; the composite key makes that a database rule.
ALTER TABLE ws.workspace ADD CONSTRAINT workspace_id_kind_key UNIQUE (id, kind);

CREATE TABLE ws.access_link (
    workspace_id text PRIMARY KEY,
    workspace_kind text NOT NULL DEFAULT 'preview' CHECK (workspace_kind = 'preview'),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    created_at timestamptz NOT NULL,
    last_used_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (last_used_at >= created_at),
    CHECK (expires_at = last_used_at + interval '720 hours'),
    CHECK (revoked_at IS NULL OR revoked_at >= created_at),
    FOREIGN KEY (workspace_id, workspace_kind) REFERENCES ws.workspace (id, kind) ON DELETE CASCADE
);

CREATE TABLE ws.preview_run (
    workspace_id text PRIMARY KEY,
    workspace_kind text NOT NULL DEFAULT 'preview' CHECK (workspace_kind = 'preview'),
    preview_id uuid NOT NULL UNIQUE,
    domain text NOT NULL CHECK (domain <> '' AND length(domain) <= 2048),
    state text NOT NULL DEFAULT 'identifying' CHECK (state IN (
        'identifying', 'needs_choice', 'searching', 'building', 'partial', 'done', 'failed', 'deferred'
    )),
    stage text NOT NULL DEFAULT 'admitted' CHECK (stage ~ '^[a-z][a-z0-9_]*$'),
    step integer NOT NULL DEFAULT 0 CHECK (step >= 0),
    selected_url text CHECK (selected_url <> '' AND length(selected_url) <= 2048),
    choices jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(choices) = 'array'),
    awaiting_product_ids text[] NOT NULL DEFAULT '{}' CHECK (array_position(awaiting_product_ids, NULL) IS NULL),
    awaiting_job_ids text[] NOT NULL DEFAULT '{}' CHECK (array_position(awaiting_job_ids, NULL) IS NULL),
    -- Actions the current step must enqueue, keyed by (workspace, step, action); reset on every step.
    actions text[] NOT NULL DEFAULT '{}' CHECK (array_position(actions, NULL) IS NULL AND (
        cardinality(actions) = 0 OR array_to_string(actions, ',') ~ '^[a-z][a-z0-9_]*(,[a-z][a-z0-9_]*)*$'
    )),
    timings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(timings) = 'object'),
    reasons text[] NOT NULL DEFAULT '{}' CHECK (array_position(reasons, NULL) IS NULL),
    deferred_until timestamptz,
    outcome jsonb CHECK (jsonb_typeof(outcome) = 'object'),
    received_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CHECK (state <> 'deferred' OR deferred_until IS NOT NULL),
    FOREIGN KEY (workspace_id, workspace_kind) REFERENCES ws.workspace (id, kind) ON DELETE CASCADE
);

ALTER TABLE ws.access_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.access_link FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.preview_run ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.preview_run FORCE ROW LEVEL SECURITY;

CREATE POLICY access_link_context ON ws.access_link
    TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());

CREATE POLICY preview_run_context ON ws.preview_run
    TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());

REVOKE ALL ON TABLE ws.access_link, ws.preview_run FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ws.access_link, ws.preview_run TO ws_worker;

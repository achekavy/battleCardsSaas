-- Nightly refresh (design «Хранилище», architecture «Служебная зона ops»).
-- Public night work has no workspace; rebuild_deadline is private and always carries its workspace ID.
-- Night and watch tables hold public IDs and public page text only, never workspace data.

ALTER TABLE ops.job DROP CONSTRAINT job_kind_check;
ALTER TABLE ops.job DROP CONSTRAINT job_workspace_id_check;
ALTER TABLE ops.job DROP CONSTRAINT job_private_payload_check;

ALTER TABLE ops.job ADD CONSTRAINT job_kind_check CHECK (kind IN (
    'research', 'preview', 'preview_cleanup', 'rebuild', 'pair_build',
    'night_watch', 'night_triage', 'night_calendar', 'rebuild_deadline'
));
ALTER TABLE ops.job ADD CONSTRAINT job_workspace_id_check CHECK (
    (kind IN ('research', 'night_watch', 'night_triage', 'night_calendar')) = (workspace_id IS NULL)
);
ALTER TABLE ops.job ADD CONSTRAINT job_private_payload_check CHECK (
    kind IN ('research', 'night_watch', 'night_triage', 'night_calendar')
    OR kind = 'rebuild_deadline'
    OR (kind = 'pair_build' AND payload = '{}'::jsonb)
    OR (kind = 'rebuild' AND payload ?& ARRAY['changeIds','targets','reconsider','unsafe']
        AND (payload - ARRAY['changeIds','targets','reconsider','unsafe']) = '{}'::jsonb)
    OR (kind IN ('preview', 'preview_cleanup') AND payload ?& ARRAY['step', 'action']
        AND (payload - 'step' - 'action') = '{}'::jsonb
        AND jsonb_typeof(payload -> 'step') = 'number' AND jsonb_typeof(payload -> 'action') = 'string')
);

CREATE FUNCTION ops.clean_night_jobs() RETURNS integer
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog AS $$
    WITH removed AS (
        DELETE FROM ops.job
        WHERE kind IN ('night_watch', 'night_triage', 'night_calendar', 'rebuild_deadline')
            AND status IN ('done', 'failed')
            AND finished_at < CURRENT_TIMESTAMP - interval '90 days'
        RETURNING 1
    )
    SELECT count(*)::integer FROM removed
$$;
REVOKE ALL ON FUNCTION ops.clean_night_jobs() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ops.clean_night_jobs() TO ops_worker;

CREATE TABLE ops.night (
    id text PRIMARY KEY,
    night_date date NOT NULL UNIQUE,
    -- A day the server was down stays in the log as missed, with no second night for it.
    status text NOT NULL CHECK (status IN ('running', 'finished', 'missed')),
    started_at timestamptz,
    planned_count integer NOT NULL CHECK (planned_count >= 0),
    late_at timestamptz,
    report jsonb CHECK (report IS NULL OR jsonb_typeof(report) = 'object'),
    CHECK ((status = 'finished') = (report IS NOT NULL)),
    CHECK ((status = 'missed') = (started_at IS NULL))
);

CREATE TABLE ops.night_item (
    night_id text NOT NULL REFERENCES ops.night(id),
    product_id text NOT NULL REFERENCES kb.product(id),
    status text NOT NULL CHECK (status IN ('pending', 'done', 'partial', 'failed', 'skipped')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    PRIMARY KEY (night_id, product_id)
);

CREATE TABLE ops.watch_source (
    source_id text PRIMARY KEY REFERENCES kb.source(id),
    baseline_hash text,
    baseline_at timestamptz,
    state text NOT NULL CHECK (state IN ('ok', 'pending', 'processing_failed')),
    failure_streak integer NOT NULL DEFAULT 0 CHECK (failure_streak >= 0),
    backup_read_at timestamptz,
    CHECK ((baseline_hash IS NULL) = (baseline_at IS NULL))
);

CREATE TABLE ops.watch_read (
    id text PRIMARY KEY,
    source_id text NOT NULL REFERENCES kb.source(id),
    -- Empty for a read made outside a night, for example a manual recheck.
    night_id text REFERENCES ops.night(id),
    url text NOT NULL,
    read_at timestamptz NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('read', 'unreachable', 'empty', 'blocked', 'partial')),
    text text,
    hash text,
    consumed_at timestamptz,
    -- Only a read or a partial read keeps text and its hash; other outcomes keep the attempt only.
    CHECK ((outcome IN ('read', 'partial')) = (hash IS NOT NULL)),
    CHECK ((text IS NULL) = (hash IS NULL))
);

CREATE TABLE ops.watch_url (
    product_id text NOT NULL REFERENCES kb.product(id),
    url_hash text NOT NULL,
    decision text NOT NULL CHECK (decision <> ''),
    PRIMARY KEY (product_id, url_hash)
);

CREATE INDEX watch_read_source_night ON ops.watch_read (source_id, night_id);

GRANT SELECT, INSERT, UPDATE ON ops.night, ops.night_item, ops.watch_source, ops.watch_url TO ops_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON ops.watch_read TO ops_worker;

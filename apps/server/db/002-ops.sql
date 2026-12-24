CREATE TABLE ops.job (
    id text PRIMARY KEY,
    kind text NOT NULL CHECK (kind = 'research'),
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object' AND NOT payload ? 'workspaceId'),
    workspace_id text CHECK (workspace_id IS NULL),
    priority text NOT NULL CHECK (priority IN ('interactive', 'background')),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'done', 'failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    run_after timestamptz NOT NULL,
    deadline timestamptz NOT NULL,
    idempotency_key text NOT NULL UNIQUE,
    request_ids text[] NOT NULL CHECK (cardinality(request_ids) > 0),
    work_key text NOT NULL,
    reason text NOT NULL CHECK (reason IN ('initial', 'preview', 'question', 'nightly', 'discover')),
    lease_until timestamptz,
    error text,
    result jsonb,
    created_at timestamptz NOT NULL,
    finished_at timestamptz,
    CHECK ((status = 'running') = (lease_until IS NOT NULL)),
    CHECK ((status IN ('done', 'failed')) = (finished_at IS NOT NULL))
);

CREATE UNIQUE INDEX active_research_work ON ops.job (work_key) WHERE status IN ('queued', 'running');
CREATE INDEX research_request_ids ON ops.job USING gin (request_ids);
CREATE INDEX ready_research_jobs ON ops.job (priority, run_after, id) WHERE status = 'queued';
CREATE INDEX expired_research_leases ON ops.job (lease_until) WHERE status = 'running';

CREATE TABLE ops.collector_run (
    id text PRIMARY KEY,
    -- The original job ID remains in task after the queue row expires.
    job_id text REFERENCES ops.job(id) ON DELETE SET NULL,
    claim_number integer NOT NULL CHECK (claim_number > 0),
    batch_id text NOT NULL UNIQUE,
    collector text NOT NULL,
    task jsonb NOT NULL CHECK (jsonb_typeof(task) = 'object' AND NOT task ? 'workspaceId'),
    reason text NOT NULL CHECK (reason IN ('initial', 'preview', 'question', 'nightly', 'discover')),
    status text NOT NULL CHECK (status IN ('running', 'done', 'failed', 'incomplete')),
    started_at timestamptz NOT NULL,
    finished_at timestamptz,
    error text,
    unknown_usage_attempts text[] NOT NULL DEFAULT '{}',
    UNIQUE (job_id, claim_number),
    CHECK ((status = 'running') = (finished_at IS NULL))
);

CREATE TABLE ops.usage (
    attempt_id text PRIMARY KEY,
    run_id text REFERENCES ops.collector_run(id),
    job_id text REFERENCES ops.job(id) ON DELETE SET NULL,
    at timestamptz NOT NULL,
    purpose text NOT NULL,
    product_id text,
    record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object')
);

CREATE INDEX usage_collection_run ON ops.usage (run_id);
CREATE INDEX usage_collection_job ON ops.usage (job_id);
CREATE INDEX usage_product_purpose ON ops.usage (product_id, purpose, at);
GRANT SELECT, INSERT, UPDATE ON ops.job, ops.collector_run, ops.usage TO ops_worker;

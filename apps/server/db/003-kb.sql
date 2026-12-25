CREATE TABLE kb.vendor (
    id text PRIMARY KEY,
    name text NOT NULL,
    main_domain text NOT NULL
);

CREATE TABLE kb.product (
    id text PRIMARY KEY,
    vendor_id text NOT NULL REFERENCES kb.vendor(id),
    name text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed', 'merged')),
    closed_at date,
    successor_id text REFERENCES kb.product(id),
    merged_into_id text REFERENCES kb.product(id),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (id <> successor_id AND id <> merged_into_id),
    CHECK ((status = 'merged') = (merged_into_id IS NOT NULL))
);

CREATE TABLE kb.source (
    id text PRIMARY KEY,
    url text NOT NULL UNIQUE,
    publisher text,
    kind text,
    last_text text,
    last_text_hash text,
    last_read_at timestamptz,
    last_outcome text CHECK (last_outcome IN ('read', 'unreachable', 'empty', 'blocked', 'partial'))
);

CREATE TABLE kb.evidence (
    id text PRIMARY KEY,
    source_id text NOT NULL REFERENCES kb.source(id),
    locator text,
    quote text NOT NULL CHECK (char_length(quote) BETWEEN 1 AND 500),
    quote_hash text NOT NULL,
    author_type text NOT NULL CHECK (author_type IN ('vendor', 'customer', 'analyst', 'reviewer', 'media', 'other')),
    material_type text NOT NULL CHECK (material_type IN (
        'pricing', 'terms', 'docs', 'changelog', 'case_study', 'review', 'comparison',
        'security', 'about', 'news', 'directory', 'other'
    )),
    published_at date,
    first_seen_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE NULLS NOT DISTINCT (source_id, locator, quote_hash)
);

CREATE TABLE kb.product_name (
    product_id text NOT NULL REFERENCES kb.product(id),
    name text NOT NULL,
    valid_from timestamptz NOT NULL,
    valid_to timestamptz,
    evidence_id text NOT NULL REFERENCES kb.evidence(id),
    is_current boolean NOT NULL DEFAULT true,
    PRIMARY KEY (product_id, name, valid_from),
    CHECK (valid_to > valid_from)
);

CREATE TABLE kb.product_domain (
    host text NOT NULL,
    path_prefix text NOT NULL CHECK (starts_with(path_prefix, '/')),
    product_id text NOT NULL REFERENCES kb.product(id),
    is_main boolean NOT NULL DEFAULT false,
    PRIMARY KEY (host, path_prefix, product_id)
);

CREATE TABLE kb.plan (
    id text PRIMARY KEY,
    product_id text NOT NULL REFERENCES kb.product(id),
    name text NOT NULL,
    former_names text[] NOT NULL DEFAULT '{}',
    status text NOT NULL DEFAULT 'active',
    UNIQUE (product_id, name)
);

CREATE TABLE kb.term (
    id text PRIMARY KEY,
    kind text NOT NULL,
    key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    label text NOT NULL,
    synonyms text[] NOT NULL DEFAULT '{}',
    parent_id text REFERENCES kb.term(id),
    UNIQUE (kind, key)
);

CREATE TABLE kb.mention (
    id text PRIMARY KEY,
    name text NOT NULL,
    domain text,
    candidate_ids text[] NOT NULL DEFAULT '{}',
    status text NOT NULL DEFAULT 'unresolved'
);

CREATE TABLE kb.identity_decision (
    id text PRIMARY KEY,
    kind text NOT NULL,
    product_ids text[] NOT NULL,
    evidence_ids text[] NOT NULL,
    decided_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    run_id text NOT NULL
);

CREATE TABLE kb.question (
    id text PRIMARY KEY,
    product_id text NOT NULL REFERENCES kb.product(id),
    section smallint NOT NULL CHECK (section BETWEEN 1 AND 9),
    predicate text,
    subject jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(subject) = 'object'),
    conditions jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(conditions) = 'object'),
    text text NOT NULL,
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'not_applicable')),
    checked text[] NOT NULL DEFAULT '{}',
    last_attempt_at timestamptz,
    question_key text NOT NULL UNIQUE
);

CREATE TABLE kb.check_attempt (
    id text PRIMARY KEY,
    run_id text NOT NULL,
    product_id text REFERENCES kb.product(id),
    source_id text REFERENCES kb.source(id),
    question_id text REFERENCES kb.question(id),
    scope text[] NOT NULL,
    started_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    outcome text NOT NULL CHECK (outcome IN ('read', 'unreachable', 'empty', 'blocked', 'partial')),
    read_summary text,
    error text,
    CHECK (finished_at >= started_at)
);

CREATE TABLE kb.claim (
    id text PRIMARY KEY,
    product_id text NOT NULL REFERENCES kb.product(id),
    section smallint NOT NULL CHECK (section BETWEEN 1 AND 9),
    predicate text NOT NULL,
    subject jsonb NOT NULL CHECK (jsonb_typeof(subject) = 'object'),
    conditions jsonb NOT NULL CHECK (jsonb_typeof(conditions) = 'object'),
    identity_key text NOT NULL UNIQUE
);

CREATE TABLE kb.claim_version (
    id text PRIMARY KEY,
    claim_id text NOT NULL REFERENCES kb.claim(id),
    value jsonb NOT NULL CHECK (jsonb_typeof(value) = 'object'),
    vendor_wording text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('rule', 'vendor_claim', 'customer_experience', 'opinion')),
    effective_from date,
    effective_to date,
    first_confirmed_at timestamptz NOT NULL,
    last_confirmed_at timestamptz NOT NULL,
    change_detected_at timestamptz,
    status text NOT NULL CHECK (status IN ('active', 'scheduled', 'superseded', 'refuted', 'expired', 'disputed')),
    prev_version_id text REFERENCES kb.claim_version(id),
    CHECK (effective_to >= effective_from),
    CHECK (last_confirmed_at >= first_confirmed_at)
);

CREATE TABLE kb.observation (
    id text PRIMARY KEY,
    claim_id text NOT NULL REFERENCES kb.claim(id),
    evidence_id text NOT NULL REFERENCES kb.evidence(id),
    check_attempt_id text NOT NULL REFERENCES kb.check_attempt(id),
    observed_at timestamptz NOT NULL,
    value jsonb NOT NULL CHECK (jsonb_typeof(value) = 'object'),
    vendor_wording text NOT NULL,
    kind text NOT NULL CHECK (kind IN ('rule', 'vendor_claim', 'customer_experience', 'opinion')),
    effective_from date,
    effective_to date,
    CHECK (effective_to >= effective_from)
);

CREATE TABLE kb.customer_event (
    id text PRIMARY KEY,
    customer text NOT NULL,
    customer_domain text,
    kind text NOT NULL CHECK (kind IN ('evaluated', 'chose', 'switched', 'uses', 'left')),
    period text,
    reason text,
    outcome text,
    confirmation text NOT NULL CHECK (confirmation IN (
        'vendor_case', 'customer_statement', 'independent', 'logo_only', 'review'
    )),
    dedup_key text NOT NULL UNIQUE
);

CREATE TABLE kb.event_participant (
    id text PRIMARY KEY,
    event_id text NOT NULL REFERENCES kb.customer_event(id),
    product_id text REFERENCES kb.product(id),
    mention_id text REFERENCES kb.mention(id),
    name text NOT NULL,
    role text NOT NULL CHECK (role IN ('considered', 'chosen', 'from', 'to', 'used')),
    CHECK (num_nonnulls(product_id, mention_id) = 1),
    UNIQUE NULLS NOT DISTINCT (event_id, role, product_id, mention_id)
);

CREATE TABLE kb.event_evidence (
    event_id text NOT NULL REFERENCES kb.customer_event(id),
    evidence_id text NOT NULL REFERENCES kb.evidence(id),
    PRIMARY KEY (event_id, evidence_id)
);

CREATE TABLE kb.conflict (
    id text PRIMARY KEY,
    claim_id text NOT NULL REFERENCES kb.claim(id),
    version_ids text[] NOT NULL CHECK (cardinality(version_ids) >= 2),
    opened_at timestamptz NOT NULL,
    resolved_at timestamptz,
    resolution text,
    CHECK (resolved_at >= opened_at)
);

CREATE TABLE kb.fact_change (
    id text PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN (
        'new', 'changed', 'became_effective', 'expired', 'refuted',
        'conflict_opened', 'conflict_resolved', 'question_answered', 'identity_changed'
    )),
    product_id text NOT NULL REFERENCES kb.product(id),
    claim_id text REFERENCES kb.claim(id),
    prev_version_id text REFERENCES kb.claim_version(id),
    new_version_id text REFERENCES kb.claim_version(id),
    detected_at timestamptz NOT NULL,
    effective_from date,
    CHECK (kind <> 'identity_changed' OR claim_id IS NULL)
);

CREATE INDEX vendor_main_domain ON kb.vendor (main_domain);
CREATE INDEX product_vendor ON kb.product (vendor_id);
CREATE INDEX product_names ON kb.product_name (name);
CREATE INDEX product_domains ON kb.product_domain (product_id);
CREATE INDEX mentions ON kb.mention (name, domain);
CREATE INDEX identity_products ON kb.identity_decision USING gin (product_ids);
CREATE INDEX question_product_section ON kb.question (product_id, section);
CREATE INDEX check_attempt_product ON kb.check_attempt (product_id);
CREATE INDEX check_attempt_source ON kb.check_attempt (source_id, finished_at);
CREATE INDEX check_attempt_question ON kb.check_attempt (question_id, finished_at);
CREATE INDEX claim_product_section ON kb.claim (product_id, section);
CREATE INDEX claim_version_claim ON kb.claim_version (claim_id, first_confirmed_at);
CREATE INDEX observation_evidence ON kb.observation (evidence_id);
CREATE INDEX event_participant_product ON kb.event_participant (product_id);
CREATE INDEX event_participant_mention ON kb.event_participant (mention_id);
CREATE INDEX event_evidence_source ON kb.event_evidence (evidence_id);
CREATE UNIQUE INDEX open_conflict_claim ON kb.conflict (claim_id) WHERE resolved_at IS NULL;
CREATE INDEX fact_change_product_time ON kb.fact_change (product_id, detected_at);

GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA kb TO kb_writer;
-- Workspace code reads public knowledge, including read history for source dates.
-- Page copies stay with intake: kb.source is granted by column in 004-intake.sql.
GRANT SELECT ON kb.vendor, kb.product, kb.product_name, kb.product_domain, kb.plan, kb.term,
    kb.mention, kb.identity_decision, kb.question, kb.check_attempt, kb.evidence, kb.claim,
    kb.claim_version, kb.observation, kb.customer_event, kb.event_participant,
    kb.event_evidence, kb.conflict, kb.fact_change TO ws_worker;

CREATE TABLE kb.batch_receipt (
    batch_id text PRIMARY KEY,
    payload_hash text NOT NULL,
    run_id text NOT NULL,
    result jsonb CHECK (jsonb_typeof(result) = 'object'),
    received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

ALTER TABLE kb.check_attempt
    ADD COLUMN batch_id text NOT NULL,
    ADD COLUMN key text NOT NULL,
    ADD COLUMN read_at timestamptz,
    ADD COLUMN received_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD UNIQUE (run_id, batch_id, key);

ALTER TABLE kb.source
    ADD COLUMN last_outcome_at timestamptz,
    ADD COLUMN last_read_outcome text CHECK (last_read_outcome IN ('read', 'partial'));
GRANT SELECT (id, url, publisher, kind, last_read_at, last_outcome, last_outcome_at, last_read_outcome)
    ON kb.source TO ws_worker;

ALTER TABLE kb.evidence
    ADD COLUMN author_name text,
    ADD COLUMN origin_key text NOT NULL;

CREATE TABLE kb.evidence_attempt (
    evidence_id text NOT NULL REFERENCES kb.evidence(id),
    check_attempt_id text NOT NULL REFERENCES kb.check_attempt(id),
    PRIMARY KEY (evidence_id, check_attempt_id)
);
CREATE INDEX evidence_attempt_attempt ON kb.evidence_attempt (check_attempt_id);

ALTER TABLE kb.product_domain
    ADD COLUMN url text NOT NULL,
    ADD COLUMN evidence_id text NOT NULL REFERENCES kb.evidence(id),
    ADD COLUMN valid_from timestamptz NOT NULL,
    ADD COLUMN valid_to timestamptz,
    ADD COLUMN is_main_product boolean NOT NULL DEFAULT false,
    ADD CHECK (valid_to > valid_from);

ALTER TABLE kb.identity_decision
    ADD COLUMN reason text NOT NULL,
    ADD COLUMN previous_binding jsonb,
    ADD COLUMN new_binding jsonb;

ALTER TABLE kb.mention
    ADD COLUMN context text,
    ADD COLUMN evidence_ids text[] NOT NULL DEFAULT '{}',
    ADD COLUMN resolved_product_id text REFERENCES kb.product(id),
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE kb.question
    ADD COLUMN ask text NOT NULL DEFAULT 'value' CHECK (ask IN ('availability', 'plans', 'value', 'conditions')),
    ADD COLUMN created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE kb.question_history (
    id text PRIMARY KEY,
    question_id text NOT NULL REFERENCES kb.question(id),
    recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    status text NOT NULL CHECK (status IN ('open', 'answered', 'not_applicable')),
    kind text CHECK (kind IN ('not_found', 'conflict', 'not_applicable', 'unclear', 'unchecked')),
    text text NOT NULL,
    checked text[] NOT NULL DEFAULT '{}',
    check_attempt_id text REFERENCES kb.check_attempt(id),
    evidence_ids text[] NOT NULL DEFAULT '{}'
);
CREATE INDEX question_history_time ON kb.question_history (question_id, recorded_at);
CREATE INDEX question_history_attempt ON kb.question_history (check_attempt_id);

ALTER TABLE kb.claim_version
    ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN replacement_from date,
    ADD COLUMN replacement_recorded_at timestamptz,
    ADD CHECK ((replacement_from IS NULL) = (replacement_recorded_at IS NULL));

ALTER TABLE kb.observation
    ADD COLUMN version_id text REFERENCES kb.claim_version(id),
    ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN limitations text,
    ADD UNIQUE (claim_id, evidence_id, observed_at);

CREATE INDEX observation_version_time ON kb.observation (version_id, recorded_at);
CREATE INDEX observation_attempt ON kb.observation (check_attempt_id);

-- The intake role adds observations. Later findings may amend versions, but not their observations.
REVOKE UPDATE, DELETE ON kb.observation FROM kb_writer;

ALTER TABLE kb.customer_event
    ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE kb.event_participant
    ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE kb.event_evidence
    DROP CONSTRAINT event_evidence_pkey,
    ADD COLUMN check_attempt_id text NOT NULL REFERENCES kb.check_attempt(id),
    ADD COLUMN recorded_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD PRIMARY KEY (event_id, evidence_id, check_attempt_id);
CREATE INDEX event_evidence_attempt ON kb.event_evidence (check_attempt_id);

ALTER TABLE kb.conflict
    ADD COLUMN resolution_evidence_ids text[] NOT NULL DEFAULT '{}';

ALTER TABLE kb.fact_change
    ADD COLUMN section smallint CHECK (section BETWEEN 1 AND 9),
    ADD COLUMN predicate text,
    ADD COLUMN subject_terms text[];

GRANT SELECT, INSERT, UPDATE, DELETE ON kb.batch_receipt, kb.evidence_attempt, kb.question_history TO kb_writer;
-- Batch receipts are intake retry state and stay hidden from workspace code.
GRANT SELECT ON kb.evidence_attempt, kb.question_history TO ws_worker;

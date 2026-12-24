-- Why a pair has no card or section yet, and which public questions the
-- workspace needed. The public question never learns who asked it.

CREATE TABLE ws.topic_gap (
    workspace_id text NOT NULL,
    id text NOT NULL CHECK (id <> ''),
    competitor_id text NOT NULL,
    topic text NOT NULL CHECK (topic IN ('summary', 'price', 'feature', 'integrations', 'security', 'implementation', 'support', 'reputation')),
    feature text CHECK (feature ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    reason_code text NOT NULL CHECK (reason_code ~ '^[a-z][a-z_]*$'),
    reason text NOT NULL CHECK (reason <> ''),
    -- Local keys separate several gaps of one topic, for example two price objections.
    situation_key text CHECK (situation_key <> ''),
    question_keys text[] NOT NULL DEFAULT '{}' CHECK (array_position(question_keys, NULL) IS NULL),
    question_ids text[] NOT NULL DEFAULT '{}' CHECK (array_position(question_ids, NULL) IS NULL),
    opened_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    resolved_at timestamptz,
    PRIMARY KEY (workspace_id, id),
    FOREIGN KEY (workspace_id, competitor_id) REFERENCES ws.competitor (workspace_id, id) ON DELETE CASCADE,
    CHECK ((topic = 'feature') OR feature IS NULL),
    CHECK (resolved_at IS NULL OR resolved_at >= opened_at)
);

-- An open gap is not duplicated.
CREATE UNIQUE INDEX topic_gap_open
    ON ws.topic_gap (workspace_id, competitor_id, topic, coalesce(feature, ''), reason_code, coalesce(situation_key, ''))
    WHERE resolved_at IS NULL;
CREATE INDEX topic_gap_open_questions ON ws.topic_gap USING gin (question_ids) WHERE resolved_at IS NULL;

CREATE TABLE ws.research_request (
    workspace_id text NOT NULL REFERENCES ws.workspace (id) ON DELETE CASCADE,
    question_id text NOT NULL REFERENCES kb.question (id),
    purpose text NOT NULL CHECK (purpose <> ''),
    question_key text CHECK (question_key <> ''),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    -- Repeating the same link has no effect.
    PRIMARY KEY (workspace_id, question_id, purpose)
);

ALTER TABLE ws.topic_gap ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.topic_gap FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.research_request ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.research_request FORCE ROW LEVEL SECURITY;

CREATE POLICY topic_gap_context ON ws.topic_gap TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());
CREATE POLICY research_request_context ON ws.research_request TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());

REVOKE ALL ON TABLE ws.topic_gap, ws.research_request FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ws.topic_gap, ws.research_request TO ws_worker;

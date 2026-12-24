-- Private materials of a workspace: the seller brief, one document per
-- competitor and cards, their versions, calculations, thesis links and releases.
-- Composite foreign keys keep every reference inside one workspace, one
-- material and one version.

CREATE TABLE ws.material (
    workspace_id text NOT NULL REFERENCES ws.workspace (id) ON DELETE CASCADE,
    id text NOT NULL CHECK (id <> ''),
    kind text NOT NULL CHECK (kind IN ('brief', 'document', 'card')),
    key text NOT NULL,
    competitor_id text,
    competitor_key text,
    current_version_id text,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, kind, key),
    UNIQUE (workspace_id, id, key),
    FOREIGN KEY (workspace_id, competitor_id, competitor_key) REFERENCES ws.competitor (workspace_id, id, key) ON DELETE CASCADE,
    CHECK ((kind = 'brief') = (competitor_id IS NULL)),
    CHECK ((competitor_id IS NULL) = (competitor_key IS NULL)),
    CHECK (kind <> 'brief' OR key = 'brief'),
    CHECK (kind <> 'document' OR key = competitor_key),
    -- A card ID starts with the key of its own competitor.
    CHECK (kind <> 'card' OR (
        key ~ '^[a-z0-9]+(-[a-z0-9]+)*\.[a-z]+\.[a-z0-9]+(-[a-z0-9]+)*$'
        AND split_part(key, '.', 1) = competitor_key
    ))
);

CREATE TABLE ws.material_version (
    workspace_id text NOT NULL,
    id text NOT NULL CHECK (id <> ''),
    material_id text NOT NULL,
    n integer NOT NULL CHECK (n >= 1),
    draft_id text CHECK (draft_id <> ''),
    content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    basis jsonb NOT NULL CHECK (jsonb_typeof(basis) = 'object'),
    verification jsonb CHECK (jsonb_typeof(verification) = 'object'),
    reason text CHECK (reason <> ''),
    status text NOT NULL CHECK (status IN ('draft', 'verified', 'published', 'withdrawn', 'failed')),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    prev_version_id text,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, material_id, n),
    UNIQUE (workspace_id, material_id, id),
    FOREIGN KEY (workspace_id, material_id) REFERENCES ws.material (workspace_id, id) ON DELETE CASCADE,
    -- The previous edition belongs to the same material.
    FOREIGN KEY (workspace_id, material_id, prev_version_id) REFERENCES ws.material_version (workspace_id, material_id, id) ON DELETE SET NULL (prev_version_id),
    CHECK (prev_version_id IS DISTINCT FROM id)
);

-- One version per material and resumable stage key.
CREATE UNIQUE INDEX material_version_stage_key
    ON ws.material_version (workspace_id, material_id, (basis ->> 'stageKey'))
    WHERE basis ? 'stageKey';

ALTER TABLE ws.material
    ADD FOREIGN KEY (workspace_id, id, current_version_id) REFERENCES ws.material_version (workspace_id, material_id, id) ON DELETE SET NULL (current_version_id);

CREATE TABLE ws.calculation (
    workspace_id text NOT NULL,
    id text NOT NULL CHECK (id <> ''),
    material_version_id text NOT NULL,
    key text NOT NULL CHECK (key <> ''),
    formula text NOT NULL CHECK (formula <> '' AND length(formula) <= 500),
    inputs jsonb NOT NULL CHECK (jsonb_typeof(inputs) = 'array' AND jsonb_array_length(inputs) > 0),
    result jsonb NOT NULL CHECK (jsonb_typeof(result) = 'object'),
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, material_version_id, key),
    UNIQUE (workspace_id, material_version_id, id),
    FOREIGN KEY (workspace_id, material_version_id) REFERENCES ws.material_version (workspace_id, id) ON DELETE CASCADE
);

CREATE TABLE ws.thesis_link (
    workspace_id text NOT NULL,
    id text NOT NULL CHECK (id <> ''),
    material_version_id text NOT NULL,
    material_id text NOT NULL,
    material_key text NOT NULL,
    locator text NOT NULL,
    claim_version_ids text[] NOT NULL DEFAULT '{}',
    claim_ids text[] NOT NULL DEFAULT '{}',
    event_ids text[] NOT NULL DEFAULT '{}',
    evidence_ids text[] NOT NULL DEFAULT '{}',
    calculation_id text,
    assumption text CHECK (assumption <> ''),
    -- True only for links of versions in the current release; maintained by the release.
    current boolean NOT NULL DEFAULT false,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, material_version_id, locator),
    FOREIGN KEY (workspace_id, material_version_id, material_id) REFERENCES ws.material_version (workspace_id, id, material_id) ON DELETE CASCADE,
    FOREIGN KEY (workspace_id, material_id, material_key) REFERENCES ws.material (workspace_id, id, key) ON DELETE CASCADE,
    -- A calculation belongs to the same version as the text that uses it.
    FOREIGN KEY (workspace_id, material_version_id, calculation_id) REFERENCES ws.calculation (workspace_id, material_version_id, id) ON DELETE CASCADE,
    CHECK (array_position(claim_version_ids, NULL) IS NULL AND array_position(claim_version_ids, '') IS NULL),
    CHECK (array_position(claim_ids, NULL) IS NULL AND array_position(claim_ids, '') IS NULL),
    CHECK (array_position(event_ids, NULL) IS NULL AND array_position(event_ids, '') IS NULL),
    CHECK (array_position(evidence_ids, NULL) IS NULL AND array_position(evidence_ids, '') IS NULL),
    CHECK (cardinality(claim_version_ids) > 0 OR cardinality(event_ids) > 0 OR calculation_id IS NOT NULL OR assumption IS NOT NULL),
    -- The locator kind follows the material, as locatorFitsMaterial in MaterialDraft:
    -- only card keys contain a dot, the brief and documents have sections.
    CHECK (CASE WHEN strpos(material_key, '.') > 0
        THEN locator ~ '^(title|say|ask|leadSays\[[0-9]\]|points\[[0-2]\])(@(0|[1-9][0-9]*)-(0|[1-9][0-9]*))?$'
        ELSE locator ~ '^s[1-8](\.row:[a-z0-9]+([._:-][a-z0-9]+)*)?(@(0|[1-9][0-9]*)-(0|[1-9][0-9]*))?$'
    END)
);

CREATE INDEX thesis_link_current_claims ON ws.thesis_link USING gin (claim_ids) WHERE current;
CREATE INDEX thesis_link_current_versions ON ws.thesis_link USING gin (claim_version_ids) WHERE current;
CREATE INDEX thesis_link_current_events ON ws.thesis_link USING gin (event_ids) WHERE current;

CREATE TABLE ws.release (
    workspace_id text NOT NULL REFERENCES ws.workspace (id) ON DELETE CASCADE,
    n integer NOT NULL CHECK (n >= 1),
    operation_key text NOT NULL CHECK (operation_key <> ''),
    created_at timestamptz NOT NULL,
    reason text NOT NULL CHECK (reason IN ('initial', 'fact_change', 'gap_closed', 'edit', 'withdrawal', 'retry')),
    change_ids text[] NOT NULL DEFAULT '{}' CHECK (array_position(change_ids, NULL) IS NULL),
    -- Full Release message at the moment of the switch, including names, states and reasons.
    content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    -- Checked against the same workspace by the release transaction.
    material_version_ids text[] NOT NULL DEFAULT '{}' CHECK (array_position(material_version_ids, NULL) IS NULL),
    PRIMARY KEY (workspace_id, n),
    UNIQUE (workspace_id, operation_key)
);

ALTER TABLE ws.material ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.material FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.material_version ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.material_version FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.calculation ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.calculation FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.thesis_link ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.thesis_link FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.release ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.release FORCE ROW LEVEL SECURITY;

CREATE POLICY material_context ON ws.material TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());
CREATE POLICY material_version_context ON ws.material_version TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());
CREATE POLICY calculation_context ON ws.calculation TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());
CREATE POLICY thesis_link_context ON ws.thesis_link TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());
CREATE POLICY release_context ON ws.release TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());

REVOKE ALL ON TABLE ws.material, ws.material_version, ws.calculation, ws.thesis_link, ws.release FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ws.material, ws.material_version, ws.calculation, ws.thesis_link, ws.release TO ws_worker;

-- Private pair setup of one workspace: who sells, against whom, in which context.
-- Every key includes workspace_id, so a child can only reference its own workspace.

CREATE TABLE ws.sales_context (
    workspace_id text PRIMARY KEY REFERENCES ws.workspace (id) ON DELETE CASCADE,
    seller_product_id text NOT NULL REFERENCES kb.product (id),
    market text CHECK (market <> ''),
    segment text CHECK (segment <> ''),
    lead_task text CHECK (lead_task <> ''),
    assumed boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE ws.competitor (
    workspace_id text NOT NULL REFERENCES ws.workspace (id) ON DELETE CASCADE,
    id text NOT NULL CHECK (id <> ''),
    key text NOT NULL CHECK (key ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
    kind text NOT NULL CHECK (kind IN ('product', 'build', 'status_quo')),
    product_id text REFERENCES kb.product (id),
    -- Selection fields used by the domain preview; a pair needs none of them.
    rank integer CHECK (rank >= 1),
    selection text CHECK (selection IN ('main', 'reserve')),
    reason text CHECK (reason <> ''),
    evidence_ids text[] NOT NULL DEFAULT '{}' CHECK (array_position(evidence_ids, NULL) IS NULL),
    hypothesis boolean NOT NULL DEFAULT false,
    objection_context text CHECK (objection_context <> ''),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace_id, id),
    UNIQUE (workspace_id, key),
    UNIQUE (workspace_id, id, key),
    CHECK ((kind = 'product') = (product_id IS NOT NULL))
);

-- One competitor row per product in a workspace; build and status quo have no product.
CREATE UNIQUE INDEX competitor_product_key ON ws.competitor (workspace_id, product_id) WHERE kind = 'product';
CREATE INDEX competitor_product_role ON ws.competitor (product_id) WHERE product_id IS NOT NULL;
CREATE INDEX sales_context_seller_role ON ws.sales_context (seller_product_id);

CREATE TABLE ws.comparison (
    workspace_id text NOT NULL,
    competitor_id text NOT NULL,
    -- Allowed fields of ComparisonRequest.context for this pair: plans, volume, assumption.
    context jsonb NOT NULL CHECK (jsonb_typeof(context) = 'object'),
    state text CHECK (state IN ('ready', 'partial', 'not_ready')),
    reason text CHECK (reason <> ''),
    updated_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (workspace_id, competitor_id),
    FOREIGN KEY (workspace_id, competitor_id) REFERENCES ws.competitor (workspace_id, id) ON DELETE CASCADE,
    CHECK (state IS DISTINCT FROM 'not_ready' OR reason IS NOT NULL)
);

ALTER TABLE ws.sales_context ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.sales_context FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.competitor ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.competitor FORCE ROW LEVEL SECURITY;
ALTER TABLE ws.comparison ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.comparison FORCE ROW LEVEL SECURITY;

CREATE POLICY sales_context_context ON ws.sales_context TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());
CREATE POLICY competitor_context ON ws.competitor TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());
CREATE POLICY comparison_context ON ws.comparison TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());

REVOKE ALL ON TABLE ws.sales_context, ws.competitor, ws.comparison FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ws.sales_context, ws.competitor, ws.comparison TO ws_worker;

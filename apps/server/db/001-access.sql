CREATE ROLE kb_writer LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE ws_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE impact_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
CREATE ROLE ops_worker LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;

CREATE SCHEMA kb;
CREATE SCHEMA ws;
CREATE SCHEMA ops;

REVOKE ALL ON SCHEMA kb, ws, ops FROM PUBLIC;
GRANT USAGE ON SCHEMA kb TO kb_writer, ws_worker;
GRANT USAGE ON SCHEMA ws TO ws_worker;
GRANT USAGE ON SCHEMA ops TO ops_worker;

CREATE FUNCTION ws.current_workspace_id()
RETURNS text
LANGUAGE sql
STABLE
SET search_path = pg_catalog
AS $$
    SELECT nullif(current_setting('app.workspace_id', true), '')
$$;

REVOKE ALL ON FUNCTION ws.current_workspace_id() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION ws.current_workspace_id() TO ws_worker;

CREATE TABLE ws.workspace (
    id text PRIMARY KEY CHECK (id <> ''),
    workspace_id text NOT NULL CHECK (workspace_id = id),
    kind text NOT NULL CHECK (kind IN ('company', 'preview')),
    name text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expires_at timestamptz,
    CHECK ((kind = 'preview') = (expires_at IS NOT NULL))
);

ALTER TABLE ws.workspace ENABLE ROW LEVEL SECURITY;
ALTER TABLE ws.workspace FORCE ROW LEVEL SECURITY;

CREATE POLICY workspace_context ON ws.workspace
    TO ws_worker
    USING (workspace_id = ws.current_workspace_id())
    WITH CHECK (workspace_id = ws.current_workspace_id());

GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ws.workspace TO ws_worker;

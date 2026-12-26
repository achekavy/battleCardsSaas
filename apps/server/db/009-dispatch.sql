CREATE TABLE ops.dispatched_change (
    change_id text PRIMARY KEY CHECK (change_id <> ''),
    dispatched_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);
REVOKE ALL ON ops.dispatched_change FROM PUBLIC;
GRANT SELECT, INSERT ON ops.dispatched_change TO ops_worker;

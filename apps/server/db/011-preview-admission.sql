-- Short-lived admission records of domain previews. No raw IP, tokens, preview texts or company links.

-- One row per accepted request: HMAC of the visitor address. Kept 24 hours.
CREATE TABLE ops.preview_admission (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    address_hash bytea NOT NULL CHECK (octet_length(address_hash) = 32),
    accepted_at timestamptz NOT NULL
);
CREATE INDEX preview_admission_address ON ops.preview_admission (address_hash, accepted_at);
CREATE INDEX preview_admission_age ON ops.preview_admission (accepted_at);

-- One row per used anti-bot confirmation: SHA-256 of the token until it could no longer be replayed.
CREATE TABLE ops.preview_confirmation (
    fingerprint bytea PRIMARY KEY CHECK (octet_length(fingerprint) = 32),
    expires_at timestamptz NOT NULL
);
CREATE INDEX preview_confirmation_expiry ON ops.preview_confirmation (expires_at);

-- One row per new root research started per UTC day and host (the daily ceiling, task 7).
CREATE TABLE ops.preview_daily_start (
    utc_day date NOT NULL,
    host_hash bytea NOT NULL CHECK (octet_length(host_hash) = 32),
    started_at timestamptz NOT NULL,
    PRIMARY KEY (utc_day, host_hash)
);

REVOKE ALL ON TABLE ops.preview_admission, ops.preview_confirmation, ops.preview_daily_start FROM PUBLIC;
GRANT SELECT, INSERT, DELETE ON TABLE ops.preview_admission, ops.preview_confirmation, ops.preview_daily_start TO ops_worker;
GRANT UPDATE ON TABLE ops.preview_confirmation TO ops_worker;
GRANT USAGE ON SEQUENCE ops.preview_admission_id_seq TO ops_worker;

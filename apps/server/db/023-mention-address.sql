CREATE TABLE kb.mention_address (
    mention_id text NOT NULL REFERENCES kb.mention(id),
    url text NOT NULL,
    evidence_id text NOT NULL,
    check_attempt_id text NOT NULL,
    PRIMARY KEY (mention_id, url, evidence_id, check_attempt_id),
    FOREIGN KEY (evidence_id, check_attempt_id)
        REFERENCES kb.evidence_attempt (evidence_id, check_attempt_id)
);

GRANT SELECT, INSERT ON kb.mention_address TO kb_writer;
GRANT SELECT ON kb.mention_address TO ws_worker;

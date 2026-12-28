-- Condition calendar (design «Календарь условий»): one calendar change per version and direction,
-- so a repeated run of the same date changes nothing.

CREATE UNIQUE INDEX fact_change_became_effective_once
    ON kb.fact_change (new_version_id) WHERE kind = 'became_effective';
CREATE UNIQUE INDEX fact_change_expired_once
    ON kb.fact_change (prev_version_id) WHERE kind = 'expired';

CREATE INDEX claim_version_effective_from ON kb.claim_version (effective_from);
CREATE INDEX claim_version_effective_to ON kb.claim_version (effective_to);

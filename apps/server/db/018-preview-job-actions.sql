-- Private queue actions are codes. New preview actions must be registered here and in preview-jobs.mjs.
ALTER TABLE ops.job ADD CONSTRAINT job_preview_action_check CHECK (
    kind NOT IN ('preview', 'preview_cleanup')
    OR (kind = 'preview' AND payload ->> 'action' IN ('start', 'identify', 'choice_wake', 'night_start', 'search'))
    OR (kind = 'preview_cleanup' AND payload ->> 'action' = 'cleanup')
);

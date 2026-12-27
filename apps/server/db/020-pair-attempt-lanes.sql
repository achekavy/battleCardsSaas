-- Companies keep their workspace-wide guard. The independent first stages of
-- a preview use one slot for the brief and one per stable competitor key.
ALTER TABLE ops.pair_attempt ADD COLUMN lane text NOT NULL DEFAULT '';
ALTER TABLE ops.pair_attempt DROP CONSTRAINT pair_attempt_pkey;
ALTER TABLE ops.pair_attempt ADD PRIMARY KEY (workspace_id, lane);

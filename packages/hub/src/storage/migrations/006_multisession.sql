-- Stage 4: sessions that outlive a connection, ownership transfer, queue reasons, remote hub
-- (plan 2026-11-28-stage-4-multisession-remote, phase 1).

-- Session token for reconnecting after a dropped socket or a hub restart (spec FR-311, D-311):
-- only its sha256 is stored, the token itself lives in the shim. `disconnected_at` is set once
-- the shim has not come back within the grace period (FR-303); NULL = connected or within it.
-- `relay` = connected through ssh from another machine (FR-308).
ALTER TABLE senior_sessions ADD COLUMN token_hash TEXT;
ALTER TABLE senior_sessions ADD COLUMN disconnected_at TEXT;
ALTER TABLE senior_sessions ADD COLUMN relay INTEGER NOT NULL DEFAULT 0 CHECK (relay IN (0, 1));
CREATE UNIQUE INDEX senior_sessions_token_idx ON senior_sessions(token_hash);

-- Sessions of a past hub have no connection any more: their tasks can be adopted at once.
UPDATE senior_sessions SET disconnected_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now');

-- Ownership transfer (FR-304), orphans (FR-306), queue (FR-307), remote result (FR-310).
ALTER TABLE tasks ADD COLUMN adopted_from_session_id TEXT REFERENCES senior_sessions(id);
ALTER TABLE tasks ADD COLUMN adopted_at TEXT;
ALTER TABLE tasks ADD COLUMN status_before_orphan TEXT
  CHECK (status_before_orphan IN ('needs_input', 'interrupted'));
ALTER TABLE tasks ADD COLUMN queue_reason TEXT;
ALTER TABLE tasks ADD COLUMN pushed_remote TEXT;
CREATE INDEX tasks_project_status_idx ON tasks(project_id, status);

-- One notification per task and kind (FR-322).
CREATE TABLE notifications (
  task_id  TEXT NOT NULL REFERENCES tasks(id),
  kind     TEXT NOT NULL CHECK (kind IN ('orphaned', 'question_waiting')),
  sent_at  TEXT NOT NULL,
  PRIMARY KEY (task_id, kind)
);

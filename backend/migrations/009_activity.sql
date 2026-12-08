-- Activity log and device details for sign-in sessions. Forward-only, applied after 008.

ALTER TABLE access_sessions ADD COLUMN user_agent TEXT;
ALTER TABLE access_sessions ADD COLUMN ip TEXT;

-- Who did what, when. Bursts (a folder of photos, repeated failed logins) are
-- folded into one row with a count instead of one row per file.
CREATE TABLE activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  started_at TEXT NOT NULL,
  actor TEXT NOT NULL,
  actor_name TEXT,
  session_id TEXT,
  space_id TEXT,
  action TEXT NOT NULL,
  target_name TEXT,
  detail TEXT,
  count INTEGER NOT NULL DEFAULT 1,
  ip TEXT,
  -- Set once an upload burst by someone else has been e-mailed to the owner.
  notified_at TEXT
);
CREATE INDEX activity_log_at_idx ON activity_log(at);

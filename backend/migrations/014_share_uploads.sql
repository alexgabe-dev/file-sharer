-- Share links that also accept uploads into the shared folder. Forward-only, applied after 013.

-- Off by default: an existing link never starts accepting files on its own.
ALTER TABLE share_links ADD COLUMN allow_upload INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN upload_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN last_upload_at TEXT;

-- A guest only ever sees the upload sessions started through the same link.
ALTER TABLE upload_sessions ADD COLUMN share_id TEXT REFERENCES share_links(id) ON DELETE CASCADE;
CREATE INDEX upload_sessions_share_idx ON upload_sessions(share_id);

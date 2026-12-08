-- File request links and owner-created protected folders. Forward-only, applied after 007.

-- A public link through which anyone can upload into one folder without seeing anything.
CREATE TABLE upload_requests (
  id TEXT PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES shared_spaces(id) ON DELETE CASCADE,
  folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT,
  password_hash TEXT,
  images_only INTEGER NOT NULL DEFAULT 0,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  upload_count INTEGER NOT NULL DEFAULT 0,
  last_upload_at TEXT
);
CREATE INDEX upload_requests_space_idx ON upload_requests(space_id, revoked_at);

ALTER TABLE upload_sessions ADD COLUMN request_id TEXT REFERENCES upload_requests(id) ON DELETE CASCADE;
ALTER TABLE upload_sessions ADD COLUMN uploader_name TEXT;

-- Protected folders: 'vault' spaces with their own password (NULL = the legacy shared password).
ALTER TABLE shared_spaces ADD COLUMN kind TEXT NOT NULL DEFAULT 'space';
ALTER TABLE shared_spaces ADD COLUMN password_hash TEXT;

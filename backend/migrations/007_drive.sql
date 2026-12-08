-- migrate:no-foreign-keys
-- Drive features. Forward-only, applied after 006.
-- * Nested folders: folder names are unique per parent (not per space), so the
--   table is rebuilt to drop UNIQUE(space_id, name). Foreign keys are disabled
--   for this migration so the rebuild never fires ON DELETE SET NULL on files.
-- * Folder soft delete, starring, rename timestamps.
-- * Access session scopes (owner vs. legacy shared password) and per-session
--   vault unlocks.
-- * Public share links for files and folders.

CREATE TABLE folders_new (
  id TEXT PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES shared_spaces(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  starred INTEGER NOT NULL DEFAULT 0,
  deleted_at TEXT
);
INSERT INTO folders_new (id, public_id, space_id, parent_id, name, created_at, updated_at, starred, deleted_at)
  SELECT id, COALESCE(public_id, lower(hex(randomblob(16)))), space_id, NULL, name, created_at, created_at, 0, NULL FROM folders;
DROP TABLE folders;
ALTER TABLE folders_new RENAME TO folders;
CREATE INDEX folders_space_parent_idx ON folders(space_id, parent_id, deleted_at);

ALTER TABLE files ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
ALTER TABLE files ADD COLUMN updated_at TEXT;
CREATE INDEX IF NOT EXISTS files_space_deleted_idx ON files(space_id, deleted_at);

-- 'legacy' = the original shared password; 'owner' = full drive access.
ALTER TABLE access_sessions ADD COLUMN scope TEXT NOT NULL DEFAULT 'legacy';

CREATE TABLE session_unlocks (
  session_id TEXT NOT NULL REFERENCES access_sessions(id) ON DELETE CASCADE,
  space_id TEXT NOT NULL REFERENCES shared_spaces(id) ON DELETE CASCADE,
  unlocked_at TEXT NOT NULL,
  PRIMARY KEY (session_id, space_id)
);

CREATE TABLE share_links (
  id TEXT PRIMARY KEY,
  public_id TEXT NOT NULL UNIQUE,
  token TEXT NOT NULL UNIQUE,
  space_id TEXT NOT NULL REFERENCES shared_spaces(id) ON DELETE CASCADE,
  file_id TEXT REFERENCES files(id) ON DELETE CASCADE,
  folder_id TEXT REFERENCES folders(id) ON DELETE CASCADE,
  password_hash TEXT,
  allow_download INTEGER NOT NULL DEFAULT 1,
  expires_at TEXT,
  created_at TEXT NOT NULL,
  revoked_at TEXT,
  access_count INTEGER NOT NULL DEFAULT 0,
  last_accessed_at TEXT,
  CHECK ((file_id IS NULL) <> (folder_id IS NULL))
);
CREATE INDEX share_links_space_idx ON share_links(space_id, revoked_at);
CREATE INDEX share_links_file_idx ON share_links(file_id);
CREATE INDEX share_links_folder_idx ON share_links(folder_id);

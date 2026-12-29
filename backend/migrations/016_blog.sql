-- The connector also manages the vizitor.hu blog. Forward-only, applied after 015.

-- What a connection may do with the blog, chosen on the approval page: 'none' | 'read' | 'write'.
-- Connections approved before this only agreed to the storage, so they get nothing.
ALTER TABLE oauth_grants ADD COLUMN blog TEXT NOT NULL DEFAULT 'none';

-- The CMS deletes for good. An article deleted through the connector is kept here, so it can be restored.
CREATE TABLE blog_trash (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  post_id TEXT NOT NULL,
  title TEXT NOT NULL,
  slug TEXT NOT NULL,
  was_published INTEGER NOT NULL,
  data TEXT NOT NULL, -- JSON: { latest, live }
  deleted_at TEXT NOT NULL
);

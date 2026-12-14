-- Guest uploads: own-file undo, "new" badges, per-link upload limits and link statistics.
-- Forward-only, applied after 014.

-- Which share link brought a file in, and the hash of the receipt its uploader holds:
-- with it the uploader may take the file back for a short while (nobody else can).
ALTER TABLE files ADD COLUMN upload_share_id TEXT;
ALTER TABLE files ADD COLUMN guest_receipt_hash TEXT;
-- Uploaded by someone else (share or file request link) and not opened by the owner yet.
ALTER TABLE files ADD COLUMN unseen INTEGER NOT NULL DEFAULT 0;
CREATE INDEX files_unseen_idx ON files(space_id) WHERE unseen = 1;

-- How much one link may take in total; NULL = no limit.
ALTER TABLE share_links ADD COLUMN upload_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE share_links ADD COLUMN max_upload_files INTEGER;
ALTER TABLE share_links ADD COLUMN max_upload_bytes INTEGER;
ALTER TABLE share_links ADD COLUMN download_count INTEGER NOT NULL DEFAULT 0;
-- Existing links get the same default limit new ones do (200 files, 2 GiB).
UPDATE share_links SET max_upload_files = 200, max_upload_bytes = 2147483648;

-- What happened through a link: opened, downloaded, uploaded, taken back.
-- Bursts from the same device fold into one row with a count.
CREATE TABLE share_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  share_id TEXT NOT NULL REFERENCES share_links(id) ON DELETE CASCADE,
  at TEXT NOT NULL,
  kind TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  detail TEXT,
  device TEXT,
  ip TEXT
);
CREATE INDEX share_events_share_idx ON share_events(share_id, id);
CREATE INDEX share_events_at_idx ON share_events(at);

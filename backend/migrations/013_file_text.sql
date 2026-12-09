-- Full-text search in file contents (PDF, Word, text). Forward-only, applied after 012.
-- The text is extracted in the background after upload; existing files are indexed on startup.

-- One row per file the indexer has looked at, whatever the outcome, so it is not read again.
-- status: 'ok' (text indexed), 'empty' (no text layer, e.g. a scanned PDF), 'failed', 'too_large',
-- 'skipped' (not a text format: images, video, archives...).
CREATE TABLE file_text_state (
  doc_id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL UNIQUE REFERENCES files(id) ON DELETE CASCADE,
  status TEXT NOT NULL CHECK (status IN ('ok', 'empty', 'failed', 'too_large', 'skipped')),
  chars INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT NOT NULL
);

-- The searchable text; rowid = file_text_state.doc_id. Accent- and case-insensitive
-- ("hatarido" finds "határidő"). The file name is indexed too, so one query can match
-- words from the name and the content together.
CREATE VIRTUAL TABLE file_text USING fts5(name, body, tokenize = 'unicode61 remove_diacritics 2');

CREATE TRIGGER file_text_state_ad AFTER DELETE ON file_text_state BEGIN
  DELETE FROM file_text WHERE rowid = old.doc_id;
END;

-- Renamed file: keep the indexed name in step.
CREATE TRIGGER files_text_rename AFTER UPDATE OF original_name ON files BEGIN
  UPDATE file_text SET name = new.original_name WHERE rowid = (SELECT doc_id FROM file_text_state WHERE file_id = new.id);
END;

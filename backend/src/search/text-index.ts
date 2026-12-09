import { readFile } from 'node:fs/promises'
import type Database from 'better-sqlite3'
import type { FileStorage } from '../storage/file-storage'
import { docxText, isDocx, isPdf, isTextLike, pdfText } from './extract'

/**
 * Full-text search in file contents. A small background worker reads every PDF, Word
 * (.docx) and text file once, after upload (and existing files on startup), and stores
 * its text in an FTS5 index. Searching never reads files.
 */

/** Text kept per file: plenty for contracts and briefs, bounded for books and logs. */
export const MAX_INDEXED_CHARS = 400_000
const MAX_DOCUMENT_BYTES = 60 * 1024 * 1024
const MAX_TEXT_BYTES = 8 * 1024 * 1024
/** Between files, so a backlog never holds the event loop for long. */
const BATCH = 25

export type ContentHit = { fileId: string; snippet: string | null }

type Candidate = { id: string; original_name: string; storage_key: string; mime_type: string; size_bytes: number }

/** Snippet markers (control characters: they never occur in extracted text). */
export const MARK_START = '\u0002'
export const MARK_END = '\u0003'

/**
 * The user's words as an FTS5 query: every word must appear (in the name or the text),
 * each as a prefix ("fizet" finds "fizetési"). Quotes keep FTS syntax out of user input.
 */
export function ftsQuery(input: string): string | null {
  const words = input.normalize('NFC').split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 0).slice(0, 12)
  if (words.length === 0) return null
  return words.map((word) => `"${word}"*`).join(' ')
}

export function createTextIndex({ db, storage, now = () => new Date() }: { db: Database.Database; storage: FileStorage; now?: () => Date }) {
  const nextBatch = db.prepare(`SELECT f.id, f.original_name, f.storage_key, f.mime_type, f.size_bytes FROM files f
    LEFT JOIN file_text_state s ON s.file_id = f.id
    WHERE s.file_id IS NULL ORDER BY f.uploaded_at DESC LIMIT ${BATCH}`)
  const insertState = db.prepare('INSERT INTO file_text_state (file_id, status, chars, indexed_at) VALUES (?, ?, ?, ?)')
  const insertText = db.prepare('INSERT INTO file_text (rowid, name, body) VALUES (?, ?, ?)')
  const stillThere = db.prepare('SELECT 1 FROM files WHERE id = ?')
  const searchStatement = db.prepare(`SELECT f.public_id AS fileId, snippet(file_text, 1, '${MARK_START}', '${MARK_END}', '…', 14) AS snippet
    FROM file_text JOIN file_text_state s ON s.doc_id = file_text.rowid JOIN files f ON f.id = s.file_id
    WHERE file_text MATCH ? AND f.space_id = ? ORDER BY bm25(file_text, 4.0, 1.0) LIMIT ?`)

  const record = (file: Candidate, status: 'ok' | 'empty' | 'failed' | 'too_large' | 'skipped', text = '') => {
    // The file may have been deleted while it was being read.
    if (!stillThere.get(file.id)) return
    db.transaction(() => {
      const { lastInsertRowid } = insertState.run(file.id, status, text.length, now().toISOString())
      if (status === 'ok') insertText.run(lastInsertRowid, file.original_name, text)
    })()
  }

  async function extract(file: Candidate): Promise<{ status: 'ok' | 'empty' | 'too_large' | 'skipped'; text?: string }> {
    const pdf = isPdf(file.mime_type, file.original_name)
    const docx = isDocx(file.mime_type, file.original_name)
    // SVG is drawing markup, not prose: its "words" would only add noise.
    const svg = file.mime_type === 'image/svg+xml' || /\.svg$/i.test(file.original_name)
    const plain = !pdf && !docx && !svg && isTextLike(file.mime_type, file.original_name)
    if (!pdf && !docx && !plain) return { status: 'skipped' }
    if (file.size_bytes > (plain ? MAX_TEXT_BYTES : MAX_DOCUMENT_BYTES)) return { status: 'too_large' }
    const data = await readFile(storage.resolveInternalPath(file.storage_key))
    let text: string
    if (pdf) text = (await pdfText(data, MAX_INDEXED_CHARS)).text.replace(/\n*--- \d+\. oldal vége ---\n*/g, '\n')
    else if (docx) text = docxText(data, MAX_INDEXED_CHARS).text
    else text = data.toString('utf8').slice(0, MAX_INDEXED_CHARS)
    // Control characters out (they would clash with the snippet markers); tabs and newlines stay.
    // eslint-disable-next-line no-control-regex
    text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, ' ').trim()
    return text ? { status: 'ok', text } : { status: 'empty' }
  }

  let running: Promise<void> | null = null
  let again = false
  let stopped = false
  let timer: NodeJS.Timeout | null = null

  async function drain() {
    // A file that cannot even be recorded is tried once per run, never in a loop.
    const seen = new Set<string>()
    do {
      again = false
      for (;;) {
        if (stopped) return
        const batch = (nextBatch.all() as Candidate[]).filter((file) => !seen.has(file.id))
        if (batch.length === 0) break
        for (const file of batch) {
          if (stopped) return
          seen.add(file.id)
          try {
            const result = await extract(file)
            record(file, result.status, result.text)
          } catch {
            try { record(file, 'failed') } catch { /* deleted meanwhile */ }
          }
          await new Promise((resolve) => setImmediate(resolve))
        }
      }
    } while (again && !stopped)
  }

  /** Index whatever is new. Cheap to call often: runs one worker at a time. */
  function kick() {
    if (stopped) return
    if (running) { again = true; return }
    // A closed database (shutdown, tests) ends the run quietly; the next start picks up the rest.
    running = drain().catch(() => {}).finally(() => { running = null })
  }

  return {
    kick,
    /** Index the backlog now, and look again every few minutes as a safety net. */
    start(intervalMs = 5 * 60_000) {
      kick()
      timer = setInterval(kick, intervalMs)
      timer.unref()
    },
    stop() { stopped = true; if (timer) clearInterval(timer) },
    async waitUntilIdle() { while (running) await running },
    /** Files of one space whose name or content contains every word, best first. */
    search(spaceId: string, query: string, limit = 50): ContentHit[] {
      const match = ftsQuery(query)
      if (!match) return []
      return (searchStatement.all(match, spaceId, limit) as { fileId: string; snippet: string | null }[])
        .map((row) => ({ fileId: row.fileId, snippet: row.snippet && row.snippet.includes(MARK_START) ? row.snippet.replace(/\s+/g, ' ').trim() : null }))
    },
    /** How far indexing has got (for the status command and tests). */
    stats() {
      return db.prepare('SELECT status, COUNT(*) AS count FROM file_text_state GROUP BY status').all() as { status: string; count: number }[]
    },
  }
}

export type TextIndex = ReturnType<typeof createTextIndex>

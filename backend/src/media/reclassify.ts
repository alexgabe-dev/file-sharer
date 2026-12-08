import { openSync, readSync, closeSync } from 'node:fs'
import type Database from 'better-sqlite3'
import type { FileStorage } from '../storage/file-storage'
import { SNIFF_BYTES, detectFileType } from '../security/upload'

/** Extensions of media types that older versions stored as generic files. */
const CANDIDATE_NAME = /\.(svg|tiff?|bmp|ico|avif|avi)$/i

/**
 * Files uploaded before a type was recognised were stored as generic
 * attachments. Re-sniff those whose name suggests a now-supported image or
 * video, relabel them, and return their ids so they get a thumbnail.
 */
export function reclassifyMedia(db: Database.Database, storage: FileStorage): string[] {
  const rows = db.prepare("SELECT id, public_id, original_name, storage_key FROM files WHERE deleted_at IS NULL AND mime_type NOT LIKE 'image/%' AND mime_type NOT LIKE 'video/%'").all() as Array<{ id: string; public_id: string; original_name: string; storage_key: string }>
  const queued: string[] = []
  for (const row of rows) {
    if (!CANDIDATE_NAME.test(row.original_name) || !storage.exists(row.storage_key)) continue
    const head = readHead(storage.resolveInternalPath(row.storage_key))
    const sniffed = head ? detectFileType(head) : null
    if (!sniffed || !(sniffed.startsWith('image/') || sniffed.startsWith('video/'))) continue
    db.prepare("UPDATE files SET mime_type = ?, status = 'processing', processing_attempts = 0, processed_at = NULL, processing_error = NULL WHERE id = ?").run(sniffed, row.id)
    queued.push(row.public_id)
  }
  return queued
}

function readHead(path: string): Buffer | null {
  let fd: number | null = null
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(SNIFF_BYTES)
    const read = readSync(fd, buffer, 0, SNIFF_BYTES, 0)
    return buffer.subarray(0, read)
  } catch {
    return null
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

import type Database from 'better-sqlite3'

export type SpaceRow = { id: string; public_token: string; name: string; created_at: string; updated_at: string; kind: string; password_hash: string | null }

export const SPACE_SELECT = 'SELECT id, public_token, name, created_at, updated_at, kind, password_hash FROM shared_spaces'

export type FileRow = {
  id: string; public_id: string; space_id: string; folder_id: string | null
  original_name: string; storage_key: string; mime_type: string; size_bytes: number
  uploaded_at: string; updated_at: string | null; status: string; width: number | null; height: number | null
  duration_seconds: number | null; thumbnail_storage_key: string | null; preview_storage_key: string | null
  deleted_at: string | null; folder_public_id: string | null; slug: string | null; starred: number; uploader_name: string | null
  unseen?: number
}

export const FILE_SELECT = `SELECT f.id, f.public_id, f.space_id, f.folder_id, f.original_name, f.storage_key, f.mime_type, f.size_bytes, f.uploaded_at, f.updated_at, f.status, f.width, f.height, f.duration_seconds, f.thumbnail_storage_key, f.preview_storage_key, f.deleted_at, f.slug, f.starred, f.uploader_name, f.unseen, fol.public_id AS folder_public_id FROM files f LEFT JOIN folders fol ON fol.id = f.folder_id`

export function fileResponse(row: FileRow) {
  return {
    id: row.public_id,
    name: row.original_name,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    uploadedAt: row.uploaded_at,
    updatedAt: row.updated_at ?? row.uploaded_at,
    folderId: row.folder_public_id ?? null,
    status: row.status,
    width: row.width,
    height: row.height,
    durationSeconds: row.duration_seconds,
    hasThumbnail: Boolean(row.thumbnail_storage_key),
    hasPreview: Boolean(row.preview_storage_key),
    slug: row.slug,
    starred: Boolean(row.starred),
    deletedAt: row.deleted_at,
    uploaderName: row.uploader_name ?? null,
    /** Brought in by someone else (share or file request link) and not opened by the owner yet. */
    isNew: Boolean(row.unseen),
  }
}

export type FolderRow = {
  id: string; public_id: string; space_id: string; parent_id: string | null; parent_public_id: string | null
  name: string; created_at: string; updated_at: string; starred: number; deleted_at: string | null
}

export const FOLDER_SELECT = 'SELECT fo.id, fo.public_id, fo.space_id, fo.parent_id, p.public_id AS parent_public_id, fo.name, fo.created_at, fo.updated_at, fo.starred, fo.deleted_at FROM folders fo LEFT JOIN folders p ON p.id = fo.parent_id'

export function folderResponse(row: FolderRow) {
  return { id: row.public_id, name: row.name, parentId: row.parent_public_id, createdAt: row.created_at, updatedAt: row.updated_at, starred: Boolean(row.starred), deletedAt: row.deleted_at }
}

/** Internal ids of a folder and all of its descendants (any deletion state). */
export function folderSubtreeIds(db: Database.Database, folderId: string): string[] {
  const rows = db.prepare('WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.id) SELECT id FROM tree').all(folderId) as Array<{ id: string }>
  return rows.map((row) => row.id)
}

/** True when `candidateId` is `folderId` itself or one of its ancestors. */
export function isAncestorOrSelf(db: Database.Database, candidateId: string, folderId: string): boolean {
  const row = db.prepare('WITH RECURSIVE up(id, parent_id) AS (SELECT id, parent_id FROM folders WHERE id = ? UNION ALL SELECT f.id, f.parent_id FROM folders f JOIN up ON f.id = up.parent_id) SELECT 1 AS hit FROM up WHERE id = ? LIMIT 1').get(folderId, candidateId)
  return Boolean(row)
}

/** Validate a file/folder name: trimmed, non-empty, no separators or control characters. */
export function cleanName(value: unknown, max = 255): string | null {
  if (typeof value !== 'string') return null
  const name = value.normalize('NFC').trim()
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > max || /[\u0000-\u001f\u007f/\\]/.test(name) || name === '.' || name === '..') return null
  return name
}

/** Chunked IN (...) helper to stay below SQLite's variable limit. */
export function chunked<T>(items: T[], size = 500): T[][] {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size))
  return out
}

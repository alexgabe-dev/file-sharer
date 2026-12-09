import { randomUUID } from 'node:crypto'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import type Database from 'better-sqlite3'
import { ApiError } from '../errors'
import { availableBytes } from '../ops/disk'
import { actorOf, logActivity } from '../activity'
import { spaceAccess } from '../auth/access'
import type { config } from '../config'
import type { FileStorage } from '../storage/file-storage'
import { chunked, cleanName, FILE_SELECT, fileResponse, FOLDER_SELECT, folderResponse, folderSubtreeIds, isAncestorOrSelf, type FileRow, type FolderRow, type SpaceRow } from './model'
import { streamZip, zipSegment, type ZipEntry } from './stream'
import type { TextIndex } from '../search/text-index'

export type DriveContext = {
  db: Database.Database
  storage: FileStorage
  settings: typeof config
  requireSpace: (token: string) => SpaceRow
  textIndex?: TextIndex
}

type IdsBody = { ids?: unknown; folderIds?: unknown; all?: unknown }

const MAX_BATCH = 1000

function idList(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value) || value.length > MAX_BATCH) throw new ApiError(400, 'INVALID_REQUEST', 'A valid list of ids is required.')
  return [...new Set(value.filter((item): item is string => typeof item === 'string' && item.length > 0 && item.length <= 64))]
}

function requireIds(body: IdsBody | undefined) {
  const ids = idList(body?.ids)
  const folderIds = idList(body?.folderIds)
  if (ids.length === 0 && folderIds.length === 0) throw new ApiError(400, 'INVALID_REQUEST', 'A valid list of file ids is required.')
  return { ids, folderIds }
}

export function registerDriveRoutes(app: FastifyInstance, ctx: DriveContext) {
  const { db, storage, settings, requireSpace } = ctx
  const spaceOf = (request: { params: unknown }) => requireSpace((request.params as { token: string }).token)

  const fileById = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id = ?`)
  const folderById = db.prepare(`${FOLDER_SELECT} WHERE fo.space_id = ? AND fo.public_id = ?`)
  const folderByInternal = db.prepare(`${FOLDER_SELECT} WHERE fo.id = ?`)

  const loadFile = (spaceId: string, publicId: string) => {
    const row = fileById.get(spaceId, publicId) as FileRow | undefined
    if (!row) throw new ApiError(404, 'FILE_NOT_FOUND', 'A file was not found.')
    return row
  }
  const loadFolder = (spaceId: string, publicId: string) => {
    const row = folderById.get(spaceId, publicId) as FolderRow | undefined
    if (!row) throw new ApiError(404, 'FOLDER_NOT_FOUND', 'A folder was not found.')
    return row
  }
  /** Resolve an optional target folder (null = root); it must be active. */
  const targetFolder = (spaceId: string, publicId: unknown): FolderRow | null => {
    if (publicId === null || publicId === undefined || publicId === '' || publicId === 'root') return null
    if (typeof publicId !== 'string') throw new ApiError(400, 'INVALID_FOLDER', 'The target folder is invalid.')
    const row = folderById.get(spaceId, publicId) as FolderRow | undefined
    if (!row || row.deleted_at) throw new ApiError(400, 'INVALID_FOLDER', 'The target folder does not exist in this space.')
    return row
  }

  const siblingTaken = (spaceId: string, parentId: string | null, name: string, exceptId?: string) => Boolean(
    db.prepare('SELECT 1 FROM folders WHERE space_id = ? AND parent_id IS ? AND name = ? AND deleted_at IS NULL AND id != ? LIMIT 1').get(spaceId, parentId, name, exceptId ?? ''),
  )
  const availableFolderName = (spaceId: string, parentId: string | null, name: string, exceptId?: string) => {
    let candidate = name
    for (let counter = 2; siblingTaken(spaceId, parentId, candidate, exceptId); counter += 1) candidate = `${name} (${counter})`
    return candidate
  }

  // ---- Reads ---------------------------------------------------------------

  // Content search: files whose name or text (PDF, Word, text files) contains every word.
  // Snippets mark the matched words with \u0002 … \u0003. Trashed files are included;
  // the client shows them only while browsing the Trash.
  app.get('/api/v1/spaces/:token/search', async (request) => {
    const found = spaceOf(request)
    const { q } = request.query as { q?: unknown }
    if (typeof q !== 'string' || q.trim().length < 2 || q.length > 200) throw new ApiError(400, 'INVALID_QUERY', 'A search of 2–200 characters is required.')
    return { results: ctx.textIndex ? ctx.textIndex.search(found.id, q) : [] }
  })

  app.get('/api/v1/spaces/:token/folders', async (request) => {
    const found = spaceOf(request)
    const rows = db.prepare(`${FOLDER_SELECT} WHERE fo.space_id = ? AND fo.deleted_at IS NULL ORDER BY fo.name COLLATE NOCASE`).all(found.id) as FolderRow[]
    return rows.map(folderResponse)
  })

  // Files whose own folder is also in Trash come back with that folder, so only
  // "top-level" trashed items are listed.
  app.get('/api/v1/spaces/:token/trash', async (request) => {
    const found = spaceOf(request)
    const rows = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.deleted_at IS NOT NULL AND (fol.id IS NULL OR fol.deleted_at IS NULL) ORDER BY f.deleted_at DESC`).all(found.id) as FileRow[]
    return rows.map(fileResponse)
  })

  app.get('/api/v1/spaces/:token/trash/folders', async (request) => {
    const found = spaceOf(request)
    const rows = db.prepare(`${FOLDER_SELECT} WHERE fo.space_id = ? AND fo.deleted_at IS NOT NULL AND (p.id IS NULL OR p.deleted_at IS NULL) ORDER BY fo.deleted_at DESC`).all(found.id) as FolderRow[]
    return rows.map(folderResponse)
  })

  app.get('/api/v1/spaces/:token/usage', async (request) => {
    const found = spaceOf(request)
    const active = db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS bytes, COUNT(*) AS count FROM files WHERE space_id = ? AND deleted_at IS NULL').get(found.id) as { bytes: number; count: number }
    const trash = db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS bytes, COUNT(*) AS count FROM files WHERE space_id = ? AND deleted_at IS NOT NULL').get(found.id) as { bytes: number; count: number }
    // The owner sees the whole storage (every space, trash included: it still takes disk).
    const total = request.accessSession?.scope === 'owner'
      ? (() => {
        const all = db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS bytes, COUNT(*) AS count FROM files WHERE deleted_at IS NULL').get() as { bytes: number; count: number }
        const trashed = db.prepare('SELECT COALESCE(SUM(size_bytes), 0) AS bytes FROM files WHERE deleted_at IS NOT NULL').get() as { bytes: number }
        const free = availableBytes(settings.storageRoot)
        return { usedBytes: all.bytes, fileCount: all.count, trashBytes: trashed.bytes, diskFreeBytes: Number.isFinite(free) ? free : null }
      })()
      : null
    return { usedBytes: active.bytes, fileCount: active.count, trashBytes: trash.bytes, trashCount: trash.count, quotaBytes: settings.maxSpaceStorageBytes, maxFiles: settings.maxFilesPerSpace, maxUploadBytes: settings.maxUploadBytes, total }
  })

  // ---- Folders ---------------------------------------------------------------

  app.post('/api/v1/spaces/:token/folders', async (request, reply) => {
    const found = spaceOf(request)
    const body = (request.body ?? {}) as { name?: unknown; parentId?: unknown }
    if (typeof body.name === 'string' && body.name.trim().length > 255) throw new ApiError(400, 'INVALID_FOLDER', 'Folder name is too long.')
    const name = cleanName(body.name)
    if (!name) throw new ApiError(400, 'INVALID_FOLDER', 'Folder name is required.')
    const parent = targetFolder(found.id, body.parentId)
    if (siblingTaken(found.id, parent?.id ?? null, name)) throw new ApiError(409, 'FOLDER_EXISTS', 'A folder with this name already exists.')
    const id = randomUUID()
    const now = new Date().toISOString()
    db.prepare('INSERT INTO folders (id, public_id, space_id, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, randomUUID(), found.id, parent?.id ?? null, name, now, now)
    logActivity(db, actorOf(request), { action: 'folder_create', spaceId: found.id, target: name, detail: parent?.name ?? null }, request.ip)
    return reply.code(201).send({ folder: folderResponse(folderByInternal.get(id) as FolderRow) })
  })

  // A whole dropped folder tree in one request: every path ("Addons/Polestar/data") is found or
  // created under parentId, in one transaction. Folders that already exist are reused, never doubled.
  const MAX_TREE_PATHS = 20000
  app.post('/api/v1/spaces/:token/folders/tree', async (request) => {
    const found = spaceOf(request)
    const body = (request.body ?? {}) as { parentId?: unknown; paths?: unknown }
    if (!Array.isArray(body.paths) || body.paths.length === 0 || body.paths.length > MAX_TREE_PATHS) throw new ApiError(400, 'INVALID_REQUEST', `Between 1 and ${MAX_TREE_PATHS} folder paths are required.`)
    const base = targetFolder(found.id, body.parentId)
    const split: string[][] = []
    for (const raw of body.paths) {
      if (typeof raw !== 'string') throw new ApiError(400, 'INVALID_FOLDER', 'Folder paths must be text.')
      const parts = raw.split('/').filter((part) => part.length > 0).map((part) => cleanName(part))
      if (parts.length === 0 || parts.some((part) => !part) || parts.length > 64) throw new ApiError(400, 'INVALID_FOLDER', `Invalid folder path: ${raw.slice(0, 120)}`)
      split.push(parts as string[])
    }
    // Every prefix, shallowest first, so a parent always exists before its children.
    const all = new Map<string, string[]>()
    for (const parts of split) for (let depth = 1; depth <= parts.length; depth += 1) all.set(parts.slice(0, depth).join('/'), parts.slice(0, depth))
    const ordered = [...all.values()].sort((a, b) => a.length - b.length)
    const existing = db.prepare('SELECT id, public_id FROM folders WHERE space_id = ? AND parent_id IS ? AND name = ? AND deleted_at IS NULL LIMIT 1')
    const insert = db.prepare('INSERT INTO folders (id, public_id, space_id, parent_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    const ids = new Map<string, { id: string; publicId: string }>()
    const created: string[] = []
    db.transaction(() => {
      const now = new Date().toISOString()
      for (const parts of ordered) {
        const key = parts.join('/')
        const parentId = parts.length === 1 ? (base?.id ?? null) : (ids.get(parts.slice(0, -1).join('/')) as { id: string }).id
        const name = parts[parts.length - 1]
        const hit = existing.get(found.id, parentId, name) as { id: string; public_id: string } | undefined
        if (hit) { ids.set(key, { id: hit.id, publicId: hit.public_id }); continue }
        const id = randomUUID(); const publicId = randomUUID()
        insert.run(id, publicId, found.id, parentId, name, now, now)
        ids.set(key, { id, publicId })
        created.push(key)
      }
    })()
    if (created.length > 0) logActivity(db, actorOf(request), { action: 'folder_create', spaceId: found.id, target: created[0].split('/').pop() ?? null, detail: base?.name ?? null, count: created.length }, request.ip)
    return { folders: Object.fromEntries([...ids].map(([key, value]) => [key, value.publicId])), created: created.length }
  })

  app.patch('/api/v1/spaces/:token/folders/:folderId', async (request) => {
    const found = spaceOf(request)
    const folder = loadFolder(found.id, (request.params as { folderId: string }).folderId)
    if (folder.deleted_at) throw new ApiError(409, 'INVALID_FOLDER', 'Restore this folder before changing it.')
    const body = (request.body ?? {}) as { name?: unknown; parentId?: unknown; starred?: unknown }
    const now = new Date().toISOString()
    db.transaction(() => {
      let parentId = folder.parent_id
      if ('parentId' in body) {
        const parent = targetFolder(found.id, body.parentId)
        if (parent && isAncestorOrSelf(db, folder.id, parent.id)) throw new ApiError(400, 'INVALID_MOVE', 'A folder cannot be moved into itself.')
        parentId = parent?.id ?? null
      }
      let name = folder.name
      if (body.name !== undefined) {
        const cleaned = cleanName(body.name)
        if (!cleaned) throw new ApiError(400, 'INVALID_FOLDER', 'Folder name is invalid.')
        name = cleaned
      }
      if ((name !== folder.name || parentId !== folder.parent_id) && siblingTaken(found.id, parentId, name, folder.id)) throw new ApiError(409, 'FOLDER_EXISTS', 'A folder with this name already exists.')
      const starred = typeof body.starred === 'boolean' ? Number(body.starred) : folder.starred
      // Starring is not a modification: only a rename or move bumps updated_at.
      const touched = name !== folder.name || parentId !== folder.parent_id
      db.prepare('UPDATE folders SET name = ?, parent_id = ?, starred = ?, updated_at = ? WHERE id = ?').run(name, parentId, starred, touched ? now : folder.updated_at, folder.id)
      if (name !== folder.name) logActivity(db, actorOf(request), { action: 'rename', spaceId: found.id, target: name, detail: folder.name }, request.ip)
      if (parentId !== folder.parent_id) logActivity(db, actorOf(request), { action: 'move', spaceId: found.id, target: name, detail: parentId ? (db.prepare('SELECT name FROM folders WHERE id = ?').get(parentId) as { name: string }).name : null }, request.ip)
    })()
    return { folder: folderResponse(folderByInternal.get(folder.id) as FolderRow) }
  })

  // ---- Files -----------------------------------------------------------------

  app.patch('/api/v1/spaces/:token/files/:publicFileId', async (request) => {
    const found = spaceOf(request)
    const file = loadFile(found.id, (request.params as { publicFileId: string }).publicFileId)
    if (file.deleted_at) throw new ApiError(409, 'INVALID_REQUEST', 'Restore this file before changing it.')
    const body = (request.body ?? {}) as { name?: unknown; folderId?: unknown; starred?: unknown }
    let name = file.original_name
    if (body.name !== undefined) {
      const cleaned = cleanName(body.name)
      if (!cleaned) throw new ApiError(400, 'INVALID_FILENAME', 'The filename is missing or invalid.')
      name = cleaned
    }
    const folderId = 'folderId' in body ? (targetFolder(found.id, body.folderId)?.id ?? null) : file.folder_id
    if (name !== file.original_name) {
      const clash = db.prepare(`SELECT 1 FROM files WHERE space_id = ? AND deleted_at IS NULL AND id <> ? AND original_name = ? AND ${folderId ? 'folder_id = ?' : 'folder_id IS NULL'}`)
        .get(...[found.id, file.id, name, ...(folderId ? [folderId] : [])])
      if (clash) throw new ApiError(409, 'FILE_EXISTS', 'A file with this name already exists here.')
    }
    const starred = typeof body.starred === 'boolean' ? Number(body.starred) : file.starred
    const touched = name !== file.original_name || folderId !== file.folder_id
    db.prepare('UPDATE files SET original_name = ?, folder_id = ?, starred = ?, updated_at = ? WHERE id = ?').run(name, folderId, starred, touched ? new Date().toISOString() : file.updated_at, file.id)
    if (name !== file.original_name) logActivity(db, actorOf(request), { action: 'rename', spaceId: found.id, target: name, detail: file.original_name }, request.ip)
    if (folderId !== file.folder_id) logActivity(db, actorOf(request), { action: 'move', spaceId: found.id, target: name, detail: folderId ? (db.prepare('SELECT name FROM folders WHERE id = ?').get(folderId) as { name: string }).name : null }, request.ip)
    return { file: fileResponse(fileById.get(found.id, file.public_id) as FileRow) }
  })

  app.post('/api/v1/spaces/:token/move', async (request) => {
    const found = spaceOf(request)
    const body = (request.body ?? {}) as IdsBody & { targetFolderId?: unknown; targetSpace?: unknown }
    const { ids, folderIds } = requireIds(body)
    if (body.targetSpace !== undefined && body.targetSpace !== null && body.targetSpace !== found.public_token) return moveAcross(request, found, ids, folderIds, body.targetSpace, body.targetFolderId)
    const target = targetFolder(found.id, body.targetFolderId)
    const now = new Date().toISOString()
    const names: string[] = []
    db.transaction(() => {
      for (const id of ids) {
        const file = loadFile(found.id, id)
        if (file.deleted_at) continue
        db.prepare('UPDATE files SET folder_id = ?, updated_at = ? WHERE id = ?').run(target?.id ?? null, now, file.id)
        names.push(file.original_name)
      }
      for (const id of folderIds) {
        const folder = loadFolder(found.id, id)
        if (folder.deleted_at) continue
        if (target && isAncestorOrSelf(db, folder.id, target.id)) throw new ApiError(400, 'INVALID_MOVE', 'A folder cannot be moved into itself.')
        const name = availableFolderName(found.id, target?.id ?? null, folder.name, folder.id)
        db.prepare('UPDATE folders SET parent_id = ?, name = ?, updated_at = ? WHERE id = ?').run(target?.id ?? null, name, now, folder.id)
        names.push(name)
      }
    })()
    if (names.length) logActivity(db, actorOf(request), { action: 'move', spaceId: found.id, target: names[0], count: names.length, detail: target?.name ?? null }, request.ip)
    return { moved: ids.length + folderIds.length }
  })

  const isProtected = (row: SpaceRow) => row.kind === 'vault' || (Boolean(settings.vaultSpaceToken) && row.public_token === settings.vaultSpaceToken)

  /**
   * Move between spaces (drive ⇄ protected folders). Storage keys are global, so only rows change:
   * the items, their whole subtree, and what points at them. Links never follow an item into a
   * protected folder — they are revoked, so nothing inside a vault stays reachable from outside.
   */
  function moveAcross(request: FastifyRequest, source: SpaceRow, ids: string[], folderIds: string[], targetToken: unknown, targetFolderId: unknown) {
    if (!settings.authDisabled && request.accessSession?.scope !== 'owner') throw new ApiError(403, 'FORBIDDEN', 'Only the owner can move items between folders like this.')
    if (typeof targetToken !== 'string') throw new ApiError(400, 'INVALID_FOLDER', 'The target space is invalid.')
    const dest = requireSpace(targetToken)
    const access = spaceAccess(db, settings, request.accessSession, dest)
    if (access === 'hidden') throw new ApiError(404, 'SPACE_NOT_FOUND', 'This shared space does not exist.')
    if (access === 'locked') throw new ApiError(423, 'SPACE_LOCKED', 'This folder is locked.')
    const target = targetFolder(dest.id, targetFolderId)
    const intoProtected = isProtected(dest)
    const now = new Date().toISOString()
    const names: string[] = []
    let movedBytes = 0
    let revokedLinks = 0
    db.transaction(() => {
      const fileIds: string[] = []
      const allFolderIds: string[] = []
      for (const id of ids) {
        const file = loadFile(source.id, id)
        if (file.deleted_at) continue
        db.prepare('UPDATE files SET space_id = ?, folder_id = ?, updated_at = ? WHERE id = ?').run(dest.id, target?.id ?? null, now, file.id)
        fileIds.push(file.id)
        movedBytes += file.size_bytes
        names.push(file.original_name)
      }
      for (const id of folderIds) {
        const folder = loadFolder(source.id, id)
        if (folder.deleted_at) continue
        const subtree = folderSubtreeIds(db, folder.id)
        const name = availableFolderName(dest.id, target?.id ?? null, folder.name)
        for (const part of chunked(subtree)) {
          const marks = part.map(() => '?').join(',')
          db.prepare(`UPDATE folders SET space_id = ? WHERE id IN (${marks})`).run(dest.id, ...part)
          const inner = db.prepare(`SELECT id, size_bytes, deleted_at FROM files WHERE folder_id IN (${marks})`).all(...part) as Array<{ id: string; size_bytes: number; deleted_at: string | null }>
          for (const row of inner) { fileIds.push(row.id); if (!row.deleted_at) movedBytes += row.size_bytes }
          db.prepare(`UPDATE files SET space_id = ? WHERE folder_id IN (${marks})`).run(dest.id, ...part)
          // An upload still running into this tree finishes in the source space's root instead.
          db.prepare(`UPDATE upload_sessions SET folder_id = NULL WHERE folder_id IN (${marks})`).run(...part)
        }
        db.prepare('UPDATE folders SET parent_id = ?, name = ?, updated_at = ? WHERE id = ?').run(target?.id ?? null, name, now, folder.id)
        allFolderIds.push(...subtree)
        names.push(name)
      }
      for (const part of chunked(fileIds)) {
        const marks = part.map(() => '?').join(',')
        if (intoProtected) revokedLinks += db.prepare(`UPDATE share_links SET revoked_at = ? WHERE file_id IN (${marks}) AND revoked_at IS NULL`).run(now, ...part).changes
        else db.prepare(`UPDATE share_links SET space_id = ? WHERE file_id IN (${marks})`).run(dest.id, ...part)
      }
      for (const part of chunked(allFolderIds)) {
        const marks = part.map(() => '?').join(',')
        if (intoProtected) {
          revokedLinks += db.prepare(`UPDATE share_links SET revoked_at = ? WHERE folder_id IN (${marks}) AND revoked_at IS NULL`).run(now, ...part).changes
          revokedLinks += db.prepare(`UPDATE upload_requests SET revoked_at = ? WHERE folder_id IN (${marks}) AND revoked_at IS NULL`).run(now, ...part).changes
        } else {
          db.prepare(`UPDATE share_links SET space_id = ? WHERE folder_id IN (${marks})`).run(dest.id, ...part)
          db.prepare(`UPDATE upload_requests SET space_id = ? WHERE folder_id IN (${marks})`).run(dest.id, ...part)
        }
      }
    })()
    if (names.length) {
      const entry = { action: 'move' as const, target: names[0], count: names.length }
      logActivity(db, actorOf(request), { ...entry, spaceId: source.id, detail: target ? `${dest.name} / ${target.name}` : dest.name }, request.ip)
      logActivity(db, actorOf(request), { ...entry, spaceId: dest.id, detail: target?.name ?? null }, request.ip)
    }
    return { moved: names.length, movedBytes, revokedLinks, targetSpace: dest.public_token }
  }

  // ---- Trash lifecycle ---------------------------------------------------------

  app.post('/api/v1/spaces/:token/trash', async (request) => {
    const found = spaceOf(request)
    const { ids, folderIds } = requireIds(request.body as IdsBody | undefined)
    const now = new Date().toISOString()
    const moved: FileRow[] = []
    const trashedNames: string[] = []
    db.transaction(() => {
      for (const id of ids) {
        const row = loadFile(found.id, id)
        if (row.deleted_at) continue
        db.prepare('UPDATE files SET deleted_at = ? WHERE id = ?').run(now, row.id)
        moved.push({ ...row, deleted_at: now })
        trashedNames.push(row.original_name)
      }
      // A trashed folder takes its whole subtree with it, stamped with the same
      // time so a restore brings back exactly what was removed together.
      for (const id of folderIds) {
        const folder = loadFolder(found.id, id)
        if (folder.deleted_at) continue
        trashedNames.push(folder.name)
        for (const part of chunked(folderSubtreeIds(db, folder.id))) {
          const marks = part.map(() => '?').join(',')
          db.prepare(`UPDATE folders SET deleted_at = ? WHERE deleted_at IS NULL AND id IN (${marks})`).run(now, ...part)
          db.prepare(`UPDATE files SET deleted_at = ? WHERE deleted_at IS NULL AND folder_id IN (${marks})`).run(now, ...part)
        }
      }
    })()
    if (trashedNames.length) logActivity(db, actorOf(request), { action: 'trash', spaceId: found.id, target: trashedNames[0], count: trashedNames.length }, request.ip)
    return { files: moved.map(fileResponse), folders: folderIds.length }
  })

  app.post('/api/v1/spaces/:token/restore', async (request) => {
    const found = spaceOf(request)
    const { ids, folderIds } = requireIds(request.body as IdsBody | undefined)
    const now = new Date().toISOString()
    const restored: FileRow[] = []
    const restoredNames: string[] = []
    db.transaction(() => {
      for (const id of ids) {
        const row = loadFile(found.id, id)
        if (!row.deleted_at) continue
        // If the file's folder is still in Trash, restore the file to the root.
        const parentDeleted = row.folder_id ? Boolean(db.prepare('SELECT 1 FROM folders WHERE id = ? AND deleted_at IS NOT NULL').get(row.folder_id)) : false
        db.prepare('UPDATE files SET deleted_at = NULL, folder_id = ?, updated_at = ? WHERE id = ?').run(parentDeleted ? null : row.folder_id, now, row.id)
        restored.push({ ...row, deleted_at: null })
        restoredNames.push(row.original_name)
      }
      for (const id of folderIds) {
        const folder = loadFolder(found.id, id)
        if (!folder.deleted_at) continue
        const stamp = folder.deleted_at
        const parentDeleted = folder.parent_id ? Boolean(db.prepare('SELECT 1 FROM folders WHERE id = ? AND deleted_at IS NOT NULL').get(folder.parent_id)) : false
        const parentId = parentDeleted ? null : folder.parent_id
        const name = availableFolderName(found.id, parentId, folder.name, folder.id)
        restoredNames.push(name)
        db.prepare('UPDATE folders SET parent_id = ?, name = ?, updated_at = ? WHERE id = ?').run(parentId, name, now, folder.id)
        for (const part of chunked(folderSubtreeIds(db, folder.id))) {
          const marks = part.map(() => '?').join(',')
          db.prepare(`UPDATE folders SET deleted_at = NULL WHERE deleted_at = ? AND id IN (${marks})`).run(stamp, ...part)
          db.prepare(`UPDATE files SET deleted_at = NULL WHERE deleted_at = ? AND folder_id IN (${marks})`).run(stamp, ...part)
        }
      }
    })()
    if (restoredNames.length) logActivity(db, actorOf(request), { action: 'restore', spaceId: found.id, target: restoredNames[0], count: restoredNames.length }, request.ip)
    return { files: restored.map(fileResponse), folders: folderIds.length }
  })

  const purgeFile = (row: { id: string; storage_key: string; thumbnail_storage_key: string | null; preview_storage_key?: string | null }) => {
    try {
      if (row.thumbnail_storage_key) storage.remove(row.thumbnail_storage_key)
      if (row.preview_storage_key) storage.remove(row.preview_storage_key)
      storage.remove(row.storage_key)
    } catch {
      throw new ApiError(500, 'STORAGE_ERROR', 'The file could not be fully removed. Please try again.')
    }
    db.prepare('DELETE FROM files WHERE id = ?').run(row.id)
  }

  app.delete('/api/v1/spaces/:token/trash', async (request) => {
    const found = spaceOf(request)
    const body = (request.body ?? {}) as IdsBody
    let ids: string[]
    let folderIds: string[]
    if (body.all === true) {
      ids = (db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.deleted_at IS NOT NULL AND (fol.id IS NULL OR fol.deleted_at IS NULL)`).all(found.id) as FileRow[]).map((row) => row.public_id)
      folderIds = (db.prepare(`${FOLDER_SELECT} WHERE fo.space_id = ? AND fo.deleted_at IS NOT NULL AND (p.id IS NULL OR p.deleted_at IS NULL)`).all(found.id) as FolderRow[]).map((row) => row.public_id)
    } else {
      ({ ids, folderIds } = requireIds(body))
    }
    let deleted = 0
    const purgedNames: string[] = []
    for (const id of ids) {
      const row = loadFile(found.id, id)
      if (!row.deleted_at) throw new ApiError(409, 'NOT_IN_TRASH', 'Only files in Trash can be permanently deleted.')
      purgeFile(row)
      deleted++
      purgedNames.push(row.original_name)
    }
    for (const id of folderIds) {
      const folder = loadFolder(found.id, id)
      if (!folder.deleted_at) throw new ApiError(409, 'NOT_IN_TRASH', 'Only folders in Trash can be permanently deleted.')
      const subtree = folderSubtreeIds(db, folder.id)
      for (const part of chunked(subtree)) {
        const rows = db.prepare(`SELECT id, storage_key, thumbnail_storage_key, preview_storage_key FROM files WHERE folder_id IN (${part.map(() => '?').join(',')})`).all(...part) as Array<{ id: string; storage_key: string; thumbnail_storage_key: string | null; preview_storage_key: string | null }>
        for (const row of rows) { purgeFile(row); deleted++ }
      }
      db.prepare('DELETE FROM folders WHERE id = ?').run(folder.id) // children cascade
      purgedNames.push(folder.name)
    }
    if (purgedNames.length) logActivity(db, actorOf(request), { action: 'purge', spaceId: found.id, target: purgedNames[0], count: purgedNames.length, detail: body.all === true ? 'all' : null }, request.ip)
    return { deleted }
  })

  // ---- Bulk download (files + whole folders, with their paths) ---------------

  app.get('/api/v1/spaces/:token/download', async (request, reply) => {
    const found = spaceOf(request)
    const query = request.query as { ids?: string; folderIds?: string }
    const split = (raw?: string) => [...new Set((raw ?? '').split(',').map((id) => id.trim()).filter(Boolean))]
    const ids = split(query.ids)
    const folderIds = split(query.folderIds)
    if ((ids.length === 0 && folderIds.length === 0) || ids.length + folderIds.length > 500) throw new ApiError(400, 'INVALID_REQUEST', 'A valid list of file ids is required.')

    const entries: ZipEntry[] = []
    for (const part of chunked(ids)) {
      const rows = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id IN (${part.map(() => '?').join(',')}) AND f.deleted_at IS NULL`).all(found.id, ...part) as FileRow[]
      const byId = new Map(rows.map((row) => [row.public_id, row]))
      for (const id of part) { const row = byId.get(id); if (row) entries.push({ path: zipSegment(row.original_name), storageKey: row.storage_key, mimeType: row.mime_type }) }
    }
    for (const id of folderIds) {
      const folder = folderById.get(found.id, id) as FolderRow | undefined
      if (!folder || folder.deleted_at) continue
      entries.push(...folderZipEntries(db, folder.id, zipSegment(folder.name)))
    }
    const name = folderIds.length === 1 && ids.length === 0 ? `${zipSegment((folderById.get(found.id, folderIds[0]) as FolderRow | undefined)?.name ?? 'files')}.zip` : 'files.zip'
    return streamZip(request, reply, storage, entries, name)
  })
}

/** All active files below a folder, with relative paths under `prefix`. */
export function folderZipEntries(db: Database.Database, folderId: string, prefix: string): ZipEntry[] {
  const folders = db.prepare('WITH RECURSIVE tree(id, path) AS (SELECT id, ? FROM folders WHERE id = ? AND deleted_at IS NULL UNION ALL SELECT f.id, tree.path || \'/\' || f.name FROM folders f JOIN tree ON f.parent_id = tree.id WHERE f.deleted_at IS NULL) SELECT id, path FROM tree').all(prefix, folderId) as Array<{ id: string; path: string }>
  const entries: ZipEntry[] = []
  for (const part of chunked(folders)) {
    const pathById = new Map(part.map((folder) => [folder.id, folder.path.split('/').map(zipSegment).join('/')]))
    const rows = db.prepare(`SELECT folder_id, original_name, storage_key, mime_type FROM files WHERE deleted_at IS NULL AND folder_id IN (${part.map(() => '?').join(',')}) ORDER BY original_name`).all(...part.map((folder) => folder.id)) as Array<{ folder_id: string; original_name: string; storage_key: string; mime_type: string }>
    for (const row of rows) entries.push({ path: `${pathById.get(row.folder_id)}/${zipSegment(row.original_name)}`, storageKey: row.storage_key, mimeType: row.mime_type })
  }
  return entries
}

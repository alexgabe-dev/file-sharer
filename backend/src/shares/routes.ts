import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import bcrypt from 'bcryptjs'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type Database from 'better-sqlite3'
import { ApiError } from '../errors'
import type { config } from '../config'
import type { FileStorage } from '../storage/file-storage'
import type { AccessSession } from '../auth/access'
import { ownerConfigured } from '../auth/access'
import { chunked, FILE_SELECT, fileResponse, FOLDER_SELECT, folderResponse, isAncestorOrSelf, type FileRow, type FolderRow, type SpaceRow } from '../files/model'
import { sendStoredFile, sendThumbnail, streamZip, zipSegment, type ZipEntry } from '../files/stream'
import { folderZipEntries } from '../files/drive-routes'
import { actorOf, deviceLabel, logActivity } from '../activity'
import { registerUploadEndpoints, type UploadSessionContext } from '../uploads/sessions'

type ShareRow = {
  id: string; public_id: string; token: string; space_id: string; file_id: string | null; folder_id: string | null
  password_hash: string | null; allow_download: number; expires_at: string | null; created_at: string
  revoked_at: string | null; access_count: number; last_accessed_at: string | null
  allow_upload: number; upload_count: number; last_upload_at: string | null
  upload_bytes: number; max_upload_files: number | null; max_upload_bytes: number | null; download_count: number
}

export type ShareContext = UploadSessionContext & {
  storage: FileStorage
  settings: typeof config
  requireSpace: (token: string) => SpaceRow
  rateLimitAuth: (request: FastifyRequest) => boolean
}

const MAX_EXPIRY_DAYS = 3650
/** Uploads one guest link may have in flight at once: enough for a folder drop, not for flooding. */
const MAX_ACTIVE_GUEST_UPLOADS = 24
/** New links accept at most this much unless the owner sets otherwise. */
export const DEFAULT_MAX_UPLOAD_FILES = 200
export const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 ** 3
/** How long a guest may take back their own upload (with its receipt). */
export const GUEST_UNDO_MS = 10 * 60_000
/** Repeated events from the same device fold into one row within these windows. */
const EVENT_MERGE_MS: Record<string, number> = { open: 30 * 60_000, download: 10 * 60_000, upload: 10 * 60_000, delete: 10 * 60_000 }
const EVENT_RETENTION_DAYS = 365
const GRANT_COOKIE_PREFIX = 'sf_share_'
const PUBLIC_PREFIX = '/api/v1/public/shares/'

const grantFor = (share: ShareRow) => createHash('sha256').update(`${share.id}:${share.password_hash ?? ''}`).digest('base64url')

function safeEqual(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function shareResponse(db: Database.Database, row: ShareRow) {
  const target = row.file_id
    ? db.prepare('SELECT public_id, original_name AS name FROM files WHERE id = ?').get(row.file_id) as { public_id: string; name: string } | undefined
    : db.prepare('SELECT public_id, name FROM folders WHERE id = ?').get(row.folder_id) as { public_id: string; name: string } | undefined
  return {
    id: row.public_id,
    token: row.token,
    kind: row.file_id ? 'file' : 'folder',
    targetId: target?.public_id ?? null,
    targetName: target?.name ?? '',
    hasPassword: Boolean(row.password_hash),
    allowDownload: Boolean(row.allow_download),
    allowUpload: Boolean(row.allow_upload),
    uploadCount: row.upload_count,
    uploadBytes: row.upload_bytes,
    maxUploadFiles: row.max_upload_files,
    maxUploadBytes: row.max_upload_bytes,
    lastUploadAt: row.last_upload_at,
    downloadCount: row.download_count,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    accessCount: row.access_count,
    lastAccessedAt: row.last_accessed_at,
  }
}

export function registerShareRoutes(app: FastifyInstance, ctx: ShareContext) {
  const { db, storage, settings, requireSpace, rateLimitAuth } = ctx
  const SHARE_SELECT = 'SELECT id, public_id, token, space_id, file_id, folder_id, password_hash, allow_download, allow_upload, expires_at, created_at, revoked_at, access_count, last_accessed_at, upload_count, last_upload_at, upload_bytes, max_upload_files, max_upload_bytes, download_count FROM share_links'

  /** Public links are an owner decision whenever an owner role exists. */
  const requireSharer = (request: FastifyRequest) => {
    const session = (request as FastifyRequest & { accessSession?: AccessSession | null }).accessSession
    if (settings.authDisabled || !ownerConfigured(settings)) return
    if (session?.scope !== 'owner') throw new ApiError(403, 'FORBIDDEN', 'Only the owner can manage public links.')
  }

  const parseOptions = (body: { expiresInDays?: unknown; password?: unknown; allowDownload?: unknown; allowUpload?: unknown; maxUploadFiles?: unknown; maxUploadBytes?: unknown }, isFile: boolean) => {
    let expiresAt: string | null | undefined
    if (body.expiresInDays === null) expiresAt = null
    else if (body.expiresInDays !== undefined) {
      const days = Number(body.expiresInDays)
      if (!Number.isFinite(days) || days <= 0 || days > MAX_EXPIRY_DAYS) throw new ApiError(400, 'INVALID_REQUEST', 'The expiry is invalid.')
      expiresAt = new Date(Date.now() + days * 86400000).toISOString()
    }
    let passwordHash: string | null | undefined
    if (body.password === null || body.password === '') passwordHash = null
    else if (body.password !== undefined) {
      if (typeof body.password !== 'string' || body.password.length < 4 || body.password.length > 200) throw new ApiError(400, 'INVALID_REQUEST', 'The link password must be 4–200 characters.')
      passwordHash = bcrypt.hashSync(body.password, 10)
    }
    const allowDownload = typeof body.allowDownload === 'boolean' ? Number(body.allowDownload) : undefined
    if (body.allowUpload !== undefined && typeof body.allowUpload !== 'boolean') throw new ApiError(400, 'INVALID_REQUEST', 'allowUpload must be true or false.')
    // Uploads need a folder to land in: a single shared file can never accept them.
    if (body.allowUpload === true && isFile) throw new ApiError(400, 'UPLOAD_NEEDS_FOLDER', 'Uploads can only be enabled on a shared folder.')
    const allowUpload = typeof body.allowUpload === 'boolean' ? Number(body.allowUpload) : undefined
    // null: no limit; undefined: unchanged (or the default for a new link).
    const limit = (value: unknown, min: number, max: number) => {
      if (value === undefined || value === null) return value as undefined | null
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) throw new ApiError(400, 'INVALID_REQUEST', 'The upload limit is invalid.')
      return value
    }
    const maxUploadFiles = limit(body.maxUploadFiles, 1, 1_000_000)
    const maxUploadBytes = limit(body.maxUploadBytes, 1024 * 1024, 1024 ** 5)
    return { expiresAt, passwordHash, allowDownload, allowUpload, maxUploadFiles, maxUploadBytes }
  }

  // ---- Management (authenticated, space scoped) -----------------------------

  app.get('/api/v1/spaces/:token/shares', async (request) => {
    requireSharer(request)
    const found = requireSpace((request.params as { token: string }).token)
    const rows = db.prepare(`${SHARE_SELECT} WHERE space_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`).all(found.id) as ShareRow[]
    return rows.map((row) => shareResponse(db, row))
  })

  app.post('/api/v1/spaces/:token/shares', async (request, reply) => {
    requireSharer(request)
    const found = requireSpace((request.params as { token: string }).token)
    const body = (request.body ?? {}) as { fileId?: unknown; folderId?: unknown; expiresInDays?: unknown; password?: unknown; allowDownload?: unknown; allowUpload?: unknown; maxUploadFiles?: unknown; maxUploadBytes?: unknown }
    let fileId: string | null = null
    let folderId: string | null = null
    if (typeof body.fileId === 'string') {
      const row = db.prepare('SELECT id FROM files WHERE space_id = ? AND public_id = ? AND deleted_at IS NULL').get(found.id, body.fileId) as { id: string } | undefined
      if (!row) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
      fileId = row.id
    } else if (typeof body.folderId === 'string') {
      const row = db.prepare('SELECT id FROM folders WHERE space_id = ? AND public_id = ? AND deleted_at IS NULL').get(found.id, body.folderId) as { id: string } | undefined
      if (!row) throw new ApiError(404, 'FOLDER_NOT_FOUND', 'This folder does not exist.')
      folderId = row.id
    } else {
      throw new ApiError(400, 'INVALID_REQUEST', 'A file or folder is required.')
    }
    const options = parseOptions(body, fileId !== null)
    const id = randomUUID()
    db.prepare('INSERT INTO share_links (id, public_id, token, space_id, file_id, folder_id, password_hash, allow_download, allow_upload, max_upload_files, max_upload_bytes, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, randomUUID(), randomBytes(24).toString('base64url'), found.id, fileId, folderId, options.passwordHash ?? null, options.allowDownload ?? 1, options.allowUpload ?? 0,
        options.maxUploadFiles === undefined ? DEFAULT_MAX_UPLOAD_FILES : options.maxUploadFiles, options.maxUploadBytes === undefined ? DEFAULT_MAX_UPLOAD_BYTES : options.maxUploadBytes,
        options.expiresAt ?? null, new Date().toISOString())
    const share = shareResponse(db, db.prepare(`${SHARE_SELECT} WHERE id = ?`).get(id) as ShareRow)
    logActivity(db, actorOf(request), { action: 'share_create', spaceId: found.id, target: share.targetName }, request.ip)
    return reply.code(201).send({ share })
  })

  const loadOwnedShare = (request: FastifyRequest) => {
    const found = requireSpace((request.params as { token: string }).token)
    const row = db.prepare(`${SHARE_SELECT} WHERE space_id = ? AND public_id = ? AND revoked_at IS NULL`).get(found.id, (request.params as { shareId: string }).shareId) as ShareRow | undefined
    if (!row) throw new ApiError(404, 'SHARE_NOT_FOUND', 'This link does not exist.')
    return row
  }

  app.patch('/api/v1/spaces/:token/shares/:shareId', async (request) => {
    requireSharer(request)
    const row = loadOwnedShare(request)
    const options = parseOptions((request.body ?? {}) as Record<string, unknown>, row.file_id !== null)
    db.prepare('UPDATE share_links SET password_hash = ?, allow_download = ?, allow_upload = ?, max_upload_files = ?, max_upload_bytes = ?, expires_at = ? WHERE id = ?').run(
      options.passwordHash === undefined ? row.password_hash : options.passwordHash,
      options.allowDownload ?? row.allow_download,
      options.allowUpload ?? row.allow_upload,
      options.maxUploadFiles === undefined ? row.max_upload_files : options.maxUploadFiles,
      options.maxUploadBytes === undefined ? row.max_upload_bytes : options.maxUploadBytes,
      options.expiresAt === undefined ? row.expires_at : options.expiresAt,
      row.id,
    )
    return { share: shareResponse(db, db.prepare(`${SHARE_SELECT} WHERE id = ?`).get(row.id) as ShareRow) }
  })

  app.delete('/api/v1/spaces/:token/shares/:shareId', async (request) => {
    requireSharer(request)
    const row = loadOwnedShare(request)
    db.prepare('UPDATE share_links SET revoked_at = ? WHERE id = ?').run(new Date().toISOString(), row.id)
    logActivity(db, actorOf(request), { action: 'share_revoke', spaceId: row.space_id, target: shareResponse(db, row).targetName }, request.ip)
    return { revoked: true }
  })

  /** What happened through one link, newest first: opens, downloads, uploads. */
  app.get('/api/v1/spaces/:token/shares/:shareId/events', async (request, reply) => {
    requireSharer(request)
    reply.header('Cache-Control', 'private, no-store')
    const row = loadOwnedShare(request)
    const events = db.prepare('SELECT at, kind, count, detail, device, ip FROM share_events WHERE share_id = ? ORDER BY id DESC LIMIT 100').all(row.id) as Array<{ at: string; kind: string; count: number; detail: string | null; device: string | null; ip: string | null }>
    const visitors = (db.prepare("SELECT COUNT(DISTINCT COALESCE(ip, '') || '|' || COALESCE(device, '')) AS count FROM share_events WHERE share_id = ? AND kind = 'open'").get(row.id) as { count: number }).count
    return {
      totals: { opens: row.access_count, visitors, downloads: row.download_count, uploads: row.upload_count, uploadBytes: row.upload_bytes },
      events,
    }
  })

  // ---- Public access (no account; bearer link + optional password) ----------

  let lastPrune = 0
  /** One statistics row per device and burst; returns true when a new row was started. */
  const recordEvent = (share: ShareRow, request: FastifyRequest, kind: 'open' | 'download' | 'upload' | 'delete', detail: string | null = null) => {
    const now = new Date()
    const label = deviceLabel(request.headers['user-agent'])
    const device = [label.browser, label.os].filter(Boolean).join(', ') || null
    const ip = request.ip ?? null
    try {
      const since = new Date(now.getTime() - (EVENT_MERGE_MS[kind] ?? 0)).toISOString()
      const recent = db.prepare("SELECT id FROM share_events WHERE share_id = ? AND kind = ? AND COALESCE(device, '') = ? AND COALESCE(ip, '') = ? AND at >= ? ORDER BY id DESC LIMIT 1").get(share.id, kind, device ?? '', ip ?? '', since) as { id: number } | undefined
      if (recent) {
        db.prepare('UPDATE share_events SET count = count + 1, at = ?, detail = COALESCE(?, detail) WHERE id = ?').run(now.toISOString(), detail, recent.id)
        return false
      }
      db.prepare('INSERT INTO share_events (share_id, at, kind, detail, device, ip) VALUES (?, ?, ?, ?, ?, ?)').run(share.id, now.toISOString(), kind, detail, device, ip)
      if (now.getTime() - lastPrune > 3600_000) {
        lastPrune = now.getTime()
        db.prepare('DELETE FROM share_events WHERE at < ?').run(new Date(now.getTime() - EVENT_RETENTION_DAYS * 86400_000).toISOString())
      }
      return true
    } catch {
      return false // statistics never break the request
    }
  }

  const notFound = () => new ApiError(404, 'SHARE_NOT_FOUND', 'This link is invalid or has expired.')

  /** Resolve a live share; revoked, expired or trashed targets are indistinguishable from unknown links. */
  const liveShare = (token: string) => {
    if (typeof token !== 'string' || token.length < 16 || token.length > 64) throw notFound()
    const row = db.prepare(`${SHARE_SELECT} WHERE token = ?`).get(token) as ShareRow | undefined
    if (!row || row.revoked_at || (row.expires_at && row.expires_at <= new Date().toISOString())) throw notFound()
    const alive = row.file_id
      ? db.prepare('SELECT 1 FROM files WHERE id = ? AND deleted_at IS NULL').get(row.file_id)
      : db.prepare('SELECT 1 FROM folders WHERE id = ? AND deleted_at IS NULL').get(row.folder_id)
    if (!alive) throw notFound()
    return row
  }

  const authorized = (request: FastifyRequest, share: ShareRow) => {
    if (!share.password_hash) return true
    const grant = request.cookies[`${GRANT_COOKIE_PREFIX}${share.public_id}`]
    return typeof grant === 'string' && safeEqual(grant, grantFor(share))
  }

  const openShare = (request: FastifyRequest) => {
    const share = liveShare((request.params as { shareToken: string }).shareToken)
    if (!authorized(request, share)) throw new ApiError(401, 'SHARE_PASSWORD_REQUIRED', 'This link is password protected.')
    return share
  }

  /** A file is reachable through a share if it is the shared file or lives (actively) below the shared folder. */
  const fileInShare = (share: ShareRow, publicFileId: string): FileRow => {
    const row = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id = ? AND f.deleted_at IS NULL`).get(share.space_id, publicFileId) as FileRow | undefined
    if (!row) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
    if (share.file_id) { if (row.id !== share.file_id) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.'); return row }
    if (!row.folder_id || !isAncestorOrSelf(db, share.folder_id as string, row.folder_id)) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
    return row
  }

  const publicFile = (row: FileRow) => {
    const { slug: _slug, starred: _starred, deletedAt: _deleted, isNew: _new, ...rest } = fileResponse(row)
    return rest
  }

  const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'private, no-store')

  app.get(`${PUBLIC_PREFIX}:shareToken`, async (request, reply) => {
    noStore(reply)
    const share = liveShare((request.params as { shareToken: string }).shareToken)
    if (!authorized(request, share)) throw new ApiError(401, 'SHARE_PASSWORD_REQUIRED', 'This link is password protected.')
    // A reload (or the refresh after an upload) is not a new visit.
    if (recordEvent(share, request, 'open')) db.prepare('UPDATE share_links SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?').run(new Date().toISOString(), share.id)
    else db.prepare('UPDATE share_links SET last_accessed_at = ? WHERE id = ?').run(new Date().toISOString(), share.id)
    const uploading = Boolean(share.allow_upload && share.folder_id)
    const meta = {
      allowDownload: Boolean(share.allow_download), allowUpload: uploading, expiresAt: share.expires_at, kind: share.file_id ? 'file' : 'folder',
      ...(uploading ? {
        maxFileBytes: settings.maxUploadBytes, chunkSizeBytes: settings.uploadChunkSizeBytes, undoSeconds: GUEST_UNDO_MS / 1000,
        remainingFiles: share.max_upload_files === null ? null : Math.max(0, share.max_upload_files - share.upload_count),
        remainingBytes: share.max_upload_bytes === null ? null : Math.max(0, share.max_upload_bytes - share.upload_bytes),
      } : {}),
    }
    if (share.file_id) {
      const row = db.prepare(`${FILE_SELECT} WHERE f.id = ?`).get(share.file_id) as FileRow
      return { share: { ...meta, name: row.original_name }, file: publicFile(row) }
    }
    const root = db.prepare(`${FOLDER_SELECT} WHERE fo.id = ?`).get(share.folder_id) as FolderRow
    const subtree = db.prepare(`WITH RECURSIVE tree(id) AS (SELECT ? UNION ALL SELECT f.id FROM folders f JOIN tree t ON f.parent_id = t.id WHERE f.deleted_at IS NULL) SELECT id FROM tree`).all(root.id) as Array<{ id: string }>
    const folders: FolderRow[] = []
    const files: FileRow[] = []
    for (const part of chunked(subtree.map((row) => row.id))) {
      const marks = part.map(() => '?').join(',')
      folders.push(...db.prepare(`${FOLDER_SELECT} WHERE fo.id IN (${marks}) AND fo.deleted_at IS NULL`).all(...part) as FolderRow[])
      files.push(...db.prepare(`${FILE_SELECT} WHERE f.folder_id IN (${marks}) AND f.deleted_at IS NULL ORDER BY f.original_name COLLATE NOCASE`).all(...part) as FileRow[])
    }
    const strip = (folder: FolderRow) => { const { starred: _s, deletedAt: _d, ...rest } = folderResponse(folder); return folder.id === root.id ? { ...rest, parentId: null } : rest }
    return { share: { ...meta, name: root.name, rootFolderId: root.public_id }, folders: folders.map(strip), files: files.map(publicFile) }
  })

  app.post(`${PUBLIC_PREFIX}:shareToken/unlock`, async (request, reply) => {
    if (!rateLimitAuth(request)) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please try again shortly.')
    const share = liveShare((request.params as { shareToken: string }).shareToken)
    const password = (request.body as { password?: unknown } | undefined)?.password
    if (!share.password_hash) return { unlocked: true }
    if (typeof password !== 'string' || !(await bcrypt.compare(password, share.password_hash))) throw new ApiError(401, 'INVALID_PASSWORD', 'Invalid password.')
    reply.setCookie(`${GRANT_COOKIE_PREFIX}${share.public_id}`, grantFor(share), { path: PUBLIC_PREFIX, httpOnly: true, secure: request.protocol === 'https', sameSite: 'lax', maxAge: 7 * 86400 })
    return { unlocked: true }
  })

  app.get(`${PUBLIC_PREFIX}:shareToken/files/:fileId/content`, async (request, reply) => {
    const share = openShare(request)
    const row = fileInShare(share, (request.params as { fileId: string }).fileId)
    const download = (request.query as { download?: string }).download === '1'
    // With downloads disabled the original is never served: images are shown through their
    // thumbnail, other files not at all. Video and audio can only be streamed inline (no attachment).
    if (!share.allow_download && (download || !(row.mime_type.startsWith('video/') || row.mime_type.startsWith('audio/')))) throw new ApiError(403, 'DOWNLOAD_DISABLED', 'Downloads are disabled for this link.')
    // Downloads are counted once per request start (range requests of a video are not).
    if (download && !request.headers.range) { db.prepare('UPDATE share_links SET download_count = download_count + 1 WHERE id = ?').run(share.id); recordEvent(share, request, 'download', row.original_name) }
    return sendStoredFile(request, reply, storage, row, { download, cacheControl: 'private, max-age=600' })
  })

  app.get(`${PUBLIC_PREFIX}:shareToken/files/:fileId/thumbnail`, async (request, reply) => {
    const share = openShare(request)
    const row = fileInShare(share, (request.params as { fileId: string }).fileId)
    return sendThumbnail(reply, storage, row.thumbnail_storage_key, 'private, max-age=86400')
  })

  // The large rendered preview is close to the original, so it follows the download setting.
  app.get(`${PUBLIC_PREFIX}:shareToken/files/:fileId/preview`, async (request, reply) => {
    const share = openShare(request)
    const row = fileInShare(share, (request.params as { fileId: string }).fileId)
    if (!share.allow_download) throw new ApiError(403, 'DOWNLOAD_DISABLED', 'Downloads are disabled for this link.')
    return sendThumbnail(reply, storage, row.preview_storage_key, 'private, max-age=86400')
  })

  app.get(`${PUBLIC_PREFIX}:shareToken/download`, async (request, reply) => {
    const share = openShare(request)
    if (!share.allow_download) throw new ApiError(403, 'DOWNLOAD_DISABLED', 'Downloads are disabled for this link.')
    let entries: ZipEntry[]
    let name: string
    if (share.file_id) {
      const row = db.prepare('SELECT original_name, storage_key, mime_type FROM files WHERE id = ?').get(share.file_id) as { original_name: string; storage_key: string; mime_type: string }
      entries = [{ path: zipSegment(row.original_name), storageKey: row.storage_key, mimeType: row.mime_type }]
      name = `${zipSegment(row.original_name)}.zip`
    } else {
      const folder = db.prepare('SELECT name FROM folders WHERE id = ?').get(share.folder_id) as { name: string }
      entries = folderZipEntries(db, share.folder_id as string, zipSegment(folder.name))
      name = `${zipSegment(folder.name)}.zip`
    }
    db.prepare('UPDATE share_links SET download_count = download_count + 1 WHERE id = ?').run(share.id)
    recordEvent(share, request, 'download', name)
    return streamZip(request, reply, storage, entries, name)
  })

  // ---- Guest uploads (only links the owner opened for it) ---------------------
  // The same resumable protocol as the owner, but every call re-checks the link:
  // revoking it, changing its password or switching uploads off stops a running upload.
  registerUploadEndpoints(app, ctx, `${PUBLIC_PREFIX}:shareToken`, (request) => {
    const share = openShare(request)
    if (!share.allow_upload || !share.folder_id) throw new ApiError(403, 'UPLOAD_DISABLED', 'Uploads are disabled for this link.')
    const rawName = (request.body as { uploaderName?: unknown } | undefined)?.uploaderName
    // eslint-disable-next-line no-control-regex
    const uploaderName = typeof rawName === 'string' ? rawName.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 80) || null : null
    return {
      id: share.space_id,
      shareId: share.id,
      folderWithin: share.folder_id,
      uploaderName,
      maxActiveSessions: MAX_ACTIVE_GUEST_UPLOADS,
      checkLimit: (sizeBytes: number, excludeSessionId?: string) => {
        if (share.max_upload_files === null && share.max_upload_bytes === null) return
        const reserved = db.prepare("SELECT COUNT(*) AS count, COALESCE(SUM(total_size_bytes), 0) AS bytes FROM upload_sessions WHERE share_id = ? AND status IN ('created', 'uploading', 'assembling') AND id != ?").get(share.id, excludeSessionId ?? '') as { count: number; bytes: number }
        const fresh = db.prepare('SELECT upload_count, upload_bytes FROM share_links WHERE id = ?').get(share.id) as { upload_count: number; upload_bytes: number }
        const full = (share.max_upload_files !== null && fresh.upload_count + reserved.count + 1 > share.max_upload_files)
          || (share.max_upload_bytes !== null && fresh.upload_bytes + reserved.bytes + sizeBytes > share.max_upload_bytes)
        if (full) throw new ApiError(409, 'SHARE_UPLOAD_LIMIT', 'This link has reached its upload limit.')
      },
      onUploaded: (_name: string, uploader: string | null) => recordEvent(share, request, 'upload', uploader),
      respond: (publicId: string) => publicFile(db.prepare(`${FILE_SELECT} WHERE f.public_id = ?`).get(publicId) as FileRow),
    }
  })

  /**
   * A guest takes back their own upload: only with the receipt they got when it
   * finished, only through the same link, and only for a few minutes. The file
   * goes to the owner's trash (restorable), and the link's quota is given back.
   */
  app.delete(`${PUBLIC_PREFIX}:shareToken/files/:fileId`, async (request) => {
    const share = openShare(request)
    if (!share.allow_upload || !share.folder_id) throw new ApiError(403, 'UPLOAD_DISABLED', 'Uploads are disabled for this link.')
    const receipt = request.headers['x-upload-receipt']
    const row = db.prepare('SELECT id, original_name, size_bytes, uploaded_at, upload_share_id, guest_receipt_hash FROM files WHERE space_id = ? AND public_id = ? AND deleted_at IS NULL').get(share.space_id, (request.params as { fileId: string }).fileId) as { id: string; original_name: string; size_bytes: number; uploaded_at: string; upload_share_id: string | null; guest_receipt_hash: string | null } | undefined
    const hash = typeof receipt === 'string' && receipt.length >= 16 && receipt.length <= 128 ? createHash('sha256').update(receipt).digest('hex') : ''
    // Every failure looks the same: nothing tells a stranger which files exist or whose they are.
    if (!row || row.upload_share_id !== share.id || !row.guest_receipt_hash || !hash || !safeEqual(hash, row.guest_receipt_hash)) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
    if (Date.now() - Date.parse(row.uploaded_at) > GUEST_UNDO_MS) throw new ApiError(403, 'UNDO_EXPIRED', 'This upload can no longer be removed.')
    const now = new Date().toISOString()
    db.transaction(() => {
      db.prepare('UPDATE files SET deleted_at = ?, guest_receipt_hash = NULL, unseen = 0 WHERE id = ?').run(now, row.id)
      db.prepare('UPDATE share_links SET upload_count = MAX(0, upload_count - 1), upload_bytes = MAX(0, upload_bytes - ?) WHERE id = ?').run(row.size_bytes, share.id)
    })()
    recordEvent(share, request, 'delete', row.original_name)
    logActivity(db, { actor: 'share' }, { action: 'trash', spaceId: share.space_id, target: row.original_name }, request.ip)
    return { removed: true }
  })
}

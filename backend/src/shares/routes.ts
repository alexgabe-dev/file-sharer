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
import { actorOf, logActivity } from '../activity'

type ShareRow = {
  id: string; public_id: string; token: string; space_id: string; file_id: string | null; folder_id: string | null
  password_hash: string | null; allow_download: number; expires_at: string | null; created_at: string
  revoked_at: string | null; access_count: number; last_accessed_at: string | null
}

export type ShareContext = {
  db: Database.Database
  storage: FileStorage
  settings: typeof config
  requireSpace: (token: string) => SpaceRow
  rateLimitAuth: (request: FastifyRequest) => boolean
}

const MAX_EXPIRY_DAYS = 3650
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
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    accessCount: row.access_count,
    lastAccessedAt: row.last_accessed_at,
  }
}

export function registerShareRoutes(app: FastifyInstance, ctx: ShareContext) {
  const { db, storage, settings, requireSpace, rateLimitAuth } = ctx
  const SHARE_SELECT = 'SELECT id, public_id, token, space_id, file_id, folder_id, password_hash, allow_download, expires_at, created_at, revoked_at, access_count, last_accessed_at FROM share_links'

  /** Public links are an owner decision whenever an owner role exists. */
  const requireSharer = (request: FastifyRequest) => {
    const session = (request as FastifyRequest & { accessSession?: AccessSession | null }).accessSession
    if (settings.authDisabled || !ownerConfigured(settings)) return
    if (session?.scope !== 'owner') throw new ApiError(403, 'FORBIDDEN', 'Only the owner can manage public links.')
  }

  const parseOptions = (body: { expiresInDays?: unknown; password?: unknown; allowDownload?: unknown }) => {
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
    return { expiresAt, passwordHash, allowDownload }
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
    const body = (request.body ?? {}) as { fileId?: unknown; folderId?: unknown; expiresInDays?: unknown; password?: unknown; allowDownload?: unknown }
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
    const options = parseOptions(body)
    const id = randomUUID()
    db.prepare('INSERT INTO share_links (id, public_id, token, space_id, file_id, folder_id, password_hash, allow_download, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, randomUUID(), randomBytes(24).toString('base64url'), found.id, fileId, folderId, options.passwordHash ?? null, options.allowDownload ?? 1, options.expiresAt ?? null, new Date().toISOString())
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
    const options = parseOptions((request.body ?? {}) as Record<string, unknown>)
    db.prepare('UPDATE share_links SET password_hash = ?, allow_download = ?, expires_at = ? WHERE id = ?').run(
      options.passwordHash === undefined ? row.password_hash : options.passwordHash,
      options.allowDownload ?? row.allow_download,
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

  // ---- Public access (no account; bearer link + optional password) ----------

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
    const { slug: _slug, starred: _starred, deletedAt: _deleted, ...rest } = fileResponse(row)
    return rest
  }

  const noStore = (reply: FastifyReply) => reply.header('Cache-Control', 'private, no-store')

  app.get(`${PUBLIC_PREFIX}:shareToken`, async (request, reply) => {
    noStore(reply)
    const share = liveShare((request.params as { shareToken: string }).shareToken)
    if (!authorized(request, share)) throw new ApiError(401, 'SHARE_PASSWORD_REQUIRED', 'This link is password protected.')
    db.prepare('UPDATE share_links SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?').run(new Date().toISOString(), share.id)
    const meta = { allowDownload: Boolean(share.allow_download), expiresAt: share.expires_at, kind: share.file_id ? 'file' : 'folder' }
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
    return streamZip(request, reply, storage, entries, name)
  })
}

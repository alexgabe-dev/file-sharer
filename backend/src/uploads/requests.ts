import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import bcrypt from 'bcryptjs'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { ApiError } from '../errors'
import type { AccessSession } from '../auth/access'
import { ownerConfigured } from '../auth/access'
import { registerUploadEndpoints, type UploadSessionContext } from './sessions'
import { actorOf, logActivity } from '../activity'

/**
 * File request links: anyone with the link can upload into one folder and
 * see nothing else — no listing, no names, no counts of what is already there.
 */
type RequestRow = {
  id: string; public_id: string; token: string; space_id: string; folder_id: string | null
  title: string; message: string | null; password_hash: string | null; images_only: number
  expires_at: string | null; created_at: string; revoked_at: string | null; upload_count: number; last_upload_at: string | null
}

export type RequestContext = UploadSessionContext & { rateLimitAuth: (request: FastifyRequest) => boolean }

const MAX_EXPIRY_DAYS = 365
const GRANT_COOKIE_PREFIX = 'sf_req_'
const PUBLIC_PREFIX = '/api/v1/public/requests/'
const SELECT = 'SELECT id, public_id, token, space_id, folder_id, title, message, password_hash, images_only, expires_at, created_at, revoked_at, upload_count, last_upload_at FROM upload_requests'

const grantFor = (row: RequestRow) => createHash('sha256').update(`req:${row.id}:${row.password_hash ?? ''}`).digest('base64url')
function safeEqual(a: string, b: string) {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

export function registerRequestRoutes(app: FastifyInstance, ctx: RequestContext) {
  const { db, settings, requireSpace, rateLimitAuth } = ctx

  const response = (row: RequestRow) => {
    const folder = row.folder_id ? db.prepare('SELECT public_id, name, deleted_at FROM folders WHERE id = ?').get(row.folder_id) as { public_id: string; name: string; deleted_at: string | null } | undefined : undefined
    return {
      id: row.public_id, token: row.token, title: row.title, message: row.message,
      folderId: folder?.public_id ?? null, folderName: folder?.name ?? null,
      hasPassword: Boolean(row.password_hash), imagesOnly: Boolean(row.images_only),
      expiresAt: row.expires_at, createdAt: row.created_at, uploadCount: row.upload_count, lastUploadAt: row.last_upload_at,
    }
  }

  const requireOwner = (request: FastifyRequest) => {
    const session = (request as FastifyRequest & { accessSession?: AccessSession | null }).accessSession
    if (settings.authDisabled || !ownerConfigured(settings)) return
    if (session?.scope !== 'owner') throw new ApiError(403, 'FORBIDDEN', 'Only the owner can manage file requests.')
  }

  const text = (value: unknown, max: number, field: string, required = false) => {
    if (value === undefined || value === null || value === '') {
      if (required) throw new ApiError(400, 'INVALID_REQUEST', `${field} is required.`)
      return null
    }
    if (typeof value !== 'string' || value.trim().length > max) throw new ApiError(400, 'INVALID_REQUEST', `${field} is too long.`)
    return value.trim() || null
  }

  // ---- Owner management (authenticated, space scoped, unlocked) --------------

  app.get('/api/v1/spaces/:token/requests', async (request) => {
    requireOwner(request)
    const found = requireSpace((request.params as { token: string }).token)
    const rows = db.prepare(`${SELECT} WHERE space_id = ? AND revoked_at IS NULL ORDER BY created_at DESC`).all(found.id) as RequestRow[]
    return rows.map(response)
  })

  app.post('/api/v1/spaces/:token/requests', async (request, reply) => {
    requireOwner(request)
    const found = requireSpace((request.params as { token: string }).token)
    const body = (request.body ?? {}) as { title?: unknown; message?: unknown; folderId?: unknown; password?: unknown; expiresInDays?: unknown; imagesOnly?: unknown }
    const title = text(body.title, 120, 'A title', true)!
    const message = text(body.message, 1000, 'The message')
    let folderId: string | null = null
    if (typeof body.folderId === 'string' && body.folderId) {
      const row = db.prepare('SELECT id FROM folders WHERE space_id = ? AND public_id = ? AND deleted_at IS NULL').get(found.id, body.folderId) as { id: string } | undefined
      if (!row) throw new ApiError(404, 'FOLDER_NOT_FOUND', 'This folder does not exist.')
      folderId = row.id
    }
    let passwordHash: string | null = null
    if (typeof body.password === 'string' && body.password.length > 0) {
      if (body.password.length < 4 || body.password.length > 200) throw new ApiError(400, 'INVALID_PASSWORD_FORMAT', 'The link password must be 4–200 characters.')
      passwordHash = bcrypt.hashSync(body.password, 10)
    }
    let expiresAt: string | null = null
    if (body.expiresInDays !== undefined && body.expiresInDays !== null) {
      const days = Number(body.expiresInDays)
      if (!Number.isFinite(days) || days <= 0 || days > MAX_EXPIRY_DAYS) throw new ApiError(400, 'INVALID_REQUEST', 'The expiry is invalid.')
      expiresAt = new Date(Date.now() + days * 86400000).toISOString()
    }
    const id = randomUUID()
    db.prepare('INSERT INTO upload_requests (id, public_id, token, space_id, folder_id, title, message, password_hash, images_only, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, randomUUID(), newRequestToken(title, (candidate) => Boolean(db.prepare('SELECT 1 FROM upload_requests WHERE token LIKE ?').get(`%-${candidate.slice(candidate.lastIndexOf('-') + 1)}`))), found.id, folderId, title, message, passwordHash, body.imagesOnly === false ? 0 : 1, expiresAt, new Date().toISOString())
    logActivity(db, actorOf(request), { action: 'request_create', spaceId: found.id, target: title }, request.ip)
    return reply.code(201).send({ request: response(db.prepare(`${SELECT} WHERE id = ?`).get(id) as RequestRow) })
  })

  app.delete('/api/v1/spaces/:token/requests/:requestId', async (request) => {
    requireOwner(request)
    const found = requireSpace((request.params as { token: string }).token)
    const { requestId } = request.params as { requestId: string }
    const row = db.prepare('SELECT title FROM upload_requests WHERE space_id = ? AND public_id = ? AND revoked_at IS NULL').get(found.id, requestId) as { title: string } | undefined
    const changed = db.prepare('UPDATE upload_requests SET revoked_at = ? WHERE space_id = ? AND public_id = ? AND revoked_at IS NULL').run(new Date().toISOString(), found.id, requestId)
    if (changed.changes === 0) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'This file request does not exist.')
    logActivity(db, actorOf(request), { action: 'request_revoke', spaceId: found.id, target: row?.title ?? null }, request.ip)
    return { revoked: true }
  })

  // ---- Public (no account) -----------------------------------------------------

  /** A live request; gone, revoked and expired links all look the same (404). */
  const live = (token: string) => {
    const row = (db.prepare(`${SELECT} WHERE token = ?`).get(token) as RequestRow | undefined) ?? bySuffix(token)
    if (!row || row.revoked_at || (row.expires_at && Date.parse(row.expires_at) < Date.now())) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'This link has expired or does not exist.')
    if (!db.prepare('SELECT 1 FROM shared_spaces WHERE id = ?').get(row.space_id)) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'This link has expired or does not exist.')
    // Its folder was trashed: the link stops working rather than dropping files into the drive root.
    if (row.folder_id && !db.prepare('SELECT 1 FROM folders WHERE id = ? AND deleted_at IS NULL').get(row.folder_id)) throw new ApiError(404, 'REQUEST_NOT_FOUND', 'This link has expired or does not exist.')
    return row
  }
  // Readable links: only the code at the end matters, so a retyped or shortened title still opens it.
  const bySuffix = (token: string) => {
    const code = READABLE_TOKEN.exec(token)?.[1]
    if (!code) return undefined
    const row = db.prepare(`${SELECT} WHERE token LIKE ?`).get(`%-${code}`) as RequestRow | undefined
    return row && READABLE_TOKEN.test(row.token) ? row : undefined
  }
  const granted = (request: FastifyRequest, row: RequestRow) => {
    if (!row.password_hash) return true
    const grant = request.cookies[`${GRANT_COOKIE_PREFIX}${row.public_id}`]
    return typeof grant === 'string' && safeEqual(grant, grantFor(row))
  }
  const tokenOf = (request: FastifyRequest) => (request.params as { requestToken: string }).requestToken

  app.get(`${PUBLIC_PREFIX}:requestToken`, async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const row = live(tokenOf(request))
    if (!granted(request, row)) throw new ApiError(401, 'REQUEST_PASSWORD_REQUIRED', 'This link is password protected.')
    return { title: row.title, message: row.message, imagesOnly: Boolean(row.images_only), expiresAt: row.expires_at, maxFileBytes: settings.maxUploadBytes, chunkSizeBytes: settings.uploadChunkSizeBytes }
  })

  app.post(`${PUBLIC_PREFIX}:requestToken/unlock`, async (request, reply) => {
    if (!rateLimitAuth(request)) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please try again shortly.')
    const row = live(tokenOf(request))
    if (!row.password_hash) return { unlocked: true }
    const password = (request.body as { password?: unknown } | undefined)?.password
    if (typeof password !== 'string' || password.length > 1024 || !(await bcrypt.compare(password, row.password_hash))) throw new ApiError(401, 'INVALID_PASSWORD', 'Invalid password.')
    reply.setCookie(`${GRANT_COOKIE_PREFIX}${row.public_id}`, grantFor(row), { path: PUBLIC_PREFIX, httpOnly: true, secure: request.protocol === 'https', sameSite: 'lax', maxAge: 7 * 86400 })
    return { unlocked: true }
  })

  // The same resumable upload protocol as the owner, pinned to the request's folder.
  registerUploadEndpoints(app, ctx, `${PUBLIC_PREFIX}:requestToken`, (request) => {
    const row = live(tokenOf(request))
    if (!granted(request, row)) throw new ApiError(401, 'REQUEST_PASSWORD_REQUIRED', 'This link is password protected.')
    const rawName = (request.body as { uploaderName?: unknown } | undefined)?.uploaderName
    const uploaderName = typeof rawName === 'string' ? rawName.trim().replace(/\s+/g, ' ').slice(0, 80) || null : null
    return { id: row.space_id, folderInternalId: row.folder_id, requestId: row.id, uploaderName, imagesOnly: Boolean(row.images_only) }
  })
}

// ---- Readable link tokens: "barnusrol-k7m3x9qp2a" -----------------------------
// 10 characters from 31 unambiguous symbols ≈ 49 bits. Enough for an upload-only
// link (nothing can be read through it), short enough not to look like phishing.
const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
const CODE_LENGTH = 10
export const READABLE_TOKEN = new RegExp(`^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?([${CODE_ALPHABET}]{${CODE_LENGTH}})$`)

export function slugifyTitle(title: string) {
  const slug = title.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  if (slug.length <= 40) return slug || 'feltoltes'
  // Too long: cut at the last whole word that fits.
  const head = slug.slice(0, 41)
  const dash = head.lastIndexOf('-')
  return dash >= 12 ? head.slice(0, dash) : slug.slice(0, 40)
}

function randomCode() {
  // Rejection sampling keeps every symbol equally likely.
  let out = ''
  while (out.length < CODE_LENGTH) for (const byte of randomBytes(16)) if (byte < 248 && out.length < CODE_LENGTH) out += CODE_ALPHABET[byte % 31]
  return out
}

export function newRequestToken(title: string, taken: (token: string) => boolean) {
  for (;;) { const token = `${slugifyTitle(title)}-${randomCode()}`; if (!taken(token)) return token }
}

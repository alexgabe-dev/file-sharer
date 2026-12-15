import Fastify, { LogController, type FastifyReply, type FastifyRequest } from 'fastify'
import cors from '@fastify/cors'
import cookie from '@fastify/cookie'
import multipart from '@fastify/multipart'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import bcrypt from 'bcryptjs'
import { join } from 'node:path'
import { Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { config } from './config'
import { openDatabase } from './db/database'
import { migrate } from './db/migrate'
import { FileStorage } from './storage/file-storage'
import { ApiError } from './errors'
import { MAX_FILENAME_LENGTH, SNIFF_BYTES, resolveMimeType } from './security/upload'
import { createRateLimiter } from './rate-limit'
import { MediaProcessor } from './media/processor'
import { ProcessingQueue } from './media/queue'
import { createTextIndex } from './search/text-index'
import { reclassifyMedia } from './media/reclassify'
import { finalizeUploadedFile } from './uploads/finalize'
import { registerUploadSessionRoutes, registerUploadEndpoints, cleanupUploadSessions } from './uploads/sessions'
import { validateConfig } from './config-validation'
import { redactUrl } from './ops/redact'
import { binaryAvailable } from './media/exec'
import { createPasswordVerifier } from './auth/password'
import { cleanupSessions, createSession, findSessionByHash, hashToken, isSessionValid, newCsrfToken, newSessionToken, revokeSession, touchSession } from './auth/sessions'
import { backfillSlugs } from './slug'
import { chunked, FILE_SELECT, fileResponse, SPACE_SELECT, type FileRow, type SpaceRow } from './files/model'
import { sendStoredFile, sendThumbnail } from './files/stream'
import { registerDriveRoutes } from './files/drive-routes'
import { registerShareRoutes } from './shares/routes'
import { registerRequestRoutes } from './uploads/requests'
import { actorOf, deviceLabel, logActivity } from './activity'
import { renderTestMail, resendSender, runDigest } from './notify'
import { maskEmail } from './auth/two-factor'
import { createTwoFactor } from './auth/two-factor'
import { lockSpace, ownerConfigured, spaceAccess, unlockSpace, type AccessSession } from './auth/access'
import { registerOAuth } from './mcp/oauth'
import { registerMcpRoutes } from './mcp/server'

declare module 'fastify' {
  interface FastifyRequest { accessSession: AccessSession | null }
}

/** Pick the configured cookie domain that the request host belongs to (host-only cookie otherwise). */
export function cookieDomainFor(configured: string, host: string): string | undefined {
  const hostname = host.replace(/:\d+$/, '').toLowerCase()
  for (const raw of configured.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean)) {
    const bare = raw.replace(/^\./, '')
    if (hostname === bare || hostname.endsWith(`.${bare}`)) return raw
  }
  return undefined
}

export function buildServer(overrides: Partial<typeof config> = {}) {
  const settings = { ...config, ...overrides }
  validateConfig(settings)
  const db = openDatabase(settings.databasePath)
  migrate(db, join(process.cwd(), 'backend/migrations'))
  backfillSlugs(db)
  if (settings.driveSpaceToken) {
    const now = new Date().toISOString()
    db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(public_token) DO NOTHING').run(randomUUID(), settings.driveSpaceToken, settings.driveSpaceName, now, now)
  }
  const storage = new FileStorage(settings.storageRoot)
  const mediaProcessor = new MediaProcessor(db, storage, settings)
  const processingQueue = new ProcessingQueue({ concurrency: settings.mediaProcessingConcurrency, retryDelayMs: settings.mediaRetryDelayMs, run: (id) => mediaProcessor.process(id) })
  const textIndex = createTextIndex({ db, storage })
  const app = Fastify({
    logger: {
      level: settings.logLevel,
      serializers: {
        req(request) {
          return {
            id: request.id,
            method: request.method,
            url: redactUrl(request.url),
            remoteAddress: request.ip,
          }
        },
      },
    },
    // Every request used to be logged, so bot scans buried everything else. Now only what needs
    // attention is: server errors (below) plus warnings and lifecycle events.
    logController: new LogController({ disableRequestLogging: true }),
    requestIdHeader: 'x-request-id',
    trustProxy: true,
    bodyLimit: settings.uploadChunkSizeBytes + 1024 * 1024,
  })

  // Private by construction: nothing the API serves may be indexed, cached by
  // shared caches, framed, or leak its URL through the Referer header.
  app.addHook('onSend', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff')
    reply.header('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet, noimageindex')
    reply.header('Referrer-Policy', 'no-referrer')
    reply.header('X-Frame-Options', 'DENY')
    reply.header('Cross-Origin-Resource-Policy', 'same-site')
    if (!reply.hasHeader('Content-Security-Policy')) reply.header('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
    if (request.protocol === 'https') reply.header('Strict-Transport-Security', 'max-age=63072000; includeSubDomains')
    if (!reply.hasHeader('Cache-Control')) reply.header('Cache-Control', 'private, no-store')
  })

  app.get('/robots.txt', async (_request, reply) => reply.type('text/plain').header('Cache-Control', 'public, max-age=86400').send('User-agent: *\nDisallow: /\n'))

  app.decorate('processingQueue', processingQueue)
  app.decorate('db', db)
  app.decorate('storage', storage)

  app.get('/health/live', async () => ({ status: 'ok', version: settings.appVersion }))

  app.get('/health/ready', async (_request, reply) => {
    let dbOk = true
    try { db.prepare('SELECT 1 AS ok').get() } catch { dbOk = false }
    const storageOk = storage.probeWritable()
    if (dbOk && storageOk) return { status: 'ready', version: settings.appVersion }
    return reply.code(503).send({ status: 'unavailable', version: settings.appVersion })
  })

  app.register(cors, {
    origin: (origin, callback) => callback(null, !origin || settings.frontendOrigins.includes(origin)),
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Range', 'X-Checksum-Sha256', 'X-CSRF-Token', 'X-Upload-Receipt'],
    credentials: true,
    maxAge: 86400,
  })
  app.register(cookie)
  app.register(multipart, { limits: { files: 1, fields: 10, fieldSize: 1024 * 1024, parts: 20 } })
  // Browsers may send DELETE/POST with a JSON content type and no body: treat that as {}.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_request, body, done) => {
    const text = typeof body === 'string' ? body : body.toString('utf8')
    if (text.trim() === '') return done(null, {})
    try { done(null, JSON.parse(text)) } catch {
      done(Object.assign(new Error('Invalid JSON body.'), { statusCode: 400 }), undefined)
    }
  })
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_request, body, done) => done(null, body))

  const rateLimit = createRateLimiter(settings.rateLimitMax, settings.rateLimitWindowMs)
  const sessionRateLimit = createRateLimiter(settings.sessionRateLimitMax, settings.rateLimitWindowMs, (request) => `s:${request.accessSession?.id ?? ''}`)

  const passwordVerifier = createPasswordVerifier({ hash: settings.accessPasswordHash, plaintext: settings.accessPassword })
  const ownerVerifier = createPasswordVerifier({ hash: settings.ownerPasswordHash, plaintext: settings.ownerPassword })
  const authRateLimit = createRateLimiter(settings.authRateLimitMax, settings.authRateLimitWindowMs)
  const CSRF_COOKIE = 'barnus_csrf'
  const PUBLIC_PATHS = new Set(['/health/live', '/health/ready', '/robots.txt', '/api/v1/auth/login', '/api/v1/auth/session', '/api/v1/auth/logout',
    '/api/v1/auth/2fa/email/send', '/api/v1/auth/2fa/email', '/api/v1/auth/2fa/passkey/options', '/api/v1/auth/2fa/passkey'])
  const PUBLIC_PREFIX = '/api/v1/public/'
  const DESKTOP_PREFIX = '/api/v1/desktop/'
  const pathOf = (request: FastifyRequest) => request.url.split('?')[0]
  // The AI connector authenticates with OAuth bearer tokens, not the session cookie.
  const isMcpPath = (path: string) => settings.mcpEnabled && (path === '/mcp' || path.startsWith('/oauth/') || path.startsWith('/.well-known/'))
  const isPublic = (request: FastifyRequest) => PUBLIC_PATHS.has(pathOf(request)) || pathOf(request).startsWith(PUBLIC_PREFIX) || isMcpPath(pathOf(request))
  // In-process requests the connector makes on behalf of its session (app.inject): they carry this
  // per-process secret, which never leaves the process, instead of a cookie and a CSRF token.
  const internalSecret = Buffer.from(randomBytes(32).toString('base64url'))
  const internalHeaders = (sessionId: string) => ({ 'x-internal-auth': internalSecret.toString(), 'x-internal-session': sessionId })
  const isInternal = (request: FastifyRequest) => {
    const header = request.headers['x-internal-auth']
    return typeof header === 'string' && header.length === internalSecret.length && timingSafeEqual(Buffer.from(header), internalSecret)
  }
  const roleOf = (scope: 'owner' | 'legacy') => (scope === 'owner' || !ownerConfigured(settings) ? 'owner' : 'member')

  const readSession = (request: FastifyRequest): (AccessSession & { lastSeenAt: string }) | null => {
    const token = request.cookies[settings.sessionCookieName] as string | undefined
    if (!token) return null
    const row = findSessionByHash(db, hashToken(token))
    if (!row || !isSessionValid(row, new Date().toISOString())) return null
    return { id: row.id, scope: row.scope, lastSeenAt: row.last_seen_at }
  }

  // ---- Second sign-in step for the owner: passkey or e-mailed code ----
  const appOrigin = (settings.publicAppUrl || settings.frontendOrigins.find((origin) => origin.includes('tarhely')) || settings.frontendOrigins[0] || '').replace(/\/$/, '')
  const hostOf = (origin: string) => { try { return new URL(origin).hostname } catch { return '' } }
  const rpId = settings.webauthnRpId || hostOf(appOrigin) || 'localhost'
  // The ceremony runs on the app (and, for the AI approval page, on the API): origins under the passkey domain.
  const webauthnOrigins = [...settings.frontendOrigins, settings.mcpPublicUrl].filter((origin) => origin && (hostOf(origin) === rpId || hostOf(origin).endsWith(`.${rpId}`))).map((origin) => new URL(origin).origin)
  const twoFactor = createTwoFactor({
    db, enabled: settings.twoFactorEnabled, ownerEmail: settings.ownerEmail, rpId, origins: webauthnOrigins,
    sendMail: settings.resendApiKey && settings.ownerEmail ? resendSender(settings.resendApiKey, settings.resendFromEmail, settings.ownerEmail) : null,
  })
  const twoFactorLimit = createRateLimiter(Math.max(20, settings.authRateLimitMax), settings.authRateLimitWindowMs)

  // ---- AI connector (MCP) with its OAuth server; off unless MCP_ENABLED=true ----
  const mcp = settings.mcpEnabled ? registerOAuth(app, {
    db, settings, ownerVerifier, rateLimitAuth: authRateLimit, twoFactor,
    checkVaultPassword: (vault, password) => (vault.password_hash ? bcrypt.compare(password, vault.password_hash) : passwordVerifier.verify(password)),
  }) : null
  if (mcp) {
    const appUrl = (settings.publicAppUrl || settings.frontendOrigins.find((origin) => origin.includes('tarhely')) || settings.frontendOrigins[0] || '').replace(/\/$/, '')
    registerMcpRoutes(app, { db, storage, settings, authenticate: mcp.authenticate, internalHeaders, appUrl })
  }

  app.decorateRequest('accessSession', null)
  app.addHook('onRequest', async (request) => {
    if (isInternal(request)) {
      const row = db.prepare('SELECT * FROM access_sessions WHERE id = ?').get(String(request.headers['x-internal-session'] ?? '')) as Parameters<typeof isSessionValid>[0] | undefined
      if (!row || !isSessionValid(row, new Date().toISOString())) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required.')
      request.accessSession = { id: row.id, scope: row.scope }
      return
    }
    // A connector request counts against its own session budget, like a signed-in browser.
    if (pathOf(request) === '/mcp' && mcp) { const auth = mcp.authenticate(request); if (auth && auth.scope !== 'upload') request.accessSession = { id: auth.sessionId, scope: 'owner' }; return }
    // The desktop uploader: bearer token with the upload-only scope, never the session cookie.
    if (pathOf(request).startsWith(DESKTOP_PREFIX)) {
      if (request.method === 'OPTIONS') return
      const auth = mcp?.authenticate(request)
      if (!auth || auth.scope !== 'upload') throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required.')
      request.accessSession = { id: auth.sessionId, scope: 'owner' }
      return
    }
    if (settings.authDisabled || request.method === 'OPTIONS' || isPublic(request)) return
    const session = readSession(request)
    if (!session) throw new ApiError(401, 'UNAUTHORIZED', 'Authentication required.')
    if (Date.parse(session.lastSeenAt) < Date.now() - 60_000) touchSession(db, session.id, new Date().toISOString())
    request.accessSession = { id: session.id, scope: session.scope }
  })

  // Rate limit after the session is known: a signed-in browser gets its own, much larger budget
  // (uploads are many small requests); everyone else shares the per-IP limit.
  app.addHook('onRequest', async (request) => {
    if (request.method === 'OPTIONS') return
    const allowed = request.accessSession ? sessionRateLimit(request) : rateLimit(request)
    if (!allowed) throw new ApiError(429, 'RATE_LIMITED', 'Too many requests. Please try again shortly.')
  })

  // Every space-scoped route is authorized here, so no handler can forget it.
  app.addHook('preHandler', async (request) => {
    const params = request.params as { token?: unknown } | undefined
    if (typeof params?.token !== 'string' || !pathOf(request).startsWith('/api/v1/spaces/')) return
    const found = space(params.token)
    if (!found) throw new ApiError(404, 'SPACE_NOT_FOUND', 'This shared space does not exist.')
    const access = spaceAccess(db, settings, request.accessSession, found)
    if (access === 'hidden') throw new ApiError(404, 'SPACE_NOT_FOUND', 'This shared space does not exist.')
    if (access === 'locked' && !/\/(unlock|lock)$/.test(request.routeOptions.url ?? '')) throw new ApiError(423, 'SPACE_LOCKED', 'This folder is locked.')
  })

  app.addHook('preHandler', async (request) => {
    // Desktop requests carry a bearer token, which a browser never attaches on its own: no CSRF.
    if (settings.authDisabled || isPublic(request) || isInternal(request) || pathOf(request).startsWith(DESKTOP_PREFIX)) return
    if (!['POST', 'PUT', 'DELETE', 'PATCH'].includes(request.method)) return
    const header = request.headers['x-csrf-token']
    const cookieToken = request.cookies[CSRF_COOKIE] as string | undefined
    if (typeof header !== 'string' || header.length === 0 || header !== cookieToken) {
      throw new ApiError(403, 'CSRF_MISMATCH', 'Invalid CSRF token.')
    }
  })

  let activeUploads = 0
  const activeTempIds = new Set<string>()
  const tempCleanup = () => storage.cleanupStaleTemps(settings.tempFileMaxAgeMs, activeTempIds)
  tempCleanup()
  const cleanupInterval = setInterval(tempCleanup, settings.tempCleanupIntervalMs)
  cleanupInterval.unref()
  app.addHook('onClose', () => clearInterval(cleanupInterval))

  const sessionCleanup = () => cleanupSessions(db, new Date().toISOString())
  sessionCleanup()
  const authSessionInterval = setInterval(sessionCleanup, settings.uploadSessionCleanupIntervalMs)
  authSessionInterval.unref()
  app.addHook('onClose', () => clearInterval(authSessionInterval))

  // E-mail digest of uploads by others (Resend); off unless a key and a recipient are configured.
  const digestAppUrl = settings.publicAppUrl || settings.frontendOrigins.find((origin) => origin.includes('tarhely')) || settings.frontendOrigins[0] || ''
  const digestSend = settings.resendApiKey && settings.notifyEmailTo ? resendSender(settings.resendApiKey, settings.resendFromEmail, settings.notifyEmailTo) : null
  if (digestSend) {
    const send = digestSend
    const appUrl = digestAppUrl
    let sending = false
    const digest = async () => {
      if (sending) return
      sending = true
      try { await runDigest(db, send, { quietMs: settings.notifyQuietMs, appUrl }) } catch (error) { app.log.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'upload digest e-mail failed; will retry') } finally { sending = false }
    }
    const digestInterval = setInterval(() => { void digest() }, 60_000)
    digestInterval.unref()
    app.addHook('onClose', () => clearInterval(digestInterval))
  }

  // Relabel media stored as generic files by older versions, then requeue
  // media jobs interrupted by a previous shutdown/restart.
  reclassifyMedia(db, storage)
  for (const id of mediaProcessor.findReconcileableIds()) processingQueue.enqueue(id)

  // Content search: index files not read yet (all of them after an upgrade), then
  // new ones as they arrive. Any successful upload or change kicks the worker.
  app.decorate('textIndex', textIndex)
  textIndex.start()
  app.addHook('onClose', () => textIndex.stop())
  app.addHook('onResponse', (request, reply, done) => {
    if (request.method !== 'GET' && reply.statusCode < 300 && request.url.startsWith('/api/v1/')) textIndex.kick()
    done()
  })

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ApiError) {
      return reply.code(error.status).send({ error: { code: error.code, message: error.message } })
    }
    const statusCode = (error as { statusCode?: number }).statusCode
    const code = (error as { code?: string }).code
    if (code === 'FST_ERR_VALIDATION') {
      return reply.code(400).send({ error: { code: 'INVALID_REQUEST', message: 'The request is invalid.' } })
    }
    if (statusCode === 413) {
      return reply.code(413).send({ error: { code: 'FILE_TOO_LARGE', message: 'This file exceeds the upload limit.' } })
    }
    if (statusCode === 415 || code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply.code(415).send({ error: { code: 'INVALID_REQUEST', message: 'This content type is not supported.' } })
    }
    if (statusCode && statusCode >= 400 && statusCode < 500) {
      return reply.code(statusCode).send({ error: { code: 'INVALID_REQUEST', message: 'The request is invalid.' } })
    }
    request.log.error({ err: error, method: request.method, url: redactUrl(request.url), remoteAddress: request.ip }, 'request failed')
    return reply.code(500).send({ error: { code: 'INTERNAL_ERROR', message: 'Something went wrong.' } })
  })

  const space = (token: string) => db.prepare(`${SPACE_SELECT} WHERE public_token = ?`).get(token) as SpaceRow | undefined
  const requireSpace = (token: string) => {
    const found = space(token)
    if (!found) throw new ApiError(404, 'SPACE_NOT_FOUND', 'This shared space does not exist.')
    return found
  }

  const cookieOptions = (request: FastifyRequest) => ({
    path: '/',
    domain: cookieDomainFor(settings.sessionCookieDomain, request.host),
    httpOnly: true,
    secure: request.protocol === 'https',
    sameSite: 'lax' as const,
    maxAge: settings.sessionTtlDays * 86400,
  })

  app.post('/api/v1/auth/login', async (request, reply) => {
    if (!authRateLimit(request)) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please try again shortly.')
    const password = (request.body as { password?: unknown } | undefined)?.password
    if (typeof password !== 'string' || password.length > 1024) throw new ApiError(400, 'INVALID_REQUEST', 'A password is required.')
    const [owner, legacy] = await Promise.all([ownerVerifier.verify(password), passwordVerifier.verify(password)])
    if (!owner && !legacy) { logActivity(db, { actor: 'anonymous' }, { action: 'login_failed' }, request.ip); throw new ApiError(401, 'INVALID_PASSWORD', 'Invalid password.') }
    const scope = owner ? 'owner' : 'legacy'
    // The owner password alone opens nothing once a second factor exists: it yields a ticket.
    if (scope === 'owner' && twoFactor.required()) {
      const challenge = await twoFactor.start('login', null, { ip: request.ip, userAgent: request.headers['user-agent'] })
      return { authenticated: false, secondFactor: challenge }
    }
    return openSession(request, reply, scope)
  })

  function openSession(request: FastifyRequest, reply: FastifyReply, scope: 'owner' | 'legacy', detail?: string) {
    // Rotate: a new login always replaces any session this browser already had.
    const previous = request.cookies[settings.sessionCookieName] as string | undefined
    if (previous) revokeSession(db, hashToken(previous), new Date().toISOString())
    const token = newSessionToken()
    const now = new Date().toISOString()
    const expiresAt = new Date(Date.now() + settings.sessionTtlDays * 86400000).toISOString()
    const sessionId = createSession(db, hashToken(token), expiresAt, now, scope, { userAgent: request.headers['user-agent'], ip: request.ip })
    logActivity(db, { actor: scope === 'owner' ? 'owner' : 'member', sessionId }, { action: 'login', detail: detail ?? null }, request.ip)
    const csrf = newCsrfToken()
    reply.setCookie(settings.sessionCookieName, token, cookieOptions(request))
    reply.setCookie(CSRF_COOKIE, csrf, { ...cookieOptions(request), httpOnly: false })
    return { authenticated: true, role: roleOf(scope) }
  }

  // Second step. Each check is limited per IP on top of the per-ticket limits.
  const secondStep = (request: FastifyRequest) => {
    if (!twoFactorLimit(request)) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please try again shortly.')
    return (request.body ?? {}) as { ticket?: unknown; code?: unknown; response?: unknown }
  }
  const secondFactorFailed = (request: FastifyRequest) => logActivity(db, { actor: 'anonymous' }, { action: 'second_factor_failed' }, request.ip)
  app.post('/api/v1/auth/2fa/email/send', async (request) => {
    const body = secondStep(request)
    return twoFactor.resendEmail(body.ticket, 'login')
  })
  app.post('/api/v1/auth/2fa/email', async (request, reply) => {
    const body = secondStep(request)
    try { twoFactor.verifyEmail(body.ticket, body.code, 'login') } catch (error) { if (error instanceof ApiError && error.code === 'INVALID_CODE') secondFactorFailed(request); throw error }
    return openSession(request, reply, 'owner', '2fa:email')
  })
  app.post('/api/v1/auth/2fa/passkey/options', async (request) => {
    const body = secondStep(request)
    return twoFactor.passkeyOptions(body.ticket, 'login')
  })
  app.post('/api/v1/auth/2fa/passkey', async (request, reply) => {
    const body = secondStep(request)
    try { await twoFactor.verifyPasskey(body.ticket, body.response, 'login') } catch (error) { if (error instanceof ApiError && error.code === 'PASSKEY_FAILED') secondFactorFailed(request); throw error }
    return openSession(request, reply, 'owner', '2fa:passkey')
  })

  // ---- The owner's passkeys ----
  const securityState = () => ({ twoFactor: twoFactor.required(), email: twoFactor.emailHint(), passkeys: twoFactor.list(), rpId })
  app.get('/api/v1/passkeys', async (request, reply) => {
    ownerOnly(request)
    reply.header('Cache-Control', 'private, no-store')
    return securityState()
  })
  app.post('/api/v1/passkeys/options', async (request) => {
    ownerOnly(request)
    return twoFactor.registrationOptions(request.accessSession?.id ?? '')
  })
  app.post('/api/v1/passkeys', async (request) => {
    ownerOnly(request)
    const body = (request.body ?? {}) as { response?: unknown; name?: unknown }
    const passkey = await twoFactor.register(request.accessSession?.id ?? '', body.response, body.name)
    logActivity(db, actorOf(request), { action: 'passkey_add', target: passkey.name }, request.ip)
    return { passkey, ...securityState() }
  })
  app.patch('/api/v1/passkeys/:id', async (request) => {
    ownerOnly(request)
    twoFactor.rename((request.params as { id: string }).id, (request.body as { name?: unknown } | undefined)?.name)
    return securityState()
  })
  app.delete('/api/v1/passkeys/:id', async (request) => {
    ownerOnly(request)
    const name = twoFactor.remove((request.params as { id: string }).id)
    logActivity(db, actorOf(request), { action: 'passkey_remove', target: name }, request.ip)
    return securityState()
  })

  app.post('/api/v1/auth/logout', async (request, reply) => {
    const token = request.cookies[settings.sessionCookieName] as string | undefined
    if (token) {
      const row = findSessionByHash(db, hashToken(token))
      if (row && !row.revoked_at) logActivity(db, { actor: row.scope === 'owner' ? 'owner' : 'member', sessionId: row.id }, { action: 'logout' }, request.ip)
      revokeSession(db, hashToken(token), new Date().toISOString())
    }
    const domain = cookieDomainFor(settings.sessionCookieDomain, request.host)
    reply.clearCookie(settings.sessionCookieName, { path: '/', domain })
    reply.clearCookie(CSRF_COOKIE, { path: '/', domain })
    return { authenticated: false }
  })

  app.get('/api/v1/auth/session', async (request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    const session = readSession(request)
    return session ? { authenticated: true, role: roleOf(session.scope) } : { authenticated: false }
  })

  app.get('/api/v1/files/by-slug/:slug', async (request) => {
    const { slug } = request.params as { slug: string }
    const row = db.prepare(`${FILE_SELECT} WHERE f.slug = ? AND f.deleted_at IS NULL`).get(slug) as FileRow | undefined
    const spaceRow = row ? db.prepare(`${SPACE_SELECT} WHERE id = ?`).get(row.space_id) as SpaceRow : undefined
    const access = spaceRow ? spaceAccess(db, settings, request.accessSession, spaceRow) : 'hidden'
    if (!row || !spaceRow || access === 'hidden') throw new ApiError(404, 'FILE_NOT_FOUND', 'This file is not available.')
    if (access === 'locked') throw new ApiError(423, 'SPACE_LOCKED', 'This folder is locked.')
    return { spaceToken: spaceRow.public_token, file: fileResponse(row) }
  })

  // Spaces this session can see. The vault is listed for the owner, flagged locked until unlocked.
  app.get('/api/v1/spaces', async (request) => {
    const rows = db.prepare(`${SPACE_SELECT} ORDER BY created_at`).all() as SpaceRow[]
    return rows.flatMap((row) => {
      const access = spaceAccess(db, settings, request.accessSession, row)
      if (access === 'hidden') return []
      const legacyVault = Boolean(settings.vaultSpaceToken) && row.public_token === settings.vaultSpaceToken
      const kind = row.public_token === settings.driveSpaceToken ? 'drive' : legacyVault || row.kind === 'vault' ? 'vault' : 'space'
      // custom: an owner-created protected folder that can be renamed, re-passworded and deleted.
      return [{ token: row.public_token, name: row.name, kind, locked: access === 'locked', custom: row.kind === 'vault' && !legacyVault }]
    }).sort((a, b) => (a.kind === 'drive' ? -1 : b.kind === 'drive' ? 1 : 0))
  })

  app.post('/api/v1/spaces/:token/unlock', async (request) => {
    if (!authRateLimit(request)) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please try again shortly.')
    const found = requireSpace((request.params as { token: string }).token)
    const session = request.accessSession
    if (!session || settings.authDisabled) return { unlocked: true }
    if (spaceAccess(db, settings, session, found) === 'ok') return { unlocked: true }
    const password = (request.body as { password?: unknown } | undefined)?.password
    if (typeof password !== 'string' || password.length > 1024) throw new ApiError(401, 'INVALID_PASSWORD', 'Invalid password.')
    const valid = found.password_hash ? await bcrypt.compare(password, found.password_hash) : await passwordVerifier.verify(password)
    if (!valid) { logActivity(db, actorOf(request), { action: 'vault_unlock_failed', spaceId: found.id, target: found.name }, request.ip); throw new ApiError(401, 'INVALID_PASSWORD', 'Invalid password.') }
    unlockSpace(db, session.id, found.id)
    return { unlocked: true }
  })

  // ---- Owner-created protected folders ---------------------------------------
  const requireOwner = (request: FastifyRequest) => {
    if (settings.authDisabled) return
    if (request.accessSession?.scope !== 'owner') throw new ApiError(403, 'FORBIDDEN', 'Only the owner can manage protected folders.')
  }
  const vaultName = (value: unknown) => {
    const name = typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
    if (!name || name.length > 80) throw new ApiError(400, 'INVALID_NAME', 'The name must be 1–80 characters.')
    return name
  }
  const vaultPassword = (value: unknown) => {
    if (typeof value !== 'string' || value.length < 6 || value.length > 200) throw new ApiError(400, 'INVALID_PASSWORD_FORMAT', 'The password must be 6–200 characters.')
    return bcrypt.hashSync(value, 12)
  }
  const customVault = (token: string) => {
    const found = requireSpace(token)
    if (found.kind !== 'vault' || found.public_token === settings.vaultSpaceToken || found.public_token === settings.driveSpaceToken) throw new ApiError(403, 'FORBIDDEN', 'This folder cannot be changed here.')
    return found
  }

  app.post('/api/v1/spaces', async (request, reply) => {
    requireOwner(request)
    const body = (request.body ?? {}) as { name?: unknown; password?: unknown }
    const name = vaultName(body.name)
    const hash = vaultPassword(body.password)
    const id = randomUUID()
    const token = randomBytes(24).toString('base64url')
    const now = new Date().toISOString()
    db.prepare("INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at, kind, password_hash) VALUES (?, ?, ?, ?, ?, 'vault', ?)").run(id, token, name, now, now, hash)
    // The creator is already in: no need to type the new password again right away.
    if (request.accessSession) unlockSpace(db, request.accessSession.id, id)
    logActivity(db, actorOf(request), { action: 'vault_create', spaceId: id, target: name }, request.ip)
    return reply.code(201).send({ space: { token, name, kind: 'vault', locked: false, custom: true } })
  })

  app.patch('/api/v1/spaces/:token', async (request) => {
    requireOwner(request)
    const found = customVault((request.params as { token: string }).token)
    const body = (request.body ?? {}) as { name?: unknown; password?: unknown }
    const name = body.name === undefined ? found.name : vaultName(body.name)
    const hash = body.password === undefined ? found.password_hash : vaultPassword(body.password)
    db.prepare('UPDATE shared_spaces SET name = ?, password_hash = ?, updated_at = ? WHERE id = ?').run(name, hash, new Date().toISOString(), found.id)
    // A new password signs every other session out of this folder.
    if (body.password !== undefined) db.prepare('DELETE FROM session_unlocks WHERE space_id = ? AND session_id != ?').run(found.id, request.accessSession?.id ?? '')
    logActivity(db, actorOf(request), { action: 'vault_update', spaceId: found.id, target: name, detail: [name !== found.name ? 'rename' : null, body.password !== undefined ? 'password' : null].filter(Boolean).join(',') || null }, request.ip)
    return { space: { token: found.public_token, name, kind: 'vault', locked: false, custom: true } }
  })

  app.delete('/api/v1/spaces/:token', async (request) => {
    requireOwner(request)
    const found = customVault((request.params as { token: string }).token)
    const used = db.prepare('SELECT (SELECT COUNT(*) FROM files WHERE space_id = ?) + (SELECT COUNT(*) FROM folders WHERE space_id = ?) + (SELECT COUNT(*) FROM upload_sessions WHERE space_id = ?) AS n').get(found.id, found.id, found.id) as { n: number }
    if (used.n > 0) throw new ApiError(409, 'VAULT_NOT_EMPTY', 'Only an empty protected folder can be deleted.')
    db.prepare('DELETE FROM shared_spaces WHERE id = ?').run(found.id)
    logActivity(db, actorOf(request), { action: 'vault_delete', target: found.name }, request.ip)
    return { deleted: true }
  })

  // ---- Activity log and signed-in devices (owner) ------------------------------

  const ownerOnly = (request: FastifyRequest) => {
    if (settings.authDisabled) return
    if (request.accessSession?.scope !== 'owner') throw new ApiError(403, 'FORBIDDEN', 'Only the owner can see this.')
  }

  // Neutral paths first: ad and tracking blockers drop requests to URLs like "/activity" before they leave
  // the browser (the page then sees "no connection"). The old paths stay for clients still on them.
  const activityHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    ownerOnly(request)
    reply.header('Cache-Control', 'private, no-store')
    const query = request.query as { before?: string; limit?: string }
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 50))
    const before = Number(query.before) || Number.MAX_SAFE_INTEGER
    const rows = db.prepare(`SELECT a.id, a.at, a.started_at, a.actor, a.actor_name, a.session_id, a.space_id, a.action, a.target_name, a.detail, a.count, a.ip, s.user_agent, sp.name AS space_name, sp.kind AS space_kind, sp.public_token AS space_token
      FROM activity_log a LEFT JOIN access_sessions s ON s.id = a.session_id LEFT JOIN shared_spaces sp ON sp.id = a.space_id
      WHERE a.id < ? ORDER BY a.id DESC LIMIT ?`).all(before, limit + 1) as Array<{ id: number; at: string; started_at: string; actor: string; actor_name: string | null; session_id: string | null; space_id: string | null; action: string; target_name: string | null; detail: string | null; count: number; ip: string | null; user_agent: string | null; space_name: string | null; space_kind: string | null; space_token: string | null }>
    const page = rows.slice(0, limit)
    // A locked protected folder keeps its contents to itself, in the log too.
    const openSpaces = new Map<string, boolean>()
    const visible = (row: typeof page[number]) => {
      if (!row.space_id || ['vault_create', 'vault_update', 'vault_delete', 'vault_unlock_failed'].includes(row.action)) return true
      if (!openSpaces.has(row.space_id)) {
        const space = db.prepare(`${SPACE_SELECT} WHERE id = ?`).get(row.space_id) as SpaceRow | undefined
        openSpaces.set(row.space_id, Boolean(space) && spaceAccess(db, settings, request.accessSession, space as SpaceRow) === 'ok')
      }
      return openSpaces.get(row.space_id) as boolean
    }
    return {
      entries: page.map((row) => {
        const open = visible(row)
        return {
          id: row.id, at: row.at, startedAt: row.started_at, actor: row.actor, actorName: row.actor_name, action: row.action,
          target: open ? row.target_name : null, detail: open ? row.detail : null, count: row.count,
          space: row.space_id ? { name: row.space_name, kind: row.space_kind, token: open ? row.space_token : null, locked: !open } : null,
          device: row.user_agent ? deviceLabel(row.user_agent) : null, ip: row.ip,
          current: Boolean(row.session_id) && row.session_id === request.accessSession?.id,
        }
      }),
      nextBefore: rows.length > limit ? page[page.length - 1].id : null,
    }
  }
  for (const path of ['/api/v1/naplo', '/api/v1/activity']) app.get(path, activityHandler)

  const devicesHandler = async (request: FastifyRequest, reply: FastifyReply) => {
    ownerOnly(request)
    reply.header('Cache-Control', 'private, no-store')
    const rows = db.prepare('SELECT id, created_at, last_seen_at, scope, user_agent, ip FROM access_sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY last_seen_at DESC').all(new Date().toISOString()) as Array<{ id: string; created_at: string; last_seen_at: string; scope: string; user_agent: string | null; ip: string | null }>
    return rows.map((row) => ({ id: row.id, createdAt: row.created_at, lastSeenAt: row.last_seen_at, role: row.scope === 'owner' ? 'owner' : 'member', device: row.user_agent ? deviceLabel(row.user_agent) : null, ip: row.ip, current: row.id === request.accessSession?.id }))
  }
  for (const path of ['/api/v1/eszkozok', '/api/v1/auth/sessions']) app.get(path, devicesHandler)

  const revokeDeviceHandler = async (request: FastifyRequest) => {
    ownerOnly(request)
    const { sessionId } = request.params as { sessionId: string }
    if (sessionId === request.accessSession?.id) throw new ApiError(400, 'INVALID_REQUEST', 'Use sign out for this device.')
    const result = db.prepare('UPDATE access_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), sessionId)
    if (result.changes === 0) throw new ApiError(404, 'SESSION_NOT_FOUND', 'This session no longer exists.')
    logActivity(db, actorOf(request), { action: 'session_revoked', detail: sessionId }, request.ip)
    return { revoked: true }
  }
  for (const path of ['/api/v1/eszkozok/:sessionId', '/api/v1/auth/sessions/:sessionId']) app.delete(path, revokeDeviceHandler)

  const revokeOthersHandler = async (request: FastifyRequest) => {
    ownerOnly(request)
    const result = db.prepare('UPDATE access_sessions SET revoked_at = ? WHERE revoked_at IS NULL AND id != ?').run(new Date().toISOString(), request.accessSession?.id ?? '')
    if (result.changes > 0) logActivity(db, actorOf(request), { action: 'session_revoked', count: result.changes }, request.ip)
    return { revoked: result.changes }
  }
  for (const path of ['/api/v1/eszkozok/tobbi-kijelentkeztetese', '/api/v1/auth/sessions/revoke-others']) app.post(path, revokeOthersHandler)

  app.post('/api/v1/spaces/:token/lock', async (request) => {
    const found = requireSpace((request.params as { token: string }).token)
    if (request.accessSession?.scope === 'owner') lockSpace(db, request.accessSession.id, found.id)
    return { locked: request.accessSession?.scope === 'owner' }
  })

  const uploadCtx = {
    db, storage, settings, processingQueue, requireSpace,
    fileResponseFor: (publicId: string) => fileResponse(db.prepare(`${FILE_SELECT} WHERE f.public_id = ?`).get(publicId) as FileRow),
  }
  registerUploadSessionRoutes(app, uploadCtx)
  // The desktop uploader drops files into the drive root, marked „Új” to be sorted in the web app.
  const desktopDrive = () => {
    const drive = settings.driveSpaceToken ? space(settings.driveSpaceToken) : undefined
    if (!drive) throw new ApiError(404, 'SPACE_NOT_FOUND', 'This shared space does not exist.')
    return drive
  }
  app.get(`${DESKTOP_PREFIX}info`, async () => ({
    space: desktopDrive().name, maxUploadBytes: settings.maxUploadBytes, chunkSizeBytes: settings.uploadChunkSizeBytes,
    appUrl: (settings.publicAppUrl || settings.frontendOrigins.find((origin) => origin.includes('tarhely')) || settings.frontendOrigins[0] || '').replace(/\/$/, ''),
  }))
  registerUploadEndpoints(app, uploadCtx, DESKTOP_PREFIX.slice(0, -1), () => ({
    id: desktopDrive().id, folderInternalId: null, markNew: true,
    respond: (publicId: string) => {
      const row = db.prepare('SELECT original_name FROM files WHERE public_id = ?').get(publicId) as { original_name: string } | undefined
      return { id: publicId, name: row?.original_name ?? null }
    },
  }))
  registerDriveRoutes(app, { db, storage, settings, requireSpace, textIndex })
  registerShareRoutes(app, { ...uploadCtx, requireSpace, rateLimitAuth: authRateLimit })
  registerRequestRoutes(app, { ...uploadCtx, rateLimitAuth: authRateLimit })
  cleanupUploadSessions(uploadCtx)
  const sessionCleanupInterval = setInterval(() => cleanupUploadSessions(uploadCtx), settings.uploadSessionCleanupIntervalMs)
  sessionCleanupInterval.unref()
  app.addHook('onClose', () => clearInterval(sessionCleanupInterval))

  app.get('/api/v1/spaces/:token', async (request) => {
    const found = requireSpace((request.params as { token: string }).token)
    return { token: found.public_token, name: found.name, createdAt: found.created_at, updatedAt: found.updated_at }
  })

  // ---- Upload e-mails: is it set up, and does it arrive? (owner only) ----
  app.get('/api/v1/notifications', async (request, reply) => {
    ownerOnly(request)
    reply.header('Cache-Control', 'private, no-store')
    const last = db.prepare('SELECT MAX(notified_at) AS at FROM activity_log WHERE notified_at IS NOT NULL').get() as { at: string | null }
    const waiting = db.prepare("SELECT COALESCE(SUM(count), 0) AS count FROM activity_log WHERE notified_at IS NULL AND action = 'upload' AND actor IN ('request', 'share', 'member')").get() as { count: number }
    return {
      configured: Boolean(digestSend),
      missing: [settings.resendApiKey ? null : 'RESEND_API_KEY', settings.notifyEmailTo ? null : 'NOTIFY_EMAIL_TO'].filter(Boolean),
      recipient: settings.notifyEmailTo ? maskEmail(settings.notifyEmailTo) : null,
      lastSentAt: last.at, waitingUploads: waiting.count, quietMinutes: Math.round(settings.notifyQuietMs / 60_000),
    }
  })
  app.post('/api/v1/notifications/test', async (request) => {
    ownerOnly(request)
    if (!authRateLimit(request)) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts. Please try again shortly.')
    if (!digestSend) throw new ApiError(409, 'NOTIFY_NOT_CONFIGURED', 'E-mail notifications are not configured on the server.')
    try { await digestSend(renderTestMail(digestAppUrl), `tarhely-test-${randomUUID()}`) } catch (error) {
      app.log.warn({ reason: error instanceof Error ? error.message : 'unknown' }, 'test e-mail failed')
      throw new ApiError(502, 'NOTIFY_FAILED', 'The e-mail could not be sent. Check the Resend key and the sender address.')
    }
    return { sent: true, recipient: maskEmail(settings.notifyEmailTo) }
  })

  app.post('/api/v1/spaces/:token/files/seen', async (request) => {
    const found = requireSpace((request.params as { token: string }).token)
    const ids = (request.body as { ids?: unknown } | undefined)?.ids
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 500 || !ids.every((id) => typeof id === 'string' && id.length <= 64)) throw new ApiError(400, 'INVALID_REQUEST', 'A list of file ids is required.')
    let changed = 0
    for (const part of chunked(ids as string[], 400)) changed += db.prepare(`UPDATE files SET unseen = 0 WHERE space_id = ? AND unseen = 1 AND public_id IN (${part.map(() => '?').join(',')})`).run(found.id, ...part).changes
    return { seen: changed }
  })

  app.get('/api/v1/spaces/:token/files', async (request) => {
    const found = requireSpace((request.params as { token: string }).token)
    const rows = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.deleted_at IS NULL ORDER BY f.uploaded_at DESC`).all(found.id) as FileRow[]
    return rows.map(fileResponse)
  })

  app.get('/api/v1/spaces/:token/files/:publicFileId', async (request) => {
    const { token, publicFileId } = request.params as { token: string; publicFileId: string }
    const found = requireSpace(token)
    const row = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id = ?`).get(found.id, publicFileId) as FileRow | undefined
    if (!row) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
    return fileResponse(row)
  })

  app.get('/api/v1/spaces/:token/files/:publicFileId/content', async (request, reply) => {
    const { token, publicFileId } = request.params as { token: string; publicFileId: string }
    const found = requireSpace(token)
    const row = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id = ? AND f.deleted_at IS NULL`).get(found.id, publicFileId) as FileRow | undefined
    if (!row) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
    return sendStoredFile(request, reply, storage, row, { download: (request.query as { download?: string }).download === '1' })
  })

  app.get('/api/v1/spaces/:token/files/:publicFileId/thumbnail', async (request, reply) => {
    const { token, publicFileId } = request.params as { token: string; publicFileId: string }
    const found = requireSpace(token)
    const row = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id = ? AND f.deleted_at IS NULL`).get(found.id, publicFileId) as FileRow | undefined
    if (!row) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
    return sendThumbnail(reply, storage, row.thumbnail_storage_key)
  })

  app.get('/api/v1/spaces/:token/files/:publicFileId/preview', async (request, reply) => {
    const { token, publicFileId } = request.params as { token: string; publicFileId: string }
    const found = requireSpace(token)
    const row = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id = ? AND f.deleted_at IS NULL`).get(found.id, publicFileId) as FileRow | undefined
    if (!row) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
    return sendThumbnail(reply, storage, row.preview_storage_key)
  })

  app.post('/api/v1/spaces/:token/files', async (request, reply) => {
    const found = requireSpace((request.params as { token: string }).token)
    if (!request.isMultipart()) throw new ApiError(400, 'INVALID_REQUEST', 'Uploads must use multipart/form-data.')
    if (activeUploads >= settings.uploadConcurrency) throw new ApiError(429, 'TOO_MANY_CONCURRENT', 'Too many uploads are in progress. Please try again shortly.')

    activeUploads++
    const uploadId = randomUUID()
    activeTempIds.add(uploadId)
    let tempCreated = false
    let finalized = false

    try {
      let folderId: string | null = null
      let originalName = ''
      let receivedFile = false
      let totalBytes = 0
      const sniff: Buffer[] = []
      let sniffed = 0

      const parts = request.parts()
      for await (const part of parts) {
        if (part.type === 'field') {
          if (part.fieldname === 'folderId') {
            const value = typeof part.value === 'string' ? part.value.trim() : ''
            folderId = value || null
          }
          continue
        }

        if (receivedFile) {
          part.file.resume()
          throw new ApiError(400, 'TOO_MANY_FILES', 'Only one file may be uploaded per request.')
        }
        receivedFile = true
        originalName = (part.filename ?? '').trim()
        if (!originalName || originalName.length > MAX_FILENAME_LENGTH || originalName.includes('\u0000')) {
          part.file.resume()
          throw new ApiError(400, 'INVALID_FILENAME', 'The filename is missing or too long.')
        }

        const writeStream = storage.createTempWriteStream(uploadId)
        tempCreated = true

        const meter = new Transform({
          transform(this: Transform, chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback) {
            totalBytes += chunk.length
            if (totalBytes > settings.maxUploadBytes) {
              callback(new ApiError(413, 'FILE_TOO_LARGE', 'This file exceeds the upload limit.'))
              return
            }
            if (sniffed < SNIFF_BYTES) {
              const take = chunk.subarray(0, Math.min(SNIFF_BYTES - sniffed, chunk.length))
              sniff.push(Buffer.from(take))
              sniffed += take.length
            }
            this.push(chunk)
            callback()
          },
        })

        await pipeline(part.file, meter, writeStream)
      }

      if (!receivedFile) throw new ApiError(400, 'FILE_REQUIRED', 'No file was provided.')
      if (totalBytes === 0) throw new ApiError(400, 'FILE_EMPTY', 'Empty files cannot be uploaded.')

      const mimeType = resolveMimeType(Buffer.concat(sniff), originalName, settings.allowAnyFileType)
      if (!mimeType) throw new ApiError(400, 'INVALID_FILE_TYPE', 'This file type is not supported.')

      let folderInternalId: string | null = null
      if (folderId) {
        const folderRow = db.prepare('SELECT id FROM folders WHERE public_id = ? AND space_id = ? AND deleted_at IS NULL').get(folderId, found.id) as { id: string } | undefined
        if (!folderRow) throw new ApiError(400, 'INVALID_FOLDER', 'The target folder does not exist in this space.')
        folderInternalId = folderRow.id
      }

      const { publicId, name: storedName } = finalizeUploadedFile({
        db, storage, settings, processingQueue,
        spaceId: found.id,
        folderInternalId,
        originalName,
        mimeType,
        sizeBytes: totalBytes,
        sourcePath: storage.getTempPath(uploadId),
      })
      finalized = true
      logActivity(db, actorOf(request), { action: 'upload', spaceId: found.id, target: storedName }, request.ip)

      const row = db.prepare(`${FILE_SELECT} WHERE f.space_id = ? AND f.public_id = ?`).get(found.id, publicId) as FileRow
      return reply.code(201).send({ file: fileResponse(row) })
    } catch (error) {
      if (tempCreated && !finalized) storage.removeTemp(uploadId)
      throw error
    } finally {
      activeTempIds.delete(uploadId)
      activeUploads--
    }
  })
  return app
}

if (require.main === module) {
  const app = buildServer()
  const access = app as unknown as { processingQueue: ProcessingQueue; db: { close: () => void } }
  const shutdown = async (signal: string) => {
    app.log.info({ signal }, 'shutdown initiated')
    access.processingQueue.stop()
    const forceExit = setTimeout(() => {
      app.log.error('graceful shutdown timed out; forcing exit')
      process.exit(1)
    }, config.shutdownGracePeriodMs)
    forceExit.unref()
    try {
      await app.close()
    } catch (error) {
      app.log.error({ error }, 'error during shutdown')
    } finally {
      clearTimeout(forceExit)
      try { access.db.close() } catch { /* already closed */ }
      process.exit(0)
    }
  }
  process.on('SIGTERM', () => { void shutdown('SIGTERM') })
  process.on('SIGINT', () => { void shutdown('SIGINT') })

  void Promise.all([binaryAvailable(config.ffmpegPath), binaryAvailable(config.ffprobePath)]).then(([ffmpeg, ffprobe]) => {
    if (!ffmpeg || !ffprobe) app.log.warn('ffmpeg/ffprobe not found; video poster/metadata processing will be unavailable.')
  })

  app.listen({ port: config.port, host: '127.0.0.1' }).catch((error) => {
    app.log.error({ error }, 'failed to start')
    process.exit(1)
  })
}

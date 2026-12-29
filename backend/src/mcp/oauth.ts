import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type Database from 'better-sqlite3'
import type { config } from '../config'
import { createSession, hashToken, isSessionValid, touchSession, type SessionRow } from '../auth/sessions'
import { spaceAccess, unlockSpace } from '../auth/access'
import type { PasswordVerifier } from '../auth/password'
import { logActivity } from '../activity'
import { SPACE_SELECT, type SpaceRow } from '../files/model'
import { ApiError } from '../errors'
import type { Challenge, TwoFactor } from '../auth/two-factor'

/**
 * OAuth 2.1 authorization server for the AI connector (MCP), as the MCP authorization spec asks:
 * protected-resource and server metadata, open dynamic client registration, the authorization code
 * flow with PKCE (S256) and rotating refresh tokens. Approval needs the owner password; the owner
 * picks read-only or read-write access and which protected folders the connection may open.
 *
 * Every approved connection is an owner session (access_sessions), so it is listed among the
 * signed-in devices and revoking it there disconnects the AI.
 */

/** 'upload': the desktop uploader. It may only add files to the drive root, never read or change anything. */
export type McpScope = 'read' | 'write' | 'upload'
/** What the connection may do with the vizitor.hu blog; separate from the storage's scope. */
export type BlogScope = 'none' | 'read' | 'write'
export type McpAuth = { sessionId: string; grantId: string; scope: McpScope; blog: BlogScope; clientName: string }

type Settings = typeof config
type Client = { id: string; name: string; redirect_uris: string }

const ACCESS_TTL_S = 3600
const REFRESH_TTL_DAYS = 90
const CODE_TTL_MS = 5 * 60_000
// offline_access: ChatGPT asks for refresh tokens only when the server advertises it.
const SCOPES = ['files:read', 'files:write', 'files:upload', 'offline_access']
/** The User-Agent stored on a connection's session; deviceLabel() shows it as "<client> · MI-csatlakozó". */
export const MCP_AGENT_PREFIX = 'vizitor-mcp/1 '
/** The same for the desktop uploader: "<client> · Asztali feltöltő". */
export const DESKTOP_AGENT_PREFIX = 'vizitor-desktop/1 '
const scopeString = (scope: McpScope, blog: BlogScope) => [
  scope === 'upload' ? 'files:upload' : scope === 'read' ? 'files:read' : 'files:read files:write',
  ...(blog === 'none' ? [] : blog === 'read' ? ['blog:read'] : ['blog:read', 'blog:write']),
].join(' ')

const sha256 = (value: string) => createHash('sha256').update(value).digest()
const newToken = () => randomBytes(32).toString('base64url')
const iso = (ms: number) => new Date(ms).toISOString()

export function baseUrlOf(request: FastifyRequest, settings: Settings) {
  return settings.mcpPublicUrl || `${request.protocol}://${request.host}`
}

function validRedirect(uri: unknown): uri is string {
  if (typeof uri !== 'string' || uri.length > 500) return false
  let url: URL
  try { url = new URL(uri) } catch { return false }
  if (url.hash) return false
  if (url.protocol === 'https:') return true
  // Desktop and command-line clients (Claude Code, Gemini CLI) listen on a loopback port.
  return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
}

export type OAuthContext = {
  db: Database.Database
  settings: Settings
  ownerVerifier: PasswordVerifier
  /** The password check of a protected folder (its own, or the legacy shared one). */
  checkVaultPassword: (space: SpaceRow, password: string) => Promise<boolean>
  rateLimitAuth: (request: FastifyRequest) => boolean
  /** The owner's second sign-in step; the approval asks for it too, or it would be a way around it. */
  twoFactor?: TwoFactor
}

export function registerOAuth(app: FastifyInstance, ctx: OAuthContext) {
  const { db, settings } = ctx

  const hasBlog = Boolean(settings.blogCmsUrl && settings.blogCmsApiKey)
  const scopes = hasBlog ? [...SCOPES, 'blog:read', 'blog:write'] : SCOPES

  // Forms post as application/x-www-form-urlencoded (the approval page and the token endpoint).
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(typeof body === 'string' ? body : body.toString('utf8'))))
  })

  // ---- Discovery -------------------------------------------------------------------
  const resourceMetadata = (request: FastifyRequest) => {
    const base = baseUrlOf(request, settings)
    return { resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], scopes_supported: scopes, resource_name: 'vizitor' }
  }
  const serverMetadata = (request: FastifyRequest) => {
    const base = baseUrlOf(request, settings)
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      registration_endpoint: `${base}/oauth/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: scopes,
    }
  }
  for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) app.get(path, async (request) => resourceMetadata(request))
  for (const path of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-authorization-server/mcp', '/.well-known/openid-configuration']) app.get(path, async (request) => serverMetadata(request))

  // ---- Dynamic client registration (RFC 7591) ----------------------------------------
  app.post('/oauth/register', async (request, reply) => {
    const body = (request.body ?? {}) as { redirect_uris?: unknown; client_name?: unknown }
    const uris = body.redirect_uris
    if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(validRedirect)) {
      return reply.code(400).send({ error: 'invalid_redirect_uri', error_description: 'redirect_uris must be https (or http on localhost) URLs.' })
    }
    const name = typeof body.client_name === 'string' && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : 'MI-csatlakozó'
    const id = randomUUID()
    const now = new Date()
    // Registrations that never led to an approved connection are dropped after a day.
    db.prepare('DELETE FROM oauth_clients WHERE created_at < ? AND id NOT IN (SELECT client_id FROM oauth_grants)').run(iso(now.getTime() - 86400_000))
    db.prepare('INSERT INTO oauth_clients (id, name, redirect_uris, created_at) VALUES (?, ?, ?, ?)').run(id, name, JSON.stringify(uris), now.toISOString())
    return reply.code(201).send({
      client_id: id, client_id_issued_at: Math.floor(now.getTime() / 1000), client_name: name, redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none',
    })
  })

  // ---- Authorization (approval page) -------------------------------------------------
  type AuthParams = { client: Client; redirectUri: string; state: string | null; challenge: string; scope: McpScope; blog: BlogScope }

  /** Validate the request. Until client and redirect URI check out, errors are shown, never redirected. */
  const readParams = (raw: Record<string, unknown>): { ok: AuthParams } | { page: string } | { redirect: string } => {
    const get = (key: string) => (typeof raw[key] === 'string' ? raw[key] as string : '')
    const client = db.prepare('SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?').get(get('client_id')) as Client | undefined
    if (!client) return { page: 'Ismeretlen alkalmazás. Kezdd újra a csatlakozást az alkalmazásban.' }
    const uris = JSON.parse(client.redirect_uris) as string[]
    const redirectUri = get('redirect_uri') || (uris.length === 1 ? uris[0] : '')
    if (!uris.includes(redirectUri)) return { page: 'A visszairányítási cím nem egyezik. Kezdd újra a csatlakozást az alkalmazásban.' }
    const state = get('state') || null
    const fail = (error: string) => ({ redirect: withParams(redirectUri, { error, state, iss: null }) })
    if (get('response_type') !== 'code') return fail('unsupported_response_type')
    if (get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43}$/.test(get('code_challenge'))) return fail('invalid_request')
    const requested = get('scope').split(/\s+/)
    const scope: McpScope = requested.includes('files:upload') && !requested.includes('files:write') && !requested.includes('files:read') ? 'upload'
      : get('access') === 'read' || (get('scope') && !get('scope').includes('files:write') && get('scope').includes('files:read')) ? 'read' : 'write'
    // Only what the approval page offers first; the owner's choice there is what counts.
    const wanted = get('blog')
    const blog: BlogScope = !hasBlog || scope === 'upload' ? 'none' : wanted === 'none' || wanted === 'read' || wanted === 'write' ? wanted : scope
    return { ok: { client, redirectUri, state, challenge: get('code_challenge'), scope, blog } }
  }

  const vaultsFor = () => (db.prepare(`${SPACE_SELECT} ORDER BY created_at`).all() as SpaceRow[])
    .filter((space) => space.public_token !== settings.driveSpaceToken && (space.kind === 'vault' || space.public_token === settings.vaultSpaceToken))

  app.get('/oauth/authorize', async (request, reply) => {
    const result = readParams(request.query as Record<string, unknown>)
    if ('page' in result) return sendPage(reply, errorPage(result.page))
    if ('redirect' in result) return reply.redirect(result.redirect)
    return sendPage(reply, approvalPage(result.ok, request.query as Record<string, string>, vaultsFor(), hasBlog), result.ok.redirectUri)
  })

  app.post('/oauth/authorize', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const result = readParams(body)
    if ('page' in result) return sendPage(reply, errorPage(result.page))
    if ('redirect' in result) return reply.redirect(result.redirect)
    const params = result.ok
    const hidden = Object.fromEntries(Object.entries(body).filter(([key, value]) => typeof value === 'string' && HIDDEN_FIELDS.includes(key))) as Record<string, string>
    if (body.decision !== 'allow') return reply.redirect(withParams(params.redirectUri, { error: 'access_denied', state: params.state, iss: baseUrlOf(request, settings) }))
    const again = (message: string) => sendPage(reply.code(400), approvalPage(params, hidden, vaultsFor(), hasBlog, message), params.redirectUri)
    if (!ctx.rateLimitAuth(request)) return again('Túl sok próbálkozás. Várj egy percet, és próbáld újra.')
    const password = typeof body.password === 'string' ? body.password : ''
    if (!password || password.length > 1024 || !(await ctx.ownerVerifier.verify(password))) {
      logActivity(db, { actor: 'anonymous' }, { action: 'login_failed' }, request.ip)
      return again('Hibás tulajdonosi jelszó.')
    }
    // Protected folders the owner opened for this connection, each with its own password.
    const chosen: SpaceRow[] = []
    for (const vault of params.scope === 'upload' ? [] : vaultsFor()) {
      if (body[`vault_${vault.public_token}`] !== 'on') continue
      const vaultPassword = body[`vault_password_${vault.public_token}`]
      if (typeof vaultPassword !== 'string' || !vaultPassword || vaultPassword.length > 1024 || !(await ctx.checkVaultPassword(vault, vaultPassword))) {
        logActivity(db, { actor: 'owner' }, { action: 'vault_unlock_failed', spaceId: vault.id, target: vault.name }, request.ip)
        return again(`Hibás jelszó: ${vault.name}`)
      }
      chosen.push(vault)
    }
    // The uploader's permission is fixed by its request; the page offers no choice for it.
    const scope: McpScope = params.scope === 'upload' ? 'upload' : body.access === 'read' ? 'read' : 'write'
    const blog: BlogScope = scope !== 'upload' && hasBlog && (body.blog === 'read' || body.blog === 'write') ? body.blog : 'none'
    const approval: Approval = { clientId: params.client.id, redirectUri: params.redirectUri, state: params.state, challenge: params.challenge, scope, blog, vaultIds: chosen.map((vault) => vault.id) }
    if (ctx.twoFactor?.required()) {
      const challenge = await ctx.twoFactor.start('oauth', approval, { ip: request.ip, userAgent: request.headers['user-agent'] })
      return sendSecondStep(reply, params, challenge)
    }
    return complete(request, reply, approval)
  })

  // ---- Second step of the approval: passkey or e-mailed code ---------------------------
  type Approval = { clientId: string; redirectUri: string; state: string | null; challenge: string; scope: McpScope; blog: BlogScope; vaultIds: string[] }

  const sendSecondStep = (reply: FastifyReply, params: { client: Client; redirectUri: string }, challenge: Challenge, error?: string, status = 200) => {
    // A script (and its nonce) only when there is a passkey button to run.
    const nonce = challenge.methods.includes('passkey') ? randomBytes(16).toString('base64') : undefined
    return sendPage(reply.code(status), secondStepPage(params, challenge, nonce ?? '', error), params.redirectUri, nonce)
  }

  const complete = (request: FastifyRequest, reply: FastifyReply, approval: Approval, how?: string) => {
    const client = db.prepare('SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?').get(approval.clientId) as Client | undefined
    if (!client) return sendPage(reply, errorPage('Ismeretlen alkalmazás. Kezdd újra a csatlakozást az alkalmazásban.'))
    const now = Date.now()
    const sessionId = createSession(db, hashToken(newToken()), iso(now + REFRESH_TTL_DAYS * 86400_000), iso(now), 'owner', { userAgent: `${approval.scope === 'upload' ? DESKTOP_AGENT_PREFIX : MCP_AGENT_PREFIX}(${client.name})`, ip: request.ip })
    for (const vaultId of approval.vaultIds) unlockSpace(db, sessionId, vaultId)
    const grantId = randomUUID()
    db.prepare('INSERT INTO oauth_grants (id, client_id, session_id, scope, blog, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(grantId, client.id, sessionId, approval.scope, approval.blog, iso(now))
    const code = newToken()
    db.prepare('INSERT INTO oauth_codes (code_hash, grant_id, redirect_uri, code_challenge, expires_at) VALUES (?, ?, ?, ?, ?)').run(hashToken(code), grantId, approval.redirectUri, approval.challenge, iso(now + CODE_TTL_MS))
    logActivity(db, { actor: 'owner', sessionId }, { action: 'login', detail: `${approval.scope === 'upload' ? 'desktop' : approval.scope === 'read' ? 'mcp:read' : 'mcp:write'}${how ? ` ${how}` : ''}` }, request.ip)
    return reply.redirect(withParams(approval.redirectUri, { code, state: approval.state, iss: baseUrlOf(request, settings) }))
  }

  /** WebAuthn options for the approval page's passkey button (same origin, JSON). */
  app.post('/oauth/authorize/passkey-options', async (request) => {
    if (!ctx.twoFactor || !ctx.rateLimitAuth(request)) throw new ApiError(429, 'RATE_LIMITED', 'Too many attempts.')
    return ctx.twoFactor.passkeyOptions((request.body as { ticket?: unknown } | undefined)?.ticket, 'oauth')
  })

  app.post('/oauth/authorize/confirm', async (request, reply) => {
    const twoFactor = ctx.twoFactor
    const body = (request.body ?? {}) as Record<string, unknown>
    const ticket = typeof body.ticket === 'string' ? body.ticket : ''
    const back = (approvalOf: Approval | null, challenge: Challenge, message: string, status = 400) => {
      const client = approvalOf ? db.prepare('SELECT id, name, redirect_uris FROM oauth_clients WHERE id = ?').get(approvalOf.clientId) as Client | undefined : undefined
      if (!client || !approvalOf) return sendPage(reply.code(status), errorPage(message))
      return sendSecondStep(reply, { client, redirectUri: approvalOf.redirectUri }, challenge, message, status)
    }
    if (!twoFactor) return sendPage(reply.code(400), errorPage('Kezdd újra a csatlakozást az alkalmazásban.'))
    const hint = twoFactor.peek<Approval>(ticket, 'oauth')
    const challenge: Challenge = { ticket, methods: twoFactor.methods(), email: twoFactor.emailHint(), emailSent: false }
    if (!ctx.rateLimitAuth(request)) return back(hint, challenge, 'Túl sok próbálkozás. Várj egy percet.', 429)
    try {
      if (body.action === 'send') {
        await twoFactor.resendEmail(ticket, 'oauth')
        return back(hint, { ...challenge, emailSent: true }, '', 200)
      }
      const approval = body.action === 'passkey'
        ? await twoFactor.verifyPasskey<Approval>(ticket, safeJson(typeof body.credential === 'string' ? body.credential : ''), 'oauth')
        : twoFactor.verifyEmail<Approval>(ticket, body.code, 'oauth')
      return complete(request, reply, approval, body.action === 'passkey' ? '2fa:passkey' : '2fa:email')
    } catch (error) {
      if (!(error instanceof ApiError)) throw error
      if (error.code === 'SECOND_FACTOR_EXPIRED') return sendPage(reply.code(400), errorPage('A megerősítés lejárt. Kezdd újra a csatlakozást az alkalmazásban.'))
      if (error.code === 'INVALID_CODE' || error.code === 'PASSKEY_FAILED') logActivity(db, { actor: 'anonymous' }, { action: 'second_factor_failed' }, request.ip)
      const messages: Record<string, string> = {
        INVALID_CODE: 'Hibás kód.', CODE_EXPIRED: 'A kód lejárt. Kérj újat.', PASSKEY_FAILED: 'A passkey nem fogadható el.',
        RATE_LIMITED: 'Várj egy kicsit, mielőtt új kódot kérsz.', EMAIL_FAILED: 'A kódot nem sikerült elküldeni.',
      }
      return back(hint, challenge, messages[error.code] ?? 'Nem sikerült. Próbáld újra.')
    }
  })

  // ---- Tokens ------------------------------------------------------------------------
  const issue = ({ id: grantId, scope, blog, session_id: sessionId }: GrantRow) => {
    const now = Date.now()
    const access = newToken()
    const refresh = newToken()
    const insert = db.prepare('INSERT INTO oauth_tokens (token_hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)')
    insert.run(hashToken(access), grantId, 'access', iso(now + ACCESS_TTL_S * 1000))
    insert.run(hashToken(refresh), grantId, 'refresh', iso(now + REFRESH_TTL_DAYS * 86400_000))
    // An active connection stays signed in as long as it keeps refreshing.
    db.prepare('UPDATE access_sessions SET expires_at = ? WHERE id = ?').run(iso(now + REFRESH_TTL_DAYS * 86400_000), sessionId)
    db.prepare("DELETE FROM oauth_tokens WHERE grant_id = ? AND expires_at < ?").run(grantId, iso(now))
    return { access_token: access, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopeString(scope, blog) }
  }
  const revokeGrant = (grantId: string) => {
    const grant = db.prepare('SELECT session_id FROM oauth_grants WHERE id = ?').get(grantId) as { session_id: string } | undefined
    if (grant) db.prepare('UPDATE access_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(new Date().toISOString(), grant.session_id)
  }
  type GrantRow = { id: string; client_id: string; session_id: string; scope: McpScope; blog: BlogScope }
  const liveGrant = (grantId: string) => {
    const grant = db.prepare('SELECT id, client_id, session_id, scope, blog FROM oauth_grants WHERE id = ?').get(grantId) as GrantRow | undefined
    if (!grant) return null
    const session = db.prepare('SELECT * FROM access_sessions WHERE id = ?').get(grant.session_id) as SessionRow | undefined
    return session && isSessionValid(session, new Date().toISOString()) ? grant : null
  }

  app.post('/oauth/token', async (request, reply) => {
    const body = (request.body ?? {}) as Record<string, unknown>
    const get = (key: string) => (typeof body[key] === 'string' ? body[key] as string : '')
    const deny = (error: string, description: string) => reply.code(400).send({ error, error_description: description })
    if (get('grant_type') === 'authorization_code') {
      const row = db.prepare('SELECT code_hash, grant_id, redirect_uri, code_challenge, expires_at, used_at FROM oauth_codes WHERE code_hash = ?').get(hashToken(get('code'))) as
        { code_hash: string; grant_id: string; redirect_uri: string; code_challenge: string; expires_at: string; used_at: string | null } | undefined
      if (!row) return deny('invalid_grant', 'Unknown authorization code.')
      // A code used twice may have been stolen: end the connection it started.
      if (row.used_at) { revokeGrant(row.grant_id); return deny('invalid_grant', 'Authorization code already used.') }
      db.prepare('UPDATE oauth_codes SET used_at = ? WHERE code_hash = ?').run(new Date().toISOString(), row.code_hash)
      const grant = liveGrant(row.grant_id)
      if (!grant || row.expires_at < new Date().toISOString()) return deny('invalid_grant', 'Authorization code expired.')
      if (get('client_id') && get('client_id') !== grant.client_id) return deny('invalid_grant', 'Client mismatch.')
      if (get('redirect_uri') && get('redirect_uri') !== row.redirect_uri) return deny('invalid_grant', 'redirect_uri mismatch.')
      const verifier = get('code_verifier')
      const expected = Buffer.from(row.code_challenge)
      const actual = Buffer.from(sha256(verifier).toString('base64url'))
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || actual.length !== expected.length || !timingSafeEqual(actual, expected)) return deny('invalid_grant', 'PKCE verification failed.')
      return issue(grant)
    }
    if (get('grant_type') === 'refresh_token') {
      const row = db.prepare("SELECT token_hash, grant_id, expires_at, used_at FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(hashToken(get('refresh_token'))) as
        { token_hash: string; grant_id: string; expires_at: string; used_at: string | null } | undefined
      if (!row) return deny('invalid_grant', 'Unknown refresh token.')
      // Refresh tokens rotate; a reused one means a copy is out there, so the connection ends.
      if (row.used_at) { revokeGrant(row.grant_id); return deny('invalid_grant', 'Refresh token already used.') }
      db.prepare('UPDATE oauth_tokens SET used_at = ? WHERE token_hash = ?').run(new Date().toISOString(), row.token_hash)
      const grant = liveGrant(row.grant_id)
      if (!grant || row.expires_at < new Date().toISOString()) return deny('invalid_grant', 'Refresh token expired or revoked.')
      if (get('client_id') && get('client_id') !== grant.client_id) return deny('invalid_grant', 'Client mismatch.')
      return issue(grant)
    }
    return deny('unsupported_grant_type', 'Only authorization_code and refresh_token are supported.')
  })

  // ---- Bearer authentication for /mcp --------------------------------------------------
  const authenticate = (request: FastifyRequest): McpAuth | null => {
    const header = request.headers.authorization
    if (typeof header !== 'string' || !/^Bearer /i.test(header)) return null
    const row = db.prepare("SELECT t.grant_id, t.expires_at, g.session_id, g.scope, g.blog, c.name FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id JOIN oauth_clients c ON c.id = g.client_id WHERE t.token_hash = ? AND t.kind = 'access'")
      .get(hashToken(header.slice(7).trim())) as { grant_id: string; expires_at: string; session_id: string; scope: McpScope; blog: BlogScope; name: string } | undefined
    const now = new Date().toISOString()
    if (!row || row.expires_at < now) return null
    const session = db.prepare('SELECT * FROM access_sessions WHERE id = ?').get(row.session_id) as SessionRow | undefined
    if (!session || !isSessionValid(session, now)) return null
    if (Date.parse(session.last_seen_at) < Date.now() - 60_000) touchSession(db, session.id, now)
    return { sessionId: row.session_id, grantId: row.grant_id, scope: row.scope, blog: row.blog, clientName: row.name }
  }

  /** Whether a protected folder is open for this connection (the approval page unlocked it). */
  const canUse = (auth: McpAuth, space: SpaceRow) => spaceAccess(db, settings, { id: auth.sessionId, scope: 'owner' }, space) === 'ok'

  return { authenticate, canUse }
}

// ---- Pages ------------------------------------------------------------------------------

const HIDDEN_FIELDS = ['response_type', 'client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource']

function withParams(uri: string, params: Record<string, string | null>) {
  const url = new URL(uri)
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value)
  return url.toString()
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string)

function sendPage(reply: FastifyReply, html: string, redirectUri?: string, nonce?: string) {
  // After approval the browser is redirected to the AI app: form-action must allow that origin.
  const target = redirectUri ? ` ${new URL(redirectUri).origin}` : ''
  // The second-step page runs one inline script (the passkey button), allowed by its nonce.
  const script = nonce ? `; script-src 'nonce-${nonce}'; connect-src 'self'` : ''
  return reply
    .header('Content-Security-Policy', `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'${target}; frame-ancestors 'none'; base-uri 'none'${script}`)
    .header('Cache-Control', 'no-store')
    .type('text/html; charset=utf-8')
    .send(html)
}

const STYLE = `
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0c0e11;color:#f1f1ec;font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;padding:24px}
main{width:100%;max-width:440px;background:#111419;border:1px solid #ffffff14;border-radius:14px;padding:28px}
h1{font-size:1.5rem;margin:0 0 4px;font-weight:600}.muted{color:#9aa4aa;font-size:.875rem;margin:0}.brand{color:#ff5c35;font-size:.75rem;letter-spacing:.12em;text-transform:uppercase;margin:0 0 18px}
fieldset{border:1px solid #ffffff14;border-radius:10px;margin:18px 0 0;padding:12px 14px}legend{padding:0 6px;color:#9aa4aa;font-size:.8125rem}
label.opt{display:flex;gap:10px;align-items:flex-start;padding:6px 0;cursor:pointer}label.opt span small{display:block;color:#7d878e;font-size:.8125rem}
input[type=password]{width:100%;margin-top:6px;padding:10px 12px;border-radius:8px;border:1px solid #ffffff1f;background:#0c0e11;color:#f1f1ec;font:inherit}
input[type=password]:focus{outline:none;border-color:#ff5c35}.vault input[type=password]{display:none}.vault input[type=checkbox]:checked~input[type=password]{display:block}
.vault{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 0}.vault>label{flex:1;cursor:pointer}
.error{background:#ff5c351a;border:1px solid #ff5c3566;color:#ffb39e;border-radius:8px;padding:10px 12px;margin-top:16px;font-size:.875rem}
.actions{display:flex;flex-direction:row-reverse;gap:10px;margin-top:22px}button{flex:1;padding:11px 14px;border-radius:999px;border:1px solid #ffffff26;background:transparent;color:#f1f1ec;font:inherit;cursor:pointer}
button.primary{background:#ff5c35;border-color:#ff5c35;color:#1c1612;font-weight:600}.who{margin-top:16px;padding:12px 14px;background:#0c0e11;border-radius:10px;font-size:.875rem}
.who b{color:#f1f1ec}.who span{color:#9aa4aa}`

function errorPage(message: string) {
  return `<!doctype html><html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>vizitor tárhely</title><style>${STYLE}</style></head>
<body><main><p class="brand">vizitor tárhely</p><h1>Nem sikerült csatlakozni</h1><p class="muted">${escapeHtml(message)}</p></main></body></html>`
}

const BLOG_CHOICES: Array<[BlogScope, string, string]> = [
  ['write', 'Szerkesztés és közzététel', 'Cikkek, képek, kategóriák és szerzők kezelése, közzététel és törlés. A törölt cikk visszaállítható.'],
  ['read', 'Csak olvasás', 'Cikkek és piszkozatok elolvasása.'],
  ['none', 'Nincs hozzáférés', 'A blogot nem látja.'],
]

function approvalPage(params: { client: Client; redirectUri: string; scope: McpScope; blog: BlogScope }, hidden: Record<string, string>, vaults: SpaceRow[], hasBlog: boolean, error?: string) {
  const fields = HIDDEN_FIELDS.filter((key) => typeof hidden[key] === 'string').map((key) => `<input type="hidden" name="${key}" value="${escapeHtml(hidden[key])}">`).join('')
  const vaultRows = vaults.map((vault) => {
    const id = escapeHtml(vault.public_token)
    return `<div class="vault"><input type="checkbox" id="v_${id}" name="vault_${id}"><label for="v_${id}">${escapeHtml(vault.name)}</label>`
      + `<input type="password" name="vault_password_${id}" placeholder="A(z) ${escapeHtml(vault.name)} jelszava" autocomplete="off"></div>`
  }).join('')
  const host = new URL(params.redirectUri).host
  const upload = params.scope === 'upload'
  return `<!doctype html><html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Csatlakozás – vizitor</title><style>${STYLE}</style></head>
<body><main><p class="brand">vizitor${upload || !hasBlog ? ' tárhely' : ''}</p><h1>${upload ? 'Asztali feltöltő engedélyezése' : 'MI-csatlakozás engedélyezése'}</h1>
<div class="who"><b>${escapeHtml(params.client.name)}</b> ${upload ? 'fájlokat szeretne feltölteni a Saját meghajtóra.' : `hozzáférést kér a tárhelyedhez${hasBlog ? ' és a bloghoz' : ''}.`}<br><span>Engedélyezés után ide tér vissza: ${escapeHtml(host)}</span></div>
${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ''}
<form method="post" action="/oauth/authorize">${fields}
${upload ? `<fieldset><legend>Jogosultság</legend><p class="muted" style="margin:0">Csak feltöltés. A meglévő fájlokat nem látja, nem módosíthatja.</p></fieldset>` : `<fieldset><legend>${hasBlog ? 'Tárhely' : 'Jogosultság'}</legend>
<label class="opt"><input type="radio" name="access" value="write"${params.scope === 'write' ? ' checked' : ''}><span>Olvasás és módosítás<small>Mappák, áthelyezés, átnevezés, kukába helyezés, feltöltés, linkek. Végleges törlésre soha nem képes.</small></span></label>
<label class="opt"><input type="radio" name="access" value="read"${params.scope === 'read' ? ' checked' : ''}><span>Csak olvasás<small>Böngészés, keresés, fájlok elolvasása.</small></span></label>
</fieldset>
${vaults.length ? `<fieldset><legend>Védett mappák (alapból nem látja őket)</legend>${vaultRows}</fieldset>` : ''}
${hasBlog ? `<fieldset><legend>Blog (vizitor.hu)</legend>${BLOG_CHOICES.map(([value, label, note]) => `<label class="opt"><input type="radio" name="blog" value="${value}"${params.blog === value ? ' checked' : ''}><span>${label}<small>${note}</small></span></label>`).join('')}</fieldset>` : ''}`}
<fieldset><legend>Tulajdonosi jelszó</legend><input type="password" name="password" autocomplete="current-password" required autofocus></fieldset>
<div class="actions"><button type="submit" name="decision" value="allow" class="primary">Engedélyezés</button><button type="submit" name="decision" value="deny" formnovalidate>Mégse</button></div>
<p class="muted" style="margin-top:16px">A kapcsolat a Napló oldalon, a bejelentkezett eszközök között látszik, és ott bármikor megszüntethető.</p>
</form></main></body></html>`
}

function safeJson(value: string): never | null {
  try { return JSON.parse(value) as never } catch { return null }
}

/** Runs the WebAuthn ceremony with the options from /oauth/authorize/passkey-options, then posts the result. */
const PASSKEY_SCRIPT = `
const b64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const u64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
const button = document.getElementById('passkey'); const form = document.getElementById('passkey-form'); const status = document.getElementById('passkey-status');
async function run() {
  if (!window.PublicKeyCredential) { status.textContent = 'Ez a böngésző nem támogatja a passkeyt. Használd az e-mailes kódot.'; return; }
  button.disabled = true; status.textContent = '';
  try {
    const res = await fetch('/oauth/authorize/passkey-options', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ticket: form.ticket.value }) });
    if (!res.ok) throw new Error('options');
    const o = await res.json();
    const cred = await navigator.credentials.get({ publicKey: { ...o, challenge: b64(o.challenge), allowCredentials: (o.allowCredentials || []).map((c) => ({ ...c, id: b64(c.id) })) } });
    const r = cred.response;
    form.credential.value = JSON.stringify({ id: cred.id, rawId: u64(cred.rawId), type: cred.type, clientExtensionResults: cred.getClientExtensionResults(), authenticatorAttachment: cred.authenticatorAttachment,
      response: { clientDataJSON: u64(r.clientDataJSON), authenticatorData: u64(r.authenticatorData), signature: u64(r.signature), userHandle: r.userHandle ? u64(r.userHandle) : undefined } });
    form.submit();
  } catch (e) { button.disabled = false; status.textContent = 'A passkey-es megerősítés megszakadt. Próbáld újra, vagy használd az e-mailes kódot.'; }
}
button.addEventListener('click', run);`

function secondStepPage(params: { client: Client; redirectUri: string }, challenge: Challenge, nonce: string, error?: string) {
  const ticket = escapeHtml(challenge.ticket)
  const hasPasskey = challenge.methods.includes('passkey')
  const hasEmail = challenge.methods.includes('email')
  const passkey = hasPasskey ? `<form id="passkey-form" method="post" action="/oauth/authorize/confirm"><input type="hidden" name="ticket" value="${ticket}"><input type="hidden" name="action" value="passkey"><input type="hidden" name="credential" value="">
<div class="actions"><button type="button" id="passkey" class="primary">Megerősítés passkey-jel</button></div><p class="muted" id="passkey-status" role="status" style="margin-top:10px">Ujjlenyomat, arcfelismerés vagy a gép jelszava.</p></form>` : ''
  const email = hasEmail ? `<form method="post" action="/oauth/authorize/confirm"><input type="hidden" name="ticket" value="${ticket}">
<fieldset><legend>Kód e-mailben${challenge.email ? ` (${escapeHtml(challenge.email)})` : ''}</legend>
${challenge.emailSent ? '<p class="muted">Elküldtük a 6 számjegyes kódot. 10 percig érvényes.</p>' : ''}
<input class="code" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9 ]{6,7}" maxlength="7" placeholder="123456"${hasPasskey ? '' : ' autofocus'}>
<div class="actions"><button type="submit" name="action" value="send" formnovalidate>${challenge.emailSent ? 'Új kód' : 'Kód küldése'}</button><button type="submit" name="action" value="code" class="primary">Megerősítés</button></div>
</fieldset></form>` : ''
  return `<!doctype html><html lang="hu"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Megerősítés – vizitor tárhely</title><style>${STYLE}
input.code{width:100%;margin-top:6px;padding:10px 12px;border-radius:8px;border:1px solid #ffffff1f;background:#0c0e11;color:#f1f1ec;font:600 1.5rem/1.2 ui-monospace,Menlo,Consolas,monospace;letter-spacing:.4em;text-align:center}input.code:focus{outline:none;border-color:#ff5c35}
.or{display:flex;align-items:center;gap:10px;color:#7d878e;font-size:.8125rem;margin:18px 0 0}.or:before,.or:after{content:'';flex:1;height:1px;background:#ffffff14}</style></head>
<body><main><p class="brand">vizitor tárhely</p><h1>Második lépés</h1>
<div class="who"><b>${escapeHtml(params.client.name)}</b> csatlakozását erősítsd meg.<br><span>A jelszó stimmelt; most igazold, hogy te vagy az.</span></div>
${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ''}
${passkey}${passkey && email ? '<p class="or">vagy</p>' : ''}${email}
</main>${hasPasskey ? `<script nonce="${nonce}">${PASSKEY_SCRIPT}</script>` : ''}</body></html>`
}

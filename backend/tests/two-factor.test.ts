import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isoCBOR } from '@simplewebauthn/server/helpers'
import { buildServer } from '../src/server'
import { maskEmail, renderCodeMail } from '../src/auth/two-factor'

const ORIGIN = 'https://tarhely.example'
const API = 'https://api.tarhely.example'
const RP_ID = 'tarhely.example'
const DRIVE = 'drive-token-0123456789'
const REDIRECT = 'https://chat.example/oauth/callback'

type App = ReturnType<typeof buildServer>
type Sent = { to: string[]; subject: string; text: string }

/** Resend stand-in: records the mails instead of sending them. */
function mailbox() {
  const sent: Sent[] = []
  const original = globalThis.fetch
  globalThis.fetch = (async (_url: unknown, init?: { body?: string }) => {
    sent.push(JSON.parse(String(init?.body)) as Sent)
    return new Response(JSON.stringify({ id: `mail-${sent.length}` }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
  return { sent, lastCode: () => /(\d{6})/.exec(sent[sent.length - 1]?.subject ?? '')?.[1] ?? '', restore: () => { globalThis.fetch = original } }
}

function setup(overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'twofa-'))
  return buildServer({
    databasePath: join(root, 'test.db'), storageRoot: root, frontendOrigins: [ORIGIN], logLevel: 'silent',
    ownerPassword: 'owner-pass', accessPassword: 'member-pass', driveSpaceToken: DRIVE, authRateLimitMax: 100,
    resendApiKey: 're_test', ownerEmail: 'owner@example.com', mcpEnabled: true, mcpPublicUrl: API,
    ...overrides,
  })
}

const cookiesOf = (response: { headers: Record<string, unknown> }) => ([] as string[]).concat((response.headers['set-cookie'] as string | string[] | undefined) ?? []).map((cookie) => cookie.split(';')[0])
const login = (app: App, password = 'owner-pass') => app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password }, headers: { origin: ORIGIN } })
const post = (app: App, url: string, payload: Record<string, unknown>) => app.inject({ method: 'POST', url, payload, headers: { origin: ORIGIN } })

function ownerHeaders(response: { headers: Record<string, unknown> }) {
  const cookies = cookiesOf(response)
  const csrf = cookies.find((cookie) => cookie.startsWith('barnus_csrf='))?.slice('barnus_csrf='.length) ?? ''
  return { cookie: cookies.join('; '), 'x-csrf-token': csrf, origin: ORIGIN }
}

// ---- A software authenticator (ES256), like Touch ID or Face ID would answer ----------------
const b64u = (bytes: Uint8Array | Buffer) => Buffer.from(bytes).toString('base64url')
const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest()

class SoftAuthenticator {
  private readonly key: KeyObject
  private readonly publicJwk: { x: string; y: string }
  readonly credentialId = randomBytes(32)
  private counter = 0
  constructor(private readonly rpId: string) {
    const pair = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    this.key = pair.privateKey
    this.publicJwk = pair.publicKey.export({ format: 'jwk' }) as { x: string; y: string }
  }
  private authData(flags: number, attested?: Uint8Array) {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(this.counter)
    return Buffer.concat([sha256(this.rpId), Buffer.from([flags]), count, ...(attested ? [Buffer.from(attested)] : [])])
  }
  register(options: { challenge: string }, origin: string) {
    const cose = new Map<number, number | Uint8Array>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(this.publicJwk.x, 'base64url')], [-3, Buffer.from(this.publicJwk.y, 'base64url')]])
    const idLength = Buffer.alloc(2)
    idLength.writeUInt16BE(this.credentialId.length)
    const attested = Buffer.concat([Buffer.alloc(16), idLength, this.credentialId, Buffer.from(isoCBOR.encode(cose))])
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: options.challenge, origin, crossOrigin: false }))
    const attestation = isoCBOR.encode(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData(0x45, attested)]]) as never)
    return { id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64u(clientData), attestationObject: b64u(attestation), transports: ['internal'] } }
  }
  assert(options: { challenge: string }, origin: string, overrides: { rpId?: string } = {}) {
    this.counter += 1
    const data = overrides.rpId ? Buffer.concat([sha256(overrides.rpId), this.authData(0x05).subarray(32)]) : this.authData(0x05)
    const clientData = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: options.challenge, origin, crossOrigin: false }))
    const signature = sign('sha256', Buffer.concat([data, sha256(clientData)]), this.key)
    return { id: b64u(this.credentialId), rawId: b64u(this.credentialId), type: 'public-key', clientExtensionResults: {}, response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(data), signature: b64u(signature) } }
  }
}

/** Password + e-mailed code → signed-in owner headers. */
async function ownerSignIn(app: App, mail: ReturnType<typeof mailbox>) {
  const first = await login(app)
  const { ticket, methods } = first.json().secondFactor as { ticket: string; methods: string[] }
  if (!methods.includes('email')) throw new Error('no e-mail method')
  if (methods.includes('passkey')) assert.equal((await post(app, '/api/v1/auth/2fa/email/send', { ticket })).statusCode, 200)
  const done = await post(app, '/api/v1/auth/2fa/email', { ticket, code: mail.lastCode() })
  assert.equal(done.statusCode, 200, done.body)
  return ownerHeaders(done)
}

test('email code: the password alone opens no session; the e-mailed code does, once', async () => {
  const mail = mailbox()
  const app = setup()
  try {
    const first = await login(app)
    assert.equal(first.statusCode, 200)
    const body = first.json() as { authenticated: boolean; secondFactor: { ticket: string; methods: string[]; email: string; emailSent: boolean } }
    assert.equal(body.authenticated, false)
    assert.deepEqual(body.secondFactor.methods, ['email'])
    assert.equal(body.secondFactor.email, 'o•••@example.com')
    assert.equal(body.secondFactor.emailSent, true, 'no passkey yet: the code goes out at once')
    assert.equal(cookiesOf(first).length, 0, 'no session cookie before the second step')
    assert.equal(mail.sent.length, 1)
    assert.deepEqual(mail.sent[0].to, ['owner@example.com'])
    assert.match(mail.sent[0].subject, /^\d{6} – vizitor tárhely ellenőrző kód$/)
    const code = mail.lastCode()

    const wrong = await post(app, '/api/v1/auth/2fa/email', { ticket: body.secondFactor.ticket, code: code === '000000' ? '111111' : '000000' })
    assert.equal(wrong.statusCode, 401)
    assert.equal(wrong.json().error.code, 'INVALID_CODE')

    const ok = await post(app, '/api/v1/auth/2fa/email', { ticket: body.secondFactor.ticket, code: `${code.slice(0, 3)} ${code.slice(3)}` })
    assert.equal(ok.statusCode, 200, ok.body)
    assert.deepEqual(ok.json(), { authenticated: true, role: 'owner' })
    const headers = ownerHeaders(ok)
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/auth/session', headers })).json().authenticated, true)

    const again = await post(app, '/api/v1/auth/2fa/email', { ticket: body.secondFactor.ticket, code })
    assert.equal(again.statusCode, 401)
    assert.equal(again.json().error.code, 'SECOND_FACTOR_EXPIRED', 'a ticket opens one session only')

    const log = (await app.inject({ method: 'GET', url: '/api/v1/naplo', headers })).json() as { entries: Array<{ action: string; detail: string | null }> }
    assert.ok(log.entries.some((entry) => entry.action === 'login' && entry.detail === '2fa:email'))
    assert.ok(log.entries.some((entry) => entry.action === 'second_factor_failed'))
  } finally { mail.restore(); await app.close() }
})

test('email code: five wrong guesses end the sign-in; resend is throttled; the shared password is unaffected', async () => {
  const mail = mailbox()
  const app = setup()
  try {
    const { ticket } = (await login(app)).json().secondFactor as { ticket: string }
    const tooSoon = await post(app, '/api/v1/auth/2fa/email/send', { ticket })
    assert.equal(tooSoon.statusCode, 429)
    const code = mail.lastCode()
    const guess = code === '123456' ? '654321' : '123456'
    for (let i = 0; i < 4; i++) assert.equal((await post(app, '/api/v1/auth/2fa/email', { ticket, code: guess })).json().error.code, 'INVALID_CODE')
    assert.equal((await post(app, '/api/v1/auth/2fa/email', { ticket, code: guess })).json().error.code, 'INVALID_CODE')
    const late = await post(app, '/api/v1/auth/2fa/email', { ticket, code })
    assert.equal(late.json().error.code, 'SECOND_FACTOR_EXPIRED', 'even the right code is refused after five misses')

    const member = await login(app, 'member-pass')
    assert.equal(member.json().authenticated, true, 'the shared (Barnus) password has no second step')
    assert.equal(member.json().role, 'member')
    const bad = await login(app, 'nope')
    assert.equal(bad.statusCode, 401)
  } finally { mail.restore(); await app.close() }
})

test('no second factor configured: the password signs in directly; TWO_FACTOR=off is the emergency switch', async () => {
  const plain = setup({ resendApiKey: '', ownerEmail: '' })
  try {
    const response = await login(plain)
    assert.equal(response.json().authenticated, true)
  } finally { await plain.close() }
  const mail = mailbox()
  const off = setup({ twoFactorEnabled: false })
  try {
    assert.equal((await login(off)).json().authenticated, true)
    assert.equal(mail.sent.length, 0)
  } finally { mail.restore(); await off.close() }
})

test('passkey: add one while signed in, then sign in with it; wrong domain, replay and removal are handled', async () => {
  const mail = mailbox()
  const app = setup()
  try {
    const headers = await ownerSignIn(app, mail)
    const state = await app.inject({ method: 'GET', url: '/api/v1/passkeys', headers })
    assert.deepEqual(state.json(), { twoFactor: true, email: 'o•••@example.com', passkeys: [], rpId: RP_ID })

    const device = new SoftAuthenticator(RP_ID)
    const options = (await app.inject({ method: 'POST', url: '/api/v1/passkeys/options', headers })).json() as { challenge: string; rp: { id: string }; authenticatorSelection: { userVerification: string } }
    assert.equal(options.rp.id, RP_ID)
    assert.equal(options.authenticatorSelection.userVerification, 'required')
    const added = await app.inject({ method: 'POST', url: '/api/v1/passkeys', headers, payload: { response: device.register(options, ORIGIN), name: 'MacBook – Touch ID' } })
    assert.equal(added.statusCode, 200, added.body)
    assert.equal(added.json().passkeys.length, 1)
    assert.equal(added.json().passkeys[0].name, 'MacBook – Touch ID')
    const replayRegistration = await app.inject({ method: 'POST', url: '/api/v1/passkeys', headers, payload: { response: device.register(options, ORIGIN) } })
    assert.equal(replayRegistration.statusCode, 400, 'a registration challenge is single-use')

    // Sign in: now the passkey is offered first and no code is mailed by itself.
    const before = mail.sent.length
    const first = (await login(app)).json().secondFactor as { ticket: string; methods: string[]; emailSent: boolean }
    assert.deepEqual(first.methods, ['passkey', 'email'])
    assert.equal(first.emailSent, false)
    assert.equal(mail.sent.length, before)

    const authOptions = (await post(app, '/api/v1/auth/2fa/passkey/options', { ticket: first.ticket })).json() as { challenge: string; allowCredentials: Array<{ id: string }>; userVerification: string }
    assert.equal(authOptions.allowCredentials[0].id, b64u(device.credentialId))
    assert.equal(authOptions.userVerification, 'required')
    const phishing = await post(app, '/api/v1/auth/2fa/passkey', { ticket: first.ticket, response: device.assert(authOptions, 'https://tarhely-login.example') })
    assert.equal(phishing.statusCode, 401, 'an assertion made for another site is refused')
    // The failed attempt used the challenge up: fetch a new one.
    const fresh = (await post(app, '/api/v1/auth/2fa/passkey/options', { ticket: first.ticket })).json() as { challenge: string }
    const signedIn = await post(app, '/api/v1/auth/2fa/passkey', { ticket: first.ticket, response: device.assert(fresh, ORIGIN) })
    assert.equal(signedIn.statusCode, 200, signedIn.body)
    assert.equal(signedIn.json().authenticated, true)
    const replay = await post(app, '/api/v1/auth/2fa/passkey', { ticket: first.ticket, response: device.assert(fresh, ORIGIN) })
    assert.equal(replay.statusCode, 401)

    const listed = (await app.inject({ method: 'GET', url: '/api/v1/passkeys', headers })).json() as { passkeys: Array<{ id: string; lastUsedAt: string | null }> }
    assert.ok(listed.passkeys[0].lastUsedAt)
    const renamed = await app.inject({ method: 'PATCH', url: `/api/v1/passkeys/${listed.passkeys[0].id}`, headers, payload: { name: 'iPhone – Face ID' } })
    assert.equal(renamed.json().passkeys[0].name, 'iPhone – Face ID')

    const member = ownerHeaders(await login(app, 'member-pass'))
    assert.equal((await app.inject({ method: 'GET', url: '/api/v1/passkeys', headers: member })).statusCode, 403)

    const removed = await app.inject({ method: 'DELETE', url: `/api/v1/passkeys/${listed.passkeys[0].id}`, headers })
    assert.equal(removed.statusCode, 200)
    assert.equal(removed.json().passkeys.length, 0)
    assert.deepEqual((await login(app)).json().secondFactor.methods, ['email'])
  } finally { mail.restore(); await app.close() }
})

test('passkey only (no e-mail): the last passkey cannot be removed, so the second step cannot be switched off', async () => {
  const mail = mailbox()
  const app = setup({ resendApiKey: '', ownerEmail: '' })
  try {
    const signedIn = await login(app)
    assert.equal(signedIn.json().authenticated, true, 'nothing to ask yet')
    const headers = ownerHeaders(signedIn)
    const device = new SoftAuthenticator(RP_ID)
    const options = (await app.inject({ method: 'POST', url: '/api/v1/passkeys/options', headers })).json() as { challenge: string }
    const added = await app.inject({ method: 'POST', url: '/api/v1/passkeys', headers, payload: { response: device.register(options, ORIGIN) } })
    assert.equal(added.json().twoFactor, true, 'the first passkey turns the second step on')
    assert.deepEqual((await login(app)).json().secondFactor.methods, ['passkey'])
    const last = await app.inject({ method: 'DELETE', url: `/api/v1/passkeys/${added.json().passkey.id}`, headers })
    assert.equal(last.statusCode, 409)
    assert.equal(last.json().error.code, 'LAST_FACTOR')
  } finally { mail.restore(); await app.close() }
})

test('AI connector approval asks for the second step too', async () => {
  const mail = mailbox()
  const app = setup()
  try {
    const form = (fields: Record<string, string>) => ({ payload: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
    const clientId = (await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: [REDIRECT] } })).json().client_id as string
    const verifier = randomBytes(32).toString('base64url')
    const params = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256', state: 's1' }
    const step = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form({ ...params, decision: 'allow', access: 'read', password: 'owner-pass' }) })
    assert.equal(step.statusCode, 200, 'the password leads to the second step, not to the AI app')
    assert.match(step.body, /Második lépés/)
    assert.match(step.body, /o•••@example\.com/)
    assert.doesNotMatch(String(step.headers['content-security-policy']), /script-src/, 'no passkey yet: no script on the page')
    const ticket = /name="ticket" value="([^"]+)"/.exec(step.body)?.[1] ?? ''
    const wrong = await app.inject({ method: 'POST', url: '/oauth/authorize/confirm', ...form({ ticket, action: 'code', code: mail.lastCode() === '000000' ? '111111' : '000000' }) })
    assert.equal(wrong.statusCode, 400)
    assert.match(wrong.body, /Hibás kód/)
    const done = await app.inject({ method: 'POST', url: '/oauth/authorize/confirm', ...form({ ticket, action: 'code', code: mail.lastCode() }) })
    assert.equal(done.statusCode, 302, done.body)
    const location = new URL(String(done.headers.location))
    assert.equal(location.searchParams.get('state'), 's1')
    const tokens = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code: location.searchParams.get('code') ?? '', code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) })
    assert.equal(tokens.json().scope, 'files:read')

    // With a passkey, the page offers it, and the ceremony on the API origin is accepted.
    const headers = await ownerSignIn(app, mail)
    const device = new SoftAuthenticator(RP_ID)
    const regOptions = (await app.inject({ method: 'POST', url: '/api/v1/passkeys/options', headers })).json() as { challenge: string }
    await app.inject({ method: 'POST', url: '/api/v1/passkeys', headers, payload: { response: device.register(regOptions, ORIGIN) } })
    const step2 = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form({ ...params, decision: 'allow', access: 'write', password: 'owner-pass' }) })
    assert.match(step2.body, /Megerősítés passkey-jel/)
    const nonce = /script-src 'nonce-([^']+)'/.exec(String(step2.headers['content-security-policy']))?.[1]
    assert.ok(nonce && step2.body.includes(`<script nonce="${nonce}">`))
    const ticket2 = /name="ticket" value="([^"]+)"/.exec(step2.body)?.[1] ?? ''
    const options = (await app.inject({ method: 'POST', url: '/oauth/authorize/passkey-options', payload: { ticket: ticket2 } })).json() as { challenge: string }
    const confirmed = await app.inject({ method: 'POST', url: '/oauth/authorize/confirm', ...form({ ticket: ticket2, action: 'passkey', credential: JSON.stringify(device.assert(options, API)) }) })
    assert.equal(confirmed.statusCode, 302, confirmed.body)
  } finally { mail.restore(); await app.close() }
})

test('code mail: code in the subject, device and IP in the body; masked address', () => {
  const mail = renderCodeMail('042917', 'login', { ip: '203.0.113.9', userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1' }, new Date('2026-12-09T15:00:00Z'))
  assert.equal(mail.subject, '042917 – vizitor tárhely ellenőrző kód')
  assert.match(mail.text, /Ellenőrző kód: 042917/)
  assert.match(mail.text, /Safari, iPhone · 203\.0\.113\.9/)
  assert.match(mail.html, /042917/)
  assert.equal(maskEmail('gabor.sandor@vizitor.hu'), 'g•••@vizitor.hu')
})

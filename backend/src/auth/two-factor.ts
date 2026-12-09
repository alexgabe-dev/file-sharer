import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import type Database from 'better-sqlite3'
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server'
import { deviceLabel } from '../activity'
import { ApiError } from '../errors'
import type { Mail, SendMail } from '../notify'

/**
 * Second step of the owner sign-in. A correct password does not open a session: it yields a
 * short-lived ticket that a passkey (WebAuthn: Touch ID, Windows Hello, Face ID) or a 6-digit
 * e-mailed code turns into one. The same tickets guard the AI connector's approval page.
 *
 * Tickets and codes live in memory only, for ten minutes: a restart just means signing in again.
 */

export type SecondFactorMethod = 'passkey' | 'email'
export type Challenge = { ticket: string; methods: SecondFactorMethod[]; email: string | null; emailSent: boolean }
type Meta = { ip?: string | null; userAgent?: string | null }

type Ticket<T> = {
  purpose: string
  payload: T
  expires: number
  meta: Meta
  codeHash: Buffer | null
  codeExpires: number
  sends: number
  lastSend: number
  attempts: number
  webauthnChallenge: string | null
}

type CredentialRow = { id: string; public_key: Buffer; counter: number; transports: string | null; name: string; device_type: string | null; backed_up: number; created_at: string; last_used_at: string | null }
export type Passkey = { id: string; name: string; synced: boolean; createdAt: string; lastUsedAt: string | null }

const TICKET_TTL_MS = 10 * 60_000
const CODE_TTL_MS = 10 * 60_000
const MAX_CODE_ATTEMPTS = 5
const MAX_SENDS = 5
const RESEND_AFTER_MS = 30_000
const MAX_TICKETS = 200
const REGISTRATION_TTL_MS = 5 * 60_000

const sha = (value: string) => createHash('sha256').update(value).digest()

/** "gabor.sandor@vizitor.hu" → "g•••@vizitor.hu": enough to recognise, not to harvest. */
export function maskEmail(email: string) {
  const [user, domain] = email.split('@')
  if (!user || !domain) return '•••'
  return `${user[0]}•••@${domain}`
}

const hu = new Intl.DateTimeFormat('hu-HU', { month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Budapest' })
const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] as string)

/** The code is first in the subject, so it can be read (or autofilled) from the notification. */
export function renderCodeMail(code: string, purpose: string, meta: Meta, now = new Date()): Mail {
  const what = purpose === 'oauth' ? 'MI-csatlakozás engedélyezése' : 'Belépés'
  const device = meta.userAgent ? (() => { const d = deviceLabel(meta.userAgent); return `${d.browser}, ${d.os}` })() : 'ismeretlen eszköz'
  const where = `${device}${meta.ip ? ` · ${meta.ip}` : ''} · ${hu.format(now)}`
  const subject = `${code} – vizitor tárhely ellenőrző kód`
  const text = [`${what} a vizitor tárhelyre`, '', `Ellenőrző kód: ${code}`, '', 'A kód 10 percig érvényes, és csak egyszer használható.', `Kérés: ${where}`, '',
    'Ha nem te próbáltál belépni, valaki ismeri a tulajdonosi jelszavadat: változtasd meg minél előbb. A kód nélkül nem tud belépni.', '', 'vizitor tárhely'].join('\n')
  const html = `<!doctype html><html lang="hu"><body style="margin:0;background:#0c0e11;padding:32px 16px;font-family:Inter,Segoe UI,Helvetica,Arial,sans-serif;color:#f1f1ec">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">
<tr><td style="font-size:20px;font-weight:600;color:#ff5c35;padding-bottom:4px">vizitor</td></tr>
<tr><td style="font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#7d878e;padding-bottom:28px">tárhely</td></tr>
<tr><td style="font-size:22px;line-height:1.3;font-weight:600;padding-bottom:18px">${escape(what)} – ellenőrző kód</td></tr>
<tr><td style="padding:18px 16px;background:#111419;border:1px solid #1d2127;border-radius:10px;font-size:34px;letter-spacing:10px;font-weight:600;font-family:ui-monospace,Menlo,Consolas,monospace;text-align:center">${code}</td></tr>
<tr><td style="padding-top:14px;font-size:14px;color:#a8aeb2;line-height:1.6">10 percig érvényes, és csak egyszer használható.<br><span style="color:#7d878e">${escape(where)}</span></td></tr>
<tr><td style="padding-top:24px;font-size:12px;color:#6b747b;line-height:1.6">Ha nem te próbáltál belépni, valaki ismeri a tulajdonosi jelszavadat: változtasd meg minél előbb. A kód nélkül nem tud belépni.</td></tr>
</table></td></tr></table></body></html>`
  return { subject, text, html }
}

export type TwoFactorOptions = {
  db: Database.Database
  enabled: boolean
  /** Sends to the owner's address; null when e-mail is not configured. */
  sendMail: SendMail | null
  ownerEmail: string
  rpId: string
  rpName?: string
  /** Pages allowed to run the WebAuthn ceremony (the app, and the API for the AI approval page). */
  origins: string[]
  now?: () => number
}

export function createTwoFactor(options: TwoFactorOptions) {
  const { db } = options
  const now = options.now ?? Date.now
  const tickets = new Map<string, Ticket<unknown>>()
  const registrations = new Map<string, { challenge: string; expires: number }>()
  const emailReady = Boolean(options.sendMail && options.ownerEmail)

  const passkeyRows = () => db.prepare('SELECT * FROM webauthn_credentials ORDER BY created_at').all() as CredentialRow[]
  const hasPasskeys = () => (db.prepare('SELECT COUNT(*) AS n FROM webauthn_credentials').get() as { n: number }).n > 0
  const methods = (): SecondFactorMethod[] => [...(hasPasskeys() ? ['passkey' as const] : []), ...(emailReady ? ['email' as const] : [])]
  /** On as soon as there is a second factor to ask for. */
  const required = () => options.enabled && methods().length > 0

  const sweep = () => {
    const at = now()
    for (const [key, ticket] of tickets) if (ticket.expires < at) tickets.delete(key)
    for (const [key, reg] of registrations) if (reg.expires < at) registrations.delete(key)
    // Never let password-guessers fill memory: drop the oldest first.
    while (tickets.size > MAX_TICKETS) tickets.delete(tickets.keys().next().value as string)
  }

  const find = <T>(ticket: unknown, purpose: string) => {
    sweep()
    const key = typeof ticket === 'string' && ticket.length <= 100 ? sha(ticket).toString('hex') : ''
    const found = tickets.get(key) as Ticket<T> | undefined
    if (!found || found.purpose !== purpose) throw new ApiError(401, 'SECOND_FACTOR_EXPIRED', 'This sign-in has expired. Enter the password again.')
    return { key, found }
  }

  const rpIdFor = () => options.rpId
  const originsFor = () => options.origins

  async function sendCode(ticket: Ticket<unknown>) {
    if (!emailReady || !options.sendMail) throw new ApiError(400, 'EMAIL_UNAVAILABLE', 'E-mail codes are not configured.')
    const at = now()
    if (ticket.sends >= MAX_SENDS) throw new ApiError(429, 'RATE_LIMITED', 'Too many codes. Enter the password again.')
    if (ticket.lastSend && at - ticket.lastSend < RESEND_AFTER_MS) throw new ApiError(429, 'RATE_LIMITED', 'Wait a little before asking for a new code.')
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0')
    ticket.sends += 1
    ticket.lastSend = at
    try {
      await options.sendMail(renderCodeMail(code, ticket.purpose, ticket.meta, new Date(at)), `tarhely-2fa-${randomBytes(12).toString('hex')}`)
    } catch {
      throw new ApiError(503, 'EMAIL_FAILED', 'The code could not be sent. Try again or use a passkey.')
    }
    // Only a successfully sent code replaces the previous one.
    ticket.codeHash = sha(code)
    ticket.codeExpires = at + CODE_TTL_MS
    ticket.attempts = 0
  }

  return {
    required,
    methods,
    emailHint: () => (emailReady ? maskEmail(options.ownerEmail) : null),

    /** After a correct password: a ticket for the second step. Sends the e-mail code at once when there is no passkey. */
    async start<T>(purpose: string, payload: T, meta: Meta): Promise<Challenge> {
      sweep()
      const ticket = randomBytes(32).toString('base64url')
      const entry: Ticket<T> = { purpose, payload, expires: now() + TICKET_TTL_MS, meta, codeHash: null, codeExpires: 0, sends: 0, lastSend: 0, attempts: 0, webauthnChallenge: null }
      tickets.set(sha(ticket).toString('hex'), entry as Ticket<unknown>)
      const available = methods()
      let emailSent = false
      if (!available.includes('passkey') && available.includes('email')) {
        try { await sendCode(entry as Ticket<unknown>); emailSent = true } catch { /* the page offers "send again" */ }
      }
      return { ticket, methods: available, email: emailReady ? maskEmail(options.ownerEmail) : null, emailSent }
    },

    /** The pending payload, without using the ticket up (to redraw a page after a mistake). */
    peek<T>(ticket: unknown, purpose: string): T | null {
      try { return find<T>(ticket, purpose).found.payload } catch { return null }
    },

    async resendEmail(ticket: unknown, purpose: string) {
      const { found } = find(ticket, purpose)
      await sendCode(found)
      return { sent: true, resendAfterSeconds: RESEND_AFTER_MS / 1000 }
    },

    /** Checks the code; on success the ticket is used up and its payload returned. */
    verifyEmail<T>(ticket: unknown, code: unknown, purpose: string): T {
      const { key, found } = find<T>(ticket, purpose)
      const digits = typeof code === 'string' ? code.replace(/\D/g, '') : ''
      if (!found.codeHash || found.codeExpires < now()) throw new ApiError(401, 'CODE_EXPIRED', 'The code has expired. Ask for a new one.')
      found.attempts += 1
      const match = digits.length === 6 && timingSafeEqual(sha(digits), found.codeHash)
      if (!match) {
        // A handful of guesses per sign-in; after that the password must be entered again.
        if (found.attempts >= MAX_CODE_ATTEMPTS) tickets.delete(key)
        throw new ApiError(401, 'INVALID_CODE', 'Invalid code.')
      }
      tickets.delete(key)
      return found.payload
    },

    async passkeyOptions(ticket: unknown, purpose: string) {
      const { found } = find(ticket, purpose)
      const rows = passkeyRows()
      if (rows.length === 0) throw new ApiError(400, 'NO_PASSKEY', 'No passkey has been added yet.')
      const result = await generateAuthenticationOptions({
        rpID: rpIdFor(),
        userVerification: 'required',
        allowCredentials: rows.map((row) => ({ id: row.id, transports: row.transports ? JSON.parse(row.transports) as string[] : undefined })),
      })
      found.webauthnChallenge = result.challenge
      return result
    },

    async verifyPasskey<T>(ticket: unknown, response: unknown, purpose: string): Promise<T> {
      const { key, found } = find<T>(ticket, purpose)
      const challenge = found.webauthnChallenge
      const body = response as AuthenticationResponseJSON | undefined
      const row = body && typeof body.id === 'string' ? db.prepare('SELECT * FROM webauthn_credentials WHERE id = ?').get(body.id) as CredentialRow | undefined : undefined
      if (!challenge || !row) throw new ApiError(401, 'PASSKEY_FAILED', 'This passkey was not accepted.')
      // One assertion per challenge, whatever the outcome.
      found.webauthnChallenge = null
      let verified: boolean
      let newCounter = row.counter
      try {
        const result = await verifyAuthenticationResponse({
          response: body as AuthenticationResponseJSON, expectedChallenge: challenge, expectedOrigin: originsFor(), expectedRPID: rpIdFor(),
          requireUserVerification: true,
          credential: { id: row.id, publicKey: new Uint8Array(row.public_key), counter: row.counter, transports: row.transports ? JSON.parse(row.transports) as never : undefined },
        })
        verified = result.verified
        newCounter = result.authenticationInfo.newCounter
      } catch { verified = false }
      if (!verified) throw new ApiError(401, 'PASSKEY_FAILED', 'This passkey was not accepted.')
      db.prepare('UPDATE webauthn_credentials SET counter = ?, last_used_at = ? WHERE id = ?').run(newCounter, new Date(now()).toISOString(), row.id)
      tickets.delete(key)
      return found.payload
    },

    // ---- Managing passkeys (signed-in owner) -------------------------------------------
    list(): Passkey[] {
      return passkeyRows().map((row) => ({ id: row.id, name: row.name, synced: row.backed_up === 1 || row.device_type === 'multiDevice', createdAt: row.created_at, lastUsedAt: row.last_used_at }))
    },

    async registrationOptions(sessionId: string) {
      sweep()
      const result = await generateRegistrationOptions({
        rpName: options.rpName ?? 'vizitor tárhely',
        rpID: rpIdFor(),
        userName: 'tulajdonos',
        userDisplayName: 'vizitor tárhely – tulajdonos',
        // One owner: a fixed user handle, so a new passkey on the same device replaces the old one.
        userID: new Uint8Array(sha('vizitor-tarhely-owner').subarray(0, 16)),
        attestationType: 'none',
        excludeCredentials: passkeyRows().map((row) => ({ id: row.id, transports: row.transports ? JSON.parse(row.transports) as string[] : undefined })),
        authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      })
      registrations.set(sessionId, { challenge: result.challenge, expires: now() + REGISTRATION_TTL_MS })
      return result
    },

    async register(sessionId: string, response: unknown, name: unknown): Promise<Passkey> {
      const pending = registrations.get(sessionId)
      registrations.delete(sessionId)
      if (!pending || pending.expires < now()) throw new ApiError(400, 'PASSKEY_EXPIRED', 'Start adding the passkey again.')
      let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>
      try {
        result = await verifyRegistrationResponse({ response: response as RegistrationResponseJSON, expectedChallenge: pending.challenge, expectedOrigin: originsFor(), expectedRPID: rpIdFor(), requireUserVerification: true })
      } catch { throw new ApiError(400, 'PASSKEY_FAILED', 'The passkey could not be added.') }
      if (!result.verified || !result.registrationInfo) throw new ApiError(400, 'PASSKEY_FAILED', 'The passkey could not be added.')
      const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo
      const label = typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : 'Passkey'
      const createdAt = new Date(now()).toISOString()
      db.prepare('INSERT OR REPLACE INTO webauthn_credentials (id, public_key, counter, transports, name, device_type, backed_up, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(credential.id, Buffer.from(credential.publicKey), credential.counter, credential.transports ? JSON.stringify(credential.transports) : null, label, credentialDeviceType, credentialBackedUp ? 1 : 0, createdAt)
      return { id: credential.id, name: label, synced: credentialBackedUp || credentialDeviceType === 'multiDevice', createdAt, lastUsedAt: null }
    },

    rename(id: string, name: unknown) {
      const label = typeof name === 'string' ? name.trim().slice(0, 60) : ''
      if (!label) throw new ApiError(400, 'INVALID_REQUEST', 'A name is required.')
      const changed = db.prepare('UPDATE webauthn_credentials SET name = ? WHERE id = ?').run(label, id).changes
      if (!changed) throw new ApiError(404, 'PASSKEY_NOT_FOUND', 'This passkey does not exist.')
    },

    remove(id: string) {
      const row = db.prepare('SELECT name FROM webauthn_credentials WHERE id = ?').get(id) as { name: string } | undefined
      if (!row) throw new ApiError(404, 'PASSKEY_NOT_FOUND', 'This passkey does not exist.')
      // Never remove the last way in: without e-mail, the last passkey is the only second factor.
      if (!emailReady && options.enabled && passkeyRows().length === 1) throw new ApiError(409, 'LAST_FACTOR', 'This is the only second factor. Set up e-mail codes first.')
      db.prepare('DELETE FROM webauthn_credentials WHERE id = ?').run(id)
      return row.name
    },
  }
}

export type TwoFactor = ReturnType<typeof createTwoFactor>

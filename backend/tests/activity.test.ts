import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildServer } from '../src/server'
import { openDatabase } from '../src/db/database'
import { migrate } from '../src/db/migrate'
import { logActivity } from '../src/activity'
import { resendSender, runDigest } from '../src/notify'

const ORIGIN = 'https://frontend.example'
const DRIVE = 'drive-token-0123456789'
const VAULT = 'vault-token-0123456789'
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])

type App = ReturnType<typeof buildServer>

function setup(overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'drive-'))
  const databasePath = join(root, 'test.db')
  const db = openDatabase(databasePath)
  migrate(db, join(process.cwd(), 'backend/migrations'))
  const now = new Date().toISOString()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), VAULT, 'Barnus', now, now)
  db.close()
  const app = buildServer({
    databasePath, storageRoot: root, frontendOrigins: [ORIGIN], logLevel: 'silent',
    accessPassword: 'barnus-pass', ownerPassword: 'owner-pass', driveSpaceToken: DRIVE, vaultSpaceToken: VAULT,
    authRateLimitMax: 100, ...overrides,
  })
  return { app, root, databasePath }
}

function cookiesOf(response: { headers: Record<string, unknown> }) {
  const raw = response.headers['set-cookie'] as string | string[] | undefined
  return (Array.isArray(raw) ? raw : raw ? [raw] : []).map((cookie) => cookie.split(';')[0])
}

async function loginAs(app: App, password: string) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password }, headers: { origin: ORIGIN } })
  assert.equal(response.statusCode, 200, response.body)
  const cookies = cookiesOf(response)
  const csrf = cookies.find((cookie) => cookie.startsWith('barnus_csrf='))?.slice('barnus_csrf='.length) ?? ''
  const headers = { cookie: cookies.join('; '), 'x-csrf-token': csrf, origin: ORIGIN }
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) => app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) })
  return { role: response.json().role as string, headers, call }
}

function multipart(file: { filename: string; mimetype: string; data: Buffer }, fields: Record<string, string> = {}) {
  const boundary = `----b${randomUUID().replace(/-/g, '')}`
  const parts: Buffer[] = Object.entries(fields).map(([name, value]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`))
  parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.mimetype}\r\n\r\n`), file.data, Buffer.from(`\r\n--${boundary}--\r\n`))
  return { payload: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` }
}

async function upload(app: App, headers: Record<string, string>, token: string, file: { filename: string; mimetype: string; data: Buffer }, folderId?: string) {
  const body = multipart(file, folderId ? { folderId } : {})
  const response = await app.inject({ method: 'POST', url: `/api/v1/spaces/${token}/files`, headers: { ...headers, 'content-type': body.contentType }, payload: body.payload })
  assert.equal(response.statusCode, 201, response.body)
  return response.json().file as { id: string; slug: string; mimeType: string; folderId: string | null }
}

test('activity log: bursts merge, locked vaults stay quiet, owner only', async () => {
  const { app } = setup()
  const owner = await loginAs(app, 'owner-pass')
  for (let i = 0; i < 2; i += 1) assert.equal((await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password: 'rossz' }, headers: { origin: ORIGIN, 'user-agent': 'curl/8' } })).statusCode, 401)
  await upload(app, owner.headers, DRIVE, { filename: 'a.jpg', mimetype: 'image/jpeg', data: JPEG })
  await upload(app, owner.headers, DRIVE, { filename: 'b.jpg', mimetype: 'image/jpeg', data: JPEG })
  // A folder upload: a tree of folders with different parents becomes one row, named after its top.
  const top = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Nyár' })).json().folder.id as string
  const sub = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Képek', parentId: top })).json().folder.id as string
  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Strand', parentId: sub })).statusCode, 201)
  // Something inside the Barnus vault while it is open, then lock it again.
  assert.equal((await owner.call('POST', `/api/v1/spaces/${VAULT}/unlock`, { password: 'barnus-pass' })).statusCode, 200)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${VAULT}/folders`, { name: 'Titkos mappa' })).statusCode, 201)
  await owner.call('POST', `/api/v1/spaces/${VAULT}/lock`, {})

  const log = await owner.call('GET', '/api/v1/naplo')
  // The old path answers the same (clients still on the previous build).
  assert.deepEqual((await owner.call('GET', '/api/v1/activity')).json(), log.json())
  assert.equal(log.statusCode, 200, log.body)
  const entries = log.json().entries as Array<{ action: string; count: number; target: string | null; space: { locked: boolean } | null; actor: string }>
  const upload1 = entries.find((entry) => entry.action === 'upload')
  assert.equal(upload1?.count, 2)
  assert.equal(upload1?.target, 'b.jpg')
  assert.equal(entries.find((entry) => entry.action === 'login_failed')?.count, 2)
  const folders = entries.filter((entry) => entry.action === 'folder_create' && !entry.space?.locked)
  assert.equal(folders.length, 1)
  assert.equal(folders[0].target, 'Nyár')
  assert.equal(folders[0].count, 3)
  const hidden = entries.find((entry) => entry.action === 'folder_create' && entry.space?.locked)
  assert.ok(hidden, 'vault folder entry listed')
  assert.equal(hidden?.target, null)
  assert.ok(!log.body.includes('Titkos mappa'))

  // Members cannot read the log or the device list.
  const member = await loginAs(app, 'barnus-pass')
  assert.equal((await member.call('GET', '/api/v1/activity')).statusCode, 403)
  assert.equal((await member.call('GET', '/api/v1/eszkozok')).statusCode, 403)

  // Devices: both sessions listed, the other one can be signed out.
  const sessions = (await owner.call('GET', '/api/v1/eszkozok')).json() as Array<{ id: string; current: boolean; role: string }>
  assert.equal(sessions.length, 2)
  assert.equal(sessions.filter((session) => session.current).length, 1)
  const other = sessions.find((session) => !session.current)!
  assert.equal((await owner.call('DELETE', `/api/v1/eszkozok/${other.id}`)).statusCode, 200)
  assert.equal((await member.call('GET', `/api/v1/spaces/${VAULT}`)).statusCode, 401)
  assert.equal((await owner.call('DELETE', `/api/v1/auth/sessions/${sessions.find((session) => session.current)!.id}`)).statusCode, 400)
  await app.close()
})

test('upload digest: one quiet burst per person, no file names, sent once', async () => {
  const root = mkdtempSync(join(tmpdir(), 'digest-'))
  const db = openDatabase(join(root, 'test.db'))
  migrate(db, join(process.cwd(), 'backend/migrations'))
  const spaceId = randomUUID()
  const now = new Date().toISOString()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(spaceId, 'tok-0123456789abc', 'Barnus', now, now)
  for (const name of ['titkos-1.jpg', 'titkos-2.jpg', 'titkos-3.jpg']) logActivity(db, { actor: 'request', name: 'Kati' }, { action: 'upload', spaceId, target: name, detail: 'Képek Barnusról' }, '1.2.3.4')
  logActivity(db, { actor: 'owner', sessionId: 's1' }, { action: 'upload', spaceId, target: 'sajat.jpg' })
  const sent: Array<{ subject: string; text: string; html: string }> = []
  const send = async (mail: { subject: string; text: string; html: string }) => { sent.push(mail) }
  // Still within the quiet period: nothing yet.
  assert.equal(await runDigest(db, send, { quietMs: 10 * 60_000, appUrl: 'https://tarhely.example' }), 0)
  // Later: one mail about Kati only (the owner's own upload is not news).
  assert.equal(await runDigest(db, send, { now: Date.now() + 11 * 60_000, quietMs: 10 * 60_000, appUrl: 'https://tarhely.example' }), 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].subject, 'Kati 3 fájlt töltött fel')
  assert.match(sent[0].text, /„Képek Barnusról” fájlkérő linken/)
  assert.ok(!sent[0].html.includes('titkos') && !sent[0].text.includes('titkos'))
  // Already sent: not again.
  assert.equal(await runDigest(db, send, { now: Date.now() + 30 * 60_000, quietMs: 10 * 60_000, appUrl: '' }), 0)
  // A failed send leaves it pending for the next try.
  logActivity(db, { actor: 'request', name: null }, { action: 'upload', spaceId, target: 'x.jpg', detail: 'Képek Barnusról' }, '5.6.7.8')
  await assert.rejects(runDigest(db, async () => { throw new Error('smtp down') }, { now: Date.now() + 11 * 60_000, quietMs: 10 * 60_000, appUrl: '' }))
  assert.equal(await runDigest(db, send, { now: Date.now() + 12 * 60_000, quietMs: 10 * 60_000, appUrl: '' }), 1)
  assert.equal(sent[1].subject, 'Valaki 1 fájlt töltött fel')
  db.close()
})

test('resend sender: posts one mail with an idempotency key, fails loudly otherwise', async () => {
  const calls: Array<{ url: string; init: RequestInit }> = []
  const ok = (async (url: string, init: RequestInit) => { calls.push({ url, init }); return Response.json({ id: 'mail-1' }) }) as unknown as typeof fetch
  await resendSender('re_test', 'vizitor tárhely <info@vizitor.hu>', 'owner@example.com', ok)({ subject: 'S', text: 'T', html: '<p>H</p>' }, 'key-1')
  assert.equal(calls[0].url, 'https://api.resend.com/emails')
  const headers = calls[0].init.headers as Record<string, string>
  assert.equal(headers.Authorization, 'Bearer re_test')
  assert.equal(headers['Idempotency-Key'], 'key-1')
  assert.deepEqual(JSON.parse(calls[0].init.body as string).to, ['owner@example.com'])
  const failing = (async () => new Response('nope', { status: 422 })) as unknown as typeof fetch
  await assert.rejects(resendSender('re_test', 'a <a@b.c>', 'x@y.z', failing)({ subject: 'S', text: 'T', html: 'H' }, 'k'), /HTTP 422/)
})

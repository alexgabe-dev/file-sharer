import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildServer } from '../src/server'
import { newRequestToken, READABLE_TOKEN, slugifyTitle } from '../src/uploads/requests'
import { openDatabase } from '../src/db/database'
import { migrate } from '../src/db/migrate'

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


async function publicCall(app: App, method: 'GET' | 'POST' | 'PUT' | 'DELETE', url: string, options: { cookie?: string; payload?: unknown; buffer?: Buffer } = {}) {
  const headers: Record<string, string> = { origin: ORIGIN }
  if (options.cookie) headers.cookie = options.cookie
  if (options.buffer) headers['content-type'] = 'application/octet-stream'
  return app.inject({ method, url, headers, ...(options.buffer ? { payload: options.buffer } : options.payload === undefined ? {} : { payload: options.payload as Record<string, unknown> }) })
}

test('file request link: password, images only, upload into its folder, nothing else visible', async () => {
  const { app } = setup()
  await app.ready()
  const owner = await loginAs(app, 'owner-pass')
  assert.equal((await owner.call('POST', `/api/v1/spaces/${VAULT}/unlock`, { password: 'barnus-pass' })).statusCode, 200)
  const folder = (await owner.call('POST', `/api/v1/spaces/${VAULT}/folders`, { name: 'Tőletek' })).json().folder as { id: string }
  await upload(app, owner.headers, VAULT, { filename: 'private.jpg', mimetype: 'image/jpeg', data: JPEG })
  const created = await owner.call('POST', `/api/v1/spaces/${VAULT}/requests`, { title: 'Képek Barnusról', message: 'Töltsétek fel ide.', folderId: folder.id, password: 'emlek' })
  assert.equal(created.statusCode, 201, created.body)
  const request = created.json().request as { id: string; token: string; imagesOnly: boolean; folderName: string }
  assert.equal(request.imagesOnly, true)
  assert.equal(request.folderName, 'Tőletek')
  const base = `/api/v1/public/requests/${request.token}`
  assert.match(request.token, /^kepek-barnusrol-[2-9a-z]{10}$/)
  // Only the code matters: another slug, or none, opens the same link; a wrong code does not.
  const code = request.token.slice(request.token.lastIndexOf('-') + 1)
  assert.equal((await publicCall(app, 'GET', `/api/v1/public/requests/barnus-${code}`)).statusCode, 401)
  assert.equal((await publicCall(app, 'GET', `/api/v1/public/requests/${code}`)).statusCode, 401)
  assert.equal((await publicCall(app, 'GET', `/api/v1/public/requests/kepek-barnusrol-${code.replace(/.$/, (c) => (c === '2' ? '3' : '2'))}`)).statusCode, 404)

  // Locked vault does not matter for the uploader, but the link password does.
  await owner.call('POST', `/api/v1/spaces/${VAULT}/lock`, {})
  assert.equal((await publicCall(app, 'GET', base)).statusCode, 401)
  assert.equal((await publicCall(app, 'POST', `${base}/uploads/init`, { payload: { name: 'a.jpg', sizeBytes: JPEG.length, mimeType: 'image/jpeg' } })).statusCode, 401)
  assert.equal((await publicCall(app, 'POST', `${base}/unlock`, { payload: { password: 'rossz' } })).statusCode, 401)
  const unlocked = await publicCall(app, 'POST', `${base}/unlock`, { payload: { password: 'emlek' } })
  assert.equal(unlocked.statusCode, 200)
  const cookie = cookiesOf(unlocked).join('; ')

  const info = await publicCall(app, 'GET', base, { cookie })
  assert.equal(info.statusCode, 200)
  assert.equal(info.json().title, 'Képek Barnusról')
  // Nothing about the folder or its contents leaks to the uploader.
  assert.ok(!info.body.includes('Tőletek') && !info.body.includes('private'))

  assert.equal((await publicCall(app, 'POST', `${base}/uploads/init`, { cookie, payload: { name: 'virus.exe', sizeBytes: 10, mimeType: 'application/octet-stream' } })).json().error.code, 'IMAGES_ONLY')
  const init = await publicCall(app, 'POST', `${base}/uploads/init`, { cookie, payload: { name: 'tabor.jpg', sizeBytes: JPEG.length, mimeType: 'image/jpeg', folderId: 'ignored', uploaderName: '  Peti  ' } })
  assert.equal(init.statusCode, 201, init.body)
  const uploadId = init.json().upload.publicId as string
  assert.equal((await publicCall(app, 'PUT', `${base}/uploads/${uploadId}/chunks/0`, { cookie, buffer: JPEG })).statusCode, 200)
  const done = await publicCall(app, 'POST', `${base}/uploads/${uploadId}/complete`, { cookie, payload: {} })
  assert.equal(done.statusCode, 200, done.body)

  await owner.call('POST', `/api/v1/spaces/${VAULT}/unlock`, { password: 'barnus-pass' })
  const files = (await owner.call('GET', `/api/v1/spaces/${VAULT}/files`)).json() as Array<{ name: string; folderId: string | null; uploaderName: string | null }>
  const received = files.find((file) => file.name === 'tabor.jpg')
  assert.equal(received?.folderId, folder.id)
  assert.equal(received?.uploaderName, 'Peti')
  assert.equal((await owner.call('GET', `/api/v1/spaces/${VAULT}/requests`)).json()[0].uploadCount, 1)

  // The owner's own upload sessions are not reachable through the link.
  const own = await owner.call('POST', `/api/v1/spaces/${VAULT}/uploads/init`, { name: 'b.jpg', sizeBytes: JPEG.length, mimeType: 'image/jpeg' })
  assert.equal((await publicCall(app, 'GET', `${base}/uploads/${own.json().upload.publicId}`, { cookie })).statusCode, 404)

  // The shared password cannot manage links; revoked links are gone.
  const member = await loginAs(app, 'barnus-pass')
  assert.equal((await member.call('GET', `/api/v1/spaces/${VAULT}/requests`)).statusCode, 403)
  assert.equal((await owner.call('DELETE', `/api/v1/spaces/${VAULT}/requests/${request.id}`)).statusCode, 200)
  assert.equal((await publicCall(app, 'GET', base, { cookie })).statusCode, 404)
  assert.equal((await publicCall(app, 'POST', `${base}/uploads/init`, { cookie, payload: { name: 'c.jpg', sizeBytes: JPEG.length } })).statusCode, 404)
  await app.close()
})

test('owner-created protected folders: own password, hidden from the shared password, safe delete', async () => {
  const { app } = setup()
  await app.ready()
  const owner = await loginAs(app, 'owner-pass')
  assert.equal((await owner.call('POST', '/api/v1/spaces', { name: 'Iratok', password: '123' })).json().error.code, 'INVALID_PASSWORD_FORMAT')
  const created = await owner.call('POST', '/api/v1/spaces', { name: '  Iratok  ', password: 'titkos-jelszo' })
  assert.equal(created.statusCode, 201, created.body)
  const token = created.json().space.token as string
  const listed = (await owner.call('GET', '/api/v1/spaces')).json() as Array<{ token: string; name: string; kind: string; locked: boolean; custom: boolean }>
  assert.deepEqual(listed.find((space) => space.token === token), { token, name: 'Iratok', kind: 'vault', locked: false, custom: true })
  assert.equal(listed.find((space) => space.token === VAULT)?.custom, false)

  // Only its own password opens it.
  await owner.call('POST', `/api/v1/spaces/${token}/lock`, {})
  assert.equal((await owner.call('GET', `/api/v1/spaces/${token}/files`)).statusCode, 423)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${token}/unlock`, { password: 'barnus-pass' })).statusCode, 401)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${token}/unlock`, { password: 'titkos-jelszo' })).statusCode, 200)

  const member = await loginAs(app, 'barnus-pass')
  assert.ok(!(await member.call('GET', '/api/v1/spaces')).json().some((space: { token: string }) => space.token === token))
  assert.equal((await member.call('GET', `/api/v1/spaces/${token}/files`)).statusCode, 404)
  assert.equal((await member.call('POST', '/api/v1/spaces', { name: 'x', password: 'abcdef' })).statusCode, 403)

  // Rename and new password; the built-in drive and vault cannot be changed.
  assert.equal((await owner.call('PATCH', `/api/v1/spaces/${token}`, { name: 'Iratok 2026', password: 'uj-jelszo-1' })).json().space.name, 'Iratok 2026')
  assert.equal((await owner.call('PATCH', `/api/v1/spaces/${DRIVE}`, { name: 'x' })).statusCode, 403)
  await owner.call('POST', `/api/v1/spaces/${VAULT}/unlock`, { password: 'barnus-pass' })
  assert.equal((await owner.call('PATCH', `/api/v1/spaces/${VAULT}`, { name: 'x' })).statusCode, 403)
  await owner.call('POST', `/api/v1/spaces/${token}/lock`, {})
  assert.equal((await owner.call('POST', `/api/v1/spaces/${token}/unlock`, { password: 'titkos-jelszo' })).statusCode, 401)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${token}/unlock`, { password: 'uj-jelszo-1' })).statusCode, 200)

  // Never deletes content: only an empty folder can go.
  const file = await upload(app, owner.headers, token, { filename: 'szerzodes.txt', mimetype: 'text/plain', data: Buffer.from('x') })
  assert.equal((await owner.call('DELETE', `/api/v1/spaces/${token}`)).json().error.code, 'VAULT_NOT_EMPTY')
  await owner.call('POST', `/api/v1/spaces/${token}/trash`, { ids: [file.id] })
  await owner.call('DELETE', `/api/v1/spaces/${token}/trash`, { ids: [file.id] })
  const deleted = await owner.call('DELETE', `/api/v1/spaces/${token}`)
  assert.equal(deleted.statusCode, 200, deleted.body)
  assert.ok(!(await owner.call('GET', '/api/v1/spaces')).json().some((space: { token: string }) => space.token === token))
  await app.close()
})

test('request links read like words and open by their code alone', async () => {

  assert.equal(slugifyTitle('Képek Barnusról!'), 'kepek-barnusrol')
  assert.equal(slugifyTitle('Ünnepi fotók 2026 — tűzijáték, őszi séta és még sok minden más'), 'unnepi-fotok-2026-tuzijatek-oszi-seta-es')
  assert.equal(slugifyTitle('🎉🎉'), 'feltoltes')
  const token = newRequestToken('Barnusról', () => false)
  assert.match(token, /^barnusrol-[2-9a-z]{10}$/)
  assert.ok(READABLE_TOKEN.test(token))
  assert.ok(!READABLE_TOKEN.test('HAqRUUKLnBYjKrJZWo6IBhBMaAQ_pzxc'))
})

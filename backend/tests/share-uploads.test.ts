import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildServer } from '../src/server'
import { openDatabase } from '../src/db/database'
import { migrate } from '../src/db/migrate'
import { renderDigest } from '../src/notify'

const ORIGIN = 'https://frontend.example'
const DRIVE = 'drive-token-0123456789'
const VAULT = 'vault-token-0123456789'
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])

type App = ReturnType<typeof buildServer>

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'share-up-'))
  const databasePath = join(root, 'test.db')
  const db = openDatabase(databasePath)
  migrate(db, join(process.cwd(), 'backend/migrations'))
  const now = new Date().toISOString()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(randomUUID(), VAULT, 'Barnus', now, now)
  db.close()
  const app = buildServer({
    databasePath, storageRoot: root, frontendOrigins: [ORIGIN], logLevel: 'silent',
    accessPassword: 'barnus-pass', ownerPassword: 'owner-pass', driveSpaceToken: DRIVE, vaultSpaceToken: VAULT,
    authRateLimitMax: 100, rateLimitMax: 10_000,
  })
  return { app }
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
  return { headers, call }
}

/** A guest with no account: only the share link and, after unlocking, its grant cookie. */
function guest(app: App, shareToken: string, cookie?: string) {
  const base = `/api/v1/public/shares/${shareToken}`
  const headers = (): Record<string, string> => ({ origin: ORIGIN, ...(cookie ? { cookie } : {}) })
  return {
    base,
    setCookie(value: string) { cookie = value },
    get: (path = '') => app.inject({ method: 'GET', url: `${base}${path}`, headers: headers() }),
    init: (body: Record<string, unknown>) => app.inject({ method: 'POST', url: `${base}/uploads/init`, headers: headers(), payload: body }),
    chunk: (uploadId: string, index: number, data: Buffer) => app.inject({ method: 'PUT', url: `${base}/uploads/${uploadId}/chunks/${index}`, headers: { ...headers(), 'content-type': 'application/octet-stream' }, payload: data }),
    status: (uploadId: string) => app.inject({ method: 'GET', url: `${base}/uploads/${uploadId}`, headers: headers() }),
    complete: (uploadId: string) => app.inject({ method: 'POST', url: `${base}/uploads/${uploadId}/complete`, headers: headers(), payload: {} }),
    cancel: (uploadId: string) => app.inject({ method: 'DELETE', url: `${base}/uploads/${uploadId}`, headers: headers() }),
  }
}

async function guestUpload(g: ReturnType<typeof guest>, name: string, extra: Record<string, unknown> = {}) {
  const init = await g.init({ name, sizeBytes: JPEG.length, mimeType: 'image/jpeg', ...extra })
  assert.equal(init.statusCode, 201, init.body)
  const id = init.json().upload.publicId as string
  assert.equal((await g.chunk(id, 0, JPEG)).statusCode, 200)
  return { id, complete: () => g.complete(id) }
}

async function ownerSetup(app: App) {
  const owner = await loginAs(app, 'owner-pass')
  const folder = async (name: string, parentId?: string) => (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name, ...(parentId ? { parentId } : {}) })).json().folder as { id: string }
  const album = await folder('Album')
  const sub = await folder('Nyár', album.id)
  const outside = await folder('Privát')
  const listFiles = async (folderId: string | null) => {
    const all = (await owner.call('GET', `/api/v1/spaces/${DRIVE}/files`)).json() as Array<{ name: string; folderId: string | null; uploaderName?: string | null }> | { files: Array<{ name: string; folderId: string | null }> }
    const files = Array.isArray(all) ? all : all.files
    return files.filter((file) => file.folderId === folderId)
  }
  return { owner, album, sub, outside, listFiles }
}

test('share uploads are off unless the owner turns them on, and only for folders', async () => {
  const { app } = setup()
  await app.ready()
  const { owner, album } = await ownerSetup(app)
  const picture = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id })).json().share
  assert.equal(picture.allowUpload, false)
  const g = guest(app, picture.token)
  const meta = (await g.get()).json()
  assert.equal(meta.share.allowUpload, false)
  assert.equal(meta.share.maxFileBytes, undefined)
  const refused = await g.init({ name: 'x.jpg', sizeBytes: JPEG.length })
  assert.equal(refused.statusCode, 403)
  assert.equal(refused.json().error.code, 'UPLOAD_DISABLED')

  // A single shared file can never take uploads: not on creation, not later.
  const upload = await app.inject({ method: 'POST', url: `/api/v1/spaces/${DRIVE}/uploads/init`, headers: owner.headers, payload: { name: 'own.jpg', sizeBytes: JPEG.length, folderId: album.id } })
  const ownId = upload.json().upload.publicId as string
  await app.inject({ method: 'PUT', url: `/api/v1/spaces/${DRIVE}/uploads/${ownId}/chunks/0`, headers: { ...owner.headers, 'content-type': 'application/octet-stream' }, payload: JPEG })
  const done = await app.inject({ method: 'POST', url: `/api/v1/spaces/${DRIVE}/uploads/${ownId}/complete`, headers: owner.headers, payload: {} })
  assert.equal(done.statusCode, 200, done.body)
  const fileId = done.json().file.id as string
  const fileShare = await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { fileId, allowUpload: true })
  assert.equal(fileShare.statusCode, 400)
  assert.equal(fileShare.json().error.code, 'UPLOAD_NEEDS_FOLDER')
  const plainFileShare = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { fileId })).json().share
  assert.equal((await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/shares/${plainFileShare.id}`, { allowUpload: true })).statusCode, 400)
  assert.equal((await guest(app, plainFileShare.token).init({ name: 'x.jpg', sizeBytes: JPEG.length })).statusCode, 403)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id, allowUpload: 'yes' })).statusCode, 400)

  // Members (shared password) cannot create links at all, upload-enabled or not.
  const member = await loginAs(app, 'barnus-pass')
  assert.equal((await member.call('POST', `/api/v1/spaces/${VAULT}/shares`, { folderId: 'x', allowUpload: true })).statusCode, 403)
  await app.close()
})

test('guests upload into the shared folder (or below it), never anywhere else', async () => {
  const { app } = setup()
  await app.ready()
  const { owner, album, sub, outside, listFiles } = await ownerSetup(app)
  const created = await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id, allowUpload: true, allowDownload: false })
  assert.equal(created.statusCode, 201, created.body)
  const share = created.json().share
  assert.equal(share.allowUpload, true)
  const g = guest(app, share.token)
  const meta = (await g.get()).json()
  assert.equal(meta.share.allowUpload, true)
  assert.ok(meta.share.maxFileBytes > 0 && meta.share.chunkSizeBytes > 0)

  // Default target: the shared folder itself. The guest gets no slug (owner-only short link).
  const first = await guestUpload(g, 'kep.jpg', { uploaderName: '  Kati\u0000  Kovács\n ' })
  const finished = await first.complete()
  assert.equal(finished.statusCode, 200, finished.body)
  assert.equal(finished.json().file.slug, undefined)
  assert.equal(finished.json().file.folderId, album.id)
  // Same name again: kept side by side, nothing is overwritten.
  assert.equal((await (await guestUpload(g, 'kep.jpg')).complete()).statusCode, 200)
  const inAlbum = await listFiles(album.id)
  assert.deepEqual(inAlbum.map((file) => file.name).sort(), ['kep (2).jpg', 'kep.jpg'])
  assert.equal((inAlbum.find((file) => file.name === 'kep.jpg') as { uploaderName?: string | null }).uploaderName, 'Kati Kovács')

  // A subfolder of the share is fine; a folder outside it, or an unknown one, looks the same (no leak).
  assert.equal((await (await guestUpload(g, 'nyar.jpg', { folderId: sub.id })).complete()).statusCode, 200)
  assert.equal((await listFiles(sub.id)).length, 1)
  const escape = await g.init({ name: 'x.jpg', sizeBytes: JPEG.length, folderId: outside.id })
  assert.equal(escape.statusCode, 400)
  assert.equal(escape.json().error.code, 'INVALID_FOLDER')
  assert.equal((await g.init({ name: 'x.jpg', sizeBytes: JPEG.length, folderId: randomUUID() })).json().error.code, 'INVALID_FOLDER')
  assert.equal((await listFiles(outside.id)).length, 0)
  assert.equal((await listFiles(null)).length, 0)

  // The listing (what guests see) shows the new files; the owner sees the counter.
  const listing = (await g.get()).json()
  assert.equal(listing.files.length, 3)
  const links = (await owner.call('GET', `/api/v1/spaces/${DRIVE}/shares`)).json() as Array<{ id: string; uploadCount: number; lastUploadAt: string | null; allowUpload: boolean }>
  const mine = links.find((link) => link.id === share.id)
  assert.equal(mine?.uploadCount, 3)
  assert.ok(mine?.lastUploadAt)

  // The activity log names the uploader and the folder, as a share upload.
  const log = (await owner.call('GET', '/api/v1/activity')).json().entries as Array<{ action: string; actor: string; actorName: string | null; detail: string | null; count: number }>
  const uploads = log.filter((entry) => entry.action === 'upload' && entry.actor === 'share')
  assert.ok(uploads.some((entry) => entry.actorName === 'Kati Kovács' && entry.detail === 'Album'))
  await app.close()
})

test('every call re-checks the link: password, upload switch, revoke, folder moves and trash', async () => {
  const { app } = setup()
  await app.ready()
  const { owner, album, sub, outside, listFiles } = await ownerSetup(app)
  const share = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id, allowUpload: true, password: 'titok123' })).json().share
  const g = guest(app, share.token)
  assert.equal((await g.init({ name: 'x.jpg', sizeBytes: JPEG.length })).json().error.code, 'SHARE_PASSWORD_REQUIRED')
  const unlocked = await app.inject({ method: 'POST', url: `${g.base}/unlock`, payload: { password: 'titok123' }, headers: { origin: ORIGIN } })
  g.setCookie(cookiesOf(unlocked).join('; '))

  // Trashed while uploading: refused, and the file does not fall back to the drive root.
  const intoSub = await guestUpload(g, 'a.jpg', { folderId: sub.id })
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/trash`, { folderIds: [sub.id] })
  const gone = await intoSub.complete()
  assert.equal(gone.statusCode, 410, gone.body)
  assert.equal(gone.json().error.code, 'FOLDER_GONE')
  assert.equal((await listFiles(null)).length, 0)
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/restore`, { folderIds: [sub.id] })

  // Moved out of the shared folder while uploading: refused as well.
  const moving = await guestUpload(g, 'b.jpg', { folderId: sub.id })
  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/move`, { folderIds: [sub.id], targetFolderId: outside.id })).statusCode, 200)
  assert.equal((await moving.complete()).json().error.code, 'FOLDER_GONE')
  assert.equal((await listFiles(sub.id)).length, 0)

  // Uploads switched off mid-way: the next chunk and the completion are refused.
  const halted = await guestUpload(g, 'c.jpg')
  await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/shares/${share.id}`, { allowUpload: false })
  assert.equal((await g.complete(halted.id)).json().error.code, 'UPLOAD_DISABLED')
  assert.equal((await g.chunk(halted.id, 0, JPEG)).statusCode, 403)
  await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/shares/${share.id}`, { allowUpload: true })
  assert.equal((await g.complete(halted.id)).statusCode, 200)

  // A new password invalidates the old grant at once.
  const pending = await guestUpload(g, 'd.jpg')
  await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/shares/${share.id}`, { password: 'masik-jelszo' })
  assert.equal((await g.complete(pending.id)).json().error.code, 'SHARE_PASSWORD_REQUIRED')
  const again = await app.inject({ method: 'POST', url: `${g.base}/unlock`, payload: { password: 'masik-jelszo' }, headers: { origin: ORIGIN } })
  g.setCookie(cookiesOf(again).join('; '))

  // Revoked: the link is gone for uploads too.
  const last = await guestUpload(g, 'e.jpg')
  await owner.call('DELETE', `/api/v1/spaces/${DRIVE}/shares/${share.id}`)
  assert.equal((await g.complete(last.id)).statusCode, 404)
  assert.equal((await g.init({ name: 'f.jpg', sizeBytes: JPEG.length })).statusCode, 404)
  await app.close()
})

test('upload sessions are private to the link that started them', async () => {
  const { app } = setup()
  await app.ready()
  const { owner, album } = await ownerSetup(app)
  const shareA = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id, allowUpload: true })).json().share
  const shareB = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id, allowUpload: true })).json().share
  const a = guest(app, shareA.token)
  const b = guest(app, shareB.token)

  const started = await guestUpload(a, 'a.jpg')
  for (const call of [b.status(started.id), b.chunk(started.id, 0, JPEG), b.complete(started.id), b.cancel(started.id)]) assert.equal((await call).statusCode, 404)

  // The owner's own session is not reachable through a share either.
  const own = await app.inject({ method: 'POST', url: `/api/v1/spaces/${DRIVE}/uploads/init`, headers: owner.headers, payload: { name: 'own.jpg', sizeBytes: JPEG.length, folderId: album.id } })
  const ownId = own.json().upload.publicId as string
  assert.equal((await a.status(ownId)).statusCode, 404)
  assert.equal((await a.complete(ownId)).statusCode, 404)

  // A file request link sees neither.
  const request = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/requests`, { title: 'Kérés', folderId: album.id, imagesOnly: false })).json().request
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/public/requests/${request.token}/uploads/${started.id}`, headers: { origin: ORIGIN } })).statusCode, 404)

  // The link that started it can finish it.
  assert.equal((await started.complete()).statusCode, 200)
  await app.close()
})

test('one link cannot hold an unbounded number of uploads open', async () => {
  const { app } = setup()
  await app.ready()
  const { owner, album } = await ownerSetup(app)
  const share = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id, allowUpload: true })).json().share
  const g = guest(app, share.token)
  const ids: string[] = []
  for (let index = 0; index < 24; index += 1) {
    const init = await g.init({ name: `${index}.jpg`, sizeBytes: JPEG.length })
    assert.equal(init.statusCode, 201, init.body)
    ids.push(init.json().upload.publicId)
  }
  const blocked = await g.init({ name: 'too-many.jpg', sizeBytes: JPEG.length })
  assert.equal(blocked.statusCode, 429)
  assert.equal(blocked.json().error.code, 'TOO_MANY_UPLOADS')
  // Finishing or cancelling frees a slot.
  assert.equal((await g.cancel(ids[0])).statusCode, 200)
  assert.equal((await g.init({ name: 'fits.jpg', sizeBytes: JPEG.length })).statusCode, 201)
  await app.close()
})

test('file request links to a trashed folder stop instead of filling the drive root', async () => {
  const { app } = setup()
  await app.ready()
  const { owner, album, listFiles } = await ownerSetup(app)
  const request = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/requests`, { title: 'Képek', folderId: album.id })).json().request
  const base = `/api/v1/public/requests/${request.token}`
  const init = await app.inject({ method: 'POST', url: `${base}/uploads/init`, headers: { origin: ORIGIN }, payload: { name: 'a.jpg', sizeBytes: JPEG.length, mimeType: 'image/jpeg' } })
  const id = init.json().upload.publicId as string
  await app.inject({ method: 'PUT', url: `${base}/uploads/${id}/chunks/0`, headers: { origin: ORIGIN, 'content-type': 'application/octet-stream' }, payload: JPEG })
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/trash`, { folderIds: [album.id] })
  assert.equal((await app.inject({ method: 'POST', url: `${base}/uploads/${id}/complete`, headers: { origin: ORIGIN }, payload: {} })).statusCode, 404)
  assert.equal((await app.inject({ method: 'GET', url: base, headers: { origin: ORIGIN } })).statusCode, 404)
  assert.equal((await listFiles(null)).length, 0)
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/restore`, { folderIds: [album.id] })
  assert.equal((await app.inject({ method: 'POST', url: `${base}/uploads/${id}/complete`, headers: { origin: ORIGIN }, payload: {} })).statusCode, 200)
  await app.close()
})

test('the e-mail digest names share uploads without file names', () => {
  const mail = renderDigest([{ id: 1, actor: 'share', name: 'Kati', count: 3, requestTitle: 'Album', spaceName: 'Saját meghajtó', spaceKind: 'drive', startedAt: '2026-01-01T10:00:00Z', at: '2026-01-01T10:05:00Z' }], '')
  assert.match(mail.text, /Kati 3 fájlt töltött fel megosztó linken, a\(z\) „Album” mappába/)
  const vault = renderDigest([{ id: 2, actor: 'share', name: null, count: 1, requestTitle: 'Titkos', spaceName: 'Barnus', spaceKind: 'vault', startedAt: '2026-01-01T10:00:00Z', at: '2026-01-01T10:00:00Z' }], '')
  assert.ok(!vault.text.includes('Titkos'))
  assert.match(vault.text, /Valaki 1 fájlt töltött fel megosztó linken, a\(z\) Barnus mappába/)
})

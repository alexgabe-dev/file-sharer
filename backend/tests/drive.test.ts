import assert from 'node:assert/strict'
import test from 'node:test'
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { buildServer, cookieDomainFor } from '../src/server'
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

test('migration 007 keeps existing folders and file assignments intact', () => {
  const root = mkdtempSync(join(tmpdir(), 'migrate-'))
  const legacyDir = join(root, 'legacy-migrations')
  mkdirSync(legacyDir)
  const all = readdirSync(join(process.cwd(), 'backend/migrations')).filter((name) => name.endsWith('.sql')).sort()
  for (const name of all.filter((file) => file < '007')) copyFileSync(join(process.cwd(), 'backend/migrations', name), join(legacyDir, name))
  const db = openDatabase(join(root, 'test.db'))
  migrate(db, legacyDir)
  const now = new Date().toISOString()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run('s1', 'tok', 'Old', now, now)
  db.prepare('INSERT INTO folders (id, public_id, space_id, name, created_at) VALUES (?, ?, ?, ?, ?)').run('f1', 'pub-f1', 's1', 'Nyár', now)
  db.prepare("INSERT INTO files (id, public_id, space_id, folder_id, original_name, storage_key, mime_type, size_bytes, uploaded_at, status) VALUES ('file1', 'pub-file1', 's1', 'f1', 'a.jpg', 'objects/x', 'image/jpeg', 1, ?, 'ready')").run(now)
  db.prepare("INSERT INTO access_sessions (id, token_hash, created_at, expires_at, last_seen_at) VALUES ('sess', 'h', ?, ?, ?)").run(now, now, now)

  migrate(db, join(process.cwd(), 'backend/migrations'))
  const file = db.prepare('SELECT folder_id FROM files WHERE id = ?').get('file1') as { folder_id: string }
  assert.equal(file.folder_id, 'f1')
  const folder = db.prepare('SELECT public_id, parent_id, deleted_at FROM folders WHERE id = ?').get('f1') as { public_id: string; parent_id: string | null; deleted_at: string | null }
  assert.deepEqual(folder, { public_id: 'pub-f1', parent_id: null, deleted_at: null })
  // Existing shared-password sessions stay on the restricted legacy scope.
  assert.equal((db.prepare('SELECT scope FROM access_sessions WHERE id = ?').get('sess') as { scope: string }).scope, 'legacy')
  assert.equal(db.pragma('foreign_keys', { simple: true }), 1)
  db.close()
})

test('owner sees drive and a locked vault; legacy password sees only the vault', async () => {
  const { app } = setup()
  await app.ready()
  const owner = await loginAs(app, 'owner-pass')
  assert.equal(owner.role, 'owner')
  const spaces = (await owner.call('GET', '/api/v1/spaces')).json()
  assert.deepEqual(spaces.map((space: { kind: string; locked: boolean }) => [space.kind, space.locked]), [['drive', false], ['vault', true]])

  assert.equal((await owner.call('GET', `/api/v1/spaces/${VAULT}/files`)).statusCode, 423)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${VAULT}/unlock`, { password: 'owner-pass' })).statusCode, 401)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${VAULT}/unlock`, { password: 'barnus-pass' })).statusCode, 200)
  assert.equal((await owner.call('GET', `/api/v1/spaces/${VAULT}/files`)).statusCode, 200)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${VAULT}/lock`, {})).statusCode, 200)
  assert.equal((await owner.call('GET', `/api/v1/spaces/${VAULT}/files`)).statusCode, 423)

  const driveFile = await upload(app, owner.headers, DRIVE, { filename: 'secret.jpg', mimetype: 'image/jpeg', data: JPEG })

  const member = await loginAs(app, 'barnus-pass')
  assert.equal(member.role, 'member')
  assert.deepEqual((await member.call('GET', '/api/v1/spaces')).json().map((space: { kind: string }) => space.kind), ['vault'])
  assert.equal((await member.call('GET', `/api/v1/spaces/${VAULT}/files`)).statusCode, 200)
  // The drive is invisible to the shared password: 404, never 403.
  for (const url of [`/api/v1/spaces/${DRIVE}/files`, `/api/v1/spaces/${DRIVE}/files/${driveFile.id}/content`, `/api/v1/files/by-slug/${driveFile.slug}`]) {
    assert.equal((await member.call('GET', url)).statusCode, 404, url)
  }
  assert.equal((await member.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'x' })).statusCode, 404)
  assert.equal((await member.call('POST', `/api/v1/spaces/${VAULT}/shares`, { folderId: 'x' })).statusCode, 403)
  await app.close()
})

test('nested folders: create, rename, move with cycle protection, star, and zip with paths', async () => {
  const { app } = setup()
  await app.ready()
  const owner = await loginAs(app, 'owner-pass')
  const create = async (name: string, parentId?: string) => {
    const response = await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name, parentId })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().folder as { id: string; parentId: string | null }
  }
  const docs = await create('Docs')
  const y2024 = await create('2024', docs.id)
  const photos = await create('Photos')
  await create('2024', photos.id) // same name under another parent is fine
  assert.equal(y2024.parentId, docs.id)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: '2024', parentId: docs.id })).statusCode, 409)
  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'a/b' })).statusCode, 400)

  assert.equal((await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/folders/${docs.id}`, { parentId: y2024.id })).json().error.code, 'INVALID_MOVE')
  const renamed = await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/folders/${docs.id}`, { name: 'Dokumentumok', starred: true })
  assert.equal(renamed.json().folder.name, 'Dokumentumok')
  assert.equal(renamed.json().folder.starred, true)

  const file = await upload(app, owner.headers, DRIVE, { filename: 'notes.txt', mimetype: 'text/plain', data: Buffer.from('hello') }, y2024.id)
  assert.equal(file.mimeType, 'text/plain')
  const patched = await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/files/${file.id}`, { name: 'jegyzet.txt', starred: true })
  assert.equal(patched.json().file.name, 'jegyzet.txt')
  assert.equal(patched.json().file.starred, true)
  // Starring alone does not count as a modification.
  await new Promise((resolve) => setTimeout(resolve, 5))
  const starredOnly = await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/files/${file.id}`, { starred: false })
  assert.equal(starredOnly.json().file.updatedAt, patched.json().file.updatedAt)
  // Renaming onto an existing name in the same folder is refused.
  const sibling = await upload(app, owner.headers, DRIVE, { filename: 'masik.txt', mimetype: 'text/plain', data: Buffer.from('x') }, y2024.id)
  const clash = await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/files/${sibling.id}`, { name: 'jegyzet.txt' })
  assert.equal(clash.statusCode, 409)
  assert.equal(clash.json().error.code, 'FILE_EXISTS')
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/trash`, { ids: [sibling.id] })

  const moved = await owner.call('POST', `/api/v1/spaces/${DRIVE}/move`, { ids: [file.id], targetFolderId: photos.id })
  assert.equal(moved.statusCode, 200)
  const files = (await owner.call('GET', `/api/v1/spaces/${DRIVE}/files`)).json()
  assert.equal(files[0].folderId, photos.id)

  const zip = await owner.call('GET', `/api/v1/spaces/${DRIVE}/download?folderIds=${photos.id}`)
  assert.equal(zip.statusCode, 200)
  assert.ok(zip.rawPayload.includes(Buffer.from('Photos/jegyzet.txt')))
  await app.close()
})

test('trashing a folder takes its subtree; restore brings it back; purge removes binaries', async () => {
  const { app, root } = setup()
  await app.ready()
  const owner = await loginAs(app, 'owner-pass')
  const parent = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Parent' })).json().folder
  const child = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Child', parentId: parent.id })).json().folder
  const inChild = await upload(app, owner.headers, DRIVE, { filename: 'a.txt', mimetype: 'text/plain', data: Buffer.from('a') }, child.id)
  const separate = await upload(app, owner.headers, DRIVE, { filename: 'b.txt', mimetype: 'text/plain', data: Buffer.from('b') }, child.id)
  // b.txt was trashed on its own earlier; restoring the folder must not resurrect it.
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/trash`, { ids: [separate.id] })
  await new Promise((resolve) => setTimeout(resolve, 5))

  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/trash`, { folderIds: [parent.id] })).statusCode, 200)
  assert.equal((await owner.call('GET', `/api/v1/spaces/${DRIVE}/folders`)).json().length, 0)
  assert.equal((await owner.call('GET', `/api/v1/spaces/${DRIVE}/files`)).json().length, 0)
  assert.deepEqual((await owner.call('GET', `/api/v1/spaces/${DRIVE}/trash/folders`)).json().map((folder: { id: string }) => folder.id), [parent.id])
  // Only top-level trash items are listed: files in a trashed folder come back with it.
  assert.deepEqual((await owner.call('GET', `/api/v1/spaces/${DRIVE}/trash`)).json().map((file: { id: string }) => file.id), [])
  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'X', parentId: child.id })).statusCode, 400)

  await owner.call('POST', `/api/v1/spaces/${DRIVE}/restore`, { folderIds: [parent.id] })
  assert.equal((await owner.call('GET', `/api/v1/spaces/${DRIVE}/folders`)).json().length, 2)
  assert.deepEqual((await owner.call('GET', `/api/v1/spaces/${DRIVE}/files`)).json().map((file: { id: string }) => file.id), [inChild.id])

  await owner.call('POST', `/api/v1/spaces/${DRIVE}/trash`, { folderIds: [parent.id] })
  const purge = await owner.call('DELETE', `/api/v1/spaces/${DRIVE}/trash`, { all: true })
  assert.equal(purge.statusCode, 200)
  assert.equal(purge.json().deleted, 2)
  assert.deepEqual(readdirSync(join(root, 'objects')), [])
  await app.close()
})

test('any file type is accepted but only ever served as a sandboxed attachment', async () => {
  const { app } = setup()
  await app.ready()
  const owner = await loginAs(app, 'owner-pass')
  const html = await upload(app, owner.headers, DRIVE, { filename: 'evil.html', mimetype: 'text/html', data: Buffer.from('<script>alert(1)</script>') })
  assert.equal(html.mimeType, 'application/octet-stream')
  const content = await owner.call('GET', `/api/v1/spaces/${DRIVE}/files/${html.id}/content`)
  assert.equal(content.headers['content-type'], 'application/octet-stream')
  assert.match(String(content.headers['content-disposition']), /^attachment/)
  assert.match(String(content.headers['content-security-policy']), /sandbox/)
  assert.match(String(content.headers['x-robots-tag']), /noindex/)
  assert.equal(content.headers['referrer-policy'], 'no-referrer')
  const robots = await app.inject({ method: 'GET', url: '/robots.txt' })
  assert.match(robots.body, /Disallow: \//)
  await app.close()
})

test('public share links: scope, password, expiry, revoke, and download switch', async () => {
  const { app } = setup()
  await app.ready()
  const owner = await loginAs(app, 'owner-pass')
  const album = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Album' })).json().folder
  const inside = await upload(app, owner.headers, DRIVE, { filename: 'in.jpg', mimetype: 'image/jpeg', data: JPEG }, album.id)
  const outside = await upload(app, owner.headers, DRIVE, { filename: 'out.jpg', mimetype: 'image/jpeg', data: JPEG })

  const created = await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id, expiresInDays: 7 })
  assert.equal(created.statusCode, 201, created.body)
  const share = created.json().share
  const anon = (url: string, extra: Record<string, string> = {}) => app.inject({ method: 'GET', url, headers: { origin: ORIGIN, ...extra } })

  const meta = await anon(`/api/v1/public/shares/${share.token}`)
  assert.equal(meta.statusCode, 200, meta.body)
  assert.equal(meta.json().share.name, 'Album')
  assert.deepEqual(meta.json().files.map((file: { id: string }) => file.id), [inside.id])
  assert.equal(meta.json().files[0].slug, undefined)
  assert.equal((await anon(`/api/v1/public/shares/${share.token}/files/${inside.id}/content`)).statusCode, 200)
  assert.equal((await anon(`/api/v1/public/shares/${share.token}/files/${outside.id}/content`)).statusCode, 404)
  assert.equal((await anon(`/api/v1/spaces/${DRIVE}/files`)).statusCode, 401)
  assert.equal((await anon(`/api/v1/public/shares/${share.token}/download`)).statusCode, 200)

  // Password protection with an HttpOnly grant cookie.
  await owner.call('PATCH', `/api/v1/spaces/${DRIVE}/shares/${share.id}`, { password: 'titok123', allowDownload: false })
  assert.equal((await anon(`/api/v1/public/shares/${share.token}`)).json().error.code, 'SHARE_PASSWORD_REQUIRED')
  const wrong = await app.inject({ method: 'POST', url: `/api/v1/public/shares/${share.token}/unlock`, payload: { password: 'nope' }, headers: { origin: ORIGIN } })
  assert.equal(wrong.statusCode, 401)
  const unlocked = await app.inject({ method: 'POST', url: `/api/v1/public/shares/${share.token}/unlock`, payload: { password: 'titok123' }, headers: { origin: ORIGIN } })
  assert.equal(unlocked.statusCode, 200)
  const grant = { cookie: cookiesOf(unlocked).join('; ') }
  assert.equal((await anon(`/api/v1/public/shares/${share.token}`, grant)).statusCode, 200)
  assert.equal((await anon(`/api/v1/public/shares/${share.token}/download`, grant)).json().error.code, 'DOWNLOAD_DISABLED')
  assert.equal((await anon(`/api/v1/public/shares/${share.token}/files/${inside.id}/content?download=1`, grant)).statusCode, 403)
  assert.equal((await anon(`/api/v1/public/shares/${share.token}/files/${inside.id}/content`, grant)).statusCode, 403)

  // Trashing the target, revoking, or expiring makes the link indistinguishable from an unknown one.
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/trash`, { folderIds: [album.id] })
  assert.equal((await anon(`/api/v1/public/shares/${share.token}`, grant)).statusCode, 404)
  await owner.call('POST', `/api/v1/spaces/${DRIVE}/restore`, { folderIds: [album.id] })
  assert.equal((await anon(`/api/v1/public/shares/${share.token}`, grant)).statusCode, 200)
  // Browsers send DELETE with a JSON content type and an empty body.
  const revoked = await app.inject({ method: 'DELETE', url: `/api/v1/spaces/${DRIVE}/shares/${share.id}`, headers: { ...owner.headers, 'content-type': 'application/json' } })
  assert.equal(revoked.statusCode, 200, revoked.body)
  assert.equal((await anon(`/api/v1/public/shares/${share.token}`, grant)).statusCode, 404)

  const fileShare = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { fileId: outside.id, expiresInDays: 0.000001 })).json().share
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal((await anon(`/api/v1/public/shares/${fileShare.token}`)).statusCode, 404)
  assert.equal((await anon('/api/v1/public/shares/not-a-real-token-at-all')).statusCode, 404)
  await app.close()
})

test('cookie domain follows the request host', () => {
  const configured = '.barnus.vizitor.hu,.tarhely.vizitor.hu'
  assert.equal(cookieDomainFor(configured, 'api.tarhely.vizitor.hu'), '.tarhely.vizitor.hu')
  assert.equal(cookieDomainFor(configured, 'api.barnus.vizitor.hu:443'), '.barnus.vizitor.hu')
  assert.equal(cookieDomainFor(configured, 'evil.example'), undefined)
  assert.equal(cookieDomainFor('', 'localhost:3001'), undefined)
})


test('moving between the drive and a protected folder carries the subtree and revokes links', async (t) => {
  const { app } = setup()
  t.after(() => app.close())
  const owner = await loginAs(app, 'owner-pass')
  const member = await loginAs(app, 'barnus-pass')
  const album = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Album' })).json().folder
  const inner = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/folders`, { name: 'Belső', parentId: album.id })).json().folder
  const deep = await upload(app, owner.headers, DRIVE, { filename: 'deep.jpg', mimetype: 'image/jpeg', data: JPEG }, inner.id)
  const loose = await upload(app, owner.headers, DRIVE, { filename: 'loose.jpg', mimetype: 'image/jpeg', data: JPEG })
  const share = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { folderId: album.id })).json().share
  const fileShare = (await owner.call('POST', `/api/v1/spaces/${DRIVE}/shares`, { fileId: loose.id })).json().share
  const anon = (url: string) => app.inject({ method: 'GET', url, headers: { origin: ORIGIN } })
  assert.equal((await anon(`/api/v1/public/shares/${share.token}`)).statusCode, 200)

  const body = { folderIds: [album.id], ids: [loose.id], targetSpace: VAULT, targetFolderId: null }
  assert.equal((await owner.call('POST', `/api/v1/spaces/${DRIVE}/move`, body)).statusCode, 423, 'locked target')
  assert.equal((await member.call('POST', `/api/v1/spaces/${VAULT}/move`, { ids: [], folderIds: [], targetSpace: DRIVE })).statusCode, 400)
  await owner.call('POST', `/api/v1/spaces/${VAULT}/unlock`, { password: 'barnus-pass' })
  const moved = await owner.call('POST', `/api/v1/spaces/${DRIVE}/move`, body)
  assert.equal(moved.statusCode, 200, moved.body)
  assert.equal(moved.json().moved, 2)
  assert.equal(moved.json().revokedLinks, 2)

  // Gone from the drive, whole tree present in the vault, the deep file still readable there.
  assert.equal((await owner.call('GET', `/api/v1/spaces/${DRIVE}/files/${deep.id}`)).statusCode, 404)
  const vaultFolders = (await owner.call('GET', `/api/v1/spaces/${VAULT}/folders`)).json().map((folder: { name: string }) => folder.name).sort()
  assert.deepEqual(vaultFolders, ['Album', 'Belső'])
  assert.equal((await owner.call('GET', `/api/v1/spaces/${VAULT}/files/${deep.id}/content`)).statusCode, 200)
  assert.equal((await anon(`/api/v1/public/shares/${share.token}`)).statusCode, 404)
  assert.equal((await anon(`/api/v1/public/shares/${fileShare.token}`)).statusCode, 404)

  // The shared password may not move things out of its space to the owner's drive.
  const back = { folderIds: [album.id], ids: [], targetSpace: DRIVE }
  assert.equal((await member.call('POST', `/api/v1/spaces/${VAULT}/move`, back)).statusCode, 403)
  const returned = await owner.call('POST', `/api/v1/spaces/${VAULT}/move`, { ...back, targetFolderId: null })
  assert.equal(returned.statusCode, 200, returned.body)
  assert.equal(returned.json().revokedLinks, 0)
  assert.equal((await owner.call('GET', `/api/v1/spaces/${DRIVE}/files/${deep.id}`)).statusCode, 200)
})

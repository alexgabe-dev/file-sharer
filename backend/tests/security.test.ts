import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { contentDisposition, canPreviewInline } from '../src/security/media'
import { parseRange } from '../src/security/range'
import { detectFileType } from '../src/security/upload'
import { FileStorage } from '../src/storage/file-storage'
import { buildServer } from '../src/server'
import { openDatabase } from '../src/db/database'
import { migrate } from '../src/db/migrate'

test('range parser handles valid, suffix, and invalid ranges', () => {
  assert.deepEqual(parseRange('bytes=2-5', 10), { start: 2, end: 5 })
  assert.deepEqual(parseRange('bytes=-3', 10), { start: 7, end: 9 })
  assert.throws(() => parseRange('bytes=12-20', 10), RangeError)
})

test('storage rejects traversal and disposition removes header controls', () => {
  const root = mkdtempSync(join(tmpdir(), 'shared-files-')); const storage = new FileStorage(root)
  assert.throws(() => storage.resolveInternalPath('../secret'), /Invalid storage key/)
  assert.equal(contentDisposition('bad\r\nname.jpg', true), `inline; filename="bad__name.jpg"; filename*=UTF-8''bad__name.jpg`)
  const hungarian = contentDisposition('Ligetfalu - megbízási szerződés (v2).pdf', false)
  assert.equal(hungarian, `attachment; filename="Ligetfalu - megbizasi szerzodes (v2).pdf"; filename*=UTF-8''Ligetfalu%20-%20megb%C3%ADz%C3%A1si%20szerz%C5%91d%C3%A9s%20%28v2%29.pdf`)
  assert.ok(/^[\x20-\x7e]*$/.test(hungarian))
  assert.match(contentDisposition('árvíztűrő 名前.txt', false), /filename="arvizturo __.txt"/)
  assert.equal(canPreviewInline('image/svg+xml'), false)
})

test('signature detection identifies supported file families', () => {
  assert.equal(detectFileType(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'image/jpeg')
  assert.equal(detectFileType(Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex')])), 'image/png')
  assert.equal(detectFileType(Buffer.from('GIF89a')), 'image/gif')
  assert.equal(detectFileType(Buffer.from('\u0000\u0000\u0000\u0000ftypisom')), 'video/mp4')
  assert.equal(detectFileType(Buffer.from('RIFF\u0000\u0000\u0000\u0000WEBP')), 'image/webp')
  assert.equal(detectFileType(Buffer.from('hello world')), null)
})

test('signature detection recognises SVG, TIFF, BMP, ICO, AVIF and AVI', () => {
  assert.equal(detectFileType(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>')), 'image/svg+xml')
  assert.equal(detectFileType(Buffer.from('\uFEFF<?xml version="1.0"?>\n<!-- Generator: Adobe Illustrator -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x.dtd" [ <!ENTITY a "b"> ]>\n<svg width="1">')), 'image/svg+xml')
  assert.equal(detectFileType(Buffer.from('<html><svg></svg></html>')), null)
  assert.equal(detectFileType(Buffer.from('notes about <svg> tags')), null)
  assert.equal(detectFileType(Buffer.from([0x49, 0x49, 0x2a, 0x00, 8, 0, 0, 0])), 'image/tiff')
  assert.equal(detectFileType(Buffer.from([0x4d, 0x4d, 0x00, 0x2a, 0, 0, 0, 8])), 'image/tiff')
  const bmp = Buffer.alloc(54); bmp.write('BM', 0, 'latin1'); bmp.writeUInt32LE(40, 14)
  assert.equal(detectFileType(bmp), 'image/bmp')
  const notBmp = Buffer.alloc(54); notBmp.write('BMW engine notes', 0, 'latin1')
  assert.equal(detectFileType(notBmp), null)
  const ico = Buffer.alloc(22); ico[2] = 1; ico[4] = 1
  assert.equal(detectFileType(ico), 'image/x-icon')
  assert.equal(detectFileType(Buffer.from('\u0000\u0000\u0000\u001cftypavif')), 'image/avif')
  assert.equal(detectFileType(Buffer.from('RIFF\u0000\u0000\u0000\u0000AVI LIST')), 'video/x-msvideo')
  assert.equal(canPreviewInline('image/bmp'), true)
  assert.equal(canPreviewInline('video/quicktime'), true)
  assert.equal(canPreviewInline('audio/mpeg'), true)
  assert.equal(canPreviewInline('image/tiff'), false)
})

test('API enforces token, ownership, CORS, and byte ranges', async () => {
  const root = mkdtempSync(join(tmpdir(), 'shared-files-'))
  const databasePath = join(root, 'test.db')
  const db = openDatabase(databasePath)
  migrate(db, join(process.cwd(), 'backend/migrations'))
  mkdirSync(join(root, 'objects'))
  writeFileSync(join(root, 'objects/testbin'), 'abcdefghij')
  const now = new Date().toISOString(); const spaceId = randomUUID(); const fileId = randomUUID()
  db.prepare('INSERT INTO shared_spaces (id, public_token, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)').run(spaceId, 'test-token', 'Test', now, now)
  db.prepare('INSERT INTO files (id, public_id, space_id, folder_id, original_name, storage_key, mime_type, size_bytes, uploaded_at, status) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)').run(randomUUID(), fileId, spaceId, 'test.bin', 'objects/testbin', 'video/mp4', 10, now, 'ready')
  db.close()
  const app = buildServer({ databasePath, storageRoot: root, frontendOrigins: ['https://frontend.example'], logLevel: 'silent', authDisabled: true }); await app.ready()
  assert.equal((await app.inject('/api/v1/spaces/nope')).statusCode, 404)
  const response = await app.inject({ url: `/api/v1/spaces/test-token/files/${fileId}/content`, headers: { range: 'bytes=2-5', origin: 'https://frontend.example' } })
  assert.equal(response.statusCode, 206); assert.equal(response.body, 'cdef'); assert.equal(response.headers['access-control-allow-origin'], 'https://frontend.example')
  assert.equal((await app.inject({ url: `/api/v1/spaces/test-token/files/${randomUUID()}/content` })).statusCode, 404)
  assert.equal((await app.inject({ url: `/api/v1/spaces/test-token/files/${fileId}/content`, headers: { range: 'bytes=99-100' } })).statusCode, 416)
  await app.close()
})

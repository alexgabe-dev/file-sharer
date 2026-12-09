import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { PassThrough } from 'node:stream'
import archiver from 'archiver'
import { buildServer } from '../src/server'
import { ftsQuery, type TextIndex } from '../src/search/text-index'

const ORIGIN = 'https://frontend.example'
const DRIVE = 'drive-token-0123456789'

type App = ReturnType<typeof buildServer>

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'search-'))
  return buildServer({ databasePath: join(root, 'test.db'), storageRoot: root, frontendOrigins: [ORIGIN], logLevel: 'silent', ownerPassword: 'owner-pass', driveSpaceToken: DRIVE, authRateLimitMax: 100 })
}

async function owner(app: App) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password: 'owner-pass' }, headers: { origin: ORIGIN } })
  const cookies = ([] as string[]).concat(response.headers['set-cookie'] as string | string[]).map((cookie) => cookie.split(';')[0])
  const csrf = cookies.find((cookie) => cookie.startsWith('barnus_csrf='))?.slice('barnus_csrf='.length) ?? ''
  const headers = { cookie: cookies.join('; '), 'x-csrf-token': csrf, origin: ORIGIN }
  const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) })
  const upload = async (filename: string, mimetype: string, data: Buffer) => {
    const boundary = `----b${randomUUID().replace(/-/g, '')}`
    const payload = Buffer.concat([Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mimetype}\r\n\r\n`), data, Buffer.from(`\r\n--${boundary}--\r\n`)])
    const response = await app.inject({ method: 'POST', url: `/api/v1/spaces/${DRIVE}/files`, headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload })
    assert.equal(response.statusCode, 201, response.body)
    return response.json().file as { id: string }
  }
  return { call, upload }
}

async function docx(paragraphs: string[]) {
  const archive = archiver('zip')
  const out = new PassThrough()
  const chunks: Buffer[] = []
  out.on('data', (chunk: Buffer) => chunks.push(chunk))
  const ended = new Promise((resolve) => out.on('end', resolve))
  archive.pipe(out)
  archive.append('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', { name: '[Content_Types].xml' })
  archive.append(`<w:document xmlns:w="x"><w:body>${paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('')}</w:body></w:document>`, { name: 'word/document.xml' })
  await archive.finalize()
  await ended
  return Buffer.concat(chunks)
}

function pdf(text: string) {
  const stream = `BT /F1 18 Tf 50 750 Td (${text}) Tj ET`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  objects.forEach((object, index) => { offsets.push(body.length); body += `${index + 1} 0 obj\n${object}\nendobj\n` })
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(body, 'latin1')
}

const indexOf = (app: App) => (app as unknown as { textIndex: TextIndex }).textIndex
// eslint-disable-next-line no-control-regex -- the snippet markers are control characters
const MARKED = /\u0002([^\u0003]+)\u0003/g

test('ftsQuery: every word as a quoted prefix, FTS syntax neutralised', () => {
  assert.equal(ftsQuery('Ligetfalu fizetési határidő'), '"Ligetfalu"* "fizetési"* "határidő"*')
  assert.equal(ftsQuery('"a" OR b* NEAR(c)'), '"a"* "OR"* "b"* "NEAR"* "c"*')
  assert.equal(ftsQuery('  -- !!'), null)
})

test('content search: Word, PDF and text files by their content, accents and case ignored', async () => {
  const app = setup()
  const { call, upload } = await owner(app)
  const contract = await upload('Ligetfalu_szerzodes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', await docx([
    'Vállalkozási szerződés',
    'A Megrendelő a számlát a kézhezvételtől számított 8 napon belül fizeti meg. Fizetési határidő: 8 nap.',
  ]))
  const offer = await upload('ajanlat.pdf', 'application/pdf', pdf('Arajanlat webshop 2026 osszesen 450000 Ft'))
  const notes = await upload('jegyzetek.md', 'text/markdown', Buffer.from('# Teendők\n- Ligetfalu: logó véglegesítése\n'))
  await upload('kep.jpg', 'image/jpeg', Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]))
  await indexOf(app).waitUntilIdle()

  const search = async (q: string) => {
    const response = await call('GET', `/api/v1/spaces/${DRIVE}/search?q=${encodeURIComponent(q)}`)
    assert.equal(response.statusCode, 200, response.body)
    return response.json().results as Array<{ fileId: string; snippet: string | null }>
  }

  // Words from the name and from the text together; no accents typed; word prefixes.
  const hits = await search('ligetfalu fizetesi hatarido')
  assert.deepEqual(hits.map((hit) => hit.fileId), [contract.id])
  assert.deepEqual([...String(hits[0].snippet).matchAll(MARKED)].map((match) => match[1]), ['Fizetési', 'határidő'])

  assert.deepEqual((await search('Ligetfalu')).map((hit) => hit.fileId).sort(), [contract.id, notes.id].sort())
  assert.deepEqual((await search('árajánlat webshop')).map((hit) => hit.fileId), [offer.id])
  assert.deepEqual((await search('450000')).map((hit) => hit.fileId), [offer.id])
  assert.deepEqual(await search('nincs ilyen szó'), [])

  // Images are looked at once and skipped; nothing failed.
  const stats = Object.fromEntries(indexOf(app).stats().map((row) => [row.status, row.count]))
  assert.deepEqual(stats, { ok: 3, skipped: 1 })

  // Renaming updates the indexed name; deleting forever removes the text.
  assert.equal((await call('PATCH', `/api/v1/spaces/${DRIVE}/files/${notes.id}`, { name: 'teendok-marcius.md' })).statusCode, 200)
  assert.deepEqual((await search('marcius')).map((hit) => hit.fileId), [notes.id])
  assert.equal((await call('POST', `/api/v1/spaces/${DRIVE}/trash`, { ids: [contract.id] })).statusCode, 200)
  assert.equal((await search('fizetesi')).length, 1, 'trashed files are still found (the client shows them in the Trash)')
  assert.equal((await call('DELETE', `/api/v1/spaces/${DRIVE}/trash`, { ids: [contract.id] })).statusCode, 200)
  assert.deepEqual(await search('fizetesi'), [])

  assert.equal((await call('GET', `/api/v1/spaces/${DRIVE}/search?q=a`)).statusCode, 400)
  await app.close()
})

test('content search: needs access to the space', async () => {
  const app = setup()
  const response = await app.inject({ method: 'GET', url: `/api/v1/spaces/${DRIVE}/search?q=szerzodes`, headers: { origin: ORIGIN } })
  assert.equal(response.statusCode, 401)
  await app.close()
})

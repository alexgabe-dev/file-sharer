import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import archiver from 'archiver'
import { buildServer } from '../src/server'

const ORIGIN = 'https://tarhely.example'
const DRIVE = 'drive-token-0123456789'
const REDIRECT = 'https://chat.example/oauth/callback'

type App = ReturnType<typeof buildServer>

function setup(overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'mcp-'))
  const app = buildServer({
    databasePath: join(root, 'test.db'), storageRoot: root, frontendOrigins: [ORIGIN], logLevel: 'silent',
    ownerPassword: 'owner-pass', driveSpaceToken: DRIVE, authRateLimitMax: 100, mcpEnabled: true, mcpPublicUrl: 'https://api.example',
    ...overrides,
  })
  return app
}

async function ownerApi(app: App) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password: 'owner-pass' }, headers: { origin: ORIGIN } })
  const cookies = ([] as string[]).concat(response.headers['set-cookie'] as string | string[]).map((cookie) => cookie.split(';')[0])
  const csrf = cookies.find((cookie) => cookie.startsWith('barnus_csrf='))?.slice('barnus_csrf='.length) ?? ''
  const headers = { cookie: cookies.join('; '), 'x-csrf-token': csrf, origin: ORIGIN }
  return (method: 'GET' | 'POST' | 'DELETE', url: string, payload?: Record<string, unknown>) => app.inject({ method, url, headers, ...(payload ? { payload } : {}) })
}

const form = (fields: Record<string, string>) => ({ payload: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })

/** Register a client and walk the approval page; returns tokens. */
type Connection = { approved: { statusCode: number; body: string }; clientId: string; code?: string; verifier?: string; access_token?: string; refresh_token?: string; scope?: string }

async function connect(app: App, options: { access?: 'read' | 'write'; vaults?: Record<string, string>; password?: string; badVerifier?: boolean } = {}): Promise<Connection> {
  const registered = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'ChatGPT', redirect_uris: [REDIRECT] } })
  assert.equal(registered.statusCode, 201, registered.body)
  const clientId = registered.json().client_id as string
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'xyz', scope: 'files:read files:write' }
  const page = await app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(params)}` })
  assert.equal(page.statusCode, 200)
  assert.match(page.body, /ChatGPT/)
  assert.match(String(page.headers['content-security-policy']), /form-action 'self' https:\/\/chat\.example/)
  const fields: Record<string, string> = { ...params, decision: 'allow', access: options.access ?? 'write', password: options.password ?? 'owner-pass' }
  for (const [token, password] of Object.entries(options.vaults ?? {})) { fields[`vault_${token}`] = 'on'; fields[`vault_password_${token}`] = password }
  const approved = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form(fields) })
  if (approved.statusCode !== 302) return { approved, clientId }
  const location = new URL(String(approved.headers.location))
  assert.equal(location.origin + location.pathname, REDIRECT)
  assert.equal(location.searchParams.get('state'), 'xyz')
  const code = location.searchParams.get('code') ?? ''
  const tokens = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: options.badVerifier ? randomBytes(32).toString('base64url') : verifier, client_id: clientId, redirect_uri: REDIRECT }) })
  if (options.badVerifier) { assert.equal(tokens.json().error, 'invalid_grant'); return { approved, clientId } }
  assert.equal(tokens.statusCode, 200, tokens.body)
  return { approved, clientId, code, verifier, ...(tokens.json() as { access_token: string; refresh_token: string; scope: string }) }
}

function mcpClient(app: App, token: string) {
  let id = 0
  const rpc = async (method: string, params: Record<string, unknown> = {}) => {
    const response = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: ++id, method, params } })
    return response
  }
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const response = await rpc('tools/call', { name, arguments: args })
    assert.equal(response.statusCode, 200, response.body)
    const result = response.json().result as { content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>; isError?: boolean }
    const text = result.content.find((part) => part.type === 'text')?.text ?? ''
    let data: Record<string, unknown> = {}
    try { data = JSON.parse(text) } catch { /* error text */ }
    return { result, text, data, isError: Boolean(result.isError) }
  }
  return { rpc, tool }
}

async function docx(text: string) {
  const archive = archiver('zip')
  const out = new PassThrough()
  const chunks: Buffer[] = []
  out.on('data', (chunk: Buffer) => chunks.push(chunk))
  const ended = new Promise((resolve) => out.on('end', resolve))
  archive.pipe(out)
  archive.append('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>', { name: '[Content_Types].xml' })
  archive.append(`<w:document xmlns:w="x"><w:body><w:p><w:r><w:t>${text}</w:t></w:r></w:p><w:p><w:r><w:t>Második bekezdés &amp; vége</w:t></w:r></w:p></w:body></w:document>`, { name: 'word/document.xml' })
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

test('MCP discovery: metadata, 401 with resource pointer, off by default', async () => {
  const app = setup()
  const resource = await app.inject({ method: 'GET', url: '/.well-known/oauth-protected-resource/mcp' })
  assert.equal(resource.json().resource, 'https://api.example/mcp')
  assert.deepEqual(resource.json().authorization_servers, ['https://api.example'])
  const server = await app.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })
  assert.equal(server.json().registration_endpoint, 'https://api.example/oauth/register')
  assert.deepEqual(server.json().code_challenge_methods_supported, ['S256'])
  const anonymous = await app.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } })
  assert.equal(anonymous.statusCode, 401)
  assert.match(String(anonymous.headers['www-authenticate']), /resource_metadata="https:\/\/api\.example\/\.well-known\/oauth-protected-resource\/mcp"/)
  const bad = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: 'Bearer nope' }, payload: { jsonrpc: '2.0', id: 1, method: 'initialize' } })
  assert.equal(bad.statusCode, 401)
  // Registration only accepts https or loopback redirects.
  const http = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['http://evil.example/cb'] } })
  assert.equal(http.statusCode, 400)
  const loopback = await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: ['http://localhost:7777/oauth/callback'] } })
  assert.equal(loopback.statusCode, 201)
  await app.close()

  const off = setup({ mcpEnabled: false })
  assert.equal((await off.inject({ method: 'POST', url: '/mcp', payload: {} })).statusCode, 401) // cookie auth: not a route anyone can use
  assert.equal((await off.inject({ method: 'GET', url: '/.well-known/oauth-authorization-server' })).statusCode, 401)
  await off.close()
})

test('MCP approval: owner password and vault passwords are checked, PKCE and single-use codes', async () => {
  const app = setup()
  const owner = await ownerApi(app)
  const vault = (await owner('POST', '/api/v1/spaces', { name: 'Szerződések', password: 'vault-pass' })).json().space.token as string

  const wrong = await connect(app, { password: 'nope' })
  assert.equal(wrong.approved.statusCode, 400)
  assert.match(wrong.approved.body, /Hibás tulajdonosi jelszó/)
  const wrongVault = await connect(app, { vaults: { [vault]: 'nope' } })
  assert.equal(wrongVault.approved.statusCode, 400)
  assert.match(wrongVault.approved.body, /Hibás jelszó: Szerződések/)

  // Unknown client or redirect: an error page, never a redirect.
  const unknown = await app.inject({ method: 'GET', url: '/oauth/authorize?client_id=x&redirect_uri=https://evil.example/' })
  assert.equal(unknown.statusCode, 200)
  assert.match(unknown.body, /Ismeretlen alkalmazás/)

  // Denying sends the user back with access_denied.
  const registered = (await app.inject({ method: 'POST', url: '/oauth/register', payload: { redirect_uris: [REDIRECT] } })).json()
  const denied = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form({ response_type: 'code', client_id: registered.client_id, redirect_uri: REDIRECT, code_challenge: 'a'.repeat(43), code_challenge_method: 'S256', state: 's', decision: 'deny' }) })
  assert.equal(denied.statusCode, 302)
  assert.match(String(denied.headers.location), /error=access_denied/)

  const ok = await connect(app, { vaults: { [vault]: 'vault-pass' } })
  assert.ok(ok.access_token)
  // The code cannot be used again; trying ends the connection it started.
  const again = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code: ok.code!, code_verifier: ok.verifier!, client_id: ok.clientId }) })
  assert.equal(again.json().error, 'invalid_grant')
  assert.equal((await mcpClient(app, ok.access_token!).rpc('ping')).statusCode, 401)

  // A wrong PKCE verifier gets no tokens.
  const stolen = await connect(app, { badVerifier: true })
  assert.equal(stolen.access_token, undefined)
  await app.close()
})

test('MCP tools: browse, read, organise, links, vault access, read-only and revocation', async () => {
  const app = setup()
  const owner = await ownerApi(app)
  const vault = (await owner('POST', '/api/v1/spaces', { name: 'Szerződések', password: 'vault-pass' })).json().space.token as string
  const closed = (await owner('POST', '/api/v1/spaces', { name: 'Családi album', password: 'album-pass' })).json().space.token as string
  const conn = await connect(app, { vaults: { [vault]: 'vault-pass' } })
  const { rpc, tool } = mcpClient(app, conn.access_token!)

  const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
  assert.equal(init.json().result.protocolVersion, '2025-06-18')
  assert.equal(init.json().result.serverInfo.name, 'vizitor-tarhely')
  const notification = await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${conn.access_token}` }, payload: { jsonrpc: '2.0', method: 'notifications/initialized' } })
  assert.equal(notification.statusCode, 202)
  const tools = (await rpc('tools/list')).json().result.tools as Array<{ name: string; annotations: { readOnlyHint: boolean } }>
  assert.ok(tools.some((item) => item.name === 'move' && !item.annotations.readOnlyHint))
  assert.ok(!tools.some((item) => /purge|empty/.test(item.name)))

  // Spaces: the drive and the vault opened on the approval page; the other vault stays locked.
  const spaces = (await tool('list_spaces')).data.spaces as Array<{ name: string; accessible: boolean }>
  assert.deepEqual(spaces.map((space) => [space.name, space.accessible]), [['Saját meghajtó', true], ['Szerződések', true], ['Családi album', false]])
  assert.match((await tool('list_folder', { space: 'Családi album' })).text, /not given access/)
  assert.ok(closed)

  // Folders and files.
  const created = await tool('create_folder', { path: '/Ügyfelek/ACME/01 Bekért anyagok' })
  assert.equal(created.data.path, '/Ügyfelek/ACME/01 Bekért anyagok')
  assert.equal(created.data.created, 3)
  const note = await tool('upload_file', { folder: '/Ügyfelek/ACME', name: 'brief.md', content: '# ACME brief\nHatáridő: március 31.' })
  assert.equal(note.data.uploaded && (note.data.uploaded as { path: string }).path, '/Ügyfelek/ACME/brief.md')
  await tool('upload_file', { folder: '/', name: 'szerzodes-acme.docx', content: (await docx('ACME webfejlesztési szerződés')).toString('base64'), encoding: 'base64' })
  await tool('upload_file', { folder: '/', name: 'ajanlat.pdf', content: pdf('Arajanlat ACME 2026').toString('base64'), encoding: 'base64' })

  const listing = await tool('list_folder', { path: '/Ügyfelek/ACME' })
  assert.deepEqual((listing.data.folders as Array<{ name: string }>).map((item) => item.name), ['01 Bekért anyagok'])
  assert.deepEqual((listing.data.files as Array<{ name: string }>).map((item) => item.name), ['brief.md'])

  // Accent-insensitive search over names and paths.
  const found = await tool('search', { query: 'ugyfelek brief' })
  assert.equal(found.data.count, 1)

  // ...and over the text of Word, PDF and text files, with an excerpt.
  await (app as unknown as { textIndex: { waitUntilIdle: () => Promise<void> } }).textIndex.waitUntilIdle()
  const inWord = await tool('search', { query: 'webfejlesztesi szerzodes' })
  const wordHit = (inWord.data.results as Array<{ name: string; matchedIn?: string; excerpt?: string }>)[0]
  assert.equal(wordHit.name, 'szerzodes-acme.docx')
  assert.equal(wordHit.matchedIn, 'content')
  assert.match(String(wordHit.excerpt), /«webfejlesztési» «szerződés»/)
  assert.deepEqual(((await tool('search', { query: 'marcius hatarido' })).data.results as Array<{ name: string }>).map((item) => item.name), ['brief.md'])

  // Reading text, Word and PDF.
  assert.match(String((await tool('read_file', { path: '/ügyfelek/acme/brief.md' })).data.text), /Határidő: március 31\./)
  const word = await tool('read_file', { path: '/szerzodes-acme.docx' })
  assert.match(String(word.data.text), /ACME webfejlesztési szerződés\nMásodik bekezdés & vége/)
  const pdfRead = await tool('read_file', { path: '/ajanlat.pdf' })
  assert.match(String(pdfRead.data.text), /Arajanlat ACME 2026/)
  assert.equal(pdfRead.data.pages, 1)

  // Rename, move into the vault (its share link is revoked there), trash and restore.
  await tool('rename', { path: '/szerzodes-acme.docx', new_name: '2026-03 ACME – szerződés.docx' })
  const share = await tool('create_share_link', { path: '/2026-03 ACME – szerződés.docx', expires_in_days: 7 })
  assert.match(String(share.data.url), /^https:\/\/tarhely\.example\/share\//)
  const moved = await tool('move', { items: ['/2026-03 ACME – szerződés.docx'], destination: '/', destination_space: 'Szerződések' })
  assert.equal(moved.data.revokedLinks, 1)
  const inVault = await tool('list_folder', { space: 'Szerződések' })
  assert.deepEqual((inVault.data.files as Array<{ name: string }>).map((item) => item.name), ['2026-03 ACME – szerződés.docx'])

  const trashed = await tool('trash', { items: ['/Ügyfelek'] })
  assert.deepEqual(trashed.data.trashed, ['Ügyfelek'])
  const trash = await tool('list_trash')
  assert.deepEqual((trash.data.folders as Array<{ path: string }>).map((item) => item.path), ['/Ügyfelek'])
  await tool('restore', { items: ['/Ügyfelek'] })
  assert.equal((await tool('search', { query: 'brief' })).data.count, 1)

  // File request link for partners.
  const request = await tool('create_file_request', { folder: '/Ügyfelek/ACME/01 Bekért anyagok', title: 'ACME arculati anyagok', message: 'Logók, színek, fontok' })
  assert.match(String(request.data.url), /^https:\/\/tarhely\.example\/feltoltes\//)
  const requests = await tool('list_file_requests')
  assert.equal((requests.data.requests as Array<{ folder: string; imagesOnly: boolean }>)[0].folder, '01 Bekért anyagok')
  assert.equal((requests.data.requests as Array<{ imagesOnly: boolean }>)[0].imagesOnly, false)
  await tool('revoke_file_request', { request_id: String(request.data.requestId) })
  assert.deepEqual((await tool('list_file_requests')).data.requests, [])

  // A temporary download link works without signing in, for a while.
  const link = await tool('get_download_link', { path: '/Ügyfelek/ACME/brief.md' })
  const download = await app.inject({ method: 'GET', url: new URL(String(link.data.url)).pathname })
  assert.equal(download.statusCode, 200)
  assert.match(download.body, /ACME brief/)
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/public/mcp-letoltes/nope' })).statusCode, 404)

  // Errors come back as tool errors, not protocol errors.
  const missing = await tool('read_file', { path: '/nincs/ilyen.pdf' })
  assert.equal(missing.isError, true)
  assert.match(missing.text, /Not found/)

  // The activity log names the AI as the device.
  const devices = (await owner('GET', '/api/v1/eszkozok')).json() as Array<{ id: string; device: { browser: string; os: string } | null }>
  const ai = devices.find((device) => device.device?.os === 'MI-csatlakozó')
  assert.equal(ai?.device?.browser, 'ChatGPT')

  // Refresh tokens rotate; reusing an old one ends the connection.
  const refreshed = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: conn.refresh_token!, client_id: conn.clientId }) })
  assert.equal(refreshed.statusCode, 200)
  const fresh = mcpClient(app, refreshed.json().access_token)
  assert.equal((await fresh.rpc('ping')).statusCode, 200)
  const reused = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: conn.refresh_token!, client_id: conn.clientId }) })
  assert.equal(reused.json().error, 'invalid_grant')
  assert.equal((await fresh.rpc('ping')).statusCode, 401)

  // Read-only connection: no write tools, and calling one is refused.
  const readOnly = await connect(app, { access: 'read' })
  assert.equal(readOnly.scope, 'files:read')
  const reader = mcpClient(app, readOnly.access_token!)
  const readTools = ((await reader.rpc('tools/list')).json().result.tools as Array<{ name: string }>).map((item) => item.name)
  assert.ok(readTools.includes('read_file') && !readTools.includes('trash') && !readTools.includes('upload_file'))
  const refused = await reader.tool('trash', { items: ['/Ügyfelek'] })
  assert.equal(refused.isError, true)
  assert.match(refused.text, /read-only/)
  // ...and the vaults it was not given stay invisible.
  assert.match((await reader.tool('list_folder', { space: 'Szerződések' })).text, /not given access/)

  // Signing the device out in the app disconnects the AI at once.
  const readerSession = ((await owner('GET', '/api/v1/eszkozok')).json() as Array<{ id: string; device: { os: string } | null }>).find((device) => device.device?.os === 'MI-csatlakozó')
  assert.ok(readerSession)
  assert.equal((await owner('DELETE', `/api/v1/eszkozok/${readerSession!.id}`)).statusCode, 200)
  assert.equal((await reader.rpc('ping')).statusCode, 401)
  await app.close()
})

test('MCP internal requests cannot be forged from outside', async () => {
  const app = setup()
  const forged = await app.inject({ method: 'GET', url: `/api/v1/spaces/${DRIVE}/files`, headers: { 'x-internal-auth': 'guess', 'x-internal-session': 'whatever' } })
  assert.equal(forged.statusCode, 401)
  await app.close()
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildServer } from '../src/server'

const ORIGIN = 'https://tarhely.example'
const DRIVE = 'drive-token-0123456789'
const REDIRECT = 'http://127.0.0.1:53682/callback'

type App = ReturnType<typeof buildServer>

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'desktop-'))
  return buildServer({
    databasePath: join(root, 'test.db'), storageRoot: root, frontendOrigins: [ORIGIN], logLevel: 'silent',
    ownerPassword: 'owner-pass', driveSpaceToken: DRIVE, authRateLimitMax: 100, mcpEnabled: true, mcpPublicUrl: 'https://api.example',
  })
}

const form = (fields: Record<string, string>) => ({ payload: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })

async function connect(app: App, scope: string) {
  const registered = await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'vizitor drop', redirect_uris: [REDIRECT] } })
  assert.equal(registered.statusCode, 201, registered.body)
  const clientId = registered.json().client_id as string
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const params = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 's1', scope }
  const page = await app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(params)}` })
  assert.equal(page.statusCode, 200)
  // A forged "access=write" on the form must not widen an upload-only request.
  const approved = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form({ ...params, decision: 'allow', access: 'write', password: 'owner-pass' }) })
  assert.equal(approved.statusCode, 302, approved.body)
  const code = new URL(String(approved.headers.location)).searchParams.get('code') ?? ''
  const tokens = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) })
  assert.equal(tokens.statusCode, 200, tokens.body)
  return { page: page.body, ...(tokens.json() as { access_token: string; refresh_token: string; scope: string }) }
}

async function ownerApi(app: App) {
  const response = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: { password: 'owner-pass' }, headers: { origin: ORIGIN } })
  const cookies = ([] as string[]).concat(response.headers['set-cookie'] as string | string[]).map((cookie) => cookie.split(';')[0])
  const csrf = cookies.find((cookie) => cookie.startsWith('barnus_csrf='))?.slice('barnus_csrf='.length) ?? ''
  return { cookie: cookies.join('; '), 'x-csrf-token': csrf, origin: ORIGIN }
}

async function upload(app: App, token: string, name: string, data: Buffer) {
  const auth = { authorization: `Bearer ${token}` }
  const init = await app.inject({ method: 'POST', url: '/api/v1/desktop/uploads/init', headers: auth, payload: { name, sizeBytes: data.length } })
  if (init.statusCode !== 201) return init
  const id = init.json().upload.publicId as string
  const chunk = await app.inject({ method: 'PUT', url: `/api/v1/desktop/uploads/${id}/chunks/0`, headers: { ...auth, 'content-type': 'application/octet-stream', 'x-checksum-sha256': createHash('sha256').update(data).digest('hex') }, payload: data })
  assert.equal(chunk.statusCode, 200, chunk.body)
  return app.inject({ method: 'POST', url: `/api/v1/desktop/uploads/${id}/complete`, headers: auth, payload: {} })
}

test('desktop uploader: upload-only grant lands files in the drive root, marked new', async () => {
  const app = setup()
  const conn = await connect(app, 'files:upload')
  assert.match(conn.page, /Asztali feltöltő engedélyezése/)
  assert.doesNotMatch(conn.page, /name="access"/)
  // Enter in the password field submits the first submit button: it must be the approval.
  assert.ok(conn.page.indexOf('value="allow"') < conn.page.indexOf('value="deny"'))
  assert.equal(conn.scope, 'files:upload')

  const info = await app.inject({ method: 'GET', url: '/api/v1/desktop/info', headers: { authorization: `Bearer ${conn.access_token}` } })
  assert.equal(info.statusCode, 200)
  assert.equal(typeof info.json().chunkSizeBytes, 'number')

  const done = await upload(app, conn.access_token, 'jegyzet.txt', Buffer.from('hello desktop'))
  assert.equal(done.statusCode, 200, done.body)
  assert.equal(done.json().file.name, 'jegyzet.txt')
  assert.deepEqual(Object.keys(done.json().file).sort(), ['id', 'name'])

  const owner = await ownerApi(app)
  const files = (await app.inject({ method: 'GET', url: `/api/v1/spaces/${DRIVE}/files`, headers: owner })).json() as Array<{ name: string; isNew: boolean; folderId: string | null }>
  const file = files.find((item) => item.name === 'jegyzet.txt')
  assert.ok(file)
  assert.equal(file.isNew, true)
  assert.equal(file.folderId ?? null, null)

  // The device list names it.
  const devices = await app.inject({ method: 'GET', url: '/api/v1/auth/sessions', headers: owner })
  if (devices.statusCode === 200) assert.match(devices.body, /Asztali feltöltő/)
  await app.close()
})

test('desktop uploader: token reaches nothing else, other tokens and cookies do not reach it', async () => {
  const app = setup()
  const conn = await connect(app, 'files:upload')
  const bearer = { authorization: `Bearer ${conn.access_token}` }

  // No reading the drive, no AI tools.
  assert.equal((await app.inject({ method: 'GET', url: `/api/v1/spaces/${DRIVE}/files`, headers: bearer })).statusCode, 401)
  assert.equal((await app.inject({ method: 'POST', url: `/api/v1/spaces/${DRIVE}/uploads/init`, headers: bearer, payload: { name: 'a.txt', sizeBytes: 1 } })).statusCode, 401)
  const mcp = await app.inject({ method: 'POST', url: '/mcp', headers: { ...bearer, accept: 'application/json, text/event-stream' }, payload: { jsonrpc: '2.0', id: 1, method: 'tools/list' } })
  assert.equal(mcp.statusCode, 401)

  // An AI connection's token, the owner cookie or nothing: no desktop uploads.
  const ai = await connect(app, 'files:read files:write')
  assert.equal(ai.scope, 'files:read files:write')
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/desktop/info', headers: { authorization: `Bearer ${ai.access_token}` } })).statusCode, 401)
  const owner = await ownerApi(app)
  assert.equal((await app.inject({ method: 'POST', url: '/api/v1/desktop/uploads/init', headers: owner, payload: { name: 'a.txt', sizeBytes: 1 } })).statusCode, 401)
  assert.equal((await app.inject({ method: 'GET', url: '/api/v1/desktop/info' })).statusCode, 401)

  // Refresh keeps the narrow scope.
  const refreshed = await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: conn.refresh_token }) })
  assert.equal(refreshed.statusCode, 200)
  assert.equal(refreshed.json().scope, 'files:upload')
  await app.close()
})

import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import { mkdtempSync } from 'node:fs'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { buildServer } from '../src/server'

const KEY = 'test-key'
const REDIRECT = 'https://chat.example/cb'
type Doc = Record<string, unknown> & { id: number }

/** A small stand-in for the CMS: collections in memory, a latest and a live version per article. */
async function fakeCms() {
  const data: Record<string, Doc[]> = { posts: [], categories: [{ id: 1, name: 'Útmutatók', slug: 'utmutatok' }], authors: [{ id: 1, name: 'Sándor', slug: 'sandor' }], media: [], deploys: [] }
  const live = new Map<number, Doc>()
  const uploads: string[] = []
  let next = 100
  const read = async (request: IncomingMessage) => { const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(chunk as Buffer); return Buffer.concat(chunks) }
  const matches = (doc: Doc, where: Record<string, { equals?: unknown; in?: unknown[] }>) => Object.entries(where).every(([key, rule]) => ('equals' in rule ? String(doc[key]) === String(rule.equals) : rule.in ? rule.in.map(String).includes(String(doc[key])) : true))
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://cms')
    const answer = (status: number, body: unknown) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(body)) }
    const authorized = request.headers.authorization === `users API-Key ${KEY}`
    const [, , collection, id] = url.pathname.split('/')
    if (collection === 'users') return answer(200, { user: authorized ? { id: 1 } : null })
    if (!authorized) return answer(403, { errors: [{ message: 'Forbidden' }] })
    const draft = url.searchParams.get('draft') === 'true'
    const docs = data[collection]
    const publicOf = (doc: Doc) => (collection === 'posts' && !draft ? live.get(doc.id) ?? { ...doc, _status: 'draft' } : doc)
    if (request.method === 'GET') {
      if (id) { const doc = docs.find((item) => String(item.id) === id); return doc ? answer(200, publicOf(doc)) : answer(404, { errors: [{ message: 'Nem található' }] }) }
      const found = docs.map(publicOf).filter((doc) => matches(doc, JSON.parse(url.searchParams.get('where') ?? '{}')))
      return answer(200, { docs: found, totalDocs: found.length, page: 1, totalPages: 1 })
    }
    const raw = await read(request)
    if (request.method === 'DELETE') { data[collection] = docs.filter((item) => String(item.id) !== id); live.delete(Number(id)); return answer(200, {}) }
    const multipart = String(request.headers['content-type']).startsWith('multipart/')
    if (multipart) uploads.push(raw.toString('latin1'))
    const body = multipart ? { filename: 'kep.png', alt: 'x' } : JSON.parse(raw.toString('utf8')) as Record<string, unknown>
    if (body.slug === 'foglalt') return answer(400, { errors: [{ message: 'x', data: { errors: [{ path: 'slug', message: 'Az értéknek egyedinek kell lennie' }] } }] })
    const now = new Date(Date.now() + next).toISOString()
    let doc = docs.find((item) => String(item.id) === id)
    if (!doc) { doc = { id: next++, slug: String(body.title ?? body.name ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-') } as Doc; docs.push(doc) }
    Object.assign(doc, body, { updatedAt: now })
    if (collection === 'posts' && !draft) { if (doc._status === 'published') live.set(doc.id, structuredClone(doc)); else live.delete(doc.id) }
    return answer(200, { doc })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, data, live, uploads, close: () => new Promise((resolve) => server.close(resolve)) }
}

function setup(overrides: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'blog-'))
  const databasePath = join(root, 'test.db')
  const app = buildServer({ databasePath, storageRoot: root, frontendOrigins: ['https://tarhely.example'], logLevel: 'silent', ownerPassword: 'owner-pass', driveSpaceToken: 'drive-token-0123456789', authRateLimitMax: 100, mcpEnabled: true, mcpPublicUrl: 'https://api.example', blogCmsApiKey: KEY, blogSiteUrl: 'https://vizitor.hu', ...overrides })
  return { app, databasePath }
}

async function connect(app: ReturnType<typeof buildServer>, choice: { access?: string; blog?: string }) {
  const form = (fields: Record<string, string>) => ({ payload: new URLSearchParams(fields).toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' } })
  const clientId = (await app.inject({ method: 'POST', url: '/oauth/register', payload: { client_name: 'Claude', redirect_uris: [REDIRECT] } })).json().client_id as string
  const verifier = randomBytes(32).toString('base64url')
  const params = { response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' }
  const page = (await app.inject({ method: 'GET', url: `/oauth/authorize?${new URLSearchParams(params)}` })).body
  const approved = await app.inject({ method: 'POST', url: '/oauth/authorize', ...form({ ...params, decision: 'allow', password: 'owner-pass', access: choice.access ?? 'write', ...(choice.blog ? { blog: choice.blog } : {}) }) })
  const code = new URL(String(approved.headers.location)).searchParams.get('code') ?? ''
  const tokens = (await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT }) })).json() as { access_token: string; refresh_token: string; scope: string }
  const rpc = async (method: string, params: Record<string, unknown> = {}) => (await app.inject({ method: 'POST', url: '/mcp', headers: { authorization: `Bearer ${tokens.access_token}` }, payload: { jsonrpc: '2.0', id: 1, method, params } })).json().result
  const tool = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await rpc('tools/call', { name, arguments: args }) as { content: Array<{ text: string }>; isError?: boolean }
    const raw = result.content[0].text
    let data: any = {}
    try { data = JSON.parse(raw) } catch { /* error text */ }
    return { raw, data, isError: Boolean(result.isError) }
  }
  const names = async () => ((await rpc('tools/list')).tools as Array<{ name: string }>).map((item) => item.name)
  const refresh = async () => (await app.inject({ method: 'POST', url: '/oauth/token', ...form({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId }) })).json() as { scope: string }
  return { page, tokens, rpc, tool, names, refresh }
}

test('the blog is a separate permission of the connection', async () => {
  const cms = await fakeCms()
  const { app } = setup({ blogCmsUrl: cms.url })

  const full = await connect(app, { blog: 'write' })
  assert.match(full.page, /Blog \(vizitor\.hu\)/)
  assert.equal(full.tokens.scope, 'files:read files:write blog:read blog:write')
  assert.ok((await full.names()).includes('blog_delete_article') && (await full.names()).includes('move'))
  assert.match((await full.rpc('initialize')).instructions, /blog_overview/)
  assert.equal((await full.refresh()).scope, 'files:read files:write blog:read blog:write')

  const reader = await connect(app, { blog: 'read' })
  assert.ok((await reader.names()).includes('blog_get_article') && !(await reader.names()).includes('blog_create_article'))
  assert.match((await reader.tool('blog_create_article', { title: 'x', content: 'y' })).raw, /only read the blog/)

  // Read-only storage with a writable blog; and a form without the field gives nothing.
  const writer = await connect(app, { access: 'read', blog: 'write' })
  assert.ok((await writer.names()).includes('blog_create_article') && !(await writer.names()).includes('move'))
  const none = await connect(app, {})
  assert.equal(none.tokens.scope, 'files:read files:write')
  assert.ok(!(await none.names()).some((name) => name.startsWith('blog_')))
  assert.match((await none.tool('blog_list_articles')).raw, /not given access to the blog/)
  assert.equal(cms.data.posts.length, 0)
  await app.close()

  // Not configured: neither on the page nor among the tools.
  const { app: plain } = setup({ blogCmsApiKey: '' })
  const without = await connect(plain, { blog: 'write' })
  assert.doesNotMatch(without.page, /Blog/)
  assert.equal(without.tokens.scope, 'files:read files:write')
  assert.ok(!(await without.names()).some((name) => name.startsWith('blog_')))
  await plain.close()
  await cms.close()
})

test('a connection from before the blog does not get it', async () => {
  const cms = await fakeCms()
  const { app, databasePath } = setup({ blogCmsUrl: cms.url })
  const old = await connect(app, { blog: 'write' })
  const db = new Database(databasePath)
  // What the migration's default gives to existing rows.
  assert.equal((db.prepare("SELECT dflt_value FROM pragma_table_info('oauth_grants') WHERE name = 'blog'").get() as { dflt_value: string }).dflt_value, "'none'")
  db.exec("UPDATE oauth_grants SET blog = 'none'")
  db.close()
  assert.ok(!(await old.names()).some((name) => name.startsWith('blog_')))
  await app.close()
  await cms.close()
})

test('articles: write, edit as a draft, publish, schedule, delete and restore', async () => {
  const cms = await fakeCms()
  const { app, databasePath } = setup({ blogCmsUrl: cms.url })
  const { tool } = await connect(app, { blog: 'write' })

  const created = (await tool('blog_create_article', { title: 'Elso cikk', excerpt: 'Kivonat', category: 'útmutatók', content: '## Fejezet\n\nHelló világ' })).data.created
  assert.equal(created.state, 'draft')
  assert.equal(cms.data.posts[0].author, 1) // the only author
  assert.equal(cms.live.size, 0)
  assert.equal((await tool('blog_publish_article', { article: created.slug })).data.published.state, 'published')
  assert.match((await tool('blog_publish_article', { article: created.slug })).raw, /already public/)

  // An edit is a draft: visitors keep seeing the old text. The normal space finds the non-breaking one.
  const edited = await tool('blog_update_article', { article: 'https://vizitor.hu/blog/elso-cikk/', edits: [{ find: 'Helló világ', replace: 'Szia\u00a0világ' }] })
  assert.equal(edited.data.updated.state, 'published, with unpublished changes')
  assert.match(JSON.stringify(cms.live.get(created.id)), /Helló világ/)
  assert.match((await tool('blog_get_article', { article: 'elso-cikk', version: 'live' })).data.content, /Helló világ/)
  assert.equal((await tool('blog_list_articles', { state: 'changed' })).data.count, 1)
  await tool('blog_update_article', { article: 'elso-cikk', edits: [{ find: 'Szia világ', replace: 'Üdv' }], publish: true })
  assert.match(JSON.stringify(cms.live.get(created.id)), /Üdv/)

  // Refusals leave the article alone.
  const before = JSON.stringify(cms.data.posts)
  for (const [args, message] of [
    [{ edits: [{ find: 'nincs', replace: '' }] }, /not found/], [{ content: 'a', edits: [] }, /not both/], [{ title: 'x'.repeat(141) }, /limit is 140/],
    [{ category: 'nincs' }, /Available: Útmutatók/], [{ content: '![](media:9)' }, /No image with id 9/], [{ expected_updated_at: '2020-01-01T00:00:00Z', title: 'x' }, /changed in the meantime/],
    [{ slug: 'foglalt' }, /slug: Az értéknek egyedinek/], [{}, /Nothing to change/],
  ] as Array<[Record<string, unknown>, RegExp]>) assert.match((await tool('blog_update_article', { article: 'elso-cikk', ...args })).raw, message)
  assert.equal(JSON.stringify(cms.data.posts), before)

  // Scheduling: complete articles only, in the future, with a time zone.
  const draft = (await tool('blog_create_article', { title: 'Felkesz', content: 'x' })).data.created
  const at = new Date(Date.now() + 86_400_000).toISOString()
  assert.match((await tool('blog_publish_article', { article: draft.slug, at })).raw, /missing: excerpt, category/)
  await tool('blog_update_article', { article: draft.slug, excerpt: 'Kivonat', category: '1' })
  assert.match((await tool('blog_publish_article', { article: draft.slug, at: '2030-01-01T10:00' })).raw, /time zone/)
  assert.match((await tool('blog_publish_article', { article: draft.slug, at: '2020-01-01T10:00:00Z' })).raw, /in the future/)
  assert.equal((await tool('blog_publish_article', { article: draft.slug, at })).data.scheduled.state, 'scheduled')
  assert.equal((await tool('blog_publish_article', { article: draft.slug, cancel_schedule: true })).data.unscheduled.state, 'draft')

  // Delete keeps a copy; restoring makes a draft.
  const deleted = (await tool('blog_delete_article', { article: 'elso-cikk' })).data
  assert.equal(deleted.deleted.wasPublished, true)
  assert.equal(cms.live.size, 0)
  assert.deepEqual((await tool('blog_list_deleted')).data.deleted.map((item: { title: string }) => item.title), ['Elso cikk'])
  const restored = (await tool('blog_restore_article', { deleted_id: deleted.deletedId })).data.restored
  assert.equal(restored.state, 'draft')
  assert.equal(restored.slug, 'elso-cikk')
  assert.match((await tool('blog_get_article', { article: 'elso-cikk' })).data.content, /Üdv/)
  assert.equal((await tool('blog_list_deleted')).data.deleted.length, 0)

  // In the owner's activity log.
  const db = new Database(databasePath, { readonly: true })
  const actions = (db.prepare("SELECT action FROM activity_log WHERE action LIKE 'blog_%' ORDER BY id").all() as Array<{ action: string }>).map((row) => row.action)
  db.close()
  for (const action of ['blog_save', 'blog_publish', 'blog_schedule', 'blog_delete', 'blog_restore']) assert.ok(actions.includes(action), action)
  await app.close()
  await cms.close()
})

test('images come from the storage; things in use are not deleted', async () => {
  const cms = await fakeCms()
  const { app } = setup({ blogCmsUrl: cms.url })
  const { tool } = await connect(app, { blog: 'write' })
  await tool('upload_file', { folder: '/', name: 'kep.png', content: Buffer.from('not really a png').toString('base64'), encoding: 'base64' })
  const image = (await tool('blog_upload_image', { path: '/kep.png', alt: 'Kép' })).data.uploaded
  assert.match(cms.uploads[0], /not really a png/)
  assert.match((await tool('blog_upload_image', { path: '/kep.png', alt: 'Kép', name: 'kep.svg' })).raw, /Only JPEG/)
  await tool('blog_create_article', { title: 'Kepes', content: `![](media:${image.id})`, category: '1' })
  assert.match((await tool('blog_delete_image', { image: String(image.id) })).raw, /in use.*Kepes/)
  assert.match((await tool('blog_delete_category', { category: '1' })).raw, /in use/)
  assert.match((await tool('blog_delete_author', { author: 'sandor' })).raw, /in use/)
  await tool('blog_delete_article', { article: 'kepes' })
  assert.equal((await tool('blog_delete_image', { image: String(image.id) })).data.deleted, 'kep.png')
  await app.close()
  await cms.close()
})

test('a wrong API key and an unreachable CMS say so, without the key', async () => {
  const cms = await fakeCms()
  const { app } = setup({ blogCmsUrl: cms.url, blogCmsApiKey: 'wrong-secret' })
  const wrong = await (await connect(app, { blog: 'write' })).tool('blog_list_articles')
  assert.ok(wrong.isError)
  assert.match(wrong.raw, /does not accept the API key/)
  assert.doesNotMatch(wrong.raw, /wrong-secret/)
  await app.close()
  await cms.close()
  const { app: offline } = setup({ blogCmsUrl: cms.url })
  assert.match((await (await connect(offline, { blog: 'read' })).tool('blog_list_articles')).raw, /cannot be reached/)
  await offline.close()
  assert.throws(() => setup({ blogCmsUrl: 'http://cms.example' }), /https/)
  assert.throws(() => setup({ blogCmsUrl: '' }), /together/)
})

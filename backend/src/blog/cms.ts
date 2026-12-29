import { ToolError } from '../mcp/args'
import type { LexicalState } from './lexical'

/** The vizitor.hu CMS (Payload) over its REST API, with the API key of its own CMS user. */

export type Id = number | string
export type Post = {
  id: Id; title: string; slug: string; excerpt: string | null; content: LexicalState | null
  author: Id | null; category: Id | null; coverImage: Id | null; shareImage: Id | null
  metaTitle: string | null; metaDescription: string | null; services: string[] | null; relatedPosts: Id[] | null
  sources: Array<{ title: string; url: string; publisher?: string | null }> | null
  featured: boolean | null; scheduledFor: string | null; publishedAt: string | null; contentUpdatedAt: string | null
  previousSlugs: Array<{ slug: string }> | null; updatedAt: string; createdAt: string; _status: 'draft' | 'published'
}
export type Category = { id: Id; name: string; slug: string; description: string | null }
export type Author = { id: Id; name: string; slug: string; jobTitle: string | null; bio: string | null; photo: Id | null; sameAs: Array<{ url: string }> | null }
export type Media = { id: Id; filename: string; alt: string; caption: string | null; credit: string | null; mimeType: string; width: number | null; height: number | null; filesize: number | null; createdAt: string; sizes?: { thumbnail?: { filename?: string | null } } }
export type Deploy = { id: Id; status: string; reason: string | null; triggeredAt: string | null; liveAt: string | null; lastError: string | null; createdAt: string }
export type Page<T> = { docs: T[]; totalDocs: number; page: number; totalPages: number }

type Collection = 'posts' | 'categories' | 'authors' | 'media' | 'deploys'
type Query = Record<string, string | number | boolean | Record<string, unknown> | undefined>
type Failure = { errors?: Array<{ message?: string; data?: { errors?: Array<{ label?: string; path?: string; message?: string }> } }> }

const TIMEOUT_MS = 30_000
const KEY_CHECK_MS = 5 * 60_000

export type BlogCms = ReturnType<typeof createCms>

export function createCms(settings: { url: string; apiKey: string }) {
  const base = settings.url.replace(/\/$/, '')
  let keyCheckedAt = 0

  async function send(method: string, path: string, body?: unknown) {
    const form = body instanceof FormData
    let response: Response
    try {
      response = await fetch(`${base}/api${path}`, {
        method, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
        headers: { authorization: `users API-Key ${settings.apiKey}`, accept: 'application/json', ...(body === undefined || form ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: form ? body : JSON.stringify(body) }),
      })
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError'
      throw new ToolError(timedOut && method !== 'GET' ? 'The CMS did not answer in time. The change may still have been saved: check before trying again.' : 'The CMS cannot be reached right now.')
    }
    return response
  }

  /** With a wrong key the CMS answers as if to the public (published articles only), so check it first. */
  async function checkKey() {
    if (Date.now() - keyCheckedAt < KEY_CHECK_MS) return
    const response = await send('GET', '/users/me?depth=0')
    const user = response.ok ? ((await response.json().catch(() => null)) as { user?: unknown } | null)?.user : null
    if (!user) throw new ToolError(response.status >= 500 ? 'The CMS cannot be reached right now.' : 'The CMS does not accept the API key (BLOG_CMS_API_KEY).')
    keyCheckedAt = Date.now()
  }

  async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
    await checkKey()
    const response = await send(method, path, body)
    const data = await response.json().catch(() => null) as T & Failure | null
    if (response.ok && data) return data
    if (response.status === 401 || response.status === 403) keyCheckedAt = 0
    const first = data?.errors?.[0]
    const fields = first?.data?.errors?.map((item) => `${item.label || item.path}: ${item.message}`)
    throw new ToolError(fields?.length ? `The CMS refused it. ${fields.join('; ')}` : `The CMS refused it (${response.status}): ${first?.message ?? 'unknown error'}`)
  }

  const queryString = (query: Query) => {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries({ depth: 0, ...query })) if (value !== undefined) params.set(key, typeof value === 'object' ? JSON.stringify(value) : String(value))
    return params.toString()
  }

  return {
    adminUrl: (post: Id) => `${base}/admin/collections/posts/${post}`,
    fileUrl: (filename: string) => `${base}/api/media/file/${encodeURIComponent(filename)}`,
    find: <T>(collection: Collection | 'posts/versions', query: Query = {}) => call<Page<T>>('GET', `/${collection}?${queryString(query)}`),
    async all<T>(collection: Collection, query: Query = {}) { return (await call<Page<T>>('GET', `/${collection}?${queryString({ pagination: false, limit: 0, ...query })}`)).docs },
    get: <T>(collection: Collection | 'posts/versions', id: Id, query: Query = {}) => call<T>('GET', `/${collection}/${encodeURIComponent(id)}?${queryString(query)}`),
    async create<T>(collection: Collection, data: unknown, query: Query = {}) { return (await call<{ doc: T }>('POST', `/${collection}?${queryString(query)}`, data)).doc },
    async update<T>(collection: Collection, id: Id, data: unknown, query: Query = {}) { return (await call<{ doc: T }>('PATCH', `/${collection}/${encodeURIComponent(id)}?${queryString(query)}`, data)).doc },
    async remove(collection: Collection, id: Id) { await call('DELETE', `/${collection}/${encodeURIComponent(id)}?depth=0`) },
    async file(filename: string) {
      const response = await send('GET', `/media/file/${encodeURIComponent(filename)}`)
      if (!response.ok) throw new ToolError(`The image file is not available (${response.status}).`)
      return { data: Buffer.from(await response.arrayBuffer()), type: (response.headers.get('content-type') ?? 'image/jpeg').split(';')[0] }
    },
  }
}

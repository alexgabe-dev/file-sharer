import type Database from 'better-sqlite3'
import type { ActivityAction } from '../activity'
import { bool, num, str, ToolError, type Args, type Tool, type ToolContext, type ToolResult } from '../mcp/args'
import type { Author, BlogCms, Category, Deploy, Id, Media, Page, Post } from './cms'
import { references, toLexical, toMarkdown } from './lexical'

/**
 * The connector's tools for the vizitor.hu blog. They work through the CMS's API, so its rules
 * (required fields, redirects after a slug change, the website build after publishing) apply as in its admin.
 * Saving never changes the live site by itself: that takes `publish: true` or blog_publish_article.
 */

export type BlogContext = {
  cms: BlogCms
  db: Database.Database
  siteUrl: string
  log: (action: ActivityAction, target: string, detail?: string) => void
}

const MAX_CONTENT = 200_000
const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const IMAGE_TYPES: Record<string, string> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', avif: 'image/avif', gif: 'image/gif' }
const SLUG = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const SERVICES = '/weboldalkeszites/, /egyedi-webfejlesztes/, /online-marketing/, /keresooptimalizalas/, /weboldal-karbantartas/, /ai-chatbot-keszites/, /automatizalas/, /email-szerver-uzemeltetes/, /webanalitika-meres/'
const BUILD_NOTE = 'The website is being rebuilt; the change is live in a few minutes (blog_deploy_status).'

const ARTICLE = { type: 'string', description: 'The article: its id, slug or vizitor.hu/blog/… address.' }
const CONTENT_DOC = 'Markdown: paragraphs, "## "–"#### " headings (the title is a separate field), lists, "> " quotes, tables, ``` code blocks, "---", **bold**, *italic*, [links](https://…). Another article: [text](post:<id>). An image, alone in its paragraph: ![](media:<id>). Opens in a new tab: [text](https://… "új lapon"). Line break: <br>.'
const ARTICLE_FIELDS = {
  title: { type: 'string', description: 'Max 140 characters.' },
  excerpt: { type: 'string', description: 'Kivonat: 1–3 sentences shown in lists and when shared. Max 320 characters.' },
  category: { type: 'string', description: 'Name, slug or id (blog_overview).' },
  author: { type: 'string', description: 'Name, slug or id. With a single author in the CMS it is filled in.' },
  slug: { type: 'string', description: 'Address: /blog/<slug>/. Made from the title when left out. After a change the old address redirects.' },
  cover_image: { type: 'string', description: 'Image id (blog_list_images, blog_upload_image). Empty string removes it.' },
  share_image: { type: 'string', description: 'Image id for social sharing; default: the cover image. Empty string removes it.' },
  meta_title: { type: 'string', description: 'SEO title, max 70 characters. Default: the title. Empty string removes it.' },
  meta_description: { type: 'string', description: 'Max 170 characters. Default: the excerpt. Empty string removes it.' },
  services: { type: 'array', items: { type: 'string' }, description: `Related services; the offer at the end of the article points to the first. Values: ${SERVICES}.` },
  sources: { type: 'array', description: 'Sources listed at the end of the article (replaces the whole list). Only real, checked ones.', items: { type: 'object', required: ['title', 'url'], additionalProperties: false, properties: { title: { type: 'string' }, url: { type: 'string' }, publisher: { type: 'string' } } } },
  related_articles: { type: 'array', items: { type: 'string' }, description: 'Up to 3 articles (id or slug). Left empty, the site picks them.' },
  featured: { type: 'boolean', description: 'Shown in the big place on the blog front page.' },
  published_at: { type: 'string', description: 'Displayed publication date, ISO 8601 with time zone. Filled in at the first publication.' },
}

// ---- Lookups --------------------------------------------------------------------------------------

function blogOf(ctx: ToolContext): BlogContext {
  if (!ctx.blog) throw new ToolError('The blog is not connected on the server.')
  return ctx.blog
}

const refOf = (value: unknown) => String(value).trim().replace(/^(post|media):/, '')
const isId = (value: string) => /^\d+$/.test(value)

async function findPost(cms: BlogCms, ref: string): Promise<Post> {
  const value = refOf(ref)
  if (isId(value)) {
    const { docs } = await cms.find<Post>('posts', { draft: true, limit: 1, where: { id: { equals: value } } })
    if (!docs[0]) throw new ToolError(`No article with id ${value}. Use blog_list_articles to find it.`)
    return docs[0]
  }
  const slug = value.replace(/[?#].*$/, '').replace(/\/+$/, '').split('/').pop() ?? ''
  const { docs } = await cms.find<Post>('posts', { draft: true, limit: 1, where: { slug: { equals: slug } } })
  // While a published article's new slug is still a draft, its public address is the old one.
  const live = docs[0] ? null : (await cms.find<Post>('posts', { limit: 1, where: { slug: { equals: slug } } })).docs[0]
  if (live) return cms.get<Post>('posts', live.id, { draft: true })
  if (!docs[0]) throw new ToolError(`No article "${ref}". Use blog_list_articles to find it.`)
  return docs[0]
}

/** The version visitors see, or null when the article is not public. */
async function livePost(cms: BlogCms, id: Id) {
  const post = await cms.get<Post>('posts', id)
  return post._status === 'published' ? post : null
}

const allPosts = (cms: BlogCms) => cms.all<Post>('posts', { draft: true, sort: '-updatedAt' })
const publicPosts = (cms: BlogCms) => cms.all<Post>('posts', { where: { _status: { equals: 'published' } } })

async function findNamed<T extends { id: Id; name: string; slug: string }>(cms: BlogCms, collection: 'categories' | 'authors', ref: string): Promise<T> {
  const list = await cms.all<T>(collection)
  const wanted = ref.trim().toLocaleLowerCase('hu')
  const byName = list.filter((item) => item.name.toLocaleLowerCase('hu') === wanted)
  const found = list.find((item) => String(item.id) === wanted || item.slug === wanted) ?? byName[0]
  if (byName.length > 1 && found === byName[0]) throw new ToolError(`More than one is called "${ref}"; use the slug or id: ${byName.map((item) => `${item.slug} (${item.id})`).join(', ')}.`)
  if (!found) throw new ToolError(`No ${collection === 'categories' ? 'category' : 'author'} "${ref}". Available: ${list.map((item) => item.name).join(', ') || 'none'}.`)
  return found
}

async function findImage(cms: BlogCms, ref: unknown): Promise<Media> {
  const value = refOf(ref)
  if (!isId(value)) throw new ToolError(`"${String(ref).slice(0, 100)}" is not an image id. Use blog_list_images or blog_upload_image.`)
  const { docs } = await cms.find<Media>('media', { limit: 1, where: { id: { equals: value } } })
  if (!docs[0]) throw new ToolError(`No image with id ${value}. Use blog_list_images.`)
  return docs[0]
}

function stateOf(post: Post, live: Post | null) {
  if (post._status === 'published') return 'published'
  if (post.scheduledFor) return live ? 'published, changes scheduled' : 'scheduled'
  return live ? 'published, with unpublished changes' : 'draft'
}

function summary(blog: BlogContext, post: Post, live: Post | null) {
  return {
    id: post.id, title: post.title, slug: post.slug, state: stateOf(post, live),
    ...(live ? { url: `${blog.siteUrl}/blog/${live.slug}/` } : {}), adminUrl: blog.cms.adminUrl(post.id),
    ...(post.scheduledFor ? { scheduledFor: post.scheduledFor } : {}), publishedAt: post.publishedAt, updatedAt: post.updatedAt,
  }
}

// ---- Fields ---------------------------------------------------------------------------------------

const given = (args: Args, key: string) => args[key] !== undefined && args[key] !== null
/** A text field that an empty string clears. */
const clearable = (args: Args, key: string, max: number) => (args[key] === '' ? null : limited(args, key, max))

function limited(args: Args, key: string, max: number) {
  const value = str(args, key, { max: 10_000 }).trim()
  if (!value) throw new ToolError(`${key} is empty.`)
  if (value.length > max) throw new ToolError(`${key} is ${value.length} characters; the limit is ${max}.`)
  return value
}

function when(args: Args, key: string) {
  const value = str(args, key, { max: 40 })
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}.*(Z|[+-]\d{2}:?\d{2})$/.test(value) || Number.isNaN(Date.parse(value))) throw new ToolError(`${key} must be ISO 8601 with a time zone, e.g. 2027-01-05T09:00:00+01:00.`)
  return new Date(value).toISOString()
}

function list(args: Args, key: string, max: number): unknown[] {
  const value = args[key]
  if (!Array.isArray(value) || value.length > max) throw new ToolError(`${key} must be a list of at most ${max} items.`)
  return value
}

async function fieldsFrom(args: Args, cms: BlogCms): Promise<Partial<Post>> {
  const out: Partial<Post> = {}
  if (given(args, 'title')) out.title = limited(args, 'title', 140)
  if (given(args, 'excerpt')) out.excerpt = limited(args, 'excerpt', 320)
  if (given(args, 'meta_title')) out.metaTitle = clearable(args, 'meta_title', 70)
  if (given(args, 'meta_description')) out.metaDescription = clearable(args, 'meta_description', 170)
  if (given(args, 'slug')) {
    out.slug = limited(args, 'slug', 80)
    if (!SLUG.test(out.slug)) throw new ToolError('slug may only hold lowercase letters without accents, numbers and hyphens, e.g. "weboldal-arak-2027".')
  }
  if (given(args, 'category')) out.category = (await findNamed<Category>(cms, 'categories', str(args, 'category'))).id
  if (given(args, 'author')) out.author = (await findNamed<Author>(cms, 'authors', str(args, 'author'))).id
  if (given(args, 'cover_image')) out.coverImage = args.cover_image === '' ? null : (await findImage(cms, args.cover_image)).id
  if (given(args, 'share_image')) out.shareImage = args.share_image === '' ? null : (await findImage(cms, args.share_image)).id
  if (given(args, 'services')) out.services = list(args, 'services', 9).map(String)
  if (given(args, 'related_articles')) out.relatedPosts = await Promise.all(list(args, 'related_articles', 3).map(async (ref) => (await findPost(cms, String(ref))).id))
  if (given(args, 'sources')) {
    out.sources = list(args, 'sources', 100).map((item) => {
      const source = (item ?? {}) as Args
      const url = str(source, 'url', { max: 2000 })
      if (!/^https?:\/\/\S+$/.test(url)) throw new ToolError(`A source needs a full http(s):// address, not "${url}".`)
      return { title: str(source, 'title', { max: 500 }), url, publisher: str(source, 'publisher', { optional: true, max: 200 }) ?? null }
    })
  }
  if (given(args, 'featured')) out.featured = bool(args, 'featured') ?? false
  if (given(args, 'published_at')) out.publishedAt = when(args, 'published_at')
  return out
}

/** Convert the text and make sure that every image and article it names exists. */
async function contentFrom(markdown: string, cms: BlogCms, previous?: Post['content']) {
  const content = await toLexical(markdown, previous)
  const before = references(previous)
  const { media, posts } = references(content)
  for (const id of media) if (!before.media.has(id)) await findImage(cms, id)
  for (const id of posts) if (!before.posts.has(id)) await findPost(cms, id)
  return content
}

/** Drafts are saved unchecked by the CMS, so an incomplete one would only fail when its time comes. */
function assertComplete(post: Post) {
  const missing = [['title', post.title], ['excerpt', post.excerpt], ['content', post.content], ['category', post.category], ['author', post.author]].filter(([, value]) => !value).map(([key]) => key)
  if (missing.length > 0) throw new ToolError(`Not ready to be published, missing: ${missing.join(', ')}.`)
}

/** Find-and-replace on the Markdown; a normal space also finds a non-breaking one, which looks the same. */
function applyEdits(markdown: string, edits: unknown[]) {
  return edits.reduce<string>((text, item, index) => {
    const edit = (item ?? {}) as Args
    const find = str(edit, 'find', { max: MAX_CONTENT })
    if (typeof edit.replace !== 'string') throw new ToolError(`edits[${index}].replace must be a string (empty to delete).`)
    const pattern = new RegExp(find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '[ \\u00a0\\u202f]'), 'g')
    const matches = [...text.matchAll(pattern)]
    if (matches.length === 0) throw new ToolError(`edits[${index}]: not found in the article: "${find.slice(0, 120)}". Copy it exactly from blog_get_article. Nothing was saved.`)
    if (matches.length > 1 && bool(edit, 'all') !== true) throw new ToolError(`edits[${index}]: found ${matches.length} times: "${find.slice(0, 120)}". Give a longer part, or all: true. Nothing was saved.`)
    const replacement = edit.replace
    return text.replace(pattern, () => replacement)
  }, markdown)
}

const imageOut = (cms: BlogCms, image: Media) => ({
  id: image.id, use: `![](media:${image.id})`, filename: image.filename, alt: image.alt,
  ...(image.caption ? { caption: image.caption } : {}), ...(image.credit ? { credit: image.credit } : {}),
  width: image.width, height: image.height, url: cms.fileUrl(image.filename),
})

/** Titles of the articles (their live or latest version) for which `test` holds. */
async function usedIn(cms: BlogCms, test: (post: Post) => boolean) {
  const [latest, live] = await Promise.all([allPosts(cms), publicPosts(cms)])
  const ids = new Set([...latest, ...live].filter(test).map((post) => String(post.id)))
  return latest.filter((post) => ids.has(String(post.id))).map((post) => post.title)
}

// ---- Deleted articles -----------------------------------------------------------------------------

type TrashRow = { id: number; post_id: string; title: string; slug: string; was_published: number; data: string; deleted_at: string }

/** The article's own content, without ids and dates the CMS keeps itself. */
const contentFields = (post: Post) => ({
  title: post.title, slug: post.slug, excerpt: post.excerpt, content: post.content, author: post.author, category: post.category,
  coverImage: post.coverImage, shareImage: post.shareImage, metaTitle: post.metaTitle, metaDescription: post.metaDescription,
  services: post.services ?? [], relatedPosts: post.relatedPosts ?? [],
  sources: (post.sources ?? []).map(({ title, url, publisher }) => ({ title, url, publisher: publisher ?? null })), featured: post.featured ?? false,
})

/** Drop references to things that were deleted in the meantime: the CMS cannot store them. */
async function withoutMissing(cms: BlogCms, fields: ReturnType<typeof contentFields>) {
  const [media, categories, authors, posts] = await Promise.all([
    cms.all<Media>('media'), cms.all<Category>('categories'), cms.all<Author>('authors'), allPosts(cms),
  ])
  const has = (items: Array<{ id: Id }>, id: Id | null) => id !== null && items.some((item) => String(item.id) === String(id))
  const missing: string[] = []
  const keep = (items: Array<{ id: Id }>, id: Id | null, label: string) => { if (id === null || has(items, id)) return id; missing.push(label); return null }
  for (const id of references(fields.content).media) if (!has(media, id)) missing.push(`image ${id} in the text`)
  return {
    missing,
    fields: {
      ...fields,
      author: keep(authors, fields.author, 'author'), category: keep(categories, fields.category, 'category'),
      coverImage: keep(media, fields.coverImage, 'cover image'), shareImage: keep(media, fields.shareImage, 'share image'),
      relatedPosts: fields.relatedPosts.filter((id) => has(posts, id)),
    },
  }
}

// ---- Tools ----------------------------------------------------------------------------------------

const schema = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, ...(required.length > 0 ? { required } : {}), additionalProperties: false })

const tools: Array<Omit<Tool, 'area'>> = [
  {
    name: 'blog_overview', title: 'Blog áttekintése', write: false,
    description: 'The vizitor.hu blog at a glance: number of articles, categories and authors (with descriptions), and the state of the latest website build. Call it before writing an article.',
    inputSchema: schema({}),
    async run(_args, ctx) {
      const { cms, siteUrl } = blogOf(ctx)
      const [posts, live, categories, authors, deploys] = await Promise.all([allPosts(cms), publicPosts(cms), cms.all<Category>('categories'), cms.all<Author>('authors'), cms.find<Deploy>('deploys', { sort: '-createdAt', limit: 1 })])
      const count = (key: 'category' | 'author', id: Id) => live.filter((post) => String(post[key]) === String(id)).length
      return {
        blog: `${siteUrl}/blog/`, articles: { published: live.length, neverPublishedOrWithdrawn: posts.length - live.length },
        categories: categories.map((item) => ({ id: item.id, name: item.name, slug: item.slug, description: item.description, publishedArticles: count('category', item.id) })),
        authors: authors.map((item) => ({ id: item.id, name: item.name, slug: item.slug, jobTitle: item.jobTitle, publishedArticles: count('author', item.id) })),
        lastBuild: deploys.docs[0] ? buildOut(deploys.docs[0]) : null,
      }
    },
  },
  {
    name: 'blog_list_articles', title: 'Cikkek listája', write: false,
    description: 'List or search the blog articles, drafts included, most recently changed first.',
    inputSchema: schema({
      query: { type: 'string', description: 'Words in the title, slug or excerpt.' },
      state: { type: 'string', enum: ['any', 'published', 'draft', 'changed', 'scheduled'], description: 'draft: not public; changed: public, with unpublished changes. Default any.' },
      category: { type: 'string', description: 'Name, slug or id.' },
      limit: { type: 'number', description: 'Default 50, max 200.' },
    }),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const category = given(args, 'category') ? await findNamed<Category>(blog.cms, 'categories', str(args, 'category')) : null
      const [posts, live, categories] = await Promise.all([allPosts(blog.cms), publicPosts(blog.cms), blog.cms.all<Category>('categories')])
      const liveById = new Map(live.map((post) => [String(post.id), post]))
      const words = (str(args, 'query', { optional: true, max: 200 }) ?? '').toLocaleLowerCase('hu').split(/\s+/).filter(Boolean)
      const state = str(args, 'state', { optional: true }) ?? 'any'
      const found = posts.filter((post) => {
        const isLive = liveById.has(String(post.id))
        if (category && String(post.category) !== String(category.id)) return false
        if (state === 'published' && !isLive) return false
        if (state === 'draft' && isLive) return false
        if (state === 'changed' && !(isLive && post._status === 'draft')) return false
        if (state === 'scheduled' && !(post.scheduledFor && post._status === 'draft')) return false
        const text = `${post.title} ${post.slug} ${post.excerpt ?? ''}`.toLocaleLowerCase('hu')
        return words.every((word) => text.includes(word))
      })
      return {
        count: found.length,
        articles: found.slice(0, num(args, 'limit', 50, 1, 200)).map((post) => ({ ...summary(blog, post, liveById.get(String(post.id)) ?? null), category: categories.find((item) => String(item.id) === String(post.category))?.name ?? null, excerpt: post.excerpt, ...(post.featured ? { featured: true } : {}) })),
      }
    },
  },
  {
    name: 'blog_get_article', title: 'Cikk olvasása', write: false,
    description: 'Read an article with all its fields; the content comes as Markdown. By default the latest saved version (with unpublished changes); version "live" is what visitors see. A {{blokk:…}} line stands for a part Markdown cannot express: leave it in place to keep it.',
    inputSchema: schema({ article: ARTICLE, version: { type: 'string', enum: ['latest', 'live'], description: 'Default latest.' } }, ['article']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const latest = await findPost(blog.cms, str(args, 'article'))
      const live = await livePost(blog.cms, latest.id)
      const post = args.version === 'live' ? live : latest
      if (!post) throw new ToolError('This article is not public, it has no live version.')
      const [{ markdown, preserved }, categories, authors] = await Promise.all([toMarkdown(post.content), blog.cms.all<Category>('categories'), blog.cms.all<Author>('authors')])
      const ids = [...references(post.content).media]
      const images = ids.length > 0 ? await blog.cms.all<Media>('media', { where: { id: { in: ids } } }) : []
      const name = (items: Array<{ id: Id; name: string }>, id: Id | null) => items.find((item) => String(item.id) === String(id))?.name ?? null
      return {
        ...summary(blog, latest, live), version: args.version === 'live' ? 'live' : 'latest',
        title: post.title, slug: post.slug, excerpt: post.excerpt, category: name(categories, post.category), author: name(authors, post.author),
        cover_image: post.coverImage, share_image: post.shareImage, meta_title: post.metaTitle, meta_description: post.metaDescription,
        services: post.services ?? [], sources: (post.sources ?? []).map(({ title, url, publisher }) => ({ title, url, ...(publisher ? { publisher } : {}) })),
        related_articles: post.relatedPosts ?? [], featured: Boolean(post.featured), contentUpdatedAt: post.contentUpdatedAt,
        redirectsFrom: (post.previousSlugs ?? []).map((item) => item.slug),
        ...(images.length > 0 ? { images: images.map((image) => ({ id: image.id, alt: image.alt })) } : {}),
        ...(preserved.length > 0 ? { preservedParts: preserved } : {}),
        content: markdown,
      }
    },
  },
  {
    name: 'blog_create_article', title: 'Új cikk', write: true, openWorld: true,
    description: 'Write a new article. Saved as a draft unless publish is true. Publish only when the user asked for it: it goes live on vizitor.hu.',
    inputSchema: schema({ ...ARTICLE_FIELDS, content: { type: 'string', description: CONTENT_DOC }, publish: { type: 'boolean', description: 'Default false (draft).' } }, ['title', 'content']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const publish = bool(args, 'publish') === true
      const fields = await fieldsFrom({ ...args, title: str(args, 'title') }, blog.cms)
      if (fields.author === undefined) {
        const authors = await blog.cms.all<Author>('authors')
        if (authors.length === 1) fields.author = authors[0].id
      }
      const content = await contentFrom(str(args, 'content', { max: MAX_CONTENT }), blog.cms)
      const post = await blog.cms.create<Post>('posts', { ...fields, content, _status: publish ? 'published' : 'draft' }, { draft: !publish })
      blog.log(publish ? 'blog_publish' : 'blog_save', post.title, 'new')
      return { created: summary(blog, post, publish ? post : null), note: publish ? BUILD_NOTE : 'Saved as a draft; not public yet (blog_publish_article).' }
    },
  },
  {
    name: 'blog_update_article', title: 'Cikk módosítása', write: true, openWorld: true, destructive: true,
    description: 'Change an article: only the given fields change. For the text give either edits (find and replace, best for small changes) or the whole new content. The change is saved as a draft and the live article stays as it is, unless publish is true. Publish only when the user asked for it.',
    inputSchema: schema({
      article: ARTICLE, ...ARTICLE_FIELDS,
      content: { type: 'string', description: `The whole new text. ${CONTENT_DOC}` },
      edits: { type: 'array', description: 'Replacements in the Markdown text that blog_get_article returns.', items: schema({ find: { type: 'string', description: 'Exact text, occurring once.' }, replace: { type: 'string', description: 'The new text; empty deletes it.' }, all: { type: 'boolean', description: 'Replace every occurrence.' } }, ['find', 'replace']) },
      significant_update: { type: 'boolean', description: 'True for a real update of the content (not a typo): the article shows the date of the update from the next publication on.' },
      expected_updated_at: { type: 'string', description: 'updatedAt from blog_get_article: refuse the change if somebody has edited the article since.' },
      publish: { type: 'boolean', description: 'Also publish it. This publishes every earlier unpublished change of the article too. Default false.' },
    }, ['article']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const post = await findPost(blog.cms, str(args, 'article'))
      const live = await livePost(blog.cms, post.id)
      const publish = bool(args, 'publish') === true
      if (given(args, 'expected_updated_at') && Date.parse(str(args, 'expected_updated_at')) !== Date.parse(post.updatedAt)) throw new ToolError(`The article was changed in the meantime (${post.updatedAt}). Read it again with blog_get_article.`)
      const data: Partial<Post> & { significantUpdate?: boolean } = await fieldsFrom(args, blog.cms)
      if (given(args, 'content') && given(args, 'edits')) throw new ToolError('Give either content or edits, not both.')
      if (given(args, 'content')) data.content = await contentFrom(str(args, 'content', { max: MAX_CONTENT }), blog.cms, post.content)
      if (given(args, 'edits')) data.content = await contentFrom(applyEdits((await toMarkdown(post.content)).markdown, list(args, 'edits', 100)), blog.cms, post.content)
      if (given(args, 'significant_update')) data.significantUpdate = bool(args, 'significant_update')
      if (Object.keys(data).length === 0) throw new ToolError('Nothing to change was given.')
      const saved = await blog.cms.update<Post>('posts', post.id, { ...data, slug: data.slug ?? post.slug, _status: publish ? 'published' : 'draft' }, { draft: !publish })
      blog.log(publish ? 'blog_publish' : 'blog_save', saved.title)
      return {
        updated: summary(blog, saved, publish ? saved : live), changed: Object.keys(data),
        note: publish ? BUILD_NOTE : live ? 'Saved as a draft; the live article is unchanged until it is published (blog_publish_article).' : 'Saved as a draft.',
        ...(publish && live && post._status === 'draft' ? { alsoPublished: 'The article had earlier unpublished changes; those are public now too.' } : {}),
      }
    },
  },
  {
    name: 'blog_publish_article', title: 'Cikk közzététele', write: true, openWorld: true,
    description: 'Publish the latest saved version of an article on vizitor.hu, now or at a given time (at), or cancel its scheduled publication. Only when the user asked for it.',
    inputSchema: schema({ article: ARTICLE, at: { type: 'string', description: 'Publish at this time instead of now: ISO 8601 with time zone, e.g. 2027-01-05T09:00:00+01:00.' }, cancel_schedule: { type: 'boolean', description: 'True: only cancel the scheduled publication.' } }, ['article']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const post = await findPost(blog.cms, str(args, 'article'))
      const live = await livePost(blog.cms, post.id)
      const draft = async (scheduledFor: string | null) => blog.cms.update<Post>('posts', post.id, { scheduledFor, slug: post.slug, _status: 'draft' }, { draft: true })
      if (bool(args, 'cancel_schedule') === true) {
        if (!post.scheduledFor) throw new ToolError('This article is not scheduled.')
        const saved = await draft(null)
        blog.log('blog_save', post.title)
        return { unscheduled: summary(blog, saved, live) }
      }
      if (post._status === 'published') throw new ToolError('The latest version of this article is already public.')
      assertComplete(post)
      if (given(args, 'at')) {
        const at = when(args, 'at')
        if (Date.parse(at) <= Date.now()) throw new ToolError(`The time to publish must be in the future (now: ${new Date().toISOString()}).`)
        const saved = await draft(at)
        blog.log('blog_schedule', post.title, at)
        return { scheduled: summary(blog, saved, live), note: 'The CMS publishes it at that time by itself.' }
      }
      const saved = await blog.cms.update<Post>('posts', post.id, { slug: post.slug, _status: 'published' })
      blog.log('blog_publish', saved.title)
      return { published: summary(blog, saved, saved), note: BUILD_NOTE }
    },
  },
  {
    name: 'blog_unpublish_article', title: 'Közzététel visszavonása', write: true, openWorld: true, destructive: true,
    description: 'Take an article off vizitor.hu; it stays in the CMS as a draft. Its address gives 404 after the rebuild. Only when the user asked for it.',
    inputSchema: schema({ article: ARTICLE }, ['article']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const post = await findPost(blog.cms, str(args, 'article'))
      if (!(await livePost(blog.cms, post.id))) throw new ToolError('This article is not public.')
      const saved = await blog.cms.update<Post>('posts', post.id, { slug: post.slug, scheduledFor: null, _status: 'draft' })
      blog.log('blog_unpublish', saved.title)
      return { unpublished: summary(blog, saved, null), note: BUILD_NOTE }
    },
  },
  {
    name: 'blog_delete_article', title: 'Cikk törlése', write: true, openWorld: true, destructive: true,
    description: 'Delete an article from the blog. A published one disappears from vizitor.hu too. A copy is kept and can be brought back as a draft with blog_restore_article. Only when the user asked for this article to be deleted; to only take it offline use blog_unpublish_article.',
    inputSchema: schema({ article: ARTICLE }, ['article']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const latest = await findPost(blog.cms, str(args, 'article'))
      const live = await livePost(blog.cms, latest.id)
      const linkedFrom = (await publicPosts(blog.cms)).filter((post) => String(post.id) !== String(latest.id) && references(post.content).posts.has(String(latest.id))).map((post) => post.title)
      // The copy first: if the CMS then refuses, there is nothing to undo but this row.
      const kept = blog.db.prepare('INSERT INTO blog_trash (post_id, title, slug, was_published, data, deleted_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(String(latest.id), latest.title, latest.slug, live ? 1 : 0, JSON.stringify({ latest, live }), new Date().toISOString())
      try { await blog.cms.remove('posts', latest.id) } catch (error) {
        const still = await blog.cms.get<Post>('posts', latest.id, { draft: true }).then(() => true, () => false)
        if (still) blog.db.prepare('DELETE FROM blog_trash WHERE id = ?').run(kept.lastInsertRowid)
        throw error
      }
      blog.log('blog_delete', latest.title)
      return {
        deleted: { title: latest.title, slug: latest.slug, wasPublished: Boolean(live) }, deletedId: Number(kept.lastInsertRowid),
        note: `Can be brought back with blog_restore_article.${live ? ` ${BUILD_NOTE}` : ''}`,
        ...(linkedFrom.length > 0 ? { linkedFrom, linkNote: 'These articles linked to it; there the link becomes plain text.' } : {}),
      }
    },
  },
  {
    name: 'blog_list_deleted', title: 'Törölt cikkek', write: false,
    description: 'Articles deleted through this connector that can be restored.',
    inputSchema: schema({}),
    async run(_args, ctx) {
      const rows = blogOf(ctx).db.prepare('SELECT id, title, slug, was_published, deleted_at FROM blog_trash ORDER BY id DESC').all() as TrashRow[]
      return { deleted: rows.map((row) => ({ deletedId: row.id, title: row.title, slug: row.slug, wasPublished: Boolean(row.was_published), deletedAt: row.deleted_at })) }
    },
  },
  {
    name: 'blog_restore_article', title: 'Törölt cikk visszaállítása', write: true,
    description: 'Bring back an article deleted through this connector, as a draft with a new id (deletedId from blog_list_deleted). Publish it again with blog_publish_article.',
    inputSchema: schema({ deleted_id: { type: 'number' } }, ['deleted_id']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const row = blog.db.prepare('SELECT * FROM blog_trash WHERE id = ?').get(num(args, 'deleted_id', 0, 1, Number.MAX_SAFE_INTEGER)) as TrashRow | undefined
      if (!row) throw new ToolError('No deleted article with this id (blog_list_deleted).')
      const { latest, live } = JSON.parse(row.data) as { latest: Post; live: Post | null }
      const kept = (post: Post) => ({ publishedAt: post.publishedAt, contentUpdatedAt: post.contentUpdatedAt, previousSlugs: (post.previousSlugs ?? []).map(({ slug }) => ({ slug })), _status: 'draft' as const })
      const { fields, missing } = await withoutMissing(blog.cms, contentFields(latest))
      const base = live && latest._status === 'draft' ? await withoutMissing(blog.cms, contentFields(live)) : null
      // Unpublished changes come back on top of the text that was live, which stays among the versions.
      let saved = await blog.cms.create<Post>('posts', { ...(base?.fields ?? fields), ...kept(live ?? latest) }, { draft: true })
      if (base) saved = await blog.cms.update<Post>('posts', saved.id, { ...fields, ...kept(latest) }, { draft: true })
      blog.db.prepare('DELETE FROM blog_trash WHERE id = ?').run(row.id)
      blog.log('blog_restore', saved.title)
      return { restored: summary(blog, saved, null), ...(missing.length > 0 ? { missing, missingNote: 'These no longer exist in the CMS and have to be set again.' } : {}), note: 'It is a draft; publish it with blog_publish_article.' }
    },
  },
  {
    name: 'blog_list_versions', title: 'Cikk korábbi változatai', write: false,
    description: 'The saved versions of an article, newest first (the CMS keeps the last 50).',
    inputSchema: schema({ article: ARTICLE, limit: { type: 'number', description: 'Default 20, max 50.' } }, ['article']),
    async run(args, ctx) {
      const { cms } = blogOf(ctx)
      const post = await findPost(cms, str(args, 'article'))
      const page = await cms.find<Version>('posts/versions', { where: { parent: { equals: post.id } }, sort: '-updatedAt', limit: num(args, 'limit', 20, 1, 50) })
      return { article: post.title, count: page.totalDocs, versions: page.docs.map((item) => ({ versionId: item.id, savedAt: item.updatedAt, state: item.version._status, title: item.version.title })) }
    },
  },
  {
    name: 'blog_restore_version', title: 'Korábbi változat visszaállítása', write: true,
    description: 'Put back the content of an earlier version (versionId from blog_list_versions) as a draft. The live article does not change until it is published; the address and the publication date stay.',
    inputSchema: schema({ article: ARTICLE, version_id: { type: 'string' } }, ['article', 'version_id']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const post = await findPost(blog.cms, str(args, 'article'))
      const version = await blog.cms.get<Version>('posts/versions', refOf(args.version_id))
      if (String(version.parent) !== String(post.id)) throw new ToolError('This version belongs to another article.')
      const { fields, missing } = await withoutMissing(blog.cms, contentFields(version.version))
      const saved = await blog.cms.update<Post>('posts', post.id, { ...fields, slug: post.slug, _status: 'draft' }, { draft: true })
      blog.log('blog_restore', saved.title, 'version')
      return { restored: summary(blog, saved, await livePost(blog.cms, post.id)), fromVersionSavedAt: version.updatedAt, ...(missing.length > 0 ? { missing } : {}), note: 'Saved as a draft; publish it with blog_publish_article.' }
    },
  },
  {
    name: 'blog_save_category', title: 'Kategória mentése', write: true, openWorld: true,
    description: 'Create a category, or change one when category is given. Changes of a category in use appear on the website.',
    inputSchema: schema({ category: { type: 'string', description: 'The category to change (name, slug or id). Leave out to create one.' }, name: { type: 'string' }, slug: { type: 'string', description: 'Address: /blog/kategoria/<slug>/. There is no redirect after a change.' }, description: { type: 'string', description: 'Intro and meta description of the category page, max 400 characters.' } }),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const data = named(args, { ...(given(args, 'description') ? { description: clearable(args, 'description', 400) } : {}) })
      const saved = given(args, 'category')
        ? await blog.cms.update<Category>('categories', (await findNamed<Category>(blog.cms, 'categories', str(args, 'category'))).id, data)
        : await blog.cms.create<Category>('categories', { ...data, name: limited(args, 'name', 120) })
      blog.log('blog_settings', saved.name, 'category')
      return { saved: { id: saved.id, name: saved.name, slug: saved.slug, description: saved.description } }
    },
  },
  {
    name: 'blog_delete_category', title: 'Kategória törlése', write: true, destructive: true,
    description: 'Permanently delete a category no article uses.',
    inputSchema: schema({ category: { type: 'string', description: 'Name, slug or id.' } }, ['category']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const category = await findNamed<Category>(blog.cms, 'categories', str(args, 'category'))
      refuseIfUsed(category.name, await usedIn(blog.cms, (post) => String(post.category) === String(category.id)))
      await blog.cms.remove('categories', category.id)
      blog.log('blog_settings', category.name, 'category deleted')
      return { deleted: category.name }
    },
  },
  {
    name: 'blog_save_author', title: 'Szerző mentése', write: true, openWorld: true,
    description: 'Create an author, or change one when author is given. Changes of an author with articles appear on the website.',
    inputSchema: schema({
      author: { type: 'string', description: 'The author to change (name, slug or id). Leave out to create one.' }, name: { type: 'string' }, slug: { type: 'string' },
      job_title: { type: 'string' }, bio: { type: 'string', description: 'Max 600 characters.' }, photo: { type: 'string', description: 'Image id. Empty string removes it.' },
      profiles: { type: 'array', items: { type: 'string' }, description: 'https:// addresses of real public profiles (replaces the list).' },
    }),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const data = named(args, {
        ...(given(args, 'job_title') ? { jobTitle: clearable(args, 'job_title', 200) } : {}),
        ...(given(args, 'bio') ? { bio: clearable(args, 'bio', 600) } : {}),
        ...(given(args, 'photo') ? { photo: args.photo === '' ? null : (await findImage(blog.cms, args.photo)).id } : {}),
        ...(given(args, 'profiles') ? { sameAs: list(args, 'profiles', 20).map((url) => ({ url: String(url) })) } : {}),
      })
      const saved = given(args, 'author')
        ? await blog.cms.update<Author>('authors', (await findNamed<Author>(blog.cms, 'authors', str(args, 'author'))).id, data)
        : await blog.cms.create<Author>('authors', { ...data, name: limited(args, 'name', 120) })
      blog.log('blog_settings', saved.name, 'author')
      return { saved: { id: saved.id, name: saved.name, slug: saved.slug, jobTitle: saved.jobTitle, bio: saved.bio, photo: saved.photo, profiles: (saved.sameAs ?? []).map((item) => item.url) } }
    },
  },
  {
    name: 'blog_delete_author', title: 'Szerző törlése', write: true, destructive: true,
    description: 'Permanently delete an author who has no articles.',
    inputSchema: schema({ author: { type: 'string', description: 'Name, slug or id.' } }, ['author']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const author = await findNamed<Author>(blog.cms, 'authors', str(args, 'author'))
      refuseIfUsed(author.name, await usedIn(blog.cms, (post) => String(post.author) === String(author.id)))
      await blog.cms.remove('authors', author.id)
      blog.log('blog_settings', author.name, 'author deleted')
      return { deleted: author.name }
    },
  },
  {
    name: 'blog_list_images', title: 'Blogképek', write: false,
    description: 'List or search the images uploaded to the CMS, newest first.',
    inputSchema: schema({ query: { type: 'string', description: 'Part of the file name, alt text or caption.' }, limit: { type: 'number', description: 'Default 30, max 100.' }, page: { type: 'number' } }),
    async run(args, ctx) {
      const { cms } = blogOf(ctx)
      const query = str(args, 'query', { optional: true, max: 200 })
      const page: Page<Media> = await cms.find<Media>('media', { sort: '-createdAt', limit: num(args, 'limit', 30, 1, 100), page: num(args, 'page', 1, 1, 10_000), ...(query ? { where: { or: ['filename', 'alt', 'caption'].map((field) => ({ [field]: { like: query } })) } } : {}) })
      return { count: page.totalDocs, page: page.page, pages: page.totalPages, images: page.docs.map((image) => imageOut(cms, image)) }
    },
  },
  {
    name: 'blog_view_image', title: 'Blogkép megnézése', write: false,
    description: 'Look at an image of the CMS (a small version), with its data.',
    inputSchema: schema({ image: { type: 'string', description: 'Image id.' } }, ['image']),
    async run(args, ctx) {
      const { cms } = blogOf(ctx)
      const image = await findImage(cms, args.image)
      const { data, type } = await cms.file(image.sizes?.thumbnail?.filename || image.filename)
      const info = { type: 'text' as const, text: JSON.stringify(imageOut(cms, image)) }
      return { content: data.length <= 4 * 1024 * 1024 ? [info, { type: 'image', data: data.toString('base64'), mimeType: type }] : [info] } satisfies ToolResult
    },
  },
  {
    name: 'blog_upload_image', title: 'Blogkép feltöltése', write: true,
    description: 'Upload an image (JPEG, PNG, WebP, AVIF, GIF; max 20 MB) to the CMS: from the vizitor storage (path, optionally space), or as base64 content with a name (max 5 MB). Returns the id to use in articles. Anyone who knows its address can open an uploaded image.',
    inputSchema: schema({
      path: { type: 'string', description: 'The image in the storage: a path or an "f:…" id.' }, space: { type: 'string', description: 'The space of path, when it is not the main drive.' },
      content: { type: 'string', description: 'Base64 data, instead of path.' }, name: { type: 'string', description: 'File name with extension. Required with content.' },
      alt: { type: 'string', description: 'What the picture shows, for screen readers. Max 200 characters.' }, caption: { type: 'string', description: 'Shown under the picture, max 300.' }, credit: { type: 'string', description: 'Source, e.g. "Fotó: Unsplash / Név", max 160.' },
    }, ['alt']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const details = imageDetails(args)
      if (given(args, 'path') === given(args, 'content')) throw new ToolError('Give either path (from the storage) or content (base64).')
      let data: Buffer
      let name = str(args, 'name', { optional: true, max: 200 })
      if (given(args, 'path')) {
        const file = await ctx.storedFile(str(args, 'path'), args.space, MAX_IMAGE_BYTES)
        data = file.data
        name ??= file.name
      } else {
        data = Buffer.from(str(args, 'content', { max: 7 * 1024 * 1024 }), 'base64')
        if (!name) throw new ToolError('Give the file name (name) too.')
      }
      const type = IMAGE_TYPES[name.split('.').pop()?.toLowerCase() ?? '']
      if (!type) throw new ToolError('Only JPEG, PNG, WebP, AVIF and GIF images can be used; the file name must end accordingly.')
      if (data.length === 0) throw new ToolError('The image is empty.')
      const form = new FormData()
      form.set('_payload', JSON.stringify(details))
      form.set('file', new Blob([new Uint8Array(data)], { type }), name)
      const image = await blog.cms.create<Media>('media', form)
      blog.log('blog_image', image.filename, 'new')
      return { uploaded: imageOut(blog.cms, image) }
    },
  },
  {
    name: 'blog_update_image', title: 'Blogkép adatai', write: true, openWorld: true,
    description: 'Change the alt text, caption or credit of an image. For an image in a published article the website is rebuilt.',
    inputSchema: schema({ image: { type: 'string', description: 'Image id.' }, alt: { type: 'string' }, caption: { type: 'string', description: 'Empty string removes it.' }, credit: { type: 'string', description: 'Empty string removes it.' } }, ['image']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const details = imageDetails(args)
      if (Object.keys(details).length === 0) throw new ToolError('Nothing to change was given.')
      const image = await blog.cms.update<Media>('media', (await findImage(blog.cms, args.image)).id, details)
      blog.log('blog_image', image.filename)
      return { updated: imageOut(blog.cms, image) }
    },
  },
  {
    name: 'blog_delete_image', title: 'Blogkép törlése', write: true, destructive: true,
    description: 'Permanently delete an image no article or author uses. It cannot be restored. Only when the user asked for it.',
    inputSchema: schema({ image: { type: 'string', description: 'Image id.' } }, ['image']),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      const image = await findImage(blog.cms, args.image)
      const id = String(image.id)
      const articles = await usedIn(blog.cms, (post) => String(post.coverImage) === id || String(post.shareImage) === id || references(post.content).media.has(id))
      const authors = (await blog.cms.all<Author>('authors')).filter((author) => String(author.photo) === id).map((author) => author.name)
      refuseIfUsed(image.filename, [...articles, ...authors])
      await blog.cms.remove('media', image.id)
      blog.log('blog_image', image.filename, 'deleted')
      return { deleted: image.filename }
    },
  },
  {
    name: 'blog_deploy_status', title: 'Weboldal frissítésének állapota', write: false,
    description: 'The latest website builds started by blog changes: whether a published change is already live on vizitor.hu.',
    inputSchema: schema({}),
    async run(_args, ctx) {
      const { docs } = await blogOf(ctx).cms.find<Deploy>('deploys', { sort: '-createdAt', limit: 5 })
      return { builds: docs.map(buildOut) }
    },
  },
  {
    name: 'blog_rebuild', title: 'Weboldal újraépítése', write: true, openWorld: true,
    description: 'Start a build of vizitor.hu by hand. Publishing does it by itself; use this only when a build failed or the user asks for it.',
    inputSchema: schema({ reason: { type: 'string', description: 'A short reason for the log.' } }),
    async run(args, ctx) {
      const blog = blogOf(ctx)
      await blog.cms.create<Deploy>('deploys', { reason: str(args, 'reason', { optional: true, max: 200 }) ?? 'MI-csatlakozó' })
      blog.log('blog_settings', 'vizitor.hu', 'rebuild')
      return { requested: true, note: BUILD_NOTE }
    },
  },
]

export const BLOG_TOOLS: Tool[] = tools.map((tool) => ({ ...tool, area: 'blog' }))

type Version = { id: Id; parent: Id; updatedAt: string; version: Post }

const BUILD_STATES: Record<string, string> = { queued: 'waiting', request: 'requested by hand', triggered: 'building, not live yet', live: 'live', unconfirmed: 'not confirmed: check the Vercel deployment', failed: 'failed', superseded: 'replaced by a newer change' }
const buildOut = (deploy: Deploy) => ({ state: BUILD_STATES[deploy.status] ?? deploy.status, reason: deploy.reason, requestedAt: deploy.createdAt, startedAt: deploy.triggeredAt, liveAt: deploy.liveAt, ...(deploy.lastError ? { error: deploy.lastError } : {}) })

function named(args: Args, rest: Record<string, unknown>) {
  const data = { ...(given(args, 'name') ? { name: limited(args, 'name', 120) } : {}), ...(given(args, 'slug') ? { slug: limited(args, 'slug', 80) } : {}), ...rest }
  if (Object.keys(data).length === 0) throw new ToolError('Nothing to save was given.')
  return data
}

const imageDetails = (args: Args) => ({
  ...(given(args, 'alt') ? { alt: limited(args, 'alt', 200) } : {}),
  ...(given(args, 'caption') ? { caption: clearable(args, 'caption', 300) } : {}),
  ...(given(args, 'credit') ? { credit: clearable(args, 'credit', 160) } : {}),
})

function refuseIfUsed(name: string, users: string[]) {
  if (users.length > 0) throw new ToolError(`"${name}" is in use, so it was not deleted: ${users.slice(0, 10).join('; ')}${users.length > 10 ? ` and ${users.length - 10} more` : ''}.`)
}

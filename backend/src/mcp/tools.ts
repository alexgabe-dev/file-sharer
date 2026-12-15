import { randomUUID } from 'node:crypto'
import type { McpAuth } from './oauth'
import { docxText, isDocx, isPdf, isTextLike, pdfText } from '../search/extract'

/**
 * The tools the AI connector offers. Every tool works through the app's own HTTP API (in-process),
 * as the connection's owner session, so authorization, validation, protected-folder locks and the
 * activity log behave exactly as in the browser. Nothing here can delete permanently.
 */

export type ApiCall = <T = unknown>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, body?: unknown, contentType?: string) => Promise<T>
export type ApiBytes = (url: string) => Promise<{ data: Buffer; type: string }>

export type ToolContext = {
  api: ApiCall
  bytes: ApiBytes
  auth: McpAuth
  appUrl: string
  /** A short-lived direct download link for a file or a folder (ZIP). */
  downloadLink: (spaceToken: string, kind: 'file' | 'folder', id: string) => string
}

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
export type ToolResult = { content: Content[]; isError?: boolean }

export class ToolError extends Error {}

type Args = Record<string, unknown>
type Tool = {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown>
  write: boolean
  destructive?: boolean
  run: (args: Args, ctx: ToolContext) => Promise<unknown>
}

// ---- Data model -------------------------------------------------------------------------

type SpaceInfo = { token: string; name: string; kind: 'drive' | 'vault' | 'space'; locked: boolean }
type ApiFolder = { id: string; name: string; parentId: string | null; createdAt: string; updatedAt: string; starred: boolean; deletedAt: string | null }
type ApiFile = { id: string; name: string; mimeType: string; sizeBytes: number; uploadedAt: string; updatedAt: string; folderId: string | null; status: string; width: number | null; height: number | null; durationSeconds: number | null; hasThumbnail: boolean; hasPreview: boolean; starred: boolean; deletedAt: string | null; uploaderName: string | null }
type Tree = { space: SpaceInfo; folders: ApiFolder[]; files: ApiFile[]; folderById: Map<string, ApiFolder>; pathOf: (folderId: string | null) => string }
type Item = { kind: 'file'; file: ApiFile } | { kind: 'folder'; folder: ApiFolder } | { kind: 'root' }

const fold = (value: string) => value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
const spaceLabel = (space: SpaceInfo) => (space.kind === 'drive' ? 'Saját meghajtó' : space.name)

function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit += 1 }
  return `${value.toFixed(value < 10 ? 1 : 0)} ${units[unit]}`
}

function buildTree(space: SpaceInfo, folders: ApiFolder[], files: ApiFile[]): Tree {
  const folderById = new Map(folders.map((folder) => [folder.id, folder]))
  const cache = new Map<string, string>()
  const pathOf = (folderId: string | null): string => {
    if (!folderId) return '/'
    const hit = cache.get(folderId)
    if (hit) return hit
    const folder = folderById.get(folderId)
    const value = folder ? `${pathOf(folder.parentId).replace(/\/$/, '')}/${folder.name}` : '/'
    cache.set(folderId, value)
    return value
  }
  return { space, folders, files, folderById, pathOf }
}

const fileOut = (tree: Tree, file: ApiFile) => ({
  type: 'file', id: `f:${file.id}`, name: file.name, path: `${tree.pathOf(file.folderId).replace(/\/$/, '')}/${file.name}`,
  space: spaceLabel(tree.space), size: formatBytes(file.sizeBytes), sizeBytes: file.sizeBytes, mimeType: file.mimeType,
  modified: file.updatedAt, uploaded: file.uploadedAt, ...(file.starred ? { starred: true } : {}),
  ...(file.uploaderName ? { uploadedBy: file.uploaderName } : {}), ...(file.deletedAt ? { deletedAt: file.deletedAt } : {}),
})
const folderOut = (tree: Tree, folder: ApiFolder) => ({
  type: 'folder', id: `d:${folder.id}`, name: folder.name, path: tree.pathOf(folder.id), space: spaceLabel(tree.space),
  modified: folder.updatedAt, ...(folder.starred ? { starred: true } : {}), ...(folder.deletedAt ? { deletedAt: folder.deletedAt } : {}),
})

// ---- Argument helpers -------------------------------------------------------------------

function str(args: Args, key: string, options: { optional: true; max?: number }): string | undefined
function str(args: Args, key: string, options?: { optional?: false; max?: number }): string
function str(args: Args, key: string, options: { optional?: boolean; max?: number } = {}) {
  const value = args[key]
  if (value === undefined || value === null || value === '') {
    if (options.optional) return undefined
    throw new ToolError(`Missing argument: ${key}`)
  }
  if (typeof value !== 'string') throw new ToolError(`${key} must be a string.`)
  if (value.length > (options.max ?? 1000)) throw new ToolError(`${key} is too long.`)
  return value
}
function strList(args: Args, key: string): string[] {
  const value = args[key]
  const list = typeof value === 'string' ? [value] : value
  if (!Array.isArray(list) || list.length === 0 || list.length > 200 || !list.every((item) => typeof item === 'string' && item.length <= 1000)) throw new ToolError(`${key} must be a list of 1–200 paths or ids.`)
  return list as string[]
}
function num(args: Args, key: string, fallback: number, min: number, max: number) {
  const value = args[key]
  if (value === undefined || value === null) return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new ToolError(`${key} must be between ${min} and ${max}.`)
  return parsed
}
const bool = (args: Args, key: string) => (args[key] === undefined || args[key] === null ? undefined : args[key] === true || args[key] === 'true')

const SPACE_ARG = { type: 'string', description: 'Which space: "Saját meghajtó" (default) or the name of a protected folder (vault), as list_spaces shows it.' }
const ITEM_DOC = 'A path inside the space such as "/Ügyfelek/ACME/szerződés.pdf", or an id from another tool ("f:…" file, "d:…" folder).'

// ---- Space and item resolution ------------------------------------------------------------

async function openSpaces(ctx: ToolContext) {
  const spaces = await ctx.api<SpaceInfo[]>('GET', '/api/v1/spaces')
  return spaces
}

async function resolveSpace(ctx: ToolContext, ref: unknown): Promise<SpaceInfo> {
  const spaces = await openSpaces(ctx)
  if (ref === undefined || ref === null || ref === '') {
    const drive = spaces.find((space) => space.kind === 'drive') ?? spaces.find((space) => !space.locked)
    if (!drive) throw new ToolError('No space is available to this connection.')
    return drive
  }
  if (typeof ref !== 'string') throw new ToolError('space must be a string.')
  const wanted = fold(ref.trim())
  const found = spaces.find((space) => space.token === ref || fold(space.name) === wanted || fold(spaceLabel(space)) === wanted)
  if (!found) throw new ToolError(`No space named "${ref}". Available: ${spaces.map((space) => spaceLabel(space)).join(', ')}.`)
  if (found.locked) throw new ToolError(`"${found.name}" is a protected folder this connection was not given access to. The owner can reconnect and tick it on the approval page.`)
  return found
}

async function loadTree(ctx: ToolContext, space: SpaceInfo): Promise<Tree> {
  const [folders, files] = await Promise.all([
    ctx.api<ApiFolder[]>('GET', `/api/v1/spaces/${space.token}/folders`),
    ctx.api<ApiFile[]>('GET', `/api/v1/spaces/${space.token}/files`),
  ])
  return buildTree(space, folders, files)
}

async function loadTrash(ctx: ToolContext, space: SpaceInfo): Promise<Tree> {
  const [folders, files, live] = await Promise.all([
    ctx.api<ApiFolder[]>('GET', `/api/v1/spaces/${space.token}/trash/folders`),
    ctx.api<ApiFile[]>('GET', `/api/v1/spaces/${space.token}/trash`),
    ctx.api<ApiFolder[]>('GET', `/api/v1/spaces/${space.token}/folders`),
  ])
  // Paths of trashed items are shown where they used to be.
  return buildTree(space, [...live, ...folders], files)
}

const segmentsOf = (path: string) => path.normalize('NFC').split('/').map((part) => part.trim()).filter(Boolean)

function findChild<T extends { name: string }>(list: T[], name: string): T | undefined {
  return list.find((item) => item.name.normalize('NFC') === name) ?? list.find((item) => fold(item.name) === fold(name))
}

function resolveItem(tree: Tree, ref: string): Item {
  const value = ref.trim()
  const id = /^([fd]):([0-9a-f-]{8,64})$/i.exec(value)
  if (id) {
    if (id[1] === 'f') { const file = tree.files.find((item) => item.id === id[2]); if (file) return { kind: 'file', file } }
    else { const folder = tree.folderById.get(id[2]); if (folder) return { kind: 'folder', folder } }
    throw new ToolError(`No item with id ${value} in "${spaceLabel(tree.space)}".`)
  }
  const parts = segmentsOf(value)
  if (parts.length === 0) return { kind: 'root' }
  let parent: string | null = null
  for (let index = 0; index < parts.length; index += 1) {
    const last = index === parts.length - 1
    const folder = findChild(tree.folders.filter((item) => item.parentId === parent && !item.deletedAt), parts[index])
    if (folder) { if (last) return { kind: 'folder', folder }; parent = folder.id; continue }
    if (last) {
      const file = findChild(tree.files.filter((item) => item.folderId === parent), parts[index])
      if (file) return { kind: 'file', file }
    }
    throw new ToolError(`Not found in "${spaceLabel(tree.space)}": ${value}. Use list_folder or search to find the exact path.`)
  }
  return { kind: 'root' }
}

function resolveFolder(tree: Tree, ref: string | undefined): ApiFolder | null {
  if (!ref) return null
  const item = resolveItem(tree, ref)
  if (item.kind === 'file') throw new ToolError(`${ref} is a file, not a folder.`)
  return item.kind === 'folder' ? item.folder : null
}

function splitItems(tree: Tree, refs: string[]) {
  const ids: string[] = []
  const folderIds: string[] = []
  const names: string[] = []
  for (const ref of refs) {
    const item = resolveItem(tree, ref)
    if (item.kind === 'root') throw new ToolError('The root of a space cannot be used here.')
    if (item.kind === 'file') { ids.push(item.file.id); names.push(item.file.name) } else { folderIds.push(item.folder.id); names.push(item.folder.name) }
  }
  return { ids, folderIds, names }
}

// ---- Tools ------------------------------------------------------------------------------------

const MAX_READ_BYTES = 25 * 1024 * 1024
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

export const TOOLS: Tool[] = [
  {
    name: 'list_spaces', title: 'Tárhelyek listája', write: false,
    description: 'List the spaces of the vizitor storage: "Saját meghajtó" (the main drive) and the protected folders (vaults). Vaults not opened for this connection are marked locked. Also shows storage usage.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    async run(_args, ctx) {
      const spaces = await openSpaces(ctx)
      const drive = spaces.find((space) => space.kind === 'drive')
      const usage = drive ? await ctx.api<{ total: { usedBytes: number; fileCount: number; trashBytes: number; diskFreeBytes: number | null } | null }>('GET', `/api/v1/spaces/${drive.token}/usage`) : null
      return {
        spaces: spaces.map((space) => ({ name: spaceLabel(space), kind: space.kind === 'drive' ? 'drive' : 'vault', accessible: !space.locked })),
        ...(usage?.total ? { usage: { used: formatBytes(usage.total.usedBytes), files: usage.total.fileCount, inTrash: formatBytes(usage.total.trashBytes), diskFree: usage.total.diskFreeBytes === null ? null : formatBytes(usage.total.diskFreeBytes) } } : {}),
      }
    },
  },
  {
    name: 'list_folder', title: 'Mappa tartalma', write: false,
    description: 'List the folders and files directly inside a folder (default: the root of the space). Returns paths and ids usable in every other tool.',
    inputSchema: { type: 'object', properties: { path: { type: 'string', description: `Folder path, e.g. "/Ügyfelek/ACME". Default "/". ${ITEM_DOC}` }, space: SPACE_ARG }, additionalProperties: false },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const folder = resolveFolder(tree, str(args, 'path', { optional: true }))
      const parentId = folder?.id ?? null
      const folders = tree.folders.filter((item) => item.parentId === parentId).sort((a, b) => a.name.localeCompare(b.name, 'hu'))
      const files = tree.files.filter((item) => item.folderId === parentId).sort((a, b) => a.name.localeCompare(b.name, 'hu'))
      return { space: spaceLabel(tree.space), path: tree.pathOf(parentId), folders: folders.map((item) => folderOut(tree, item)), files: files.map((item) => fileOut(tree, item)) }
    },
  },
  {
    name: 'search', title: 'Keresés', write: false,
    description: 'Find files and folders by name, and files by their content: the text of PDFs, Word (.docx) and text files is indexed (accent- and case-insensitive; every word must appear, in the name/path or in the text). Content matches carry an excerpt with the matched words in «». Searches every accessible space unless one is given.',
    inputSchema: {
      type: 'object', required: ['query'], additionalProperties: false,
      properties: { query: { type: 'string', description: 'Words to look for, e.g. "acme szerződés 2026".' }, space: SPACE_ARG, type: { type: 'string', enum: ['file', 'folder', 'any'], description: 'Default any.' }, limit: { type: 'number', description: 'Max results (default 50, max 200).' } },
    },
    async run(args, ctx) {
      const words = fold(str(args, 'query', { max: 200 })).split(/\s+/).filter(Boolean)
      const type = str(args, 'type', { optional: true }) ?? 'any'
      const limit = num(args, 'limit', 50, 1, 200)
      const spaces = args.space ? [await resolveSpace(ctx, args.space)] : (await openSpaces(ctx)).filter((space) => !space.locked)
      const results: Array<Record<string, unknown>> = []
      for (const space of spaces) {
        const tree = await loadTree(ctx, space)
        const hit = (name: string, path: string) => { const haystack = fold(`${path} ${name}`); return words.every((word) => haystack.includes(word)) }
        if (type !== 'file') for (const folder of tree.folders) if (hit(folder.name, tree.pathOf(folder.id))) results.push(folderOut(tree, folder))
        if (type !== 'folder') {
          const byName = new Set<string>()
          for (const file of tree.files) if (hit(file.name, tree.pathOf(file.folderId))) { byName.add(file.id); results.push(fileOut(tree, file)) }
          // Then files whose text matches (best first); trashed files are not in tree.files.
          const query = str(args, 'query', { max: 200 }).trim()
          if (query.length >= 2) {
            const { results: hits } = await ctx.api<{ results: Array<{ fileId: string; snippet: string | null }> }>('GET', `/api/v1/spaces/${space.token}/search?q=${encodeURIComponent(query)}`)
            for (const found of hits) {
              const file = tree.files.find((candidate) => candidate.id === found.fileId)
              if (!file || byName.has(file.id)) continue
              results.push({ ...fileOut(tree, file), matchedIn: 'content', ...(found.snippet ? { excerpt: found.snippet.replaceAll('\u0002', '«').replaceAll('\u0003', '»') } : {}) })
            }
          }
        }
      }
      return { count: results.length, results: results.slice(0, limit), ...(results.length > limit ? { note: `Showing ${limit} of ${results.length}; refine the query.` } : {}) }
    },
  },
  {
    name: 'recent_files', title: 'Legutóbbi fájlok', write: false,
    description: 'The most recently uploaded or changed files across the accessible spaces, newest first. Files that partners sent through a file request link show who uploaded them (uploadedBy).',
    inputSchema: { type: 'object', properties: { limit: { type: 'number', description: 'Default 20, max 100.' }, space: SPACE_ARG }, additionalProperties: false },
    async run(args, ctx) {
      const limit = num(args, 'limit', 20, 1, 100)
      const spaces = args.space ? [await resolveSpace(ctx, args.space)] : (await openSpaces(ctx)).filter((space) => !space.locked)
      const all: Array<{ at: string; out: Record<string, unknown> }> = []
      for (const space of spaces) {
        const tree = await loadTree(ctx, space)
        for (const file of tree.files) all.push({ at: file.updatedAt > file.uploadedAt ? file.updatedAt : file.uploadedAt, out: fileOut(tree, file) })
      }
      return { files: all.sort((a, b) => b.at.localeCompare(a.at)).slice(0, limit).map((entry) => entry.out) }
    },
  },
  {
    name: 'read_file', title: 'Fájl elolvasása', write: false,
    description: 'Read a file: the text of text files, PDFs and Word (.docx) documents, or an image preview for pictures. Other types (video, audio, archives) return details and a download link.',
    inputSchema: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', description: ITEM_DOC }, space: SPACE_ARG, max_chars: { type: 'number', description: 'Max characters of text to return (default 60000, max 400000).' } } },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const item = resolveItem(tree, str(args, 'path'))
      if (item.kind !== 'file') throw new ToolError('This is a folder; use list_folder.')
      const file = item.file
      const info = fileOut(tree, file)
      const maxChars = num(args, 'max_chars', 60_000, 100, 400_000)
      const base = `/api/v1/spaces/${tree.space.token}/files/${file.id}`
      if (file.mimeType.startsWith('image/')) {
        const source = file.hasPreview ? `${base}/preview` : file.hasThumbnail ? `${base}/thumbnail` : IMAGE_TYPES.has(file.mimeType) && file.sizeBytes <= 4 * 1024 * 1024 ? `${base}/content` : null
        if (source) {
          const { data, type } = await ctx.bytes(source)
          return { content: [{ type: 'text', text: JSON.stringify(info) }, { type: 'image', data: data.toString('base64'), mimeType: type.split(';')[0] }] } satisfies ToolResult
        }
      }
      const readable = isPdf(file.mimeType, file.name) || isDocx(file.mimeType, file.name) || isTextLike(file.mimeType, file.name)
      if (!readable || file.sizeBytes > MAX_READ_BYTES) {
        return { ...info, note: readable ? 'Too large to read here.' : 'This file type has no readable text.', downloadLink: ctx.downloadLink(tree.space.token, 'file', file.id) }
      }
      const { data } = await ctx.bytes(`${base}/content`)
      if (isPdf(file.mimeType, file.name)) {
        const pdf = await pdfText(data, maxChars)
        const empty = pdf.text.replace(/--- \d+\. oldal vége ---/g, '').trim() === ''
        return { ...info, pages: pdf.pages, truncated: pdf.truncated, ...(empty ? { note: 'No text layer: this PDF is probably a scan. Its text cannot be read here.' } : {}), text: pdf.text }
      }
      if (isDocx(file.mimeType, file.name)) { const docx = docxText(data, maxChars); return { ...info, truncated: docx.truncated, text: docx.text } }
      const text = data.toString('utf8')
      return { ...info, truncated: text.length > maxChars, text: text.slice(0, maxChars) }
    },
  },
  {
    name: 'get_download_link', title: 'Letöltési link', write: false,
    description: 'A direct download link for a file, or a ZIP of a folder, valid for 30 minutes. Give it to the user to click; it is not a shareable public link (use create_share_link for that).',
    inputSchema: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', description: ITEM_DOC }, space: SPACE_ARG } },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const item = resolveItem(tree, str(args, 'path'))
      if (item.kind === 'root') throw new ToolError('Pick a file or a folder.')
      const url = item.kind === 'file' ? ctx.downloadLink(tree.space.token, 'file', item.file.id) : ctx.downloadLink(tree.space.token, 'folder', item.folder.id)
      return { url, validFor: '30 perc', item: item.kind === 'file' ? fileOut(tree, item.file) : folderOut(tree, item.folder) }
    },
  },
  {
    name: 'create_folder', title: 'Új mappa', write: true,
    description: 'Create a folder, including any missing parent folders (e.g. "/Ügyfelek/ACME/2026 – Weboldal/01 Bekért anyagok"). Existing folders are reused.',
    inputSchema: { type: 'object', required: ['path'], additionalProperties: false, properties: { path: { type: 'string', description: 'Full folder path from the root of the space.' }, space: SPACE_ARG } },
    async run(args, ctx) {
      const space = await resolveSpace(ctx, args.space)
      const parts = segmentsOf(str(args, 'path'))
      if (parts.length === 0) throw new ToolError('Give a folder path.')
      const path = parts.join('/')
      const result = await ctx.api<{ folders: Record<string, string>; created: number }>('POST', `/api/v1/spaces/${space.token}/folders/tree`, { parentId: null, paths: [path] })
      return { path: `/${path}`, id: `d:${result.folders[path] ?? Object.values(result.folders).pop()}`, created: result.created, space: spaceLabel(space) }
    },
  },
  {
    name: 'rename', title: 'Átnevezés', write: true,
    description: 'Rename a file or a folder (only the name; to move it use move).',
    inputSchema: { type: 'object', required: ['path', 'new_name'], additionalProperties: false, properties: { path: { type: 'string', description: ITEM_DOC }, new_name: { type: 'string', description: 'The new name, without a path. Keep the file extension.' }, space: SPACE_ARG } },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const item = resolveItem(tree, str(args, 'path'))
      const name = str(args, 'new_name', { max: 255 })
      if (item.kind === 'root') throw new ToolError('The root cannot be renamed.')
      if (item.kind === 'file') {
        const { file } = await ctx.api<{ file: ApiFile }>('PATCH', `/api/v1/spaces/${tree.space.token}/files/${item.file.id}`, { name })
        return { renamed: fileOut(tree, file) }
      }
      await ctx.api('PATCH', `/api/v1/spaces/${tree.space.token}/folders/${item.folder.id}`, { name })
      return { renamed: { ...folderOut(tree, item.folder), name, path: `${tree.pathOf(item.folder.parentId).replace(/\/$/, '')}/${name}` } }
    },
  },
  {
    name: 'move', title: 'Áthelyezés', write: true,
    description: 'Move files and folders into another folder, also between spaces (e.g. a contract from the drive into the "Szerződések" vault). Moving into a vault revokes the public links of the moved items.',
    inputSchema: {
      type: 'object', required: ['items', 'destination'], additionalProperties: false,
      properties: {
        items: { type: 'array', items: { type: 'string' }, description: `What to move. ${ITEM_DOC}` },
        destination: { type: 'string', description: 'Target folder path ("/" = root of the target space).' },
        space: SPACE_ARG,
        destination_space: { type: 'string', description: 'Target space when moving between spaces. Default: the same space.' },
      },
    },
    async run(args, ctx) {
      const from = await resolveSpace(ctx, args.space)
      const to = args.destination_space ? await resolveSpace(ctx, args.destination_space) : from
      const source = await loadTree(ctx, from)
      const target = to.token === from.token ? source : await loadTree(ctx, to)
      const { ids, folderIds, names } = splitItems(source, strList(args, 'items'))
      const folder = resolveFolder(target, str(args, 'destination'))
      const result = await ctx.api<{ revokedLinks?: number }>('POST', `/api/v1/spaces/${from.token}/move`, { ids, folderIds, targetFolderId: folder?.id ?? null, ...(to.token !== from.token ? { targetSpace: to.token } : {}) })
      return { moved: names, to: `${spaceLabel(to)}: ${target.pathOf(folder?.id ?? null)}`, ...(result.revokedLinks ? { revokedLinks: result.revokedLinks } : {}) }
    },
  },
  {
    name: 'trash', title: 'Kukába helyezés', write: true, destructive: true,
    description: 'Move files or folders to the trash. They can be restored with restore (the owner empties the trash in the app; this connection cannot delete permanently).',
    inputSchema: { type: 'object', required: ['items'], additionalProperties: false, properties: { items: { type: 'array', items: { type: 'string' }, description: ITEM_DOC }, space: SPACE_ARG } },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const { ids, folderIds, names } = splitItems(tree, strList(args, 'items'))
      await ctx.api('POST', `/api/v1/spaces/${tree.space.token}/trash`, { ids, folderIds })
      return { trashed: names, note: 'Restorable from the trash (restore tool).' }
    },
  },
  {
    name: 'list_trash', title: 'Kuka tartalma', write: false,
    description: 'List what is in the trash of a space, with the original location and deletion time.',
    inputSchema: { type: 'object', properties: { space: SPACE_ARG }, additionalProperties: false },
    async run(args, ctx) {
      const tree = await loadTrash(ctx, await resolveSpace(ctx, args.space))
      return { folders: tree.folders.filter((folder) => folder.deletedAt).map((folder) => folderOut(tree, folder)), files: tree.files.map((file) => fileOut(tree, file)) }
    },
  },
  {
    name: 'restore', title: 'Visszaállítás a kukából', write: true,
    description: 'Restore files or folders from the trash to where they were. Use ids or original paths from list_trash.',
    inputSchema: { type: 'object', required: ['items'], additionalProperties: false, properties: { items: { type: 'array', items: { type: 'string' }, description: 'Ids ("f:…", "d:…") or original paths from list_trash.' }, space: SPACE_ARG } },
    async run(args, ctx) {
      const tree = await loadTrash(ctx, await resolveSpace(ctx, args.space))
      const trashTree = { ...tree, folders: tree.folders.map((folder) => ({ ...folder, deletedAt: null })) }
      const { ids, folderIds, names } = splitItems(trashTree, strList(args, 'items'))
      await ctx.api('POST', `/api/v1/spaces/${tree.space.token}/restore`, { ids, folderIds })
      return { restored: names }
    },
  },
  {
    name: 'set_star', title: 'Csillagozás', write: true,
    description: 'Star or unstar files and folders (starred items are listed under "Csillagozott" in the app).',
    inputSchema: { type: 'object', required: ['items', 'starred'], additionalProperties: false, properties: { items: { type: 'array', items: { type: 'string' }, description: ITEM_DOC }, starred: { type: 'boolean' }, space: SPACE_ARG } },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const starred = bool(args, 'starred') ?? true
      const { ids, folderIds, names } = splitItems(tree, strList(args, 'items'))
      for (const id of ids) await ctx.api('PATCH', `/api/v1/spaces/${tree.space.token}/files/${id}`, { starred })
      for (const id of folderIds) await ctx.api('PATCH', `/api/v1/spaces/${tree.space.token}/folders/${id}`, { starred })
      return { [starred ? 'starred' : 'unstarred']: names }
    },
  },
  {
    name: 'upload_file', title: 'Fájl feltöltése', write: true,
    description: 'Save a new file (max 10 MB): text you wrote (notes, briefs, CSV, Markdown, HTML) or base64-encoded binary content. If the name is taken, a number is added.',
    inputSchema: {
      type: 'object', required: ['folder', 'name', 'content'], additionalProperties: false,
      properties: {
        folder: { type: 'string', description: 'Target folder path ("/" = root).' },
        name: { type: 'string', description: 'File name with extension, e.g. "brief.md".' },
        content: { type: 'string', description: 'The file content.' },
        encoding: { type: 'string', enum: ['text', 'base64'], description: 'Default text (UTF-8).' },
        space: SPACE_ARG,
      },
    },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const folder = resolveFolder(tree, str(args, 'folder'))
      const name = str(args, 'name', { max: 255 })
      const raw = str(args, 'content', { max: 15 * 1024 * 1024 })
      const data = str(args, 'encoding', { optional: true }) === 'base64' ? Buffer.from(raw, 'base64') : Buffer.from(raw, 'utf8')
      if (data.length === 0) throw new ToolError('The content is empty.')
      if (data.length > MAX_UPLOAD_BYTES) throw new ToolError('Max 10 MB can be uploaded through the connector; use the web app for bigger files.')
      const boundary = `----vizitor${randomUUID().replace(/-/g, '')}`
      const safeName = name.replace(/["\r\n]/g, '_')
      const parts = [
        ...(folder ? [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="folderId"\r\n\r\n${folder.id}\r\n`)] : []),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${safeName}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
        data,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]
      const { file } = await ctx.api<{ file: ApiFile }>('POST', `/api/v1/spaces/${tree.space.token}/files`, Buffer.concat(parts), `multipart/form-data; boundary=${boundary}`)
      return { uploaded: fileOut(tree, file) }
    },
  },
  {
    name: 'create_share_link', title: 'Megosztási link', write: true,
    description: 'Create a public link to a file or folder that anyone with the link can open, optionally with a password, an expiry, view-only (download disabled), or (folders only) letting visitors upload files into the folder. Links of items later moved into a protected folder are revoked.',
    inputSchema: {
      type: 'object', required: ['path'], additionalProperties: false,
      properties: {
        path: { type: 'string', description: ITEM_DOC }, space: SPACE_ARG,
        expires_in_days: { type: 'number', description: 'Days until the link stops working (default: never).' },
        password: { type: 'string', description: 'Optional password the visitor must enter (4–200 characters).' },
        allow_download: { type: 'boolean', description: 'Default true. False = view only.' },
        allow_upload: { type: 'boolean', description: 'Default false. True = visitors can also upload files into the shared folder (folders only). Only when the user asked for it.' },
      },
    },
    async run(args, ctx) {
      const tree = await loadTree(ctx, await resolveSpace(ctx, args.space))
      const item = resolveItem(tree, str(args, 'path'))
      if (item.kind === 'root') throw new ToolError('Share a folder or a file, not the whole space.')
      const body = {
        ...(item.kind === 'file' ? { fileId: item.file.id } : { folderId: item.folder.id }),
        ...(args.expires_in_days !== undefined ? { expiresInDays: num(args, 'expires_in_days', 7, 1, 3650) } : {}),
        ...(str(args, 'password', { optional: true, max: 200 }) ? { password: args.password } : {}),
        ...(bool(args, 'allow_download') !== undefined ? { allowDownload: bool(args, 'allow_download') } : {}),
        ...(bool(args, 'allow_upload') !== undefined ? { allowUpload: bool(args, 'allow_upload') } : {}),
      }
      if (body.allowUpload && item.kind === 'file') throw new ToolError('Uploads can only be enabled on a shared folder.')
      const { share } = await ctx.api<{ share: { id: string; token: string; expiresAt: string | null } }>('POST', `/api/v1/spaces/${tree.space.token}/shares`, body)
      return { url: `${ctx.appUrl}/share/${encodeURIComponent(share.token)}`, shareId: share.id, expiresAt: share.expiresAt, passwordProtected: Boolean(body.password), uploadsAllowed: Boolean(body.allowUpload) }
    },
  },
  {
    name: 'list_share_links', title: 'Megosztási linkek', write: false,
    description: 'List the active public share links with what they point to, expiry and how often they were opened.',
    inputSchema: { type: 'object', properties: { space: SPACE_ARG }, additionalProperties: false },
    async run(args, ctx) {
      const spaces = args.space ? [await resolveSpace(ctx, args.space)] : (await openSpaces(ctx)).filter((space) => !space.locked)
      const links = []
      for (const space of spaces) {
        const rows = await ctx.api<Array<{ id: string; token: string; kind: string; targetName: string; hasPassword: boolean; allowDownload: boolean; allowUpload?: boolean; expiresAt: string | null; accessCount: number; lastAccessedAt: string | null }>>('GET', `/api/v1/spaces/${space.token}/shares`)
        for (const row of rows) links.push({ shareId: row.id, space: spaceLabel(space), target: row.targetName, kind: row.kind, url: `${ctx.appUrl}/share/${encodeURIComponent(row.token)}`, passwordProtected: row.hasPassword, allowDownload: row.allowDownload, allowUpload: Boolean(row.allowUpload), expiresAt: row.expiresAt, opened: row.accessCount, lastOpened: row.lastAccessedAt })
      }
      return { links }
    },
  },
  {
    name: 'revoke_share_link', title: 'Megosztás visszavonása', write: true, destructive: true,
    description: 'Revoke a public share link (shareId from list_share_links or create_share_link). The link stops working at once.',
    inputSchema: { type: 'object', required: ['share_id'], additionalProperties: false, properties: { share_id: { type: 'string' }, space: SPACE_ARG } },
    async run(args, ctx) {
      const id = str(args, 'share_id', { max: 64 })
      const spaces = args.space ? [await resolveSpace(ctx, args.space)] : (await openSpaces(ctx)).filter((space) => !space.locked)
      for (const space of spaces) {
        const rows = await ctx.api<Array<{ id: string }>>('GET', `/api/v1/spaces/${space.token}/shares`)
        if (rows.some((row) => row.id === id)) { await ctx.api('DELETE', `/api/v1/spaces/${space.token}/shares/${encodeURIComponent(id)}`); return { revoked: id } }
      }
      throw new ToolError(`No active share link with id ${id}.`)
    },
  },
  {
    name: 'create_file_request', title: 'Fájlkérő link', write: true,
    description: 'Create a file request link: partners open it and upload files (e.g. logos, brand assets, photos, documents) straight into the given folder without seeing anything else. The owner gets an e-mail digest of uploads.',
    inputSchema: {
      type: 'object', required: ['folder', 'title'], additionalProperties: false,
      properties: {
        folder: { type: 'string', description: 'Folder the uploads go into (created if missing), e.g. "/Ügyfelek/ACME/01 Bekért anyagok".' },
        title: { type: 'string', description: 'Shown to the partner, e.g. "ACME arculati anyagok".' },
        message: { type: 'string', description: 'Optional note for the partner (what to upload).' },
        expires_in_days: { type: 'number', description: 'Days until the link stops working (default 30).' },
        images_only: { type: 'boolean', description: 'Accept only images (default false).' },
        password: { type: 'string', description: 'Optional password the partner must enter (4–200 characters).' },
        space: SPACE_ARG,
      },
    },
    async run(args, ctx) {
      const space = await resolveSpace(ctx, args.space)
      const parts = segmentsOf(str(args, 'folder'))
      let folderId: string | null = null
      if (parts.length > 0) {
        const path = parts.join('/')
        const created = await ctx.api<{ folders: Record<string, string> }>('POST', `/api/v1/spaces/${space.token}/folders/tree`, { parentId: null, paths: [path] })
        folderId = created.folders[path] ?? null
      }
      const { request } = await ctx.api<{ request: { id: string; token: string; expiresAt: string | null } }>('POST', `/api/v1/spaces/${space.token}/requests`, {
        title: str(args, 'title', { max: 120 }), message: str(args, 'message', { optional: true, max: 1000 }) ?? null, folderId,
        expiresInDays: num(args, 'expires_in_days', 30, 1, 365), imagesOnly: bool(args, 'images_only') ?? false,
        ...(str(args, 'password', { optional: true, max: 200 }) ? { password: args.password } : {}),
      })
      return { url: `${ctx.appUrl}/feltoltes/${encodeURIComponent(request.token)}`, requestId: request.id, folder: `/${parts.join('/')}`, expiresAt: request.expiresAt }
    },
  },
  {
    name: 'list_file_requests', title: 'Fájlkérő linkek', write: false,
    description: 'List the active file request links with their folder, expiry and how many files were uploaded through them.',
    inputSchema: { type: 'object', properties: { space: SPACE_ARG }, additionalProperties: false },
    async run(args, ctx) {
      const spaces = args.space ? [await resolveSpace(ctx, args.space)] : (await openSpaces(ctx)).filter((space) => !space.locked)
      const links = []
      for (const space of spaces) {
        const rows = await ctx.api<Array<{ id: string; token: string; title: string; folderName?: string | null; hasPassword: boolean; imagesOnly: boolean; expiresAt: string | null; uploadCount: number; lastUploadAt: string | null }>>('GET', `/api/v1/spaces/${space.token}/requests`)
        for (const row of rows) links.push({ requestId: row.id, space: spaceLabel(space), title: row.title, folder: row.folderName ?? '/', url: `${ctx.appUrl}/feltoltes/${encodeURIComponent(row.token)}`, passwordProtected: row.hasPassword, imagesOnly: row.imagesOnly, expiresAt: row.expiresAt, uploads: row.uploadCount, lastUpload: row.lastUploadAt })
      }
      return { requests: links }
    },
  },
  {
    name: 'revoke_file_request', title: 'Fájlkérő link visszavonása', write: true, destructive: true,
    description: 'Close a file request link (requestId from list_file_requests). Files already uploaded stay.',
    inputSchema: { type: 'object', required: ['request_id'], additionalProperties: false, properties: { request_id: { type: 'string' }, space: SPACE_ARG } },
    async run(args, ctx) {
      const id = str(args, 'request_id', { max: 64 })
      const spaces = args.space ? [await resolveSpace(ctx, args.space)] : (await openSpaces(ctx)).filter((space) => !space.locked)
      for (const space of spaces) {
        const rows = await ctx.api<Array<{ id: string }>>('GET', `/api/v1/spaces/${space.token}/requests`)
        if (rows.some((row) => row.id === id)) { await ctx.api('DELETE', `/api/v1/spaces/${space.token}/requests/${encodeURIComponent(id)}`); return { revoked: id } }
      }
      throw new ToolError(`No active file request with id ${id}.`)
    },
  },
]

export function toolList(scope: 'read' | 'write' | 'upload') {
  if (scope === 'upload') return []
  return TOOLS.filter((tool) => scope === 'write' || !tool.write).map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title: tool.title, readOnlyHint: !tool.write, destructiveHint: Boolean(tool.destructive), idempotentHint: !tool.write, openWorldHint: false },
  }))
}

export async function callTool(name: string, args: Args, ctx: ToolContext): Promise<ToolResult> {
  const tool = TOOLS.find((item) => item.name === name)
  if (!tool) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
  if (ctx.auth.scope === 'upload') return { content: [{ type: 'text', text: 'Not available for this connection.' }], isError: true }
  if (tool.write && ctx.auth.scope !== 'write') return { content: [{ type: 'text', text: 'This connection is read-only. The owner can reconnect with "Olvasás és módosítás" to allow changes.' }], isError: true }
  try {
    const result = await tool.run(args ?? {}, ctx)
    if (result && typeof result === 'object' && 'content' in result && Array.isArray((result as ToolResult).content)) return result as ToolResult
    return { content: [{ type: 'text', text: JSON.stringify(result, null, 1) }] }
  } catch (error) {
    return { content: [{ type: 'text', text: error instanceof Error ? error.message : 'The operation failed.' }], isError: true }
  }
}

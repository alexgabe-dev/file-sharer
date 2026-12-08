import type { FastifyReply, FastifyRequest } from 'fastify'
import archiver from 'archiver'
import { ApiError } from '../errors'
import { canPreviewInline, contentDisposition } from '../security/media'
import { parseRange } from '../security/range'
import type { FileStorage } from '../storage/file-storage'

/** Responses that carry user content are locked down so a stored file can never execute as a page. */
const CONTENT_CSP = "default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'; sandbox"

/**
 * Stream a stored object with Range support. Only allowlisted media types are
 * served inline with their real type; everything else is an attachment with a
 * neutral type, so uploaded HTML/SVG/etc. can never render on the API origin.
 */
export function sendStoredFile(request: FastifyRequest, reply: FastifyReply, storage: FileStorage, file: { storage_key: string; mime_type: string; original_name: string }, options: { download: boolean; cacheControl?: string }) {
  if (!storage.exists(file.storage_key)) throw new ApiError(404, 'FILE_NOT_FOUND', 'This file does not exist.')
  const size = storage.getMetadata(file.storage_key).size
  let range
  try { range = parseRange(request.headers.range, size) } catch { return reply.code(416).header('Content-Range', `bytes */${size}`).send() }
  const inline = !options.download && canPreviewInline(file.mime_type)
  reply
    .header('Content-Type', inline ? file.mime_type : 'application/octet-stream')
    .header('Content-Disposition', contentDisposition(file.original_name, inline))
    .header('Content-Security-Policy', CONTENT_CSP)
    .header('X-Content-Type-Options', 'nosniff')
    .header('Cache-Control', options.cacheControl ?? 'private, max-age=3600')
    .header('Accept-Ranges', 'bytes')
  if (range) {
    reply.code(206).header('Content-Range', `bytes ${range.start}-${range.end}/${size}`).header('Content-Length', String(range.end - range.start + 1))
    return reply.send(storage.createReadStream(file.storage_key, range))
  }
  reply.header('Content-Length', String(size))
  return reply.send(storage.createReadStream(file.storage_key))
}

export function sendThumbnail(reply: FastifyReply, storage: FileStorage, key: string | null, cacheControl = 'private, max-age=31536000, immutable') {
  if (!key || !storage.exists(key)) throw new ApiError(404, 'THUMBNAIL_NOT_FOUND', 'No preview is available for this file.')
  reply.header('Content-Type', 'image/webp').header('Cache-Control', cacheControl).header('Content-Length', String(storage.getMetadata(key).size))
  return reply.send(storage.createReadStream(key))
}

/** Strip path separators and leading dots from a single ZIP path segment. */
export const zipSegment = (name: string) => (name.replace(/[\\/]/g, '_').replace(/^\.+/, '').trim() || 'file').slice(0, 200)

export type ZipEntry = { path: string; storageKey: string; mimeType?: string }

/** Media and archives are already compressed; deflating them again only burns CPU. */
const isCompressed = (mime = '') => /^(image|video|audio)\//.test(mime) || /zip|compressed|rar|gzip|x-7z|x-tar|pdf|epub|officedocument|opendocument/.test(mime)

/** De-duplicate full entry paths so an archive never contains two identical paths. */
export function uniqueZipPaths(entries: ZipEntry[]): ZipEntry[] {
  const used = new Set<string>()
  return entries.map((entry) => {
    let candidate = entry.path
    const dot = candidate.lastIndexOf('.')
    const slash = candidate.lastIndexOf('/')
    const hasExt = dot > slash + 1
    const stem = hasExt ? candidate.slice(0, dot) : candidate
    const ext = hasExt ? candidate.slice(dot) : ''
    let counter = 2
    while (used.has(candidate.toLowerCase())) candidate = `${stem} (${counter++})${ext}`
    used.add(candidate.toLowerCase())
    return { ...entry, path: candidate }
  })
}

/**
 * Stream a ZIP. Already-compressed entries are stored, the rest use fast
 * deflate (level 1), so archives start streaming immediately.
 */
export async function streamZip(request: FastifyRequest, reply: FastifyReply, storage: FileStorage, entries: ZipEntry[], filename: string) {
  const files = uniqueZipPaths(entries.filter((entry) => storage.exists(entry.storageKey)))
  if (files.length === 0) throw new ApiError(404, 'FILE_NOT_FOUND', 'None of the requested files are available.')
  reply.hijack()
  reply.raw.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': contentDisposition(filename, false),
    'Cache-Control': 'private, no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Robots-Tag': 'noindex, nofollow, noarchive',
  })
  const archive = archiver('zip', { zlib: { level: 1 } })
  archive.on('warning', (error) => { if (error.code !== 'ENOENT') request.log.warn({ err: error }, 'zip archive warning') })
  archive.on('error', (error) => { request.log.error({ err: error }, 'zip archive failed'); reply.raw.destroy(error) })
  request.raw.on('close', () => { if (!reply.raw.writableFinished) archive.abort() })
  archive.pipe(reply.raw)
  for (const entry of files) archive.append(storage.createReadStream(entry.storageKey), { name: entry.path, store: isCompressed(entry.mimeType) })
  await archive.finalize()
}

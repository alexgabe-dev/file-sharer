export const MAX_FILENAME_LENGTH = 255
/** How many leading bytes are read to detect a file's type (SVG headers can be long). */
export const SNIFF_BYTES = 4096

const ALLOWED_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/heic',
  'image/heif',
  'video/mp4',
  'video/quicktime',
  'video/webm',
  'application/pdf',
])

export function isAllowedMimeType(mimeType: string) {
  return ALLOWED_MIME_TYPES.has(mimeType.toLowerCase())
}

function ascii(buffer: Buffer, start: number, length: number) {
  return buffer.toString('latin1', start, start + length)
}

/**
 * Detect a file's MIME type from its leading bytes. Only known, safe types are
 * returned; anything unrecognized yields `null` and is rejected upstream so we
 * never trust the browser-supplied MIME type or filename extension alone.
 */
export function detectFileType(buffer: Buffer): string | null {
  if (buffer.length < 4) return null

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png'

  // GIF87a / GIF89a
  const gif = ascii(buffer, 0, 6)
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif'

  // WebP: RIFF....WEBP
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 4) === 'WEBP') return 'image/webp'

  // WebM (EBML): 1A 45 DF A3
  if (buffer[0] === 0x1a && buffer[1] === 0x45 && buffer[2] === 0xdf && buffer[3] === 0xa3) return 'video/webm'

  // PDF
  if (buffer.length >= 5 && ascii(buffer, 0, 5) === '%PDF-') return 'application/pdf'

  // ISO Base Media File Format (MP4, MOV/QuickTime, HEIC/HEIF).
  if (buffer.length >= 12 && ascii(buffer, 4, 4) === 'ftyp') {
    const brand = ascii(buffer, 8, 4)
    if (brand === 'qt  ') return 'video/quicktime'
    if (['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis'].includes(brand)) return 'image/heic'
    if (['mif1', 'msf1', 'heif'].includes(brand)) return 'image/heif'
    if (['isom', 'iso2', 'iso3', 'iso4', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'dash', 'M4V ', 'M4VH', 'M4VP', 'F4V ', 'F4P '].includes(brand)) return 'video/mp4'
    if (brand === 'avif' || brand === 'avis') return 'image/avif'
    return null
  }

  // AVI: RIFF....AVI
  if (buffer.length >= 12 && ascii(buffer, 0, 4) === 'RIFF' && ascii(buffer, 8, 4) === 'AVI ') return 'video/x-msvideo'

  // TIFF: little-endian "II*\0" or big-endian "MM\0*"
  if ((buffer[0] === 0x49 && buffer[1] === 0x49 && buffer[2] === 0x2a && buffer[3] === 0x00) || (buffer[0] === 0x4d && buffer[1] === 0x4d && buffer[2] === 0x00 && buffer[3] === 0x2a)) return 'image/tiff'

  // BMP: "BM" followed by a known DIB header size at offset 14.
  if (buffer.length >= 18 && buffer[0] === 0x42 && buffer[1] === 0x4d && [12, 40, 52, 56, 64, 108, 124].includes(buffer.readUInt32LE(14))) return 'image/bmp'

  // ICO: reserved 0, type 1, 1–255 images, and a zero reserved byte in the first entry.
  if (buffer.length >= 22 && buffer[0] === 0 && buffer[1] === 0 && buffer[2] === 1 && buffer[3] === 0 && buffer[4] > 0 && buffer[5] === 0 && buffer[9] === 0) return 'image/x-icon'

  if (looksLikeSvg(buffer)) return 'image/svg+xml'

  return null
}

/**
 * SVG is text, so it is recognised by its root element after any XML
 * declaration, comments and doctype. It is thumbnailed but never served
 * inline (it can carry scripts), only as a rendered raster preview.
 */
function looksLikeSvg(buffer: Buffer) {
  if (buffer.includes(0)) return false
  let text = buffer.toString('utf8').replace(/^\uFEFF/, '')
  for (let i = 0; i < 20; i++) {
    const before = text
    text = text.replace(/^\s+/, '').replace(/^<\?xml[\s\S]*?\?>/, '').replace(/^<!--[\s\S]*?-->/, '').replace(/^<!DOCTYPE[^>[]*(\[[\s\S]*?\])?\s*>/i, '')
    if (text === before) break
  }
  return /^<svg[\s>:]/i.test(text)
}

/**
 * Display MIME types inferred from the extension for files whose content does
 * not match a sniffed media type. Deliberately never image/* or video/*: those
 * are only assigned by content sniffing, since they are thumbnailed and may be
 * rendered inline. Everything here is always served as an attachment.
 */
const EXTENSION_MIME_TYPES: Record<string, string> = {
  txt: 'text/plain', md: 'text/markdown', csv: 'text/csv', tsv: 'text/tab-separated-values', json: 'application/json', xml: 'application/xml', log: 'text/plain',
  rtf: 'application/rtf', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text', ods: 'application/vnd.oasis.opendocument.spreadsheet', odp: 'application/vnd.oasis.opendocument.presentation',
  pages: 'application/vnd.apple.pages', numbers: 'application/vnd.apple.numbers', key: 'application/vnd.apple.keynote',
  zip: 'application/zip', rar: 'application/vnd.rar', '7z': 'application/x-7z-compressed', tar: 'application/x-tar', gz: 'application/gzip',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', aac: 'audio/aac',
  epub: 'application/epub+zip', ai: 'application/postscript', eps: 'application/postscript',
  sketch: 'application/octet-stream', fig: 'application/octet-stream', dmg: 'application/x-apple-diskimage', iso: 'application/x-iso9660-image',
}

function extensionOf(name: string) {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : ''
}

/**
 * Resolve the stored MIME type. Sniffed media types win. With `allowAny`, any
 * other content is accepted and labelled by extension (or octet-stream); it is
 * never rendered inline. Returns `null` when the type must be rejected.
 */
export function resolveMimeType(head: Buffer, filename: string, allowAny: boolean): string | null {
  const sniffed = detectFileType(head)
  if (sniffed) return sniffed
  if (!allowAny) return null
  const byExtension = EXTENSION_MIME_TYPES[extensionOf(filename)]
  return byExtension && !byExtension.startsWith('image/') && !byExtension.startsWith('video/') ? byExtension : 'application/octet-stream'
}

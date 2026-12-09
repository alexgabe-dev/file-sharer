import { inflateRawSync } from 'node:zlib'

/** Plain text out of the document formats contracts and briefs usually come in. */

const TEXT_EXTENSIONS = /\.(txt|md|markdown|csv|tsv|json|xml|html?|css|js|mjs|ts|tsx|jsx|ya?ml|ini|log|sql|sh|py|php|rb|go|rs|java|kt|swift|c|h|cpp|svg|srt|vtt|env\.example)$/i

export function isTextLike(mimeType: string, name: string) {
  return mimeType.startsWith('text/') || /(json|xml|javascript|yaml|csv|svg)/.test(mimeType) || TEXT_EXTENSIONS.test(name)
}

export const isPdf = (mimeType: string, name: string) => mimeType === 'application/pdf' || /\.pdf$/i.test(name)
export const isDocx = (mimeType: string, name: string) => mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || /\.docx$/i.test(name)

export async function pdfText(data: Buffer, maxChars: number): Promise<{ text: string; pages: number; truncated: boolean }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs')
  const task = pdfjs.getDocument({ data: new Uint8Array(data), disableFontFace: true, useSystemFonts: false, verbosity: 0 })
  try {
    const doc = await task.promise
    let text = ''
    for (let page = 1; page <= doc.numPages && text.length < maxChars; page += 1) {
      const content = await (await doc.getPage(page)).getTextContent()
      let line = ''
      for (const item of content.items) {
        if (!('str' in item)) continue
        line += item.str
        if (item.hasEOL) { text += `${line}\n`; line = '' } else if (item.str && !item.str.endsWith(' ')) line += ' '
      }
      text += `${line}\n\n--- ${page}. oldal vége ---\n\n`
    }
    return { text: text.slice(0, maxChars), pages: doc.numPages, truncated: text.length > maxChars }
  } finally {
    await task.destroy()
  }
}

/** The text of a .docx (word/document.xml), paragraph by paragraph. */
export function docxText(data: Buffer, maxChars: number): { text: string; truncated: boolean } {
  const xml = zipEntry(data, 'word/document.xml')
  if (!xml) throw new Error('Not a readable .docx file.')
  const text = xml.toString('utf8')
    .replace(/<w:tab\/>/g, '\t')
    .replace(/<w:br[^>]*\/>/g, '\n')
    .replace(/<\/w:p>/g, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  return { text: text.slice(0, maxChars), truncated: text.length > maxChars }
}

/** Read one entry of a ZIP archive through its central directory (stored or deflated). */
function zipEntry(zip: Buffer, wanted: string): Buffer | null {
  const minEnd = Math.max(0, zip.length - 65_557)
  let end = -1
  for (let at = zip.length - 22; at >= minEnd; at -= 1) if (zip.readUInt32LE(at) === 0x06054b50) { end = at; break }
  if (end < 0) return null
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)
  for (let index = 0; index < count && at + 46 <= zip.length; index += 1) {
    if (zip.readUInt32LE(at) !== 0x02014b50) return null
    const method = zip.readUInt16LE(at + 10)
    const compressed = zip.readUInt32LE(at + 20)
    const nameLength = zip.readUInt16LE(at + 28)
    const extraLength = zip.readUInt16LE(at + 30)
    const commentLength = zip.readUInt16LE(at + 32)
    const local = zip.readUInt32LE(at + 42)
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString('utf8')
    if (name === wanted) {
      if (zip.readUInt32LE(local) !== 0x04034b50) return null
      const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
      const body = zip.subarray(start, start + compressed)
      if (method === 0) return body
      if (method === 8) return inflateRawSync(body, { maxOutputLength: 50 * 1024 * 1024 })
      return null
    }
    at += 46 + nameLength + extraLength + commentLength
  }
  return null
}

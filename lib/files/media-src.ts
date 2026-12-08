const BROWSER_IMAGES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp', 'image/x-icon'])

export const isAudio = (mime?: string) => Boolean(mime?.toLowerCase().startsWith('audio/'))

type Urls = { content: string; preview: string; thumbnail: string }

/**
 * What the viewer should load for a file. Formats the browser cannot (or must not) show
 * directly — SVG, TIFF… — get a server-rendered preview instead of the original.
 */
export function mediaSrc(mime: string, file: { hasThumbnail: boolean; hasPreview?: boolean }, urls: Urls, allowOriginal = true): string | undefined {
  const type = mime.toLowerCase()
  if (type.startsWith('video/') || isAudio(type)) return urls.content
  if (!type.startsWith('image/')) return undefined
  if (allowOriginal && BROWSER_IMAGES.has(type)) return urls.content
  if (file.hasPreview) return urls.preview
  return file.hasThumbnail ? urls.thumbnail : undefined
}

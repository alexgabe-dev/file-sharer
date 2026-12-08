/**
 * Types browsers display or play natively and that cannot carry script. SVG is
 * deliberately absent: it is shown through a rendered raster preview instead.
 */
const inlineTypes = new Set([
  'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp', 'image/x-icon',
  'video/mp4', 'video/webm', 'video/quicktime',
  'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/flac', 'audio/webm',
])
/** Images a browser can show as-is; others (SVG, TIFF, HEIC) get a rendered preview. */
export const browserDisplayableImage = (mimeType: string) => ['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif', 'image/bmp', 'image/x-icon'].includes(mimeType.toLowerCase())
export const canPreviewInline = (mimeType: string) => inlineTypes.has(mimeType.toLowerCase())
export function safeDispositionName(name: string) { return name.replace(/[\r\n"\\]/g, '_').slice(0, 200) || 'download' }
export function contentDisposition(name: string, inline: boolean) { return `${inline ? 'inline' : 'attachment'}; filename="${safeDispositionName(name)}"` }

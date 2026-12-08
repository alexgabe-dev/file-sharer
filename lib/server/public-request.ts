import 'server-only'

export type RequestPreview =
  | { state: 'open'; title: string; message: string | null; imagesOnly: boolean }
  | { state: 'protected' }
  | { state: 'gone' }

const base = process.env.NEXT_PUBLIC_API_BASE_URL?.replace(/\/$/, '')

/** What a link preview may show: password-protected links reveal nothing, not even the title. */
export async function requestPreview(token: string): Promise<RequestPreview> {
  if (!base) return { state: 'gone' }
  try {
    const response = await fetch(`${base}/api/v1/public/requests/${encodeURIComponent(token)}`, { cache: 'no-store', signal: AbortSignal.timeout(4000) })
    if (response.status === 401) return { state: 'protected' }
    if (!response.ok) return { state: 'gone' }
    const body = await response.json() as { title: string; message: string | null; imagesOnly: boolean }
    return { state: 'open', title: body.title, message: body.message, imagesOnly: body.imagesOnly }
  } catch { return { state: 'gone' } }
}

export const previewText = (preview: RequestPreview) => preview.state === 'open'
  ? { title: preview.title, description: preview.message?.trim() || (preview.imagesOnly ? 'Tölts fel ide képeket és videókat. A mappa többi fájlját nem látod.' : 'Tölts fel ide fájlokat. A mappa többi fájlját nem látod.') }
  : preview.state === 'protected'
    ? { title: 'Védett feltöltési link', description: 'Jelszóval védett feltöltés a vizitor tárhelyre.' }
    : { title: 'A link lejárt', description: 'Ez a feltöltési link már nem érhető el.' }

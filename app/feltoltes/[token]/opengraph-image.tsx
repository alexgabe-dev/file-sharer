import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ImageResponse } from 'next/og'
import { previewText, requestPreview } from '@/lib/server/public-request'

export const size = { width: 1200, height: 630 }
export const contentType = 'image/png'
export const alt = 'vizitor tárhely feltöltési link'

export default async function Image({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params
  const preview = await requestPreview(token)
  const { title } = previewText(preview)
  const [regular, semibold, logo] = await Promise.all([
    readFile(join(process.cwd(), 'assets/og/vizitor-regular.ttf')),
    readFile(join(process.cwd(), 'assets/og/vizitor-semibold.ttf')),
    readFile(join(process.cwd(), 'public/vizitor-logo-orange.svg')),
  ])
  const eyebrow = preview.state === 'open' ? (preview.imagesOnly ? 'Képek és videók feltöltése' : 'Fájlok feltöltése') : preview.state === 'protected' ? 'Jelszóval védett' : 'Lejárt link'
  const note = preview.state === 'open' ? 'A mappa többi fájlját nem látod, csak feltölteni tudsz.' : ''
  return new ImageResponse(
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'space-between', padding: '72px 80px', background: '#0c0e11', color: '#f1f1ec', fontFamily: 'Inter' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 20 }}>
        <img src={`data:image/svg+xml;base64,${logo.toString('base64')}`} height={44} width={140} alt="" />
        <span style={{ fontSize: 22, letterSpacing: 4, color: '#7d878e', textTransform: 'uppercase', paddingTop: 6 }}>tárhely</span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column' }}>
        <span style={{ fontSize: 26, letterSpacing: 3, color: '#ff5c35', textTransform: 'uppercase' }}>{eyebrow}</span>
        <span style={{ marginTop: 22, fontSize: title.length > 34 ? 68 : 88, fontWeight: 600, lineHeight: 1.05, letterSpacing: -2, display: 'flex' }}>{title.length > 80 ? `${title.slice(0, 78)}…` : title}</span>
        {note && <span style={{ marginTop: 28, fontSize: 28, color: '#9aa4aa' }}>{note}</span>}
      </div>
      <div style={{ display: 'flex', height: 6, width: 120, background: '#ff5c35', borderRadius: 3 }} />
    </div>,
    { ...size, fonts: [{ name: 'Inter', data: regular, weight: 400, style: 'normal' }, { name: 'Inter', data: semibold, weight: 600, style: 'normal' }] },
  )
}

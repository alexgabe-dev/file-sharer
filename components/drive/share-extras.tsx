'use client'

import { useEffect, useState } from 'react'
import { Download, Eye, Loader2, Trash2, Upload, Users } from 'lucide-react'
import { getShareStats, type ShareLink, type ShareStats } from '@/lib/drive/api'

/** Upload limits offered for a link; the value is what the API takes. */
export const UPLOAD_LIMITS: Array<{ id: string; label: string; files: number | null; bytes: number | null }> = [
  { id: 's', label: '50 fájl · 500 MB', files: 50, bytes: 500 * 1024 ** 2 },
  { id: 'm', label: '200 fájl · 2 GB', files: 200, bytes: 2 * 1024 ** 3 },
  { id: 'l', label: '1000 fájl · 10 GB', files: 1000, bytes: 10 * 1024 ** 3 },
  { id: 'none', label: 'Nincs korlát', files: null, bytes: null },
]
export const DEFAULT_LIMIT = UPLOAD_LIMITS[1]
export const limitOf = (link: Pick<ShareLink, 'maxUploadFiles' | 'maxUploadBytes'>) =>
  UPLOAD_LIMITS.find((limit) => limit.files === link.maxUploadFiles && limit.bytes === link.maxUploadBytes)

const selectClass = 'h-8 rounded-[6px] border border-input bg-[#0c0e11] px-2 text-xs text-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring'

export function LimitSelect({ value, onChange, className = '' }: { value: string; onChange: (limit: typeof UPLOAD_LIMITS[number]) => void; className?: string }) {
  const known = UPLOAD_LIMITS.some((limit) => limit.id === value)
  return <select value={known ? value : 'custom'} onChange={(event) => { const next = UPLOAD_LIMITS.find((limit) => limit.id === event.target.value); if (next) onChange(next) }} aria-label="Feltöltési keret" className={`${selectClass} ${className}`}>
    {!known && <option value="custom">Egyedi keret</option>}
    {UPLOAD_LIMITS.map((limit) => <option key={limit.id} value={limit.id}>{limit.label}</option>)}
  </select>
}

/** A scannable code of the link, with a PNG to print or put on a slide. */
export function LinkQr({ url, name }: { url: string; name: string }) {
  const [svg, setSvg] = useState('')
  useEffect(() => {
    let active = true
    void import('qrcode').then((QR) => QR.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#0c0e11', light: '#ffffff' } })).then((markup) => { if (active) setSvg(markup) })
    return () => { active = false }
  }, [url])
  const savePng = async () => {
    const QR = await import('qrcode')
    const data = await QR.toDataURL(url, { width: 1024, margin: 2, errorCorrectionLevel: 'M' })
    const anchor = document.createElement('a')
    anchor.href = data
    anchor.download = `${name.replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'link'} – QR.png`
    anchor.click()
  }
  return <div className="mt-3 flex flex-col items-center gap-3 rounded-[10px] bg-[#0c0e11] p-4 sm:flex-row sm:items-center">
    {/* Generated locally from our own URL; contains no user markup. */}
    <div className="size-40 shrink-0 overflow-hidden rounded-[8px] bg-white p-1.5 [&>svg]:size-full" aria-label="QR-kód" role="img" dangerouslySetInnerHTML={{ __html: svg }} />
    <div className="min-w-0 text-center sm:text-left">
      <p className="text-sm text-foreground">Beolvasva megnyílik a link</p>
      <p className="mt-1 text-xs leading-5 text-muted-foreground">Tedd ki eseményen vagy vetítsd ki: a vendégek telefonnal beolvassák, és rögtön nézhetnek, tölthetnek.</p>
      <button onClick={() => void savePng()} className="mt-2.5 inline-flex h-8 items-center gap-1.5 rounded-full bg-[#ffffff0f] px-3 text-xs text-foreground hover:bg-[#ffffff17]"><Download className="size-3.5" /> PNG letöltése</button>
    </div>
  </div>
}

const when = new Intl.DateTimeFormat('hu-HU', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const KIND: Record<string, { label: (count: number, detail: string | null) => string; icon: typeof Eye }> = {
  open: { label: (count) => count > 1 ? `Megnyitotta (${count}×)` : 'Megnyitotta', icon: Eye },
  download: { label: (count, detail) => `Letöltött${count > 1 ? ` ${count} fájlt` : detail ? `: ${detail}` : ''}`, icon: Download },
  upload: { label: (count, detail) => `${detail ? `${detail} ` : ''}feltöltött${count > 1 ? ` ${count} fájlt` : ' egy fájlt'}`, icon: Upload },
  delete: { label: (count, detail) => `Visszavont${count > 1 ? ` ${count} feltöltést` : detail ? `: ${detail}` : ''}`, icon: Trash2 },
}

/** Who opened the link and what happened through it. */
export function LinkStats({ spaceToken, link }: { spaceToken: string; link: ShareLink }) {
  const [stats, setStats] = useState<ShareStats | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let active = true
    getShareStats(spaceToken, link.id).then((next) => { if (active) setStats(next) }).catch(() => { if (active) setFailed(true) })
    return () => { active = false }
  }, [spaceToken, link.id, link.accessCount, link.uploadCount])
  if (failed) return <p className="mt-3 text-xs text-muted-foreground">A statisztika most nem tölthető be.</p>
  if (!stats) return <div className="mt-3 flex h-20 items-center justify-center"><Loader2 className="size-4 animate-spin text-muted-foreground" /></div>
  const tiles = [
    { label: 'megnyitás', value: stats.totals.opens, icon: Eye },
    { label: 'eszköz', value: stats.totals.visitors, icon: Users },
    { label: 'letöltés', value: stats.totals.downloads, icon: Download },
    ...(link.kind === 'folder' ? [{ label: 'feltöltés', value: stats.totals.uploads, icon: Upload }] : []),
  ]
  return <div className="mt-3 rounded-[10px] bg-[#0c0e11] p-3">
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">{tiles.map((tile) => <div key={tile.label} className="rounded-[8px] bg-[#ffffff06] px-3 py-2.5">
      <p className="text-xl font-medium tabular-nums text-foreground">{tile.value.toLocaleString('hu-HU')}</p>
      <p className="mt-0.5 flex items-center gap-1 truncate text-[0.6875rem] text-muted-foreground"><tile.icon className="size-3 shrink-0" />{tile.label}</p>
    </div>)}</div>
    {stats.events.length === 0 ? <p className="mt-3 text-xs text-muted-foreground">Még senki nem nyitotta meg.</p> : <ul className="mt-3 max-h-56 space-y-0.5 overflow-y-auto">{stats.events.map((event, index) => {
      const kind = KIND[event.kind] ?? KIND.open
      return <li key={index} className="flex items-center gap-2.5 rounded-[6px] px-1.5 py-1.5 text-xs">
        <kind.icon className="size-3.5 shrink-0 text-muted-foreground" />
        <span className="min-w-0 flex-1 truncate text-[#d9dee1]">{kind.label(event.count, event.detail)}</span>
        <span className="hidden shrink-0 text-muted-foreground sm:inline" title={event.ip ?? undefined}>{event.device ?? 'ismeretlen eszköz'}</span>
        <span className="shrink-0 tabular-nums text-muted-foreground">{when.format(new Date(event.at))}</span>
      </li>
    })}</ul>}
  </div>
}

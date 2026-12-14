'use client'

import { Copy, Link2, Lock, Star, X } from 'lucide-react'
import type { Folder, SharedFile } from '@/lib/files/types'
import type { ShareLink } from '@/lib/drive/api'
import { formatBytes, formatExpiry } from '@/lib/drive/format'
import { FileGlyph, FolderGlyph, fileFamily } from './file-icon'

export type DetailsTarget =
  | { kind: 'file'; file: SharedFile }
  | { kind: 'folder'; folder: Folder; files: number; folders: number; bytes: number }
  | { kind: 'many'; count: number; bytes: number }

const full = new Intl.DateTimeFormat('hu-HU', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
const when = (timestamp?: number) => (timestamp && Number.isFinite(timestamp) ? full.format(timestamp) : '—')
const duration = (seconds: number) => { const s = Math.round(seconds); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

export function DetailsPanel({ target, location, links, onLocation, onShare, onCopy, onClose }: {
  target: DetailsTarget
  location: string | null
  links: ShareLink[] | null
  onLocation?: () => void
  onShare?: () => void
  onCopy: (link: ShareLink) => void
  onClose: () => void
}) {
  const rows: Array<[string, React.ReactNode]> = []
  if (target.kind === 'file') {
    const { file } = target
    rows.push(['Típus', fileFamily(file.name, file.mimeType).label], ['Méret', formatBytes(file.sizeBytes)])
    if (file.width && file.height) rows.push(['Felbontás', `${file.width} × ${file.height}`])
    if (file.durationSeconds) rows.push(['Hossz', duration(file.durationSeconds)])
    rows.push(['Feltöltve', when(file.uploadedAt)])
    if (file.uploaderName) rows.push(['Feltöltötte', file.uploaderName])
    if (file.updatedAt && file.updatedAt - file.uploadedAt > 60_000) rows.push(['Módosítva', when(file.updatedAt)])
  } else if (target.kind === 'folder') {
    rows.push(['Tartalom', `${target.folders > 0 ? `${target.folders} mappa · ` : ''}${target.files} fájl`], ['Méret', formatBytes(target.bytes)])
    if (target.folder.updatedAt) rows.push(['Módosítva', when(target.folder.updatedAt)])
  } else rows.push(['Méret', formatBytes(target.bytes)])
  if (location !== null) rows.push(['Hely', onLocation ? <button onClick={onLocation} className="text-left hover:text-[#ff5c35]">{location}</button> : location])

  const name = target.kind === 'file' ? target.file.name : target.kind === 'folder' ? target.folder.name : `${target.count} elem kijelölve`
  const starred = target.kind === 'file' ? target.file.starred : target.kind === 'folder' ? target.folder.starred : false

  return <div className="flex h-full flex-col">
    <header className="flex h-16 shrink-0 items-center justify-between border-b border-[#ffffff0d] px-5">
      <h2 className="vz-eyebrow">Részletek</h2>
      <button onClick={onClose} aria-label="Részletek bezárása" title="Bezárás (I)" className="flex size-8 items-center justify-center rounded-full text-[#7d878e] transition hover:bg-[#ffffff0d] hover:text-[#f1f1ec]"><X className="size-4" /></button>
    </header>
    <div className="min-h-0 flex-1 overflow-y-auto px-5 pb-8 pt-5">
      <div className="flex aspect-[4/3] items-center justify-center overflow-hidden rounded-[10px] border border-[#ffffff0d] bg-[#0c0e11]">
        {target.kind === 'file' && target.file.thumbnailUrl ? <img src={target.file.thumbnailUrl} alt="" className="size-full object-contain" /> : target.kind === 'file' ? <FileGlyph name={target.file.name} mimeType={target.file.mimeType} size="lg" /> : <FolderGlyph className="h-16 w-20 opacity-80" />}
      </div>
      <p className="mt-4 flex items-start gap-2 break-words font-mono text-sm leading-6 text-[#f1f1ec]">{starred && <Star className="mt-1 size-3.5 shrink-0 fill-[#ff5c35] text-[#ff5c35]" aria-label="Csillagozott" />}<span className="min-w-0">{name}</span></p>

      <dl className="mt-5 divide-y divide-[#ffffff0a] border-y border-[#ffffff0a] text-[0.8125rem]">
        {rows.map(([label, value]) => <div key={label} className="flex gap-4 py-2.5"><dt className="w-24 shrink-0 text-[#7d878e]">{label}</dt><dd className="min-w-0 flex-1 break-words text-[#d9dee1]">{value}</dd></div>)}
      </dl>

      {target.kind !== 'many' && links !== null && <section className="mt-6">
        <div className="mb-2 flex items-center justify-between"><h3 className="vz-eyebrow">Megosztási linkek</h3>{onShare && <button onClick={onShare} className="text-xs text-[#ff5c35] hover:underline">{links.length > 0 ? 'Kezelés' : 'Új link'}</button>}</div>
        {links.length === 0 ? <p className="text-[0.8125rem] text-[#7d878e]">Nincs aktív link.</p> : <ul className="space-y-1.5">{links.map((link) => <li key={link.id} className="flex items-center gap-3 rounded-[8px] border border-[#ffffff0d] bg-[#ffffff05] px-3 py-2">
          <Link2 className="size-4 shrink-0 text-[#ff5c35]" />
          <div className="min-w-0 flex-1 text-xs leading-5">
            <p className="flex items-center gap-1.5 text-[#d9dee1]">{link.hasPassword && <Lock className="size-3" aria-label="Jelszóval védett" />}{link.allowDownload ? 'Letölthető' : 'Csak megtekintés'}{link.allowUpload && ' · feltölthető'}</p>
            <p className="text-[#7d878e]">{link.expiresAt ? formatExpiry(link.expiresAt) : 'Nem jár le'} · {link.accessCount}× megnyitva</p>
          </div>
          <button onClick={() => onCopy(link)} aria-label="Link másolása" title="Link másolása" className="flex size-8 items-center justify-center rounded-full text-[#9aa4aa] transition hover:bg-[#ffffff0d] hover:text-[#f1f1ec]"><Copy className="size-3.5" /></button>
        </li>)}</ul>}
      </section>}
    </div>
  </div>
}

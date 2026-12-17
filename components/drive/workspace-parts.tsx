'use client'

import type { ReactNode } from 'react'
import { Copy, Download, FolderPlus, Inbox, Link2, Search, Star, Trash2, Upload, X } from 'lucide-react'
import type { Folder, SharedFile } from '@/lib/files/types'
import type { ShareLink, UploadRequest } from '@/lib/drive/api'
import { formatDate, formatExpiry } from '@/lib/drive/format'
import type { Keys } from '@/lib/drive/keys'
import type { Section } from './chrome'
import type { ShortcutGroup } from './dialogs'
import { FileGlyph, FolderGlyph } from './file-icon'

/** Presentational pieces of the drive workspace. */

export function shortcutGroups(K: Keys, mac: boolean): ShortcutGroup[] {
  return [
    { title: 'Navigáció', items: [[['↑↓←→'], 'Mozgás a kijelöltből'], [['↵'], 'Megnyitás'], [[mac ? '⌫' : 'Backspace'], 'Szülőmappa (ha nincs kijelölés)'], [['/'], 'Keresés'], [['F'], 'Szűrés ebben a mappában'], [['V'], 'Lista / rács nézet']] },
    { title: 'Kijelölés', items: [[[`${K.mod}A`], 'Összes kijelölése'], [[`${K.shift}↑↓`], 'Kijelölés bővítése'], [['Klikk'], 'Hozzáadás / elvétel'], [['Esc'], 'Kijelölés megszüntetése']] },
    {
      title: 'Műveletek',
      items: [
        [['Space'], 'Gyorsnézet'], [[mac ? '⌥' : 'Alt'], 'Kép előnézet (tartsd)'], [['F2'], 'Átnevezés'], [['I'], 'Részletek panel'],
        [[`${K.mod}X`, `${K.mod}V`], 'Kivágás és beillesztés'], [['S'], 'Csillagozás'], [[K.del], 'Kukába'], [['U'], 'Feltöltés'], [[`${K.shift}N`], 'Új mappa'],
      ],
    },
    { title: 'Gyorsnézet', items: [[['←', '→'], 'Előző / következő'], [['Space', 'Esc'], 'Bezárás']] },
  ]
}

export function ToolbarButton({ icon: Icon, label, onClick, danger = false, disabled = false, className = '' }: { icon: typeof Download; label: string; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void; danger?: boolean; disabled?: boolean; className?: string }) {
  const tone = danger ? 'text-[#ff7a6b] hover:bg-[#ff5c351f]' : 'text-[#d9dee1] hover:bg-[#ffffff0d] hover:text-[#ff5c35]'
  return <button onClick={onClick} title={label} aria-label={label} disabled={disabled} className={`${className} flex size-10 shrink-0 items-center justify-center rounded-full transition active:scale-90 disabled:pointer-events-none disabled:opacity-35 sm:size-9 ${tone}`}>
    <Icon className="size-[18px]" strokeWidth={1.75} />
  </button>
}

export function Skeleton({ view }: { view: 'grid' | 'list' }) {
  if (view === 'grid') return <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2.5 p-2">
    {Array.from({ length: 8 }, (_, index) => <div key={index} className="aspect-[5/4] animate-pulse rounded-[10px] bg-[#161a20]" style={{ animationDelay: `${index * 60}ms` }} />)}
  </div>
  return <div className="space-y-1 p-1">
    {Array.from({ length: 7 }, (_, index) => <div key={index} className="flex h-[60px] items-center gap-4 px-3">
      <div className="h-[38px] w-[30px] animate-pulse rounded bg-[#161a20]" />
      <div className="h-3 animate-pulse rounded bg-[#161a20]" style={{ width: `${30 + ((index * 17) % 35)}%`, animationDelay: `${index * 60}ms` }} />
    </div>)}
  </div>
}

export function EmptyState({ section, searching, onUpload, onNewFolder }: { section: Section; searching: boolean; onUpload: () => void; onNewFolder: () => void }) {
  const title = searching ? 'Nincs találat' : section === 'trash' ? 'A kuka üres' : section === 'starred' ? 'Nincs csillagozott elem' : section === 'recent' ? 'Még nincs fájl' : 'Üres mappa'
  // One quiet icon per situation, nothing that looks like real content.
  const Icon = searching ? Search : section === 'trash' ? Trash2 : section === 'starred' ? Star : null
  return <div data-surface="true" className="flex min-h-[46vh] flex-col items-center justify-center px-6 py-16 text-center">
    {Icon ? <Icon className="size-12 text-[#5c656c]" strokeWidth={1.25} aria-hidden /> : <FolderGlyph className="h-16 w-20 opacity-50" />}
    <h2 className="vz-title mt-8 text-[1.75rem]">{title}</h2>
    {section === 'drive' && !searching && <div className="mt-7 flex flex-wrap justify-center gap-2">
      <button onClick={onUpload} className="vz-btn vz-btn-orange"><Upload className="size-4" /> Fájlok feltöltése</button>
      <button onClick={onNewFolder} className="vz-btn vz-btn-ghost"><FolderPlus className="size-4" /> Új mappa</button>
    </div>}
  </div>
}

// ---- "Megosztott linkek" page: share links and file request links ----

function LinkPanel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="vz-panel mt-8 overflow-hidden">
    <div className="vz-bar flex items-center gap-4 px-3.5 py-2.5"><span className="vz-path flex-1 px-3 py-1">{title}</span></div>
    {children}
  </section>
}

function LinkRow({ icon, name, mono = false, note, expiresAt, stat, statTitle, onOpen, onCopy, onRevoke }: { icon: ReactNode; name: string; mono?: boolean; note: ReactNode; expiresAt: string | null; stat: string; statTitle?: string; onOpen: () => void; onCopy: () => void; onRevoke: () => void }) {
  return <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 rounded-[8px] px-3 py-3 transition hover:bg-[#ff5c3512] md:grid-cols-[auto_minmax(0,1fr)_10rem_6rem_auto]">
    {icon}
    <button onClick={onOpen} className="min-w-0 text-left">
      <p className={`truncate text-sm text-[#eef1f2] hover:text-[#ff5c35] ${mono ? 'font-mono' : ''}`}>{name}</p>
      <p className="truncate text-xs text-[#7d878e]">{note}</p>
    </button>
    <span className="hidden text-[0.8125rem] text-[#9aa4aa] md:block">{formatExpiry(expiresAt)}</span>
    <span className="hidden text-right text-[0.8125rem] tabular-nums text-[#9aa4aa] md:block" title={statTitle}>{stat}</span>
    <span className="flex items-center gap-1">
      <button onClick={onCopy} aria-label="Link másolása" className="flex size-9 items-center justify-center rounded-[4px] text-[#a8aeb2] hover:bg-[#ffffff0a] hover:text-[#ff5c35]"><Copy className="size-4" /></button>
      <button onClick={onRevoke} aria-label="Visszavonás" className="flex size-9 items-center justify-center rounded-[4px] text-[#a8aeb2] hover:bg-[#ff5f5714] hover:text-[#ff7a6b]"><X className="size-4" /></button>
    </span>
  </li>
}

const lastUsed = (iso: string | null | undefined) => (iso ? `Utoljára: ${formatDate(Date.parse(iso))}` : undefined)

export function SharedLinks({ shares, fileById, folderById, pathOf, onCopy, onRevoke, onOpen }: { shares: ShareLink[] | null; fileById: Map<string, SharedFile>; folderById: Map<string, Folder>; pathOf: (id: string | null) => string; onCopy: (link: ShareLink) => void; onRevoke: (link: ShareLink) => void; onOpen: (link: ShareLink) => void }) {
  return <LinkPanel title="nyilvános linkek">
    {shares === null ? <Skeleton view="list" /> : shares.length === 0
      ? <div className="flex min-h-[40vh] flex-col items-center justify-center p-10 text-center"><Link2 className="size-8 text-[#ff5c35]" /><h2 className="vz-title mt-6 text-[1.75rem]">Nincs aktív link</h2></div>
      : <ul className="p-1.5">{shares.map((link) => {
        const file = link.kind === 'file' && link.targetId ? fileById.get(link.targetId) : undefined
        const folder = link.kind === 'folder' && link.targetId ? folderById.get(link.targetId) : undefined
        const place = link.kind === 'folder' ? pathOf(folder?.parentId ?? null) : pathOf(file && file.folderId !== 'all' ? file.folderId : null)
        return <LinkRow key={link.id} mono name={link.targetName} expiresAt={link.expiresAt}
          icon={link.kind === 'folder' ? <FolderGlyph className="h-[27px] w-[34px]" /> : <FileGlyph name={link.targetName} mimeType={file?.mimeType} />}
          note={<>{place}{link.hasPassword && ' · jelszóval'}{!link.allowDownload && ' · letöltés tiltva'}{link.allowUpload && ` · feltöltés engedélyezve${link.uploadCount ? ` (${link.uploadCount})` : ''}`}</>}
          stat={`${link.accessCount}× megnyitva`} statTitle={lastUsed(link.lastAccessedAt)}
          onOpen={() => onOpen(link)} onCopy={() => onCopy(link)} onRevoke={() => onRevoke(link)} />
      })}</ul>}
  </LinkPanel>
}

export type SpacedRequest = UploadRequest & { spaceToken: string; spaceName: string }

export function RequestLinks({ requests, currentToken, pathOf, onCopy, onRevoke, onOpen }: { requests: SpacedRequest[] | null; currentToken: string; pathOf: (id: string | null) => string; onCopy: (link: SpacedRequest) => void; onRevoke: (link: SpacedRequest) => void; onOpen: (link: SpacedRequest) => void }) {
  if (!requests || requests.length === 0) return null
  return <LinkPanel title="fájlkérő linkek">
    <ul className="p-1.5">{requests.map((link) => {
      const place = link.spaceToken === currentToken ? pathOf(link.folderId) : [link.spaceName, link.folderName].filter(Boolean).join(' / ')
      return <LinkRow key={link.id} name={link.title} expiresAt={link.expiresAt}
        icon={<span className="flex h-[27px] w-[34px] items-center justify-center text-[#ff5c35]"><Inbox className="size-5" strokeWidth={1.75} /></span>}
        note={<>{place}{link.hasPassword && ' · jelszóval'}{link.imagesOnly && ' · csak képek'}</>}
        stat={`${link.uploadCount} feltöltés`} statTitle={lastUsed(link.lastUploadAt)}
        onOpen={() => onOpen(link)} onCopy={() => onCopy(link)} onRevoke={() => onRevoke(link)} />
    })}</ul>
  </LinkPanel>
}

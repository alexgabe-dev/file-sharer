'use client'

import { TextThumb } from '@/components/shared-files/text-thumb'
import { previewKind } from '@/lib/files/preview'
import { memo, useState, type ReactNode } from 'react'
import { Check, MoreVertical, Play, Star } from 'lucide-react'
import type { Folder, SharedFile } from '@/lib/files/types'
import { formatBytes, formatDate } from '@/lib/drive/format'
import { fold } from '@/lib/drive/workspace-model'
import { FileGlyph, FolderGlyph, fileFamily } from './file-icon'

export const folderKey = (id: string) => `d:${id}`
export const fileKey = (id: string) => `f:${id}`

/** Thumbnail with a type icon fallback; images decode off the main thread and load lazily. */
const Thumb = memo(function Thumb({ file }: { file: SharedFile }) {
  const [failed, setFailed] = useState(false)
  if (file.status === 'processing') return <div className="flex size-full items-center justify-center"><span className="size-8 animate-pulse rounded-full bg-muted-foreground/15" /></div>
  if (file.thumbnailUrl && !failed && file.kind !== 'document') {
    // Vector art and icons are usually transparent with empty margins: show them whole, not cropped.
    const contain = /^image\/(svg\+xml|x-icon)$/.test(file.mimeType ?? '')
    return <img src={file.thumbnailUrl} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setFailed(true)} className={contain ? 'size-full bg-[#0c0e11] object-contain p-4' : 'size-full object-cover'} />
  }
  const glyph = <div className="flex size-full items-center justify-center bg-[#0c0e11]"><FileGlyph name={file.name} mimeType={file.mimeType} size="lg" /></div>
  if (file.kind === 'document' && file.downloadUrl && file.sizeBytes > 0 && previewKind(file) === 'text') return <TextThumb url={file.downloadUrl} fallback={glyph} />
  return glyph
})

function SelectBox({ selected }: { selected: boolean }) {
  return <span data-action="toggle" aria-hidden title={selected ? 'Kijelölés megszüntetése' : 'Kijelölés'} className={`vz-check relative flex size-5 shrink-0 items-center justify-center rounded-md border transition before:absolute before:-inset-3 before:content-[''] ${selected ? 'border-accent bg-accent text-[#1c1612]' : 'border-muted-foreground/40 bg-card/90 opacity-0 group-hover:opacity-100'}`}>{selected && <Check className="size-3.5" strokeWidth={3} />}</span>
}

function MenuButton({ name, className = '' }: { name: string; className?: string }) {
  return <button type="button" data-action="menu" aria-label={`${name} – műveletek`} title="Műveletek" className={`${className} -mr-1.5 flex size-10 shrink-0 items-center justify-center rounded-full text-muted-foreground opacity-0 transition hover:bg-secondary hover:text-foreground focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 group-data-[selected=true]:opacity-100 max-md:opacity-100 md:mr-0 md:size-8 [@media(hover:none)]:opacity-100`}><MoreVertical className="size-4" /></button>
}

/** A small pill next to a name: "Új" for guest uploads the owner has not opened yet. */
export function NameBadge({ children, tone = 'accent' }: { children: ReactNode; tone?: 'accent' | 'muted' }) {
  return <span className={`shrink-0 rounded-full px-1.5 py-px text-[0.625rem] font-semibold uppercase leading-[1.1rem] tracking-[0.04em] ${tone === 'accent' ? 'bg-[#ff5c35] text-[#1c1612]' : 'bg-[#ffffff14] text-[#d9dee1]'}`}>{children}</span>
}

type ItemProps = { selected: boolean; dropTarget?: boolean; draggable: boolean; location?: string; excerpt?: string | null; meta?: string; words?: string[]; dense?: boolean }

/** The name with the quick filter's words marked (accent- and case-insensitive, like the filter itself). */
function Marked({ name, words }: { name: string; words?: string[] }) {
  if (!words?.length) return <>{name}</>
  // Folded text, with the index of the original character behind every folded one.
  let folded = ''
  const origin: number[] = []
  for (let index = 0; index < name.length;) {
    const char = String.fromCodePoint(name.codePointAt(index)!)
    for (const piece of fold(char)) { folded += piece; origin.push(index) }
    index += char.length
  }
  origin.push(name.length)
  const ranges: Array<[number, number]> = []
  for (const word of words) {
    for (let at = folded.indexOf(word); at >= 0; at = folded.indexOf(word, at + word.length)) ranges.push([origin[at], origin[at + word.length]])
  }
  if (ranges.length === 0) return <>{name}</>
  ranges.sort((a, b) => a[0] - b[0])
  const merged: Array<[number, number]> = []
  for (const range of ranges) { const last = merged[merged.length - 1]; if (last && range[0] <= last[1]) last[1] = Math.max(last[1], range[1]); else merged.push([...range]) }
  const parts: ReactNode[] = []
  let cursor = 0
  merged.forEach(([from, to], index) => {
    if (from > cursor) parts.push(name.slice(cursor, from))
    parts.push(<mark key={index} className="rounded-[3px] bg-[#ff5c3533] px-px text-[#ffb39f]">{name.slice(from, to)}</mark>)
    cursor = to
  })
  if (cursor < name.length) parts.push(name.slice(cursor))
  return <>{parts}</>
}

/** A content-search excerpt; the matched words come marked with \u0002 … \u0003. */
function Excerpt({ text, className = '' }: { text: string; className?: string }) {
  // "a \u0002b\u0003 c" → ['a ', 'b\u0003 c']: each piece after the first starts with a marked word.
  const [lead, ...rest] = text.split('\u0002')
  return <p className={`text-xs leading-5 text-[#8b949a] ${className}`}>
    {lead}
    {rest.map((piece, index) => { const [word, after = ''] = piece.split('\u0003'); return <span key={index}><mark className="rounded-[3px] bg-[#ff5c3524] px-0.5 text-[#ffb39f]">{word}</mark>{after}</span> })}
  </p>
}

export const FolderCard = memo(function FolderCard({ folder, selected, dropTarget, draggable, location, meta, words, dense }: ItemProps & { folder: Folder }) {
  const sub = location ?? meta
  return <div role="row" aria-selected={selected} tabIndex={selected ? 0 : -1} data-key={folderKey(folder.id)} data-selected={selected} data-drop={dropTarget} draggable={draggable} data-dense={dense || undefined}
    className={`drive-item drive-folder group relative flex min-h-[58px] min-w-0 cursor-default select-none items-center gap-2.5 rounded-[10px] border border-border bg-card py-2 pl-3 pr-1 transition md:gap-3 md:py-0 md:pr-3 ${dense ? 'md:h-11 md:min-h-0' : 'md:h-[64px]'}`}>
    {/* Desktop: the checkbox takes the folder icon's place on hover, so the name keeps the full width. */}
    <span className="vz-slot"><FolderGlyph /><SelectBox selected={selected} /></span>
    <div className="min-w-0 flex-1">
      <p className={`font-medium text-[#eef1f2] max-md:line-clamp-2 max-md:break-words max-md:font-sans max-md:text-[0.875rem] max-md:leading-tight md:font-mono md:text-[0.8125rem] ${dense ? 'md:truncate' : 'md:line-clamp-2 md:break-words md:leading-[1.15rem]'}`} title={folder.name}><Marked name={folder.name} words={words} /></p>
      {sub && <p className={`truncate text-xs text-muted-foreground ${dense ? 'md:hidden' : ''} ${location ? '' : 'max-md:hidden'}`}>{sub}</p>}
    </div>
    {folder.starred && <Star className="size-3.5 shrink-0 fill-[#ff5c35] text-[#ff5c35]" aria-label="Csillagozott" />}
    {/* Desktop: the ⋮ button floats over the right edge instead of taking width from the name. */}
    <MenuButton name={folder.name} className="md:absolute md:right-1.5 md:top-1/2 md:-translate-y-1/2 md:bg-[#181c22] md:shadow-[-10px_0_12px_#181c22]" />
  </div>
})

export const FileCard = memo(function FileCard({ file, selected, draggable, location, excerpt, badge, words }: ItemProps & { file: SharedFile; badge?: ReactNode }) {
  return <div role="row" aria-selected={selected} tabIndex={selected ? 0 : -1} data-key={fileKey(file.id)} data-selected={selected} draggable={draggable} className="drive-item drive-card group flex min-w-0 cursor-default select-none flex-col rounded-[10px] border border-border bg-card p-1.5 transition">
    <div className="flex h-9 items-center gap-2 pl-1.5">
      <span className="contents max-md:hidden"><FileGlyph name={file.name} mimeType={file.mimeType} size="sm" /></span>
      <p className="min-w-0 flex-1 truncate text-[0.8125rem] font-medium text-[#eef1f2] max-md:font-sans md:font-mono" title={file.name}><Marked name={file.name} words={words} /></p>
      {badge ?? (file.isNew && <NameBadge>Új</NameBadge>)}
      {file.starred && <Star className="size-3.5 shrink-0 fill-[#ff5c35] text-[#ff5c35]" aria-label="Csillagozott" />}
      <MenuButton name={file.name} />
    </div>
    <div className="relative aspect-[4/3] overflow-hidden rounded-md bg-[#0c0e11]">
      <Thumb file={file} />
      {file.kind === 'video' && file.status !== 'processing' && <span className="absolute bottom-2 left-2 flex size-7 items-center justify-center rounded-full bg-black/60 text-white"><Play className="ml-0.5 size-3 fill-current" /></span>}
      <span className="absolute left-2 top-2"><SelectBox selected={selected} /></span>
    </div>
    <p className="truncate px-1.5 pb-0.5 pt-1.5 text-xs text-muted-foreground">{location ?? `${formatBytes(file.sizeBytes)} · ${formatDate(file.updatedAt ?? file.uploadedAt)}`}</p>
    {excerpt && <Excerpt text={excerpt} className="line-clamp-2 px-1.5 pb-1" />}
  </div>
})

export const ListRow = memo(function ListRow({ item, selected, dropTarget, draggable, location, excerpt, meta, words, dense }: ItemProps & { item: { kind: 'folder'; folder: Folder } | { kind: 'file'; file: SharedFile } }) {
  const isFolder = item.kind === 'folder'
  const name = isFolder ? item.folder.name : item.file.name
  const key = isFolder ? folderKey(item.folder.id) : fileKey(item.file.id)
  const starred = isFolder ? item.folder.starred : item.file.starred
  const modified = isFolder ? item.folder.updatedAt : (item.file.updatedAt ?? item.file.uploadedAt)
  return <div role="row" aria-selected={selected} tabIndex={selected ? 0 : -1} data-key={key} data-selected={selected} data-drop={dropTarget} draggable={draggable} className={`drive-item drive-row group relative grid min-h-[60px] py-2 ${excerpt ? 'md:py-2.5' : dense ? 'md:h-11 md:min-h-0 md:py-0' : 'md:h-[60px] md:py-0'} cursor-default select-none grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 rounded-lg border border-transparent px-3 transition md:grid-cols-[auto_minmax(0,1fr)_8.5rem_9rem_5.5rem_auto] md:gap-4`}>
    <SelectBox selected={selected} />
    <div className="flex min-w-0 items-center gap-3">
      {isFolder ? <span className="flex w-[34px] shrink-0 justify-center"><FolderGlyph className="h-[27px] w-[34px]" /></span> : item.file.thumbnailUrl && item.file.kind !== 'document' ? <span className="flex h-[34px] w-[34px] shrink-0 overflow-hidden rounded-[5px] bg-secondary"><img src={item.file.thumbnailUrl} alt="" loading="lazy" decoding="async" draggable={false} className="size-full object-cover" /></span> : <FileGlyph name={name} mimeType={item.file.mimeType} />}
      <div className="min-w-0"><p className={`font-medium text-[#eef1f2] max-md:line-clamp-2 max-md:font-sans max-md:text-[0.96875rem] max-md:leading-snug max-md:[overflow-wrap:anywhere] md:truncate md:font-mono ${isFolder ? 'md:text-[0.9375rem]' : 'md:text-sm'}`} title={name}><Marked name={name} words={words} /></p>{location ? <p className="truncate text-xs text-muted-foreground">{location}</p> : <p className="mt-0.5 truncate text-[0.8125rem] text-[#7d878e] md:hidden">{isFolder ? [meta, formatDate(modified)].filter(Boolean).join(' · ') : `${formatDate(modified)} · ${formatBytes(item.file.sizeBytes)}`}</p>}{excerpt && <Excerpt text={excerpt} className="mt-0.5 line-clamp-2" />}</div>
      {!isFolder && item.file.isNew && <NameBadge>Új</NameBadge>}
      {starred && <Star className="size-3.5 shrink-0 fill-[#ff5c35] text-[#ff5c35]" aria-label="Csillagozott" />}
    </div>
    <span className="hidden truncate text-[0.8125rem] text-[#9aa4aa] md:block">{isFolder ? 'Mappa' : fileFamily(name, item.file.mimeType).label}</span>
    <span className="hidden truncate text-[0.8125rem] text-[#9aa4aa] md:block">{formatDate(modified)}</span>
    <span className="hidden text-right text-[0.8125rem] tabular-nums text-[#c9d0d4] md:block">{isFolder ? '—' : formatBytes(item.file.sizeBytes)}</span>
    <MenuButton name={name} />
  </div>
})

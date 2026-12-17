'use client'

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, Check, ChevronDown, Clock, LayoutGrid, HardDrive, History, Link2, Lock, Loader2, LogOut, Pause, Play, Plus, RotateCcw, CircleX, Settings2, Star, Trash2, LockOpen, X } from 'lucide-react'
import type { UploadItem } from '@/lib/files/types'
import type { SpaceSummary, Usage } from '@/lib/drive/api'
import { formatBytes } from '@/lib/drive/format'
import { FileGlyph, FolderGlyph } from './file-icon'

export function Logo({ className = 'h-[22px]' }: { className?: string }) {
  return <img src="/vizitor-logo-orange.svg" alt="vizitor" width={70} height={22} className={`${className} w-auto select-none`} draggable={false} />
}

/** The vizitor line motifs (brand graphics) in two corners of the sign-in screens. Decorative only. */
export function LineMotifs() {
  return <div aria-hidden="true" className="vz-motifs pointer-events-none absolute inset-0 z-0 overflow-hidden">
    <svg viewBox="0 0 260 260" fill="none" className="absolute -top-px -right-px w-[clamp(11rem,34vw,30rem)]">
      <path pathLength={1} d="M40-30v110a90 90 0 0 0 90 90h160" />
      <path pathLength={1} d="M68-30v110a62 62 0 0 0 62 62h160" />
      <path pathLength={1} d="M96-30v110a34 34 0 0 0 34 34h160" />
    </svg>
    <svg viewBox="0 0 200 200" fill="none" className="absolute -bottom-px -left-px w-[clamp(12rem,36vw,32rem)]">
      <path pathLength={1} d="M-25 30h65a95 95 0 0 1 95 95v100" />
      <path pathLength={1} d="M-25 58h65a67 67 0 0 1 67 67v100" />
    </svg>
  </div>
}

/** Drag payload of files/folders moved inside the drive (keys like "f:id" / "d:id"). */
export const ITEMS_MIME = 'application/x-vizitor-items'

export type Section = 'drive' | 'starred' | 'recent' | 'shared' | 'activity' | 'trash'

const sections: Array<{ id: Section; label: string; icon: typeof HardDrive; ownerOnly?: boolean }> = [
  { id: 'drive', label: 'Saját meghajtó', icon: HardDrive },
  { id: 'recent', label: 'Legutóbbiak', icon: Clock },
  { id: 'starred', label: 'Csillagozott', icon: Star },
  { id: 'shared', label: 'Megosztott linkek', icon: Link2, ownerOnly: true },
  { id: 'activity', label: 'Napló', icon: History, ownerOnly: true },
  { id: 'trash', label: 'Kuka', icon: Trash2 },
]

export type QuickAccess = {
  starred: Array<{ id: string; name: string }>
  recent: Array<{ id: string; name: string }>
  current: string | null
  onOpen: (folderId: string) => void
  onDrop?: (folderId: string, keys: string[]) => void
}

export function Sidebar({ spaces, activeToken, section, isOwner, usage, quick, onSection, onSpace, onLock, onLogout, onNewVault, onVaultSettings, onDropItems, newButton }: {
  spaces: SpaceSummary[]; activeToken: string; section: Section; isOwner: boolean; usage: Usage | null; quick?: QuickAccess
  onSection: (section: Section) => void; onSpace: (token: string) => void; onLock: (token: string) => void; onLogout: () => void; onNewVault?: () => void; onVaultSettings?: (space: SpaceSummary) => void; onDropItems?: (token: string, keys: string[]) => void; newButton: ReactNode
}) {
  const active = spaces.find((space) => space.token === activeToken)
  const others = spaces.filter((space) => space.kind !== 'drive')
  // Inside a protected folder the main navigation is not "current".
  const inProtected = active?.kind !== 'drive' && spaces.some((space) => space.kind === 'drive')
  // Owner: the whole storage against the disk; others: the open space against its quota.
  const total = usage?.total ?? null
  const meter = !usage ? null : total
    ? { label: 'Tárhely', title: 'Minden mappa együtt, a kukával', used: total.usedBytes, fill: total.usedBytes + total.trashBytes, capacity: total.diskFreeBytes !== null ? total.usedBytes + total.trashBytes + total.diskFreeBytes : usage.quotaBytes, files: total.fileCount, free: total.diskFreeBytes }
    : { label: active?.name ?? 'Tárhely', title: 'Ennek a tárhelynek a foglaltsága', used: usage.usedBytes, fill: usage.usedBytes, capacity: usage.quotaBytes, files: usage.fileCount, free: null }
  // Dragging files onto another place in the sidebar moves them there (drive ⇄ protected folders).
  const [dropToken, setDropToken] = useState<string | null>(null)
  const driveToken = spaces.find((space) => space.kind === 'drive')?.token
  const dropProps = (token: string | undefined) => !onDropItems || !token || token === activeToken ? {} : {
    onDragOver: (event: React.DragEvent) => { if (!event.dataTransfer.types.includes(ITEMS_MIME)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropToken(token) },
    onDragLeave: (event: React.DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropToken(null) },
    onDrop: (event: React.DragEvent) => { const raw = event.dataTransfer.getData(ITEMS_MIME); setDropToken(null); if (!raw) return; event.preventDefault(); onDropItems(token, JSON.parse(raw) as string[]) },
    'data-drop': dropToken === token ? 'true' : undefined,
  }
  const percent = meter && meter.capacity > 0 ? Math.min(100, (meter.fill / meter.capacity) * 100) : 0
  // Quick access folders take dropped items too (move into that folder).
  const [dropFolder, setDropFolder] = useState<string | null>(null)
  const folderDrop = (id: string) => !quick?.onDrop ? {} : {
    onDragOver: (event: React.DragEvent) => { if (!event.dataTransfer.types.includes(ITEMS_MIME)) return; event.preventDefault(); event.dataTransfer.dropEffect = 'move'; setDropFolder(id) },
    onDragLeave: (event: React.DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropFolder(null) },
    onDrop: (event: React.DragEvent) => { const raw = event.dataTransfer.getData(ITEMS_MIME); setDropFolder(null); if (!raw) return; event.preventDefault(); quick.onDrop!(id, JSON.parse(raw) as string[]) },
    'data-drop': dropFolder === id ? 'true' : undefined,
  }
  const quickList = (title: string, list: Array<{ id: string; name: string }>, icon: 'star' | 'folder') => list.length === 0 ? null : <div className="mt-6 px-3">
    <p className="vz-eyebrow pb-2 pl-3">{title}</p>
    {list.map((folder) => <button key={folder.id} onClick={() => quick!.onOpen(folder.id)} title={folder.name}
      aria-current={!inProtected && section === 'drive' && quick!.current === folder.id ? 'page' : undefined}
      className="vz-nav-item min-h-[2.125rem] data-[drop=true]:bg-[#ff5c3524] data-[drop=true]:ring-1 data-[drop=true]:ring-[#ff5c35]" {...folderDrop(folder.id)}>
      {icon === 'star' ? <Star className="size-4 shrink-0 fill-[#ff5c35] text-[#ff5c35]" strokeWidth={1.75} aria-hidden /> : <FolderGlyph className="h-4 w-5" />}
      <span className="truncate">{folder.name}</span>
    </button>)}
  </div>
  return <div className="flex h-full flex-col">
    <div className="flex h-16 items-center gap-3 px-5"><Logo /><span className="vz-eyebrow pt-1 text-[0.625rem]">tárhely</span></div>
    <div className="px-3 pb-3 pt-1">{newButton}</div>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-4 [scrollbar-width:thin]">
    <nav aria-label="Navigáció" className="space-y-0.5 px-3">
      {sections.filter((item) => isOwner || !item.ownerOnly).map((item) => {
        const current = !inProtected && section === item.id
        return <button key={item.id} onClick={() => onSection(item.id)} aria-current={current ? 'page' : undefined} className="vz-nav-item data-[drop=true]:bg-[#ff5c3524] data-[drop=true]:ring-1 data-[drop=true]:ring-[#ff5c35]" {...(item.id === 'drive' ? dropProps(driveToken) : {})}><item.icon className="size-[18px] shrink-0" strokeWidth={1.75} />{item.label}</button>
      })}
    </nav>
    {quick && quickList('Csillagozott mappák', quick.starred, 'star')}
    {quick && quickList('Legutóbbi mappák', quick.recent, 'folder')}
    {(others.length > 0 || onNewVault) && <div className="mt-6 px-3">
      <div className="flex items-center justify-between pb-2 pl-3 pr-1.5"><p className="vz-eyebrow">Védett mappák</p>{onNewVault && <button onClick={onNewVault} aria-label="Új védett mappa" title="Új védett mappa" className="flex size-6 items-center justify-center rounded-[4px] text-[#7d878e] transition hover:bg-[#ffffff0d] hover:text-[#ff5c35]"><Plus className="size-3.5" /></button>}</div>
      {others.map((space) => <div key={space.token} className="group relative rounded-[6px] data-[drop=true]:bg-[#ff5c3524] data-[drop=true]:ring-1 data-[drop=true]:ring-[#ff5c35]" {...dropProps(space.token)}>
        <button onClick={() => onSpace(space.token)} aria-current={space.token === activeToken ? 'page' : undefined} className={`vz-nav-item ${space.custom && onVaultSettings && !space.locked ? 'pr-16' : 'pr-10'}`}>
          {/* Open vs locked must read at a glance: open is an orange open lock, locked a grey closed one. */}
          {space.locked
            ? <Lock className="size-[18px] shrink-0 text-[#6b747b]" strokeWidth={1.75} aria-hidden />
            : <LockOpen className="size-[18px] shrink-0 text-[#ff5c35]" strokeWidth={2} aria-hidden />}
          <span className="truncate">{space.name}</span>
          <span className="sr-only">{space.locked ? ' (zárolva)' : ' (nyitva)'}</span>
        </button>
        <span className="absolute right-1.5 top-1/2 flex -translate-y-1/2 items-center">
          {!space.locked && space.custom && onVaultSettings && <button onClick={() => onVaultSettings(space)} aria-label={`${space.name} beállításai`} title="Beállítások" className="flex size-7 items-center justify-center rounded-[4px] text-[#92969b] opacity-0 transition hover:bg-[#ffffff0d] hover:text-[#ff5c35] focus-visible:opacity-100 group-hover:opacity-100"><Settings2 className="size-3.5" /></button>}
          {!space.locked && isOwner && space.kind === 'vault' && <button onClick={() => onLock(space.token)} aria-label={`${space.name} lezárása`} title="Lezárás" className="flex size-7 items-center justify-center rounded-[4px] text-[#92969b] opacity-0 transition hover:bg-[#ffffff0d] hover:text-[#ff5c35] focus-visible:opacity-100 group-hover:opacity-100"><Lock className="size-3.5" /></button>}
        </span>
      </div>)}
    </div>}
    </div>
    <div className="mt-auto space-y-4 border-t border-[#ffffff0d] p-5">
      {meter && <div title={meter.title}>
        <div className="flex items-baseline justify-between"><p className="vz-eyebrow truncate pr-2">{meter.label}</p><p className="font-mono text-[0.6875rem] text-[#7d878e]">{percent > 0 && percent < 1 ? '<1' : Math.round(percent)}%</p></div>
        <div className="mt-2.5 h-[3px] overflow-hidden rounded-full bg-[#ffffff12]"><div className="h-full rounded-full bg-[#ff5c35] transition-[width] duration-700" style={{ width: `${Math.max(percent, meter.fill > 0 ? 1.5 : 0)}%` }} /></div>
        <p className="mt-2 text-xs text-[#7d878e]">{meter.free !== null
          ? <><span className="text-[#c9d0d4]">{formatBytes(meter.used)}</span> használva · {formatBytes(meter.free)} szabad</>
          : <><span className="text-[#c9d0d4]">{formatBytes(meter.used)}</span> / {formatBytes(meter.capacity)}</>}</p>
        <p className="mt-0.5 text-xs text-[#6b747b]">{meter.files.toLocaleString('hu-HU')} fájl</p>
      </div>}
      <button onClick={onLogout} className="flex items-center gap-2 text-xs text-[#7d878e] transition hover:text-[#ff5c35]"><LogOut className="size-3.5" /> Kijelentkezés</button>
    </div>
  </div>
}

// ---- Upload panel (bottom-right, collapsible) ----------------------------------

export function UploadPanel({ preparing, items, onCancel, onRetry, onPause, onResume, onPauseAll, onResumeAll, onCancelAll, onReselect, onClearFinished }: { preparing?: string | null; items: UploadItem[]; onCancelAll: () => void; onCancel: (id: string) => void; onRetry: (id: string) => void; onPause: (id: string) => void; onResume: (id: string) => void; onPauseAll: () => void; onResumeAll: () => void; onReselect: (id: string) => void; onClearFinished: () => void }) {
  const [collapsed, setCollapsed] = useState(false)
  const rate = useUploadRate(items)
  if (items.length === 0 && !preparing) return null
  const total = items.reduce((sum, item) => sum + item.sizeBytes, 0)
  const done = items.reduce((sum, item) => sum + (item.sizeBytes * item.progress) / 100, 0)
  const active = items.filter((item) => ['queued', 'preparing', 'uploading', 'finalizing', 'processing'].includes(item.status)).length
  const failed = items.filter((item) => item.status === 'failed' || item.status === 'reselect').length
  const percent = total ? Math.round((done / total) * 100) : 0
  const uploading = items.some((item) => item.status === 'uploading' || item.status === 'queued' || item.status === 'preparing')
  const paused = items.filter((item) => item.status === 'paused').length
  const reselect = items.filter((item) => item.status === 'reselect').length
  const main = active > 0 ? `${active} feltöltés folyamatban` : paused > 0 ? `${paused} feltöltés szüneteltetve` : failed > 0 ? `${failed} feltöltés sikertelen` : 'Feltöltés kész'
  // Every row is accounted for in the heading: "8 szüneteltetve · 1 újra kiválasztandó".
  const title = reselect > 0 && (active > 0 || paused > 0) ? `${main} · ${reselect} újra kiválasztandó` : main
  const remaining = total - done
  const eta = rate > 0 && active > 0 ? remaining / rate : 0
  const status = (item: UploadItem) => ({ queued: 'Várakozik', preparing: 'Előkészítés', uploading: `${item.progress}%`, paused: 'Szüneteltetve', finalizing: 'Véglegesítés', processing: 'Feldolgozás', complete: 'Kész', failed: 'Sikertelen', cancelled: 'Megszakítva', reselect: 'Válaszd ki újra' }[item.status])
  const iconButton = 'flex size-9 sm:size-7 items-center justify-center rounded-[4px] text-[#92969b] transition hover:bg-[#ffffff0d] hover:text-[#f1f1ec]'
  return <section aria-label="Feltöltések" className="vz-panel vz-upload-panel fixed right-2 z-40 w-[min(380px,calc(100vw-1rem))] overflow-hidden sm:right-4">
    <header className="vz-bar flex items-center gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1" onClick={() => setCollapsed((value) => !value)}><p className="truncate text-sm">{items.length === 0 ? preparing : title}</p>{(eta > 0 || (preparing && items.length > 0)) && <p className="truncate text-[0.6875rem] tabular-nums text-[#7d878e]">{[preparing && items.length > 0 ? preparing : null, eta > 0 ? `${formatBytes(rate)}/s · ${formatEta(eta)}` : null].filter(Boolean).join(' · ')}</p>}</div>
      {preparing && <Loader2 aria-hidden className="size-4 shrink-0 animate-spin text-[#ff5c35]" />}
      {uploading ? <button onClick={onPauseAll} aria-label="Összes szüneteltetése" title="Összes szüneteltetése" className={iconButton}><Pause className="size-3.5" /></button> : paused > 0 ? <button onClick={onResumeAll} aria-label="Összes folytatása" title="Összes folytatása" className={iconButton}><Play className="size-3.5" /></button> : null}
      {(active > 0 || paused > 0 || Boolean(preparing)) && <button onClick={onCancelAll} aria-label="Összes feltöltés megszakítása" title="Összes feltöltés megszakítása" className={`${iconButton} hover:!text-[#ff5c35]`}><CircleX className="size-4" /></button>}
      {active === 0 && paused === 0 && !preparing && <button onClick={onClearFinished} className="text-xs text-[#92969b] hover:text-[#ff5c35]">Bezárás</button>}
      <button onClick={() => setCollapsed((value) => !value)} aria-label={collapsed ? 'Kinyitás' : 'Összecsukás'} aria-expanded={!collapsed} className={iconButton}><ChevronDown className={`size-4 transition ${collapsed ? 'rotate-180' : ''}`} /></button>
    </header>
    <div className="h-[2px] bg-[#ffffff0d]"><div className="vz-upload-bar h-full bg-[#ff5c35] transition-[width] duration-500" data-live={active > 0 || undefined} style={{ width: `${percent}%` }} /></div>
    {!collapsed && <ul className="max-h-72 overflow-y-auto p-1.5">{items.map((item, index) => <li key={item.id} style={{ animationDelay: `${Math.min(index, 10) * 35}ms` }} className="vz-upload-row flex items-center gap-3 rounded-[6px] px-2.5 py-2 hover:bg-[#ffffff06]">
      <FileGlyph name={item.name} size="sm" />
      <div className="min-w-0 flex-1">
        <p className="truncate font-mono text-[0.8125rem] text-[#eef1f2]">{item.name}</p>
        {item.error && (item.status === 'failed' || item.status === 'reselect') ? <p className="truncate text-xs text-[#ff7a6b]">{item.error}</p> : <div className="mt-1.5 flex items-center gap-2"><div className="h-[2px] flex-1 overflow-hidden rounded-full bg-[#ffffff12]"><div className={`h-full rounded-full transition-[width] duration-300 ${item.status === 'complete' ? 'bg-[#4fbf8b] vz-upload-done' : 'bg-[#ff5c35]'}`} style={{ width: `${item.progress}%` }} /></div><span className="w-20 shrink-0 text-right text-[0.6875rem] tabular-nums text-[#7d878e]">{status(item)}</span></div>}
      </div>
      {(item.status === 'uploading' || item.status === 'preparing') && <button onClick={() => onPause(item.id)} aria-label="Szüneteltetés" title="Szüneteltetés" className={iconButton}><Pause className="size-3.5" /></button>}
      {item.status === 'paused' && <button onClick={() => onResume(item.id)} aria-label="Folytatás" title="Folytatás" className={iconButton}><Play className="size-3.5" /></button>}
      {item.status === 'failed' && item.retryable !== false && <button onClick={() => onRetry(item.id)} aria-label="Újra" className={iconButton}><RotateCcw className="size-3.5" /></button>}
      {item.status === 'reselect' && <button onClick={() => onReselect(item.id)} className="rounded-[4px] px-2 py-1 text-xs text-[#ff5c35] hover:bg-[#ff5c3514]">Kiválasztás</button>}
      {item.status !== 'complete' && <button onClick={() => onCancel(item.id)} aria-label="Megszakítás" className={iconButton}><X className="size-3.5" /></button>}
    </li>)}</ul>}
  </section>
}

// ---- One shared context menu (positioned at a point, clamped to the viewport) ----
// On a phone the same entries open as an action sheet from the bottom edge, with big touch rows.

export type MenuEntry = { label: string; icon?: typeof HardDrive; onSelect: () => void; danger?: boolean; shortcut?: string; checked?: boolean; hint?: string } | 'separator'
export type MenuHeader = { title: string; subtitle?: string; icon?: ReactNode }

const SHEET_QUERY = '(max-width: 767px)'

export function ContextMenu({ at, entries, header, onClose }: { at: { x: number; y: number; above?: boolean } | null; entries: MenuEntry[]; header?: MenuHeader; onClose: () => void }) {
  const [sheet, setSheet] = useState(false)
  useLayoutEffect(() => { if (at) setSheet(window.matchMedia(SHEET_QUERY).matches) }, [at])
  if (!at) return null
  return sheet ? <ActionSheet entries={entries} header={header} onClose={onClose} /> : <PopoverMenu at={at} entries={entries} onClose={onClose} />
}

function PopoverMenu({ at, entries, onClose }: { at: { x: number; y: number; above?: boolean }; entries: MenuEntry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  useLayoutEffect(() => {
    if (!ref.current) return
    const width = ref.current.offsetWidth
    const height = ref.current.offsetHeight
    setPosition({ left: Math.max(8, Math.min(at.x, window.innerWidth - width - 8)), top: Math.max(8, Math.min(at.above ? at.y - height : at.y, window.innerHeight - height - 8)) })
    ref.current.querySelector<HTMLButtonElement>('button')?.focus()
  }, [at])
  useEffect(() => {
    const close = (event: Event) => { if (!(event.target instanceof Node && ref.current?.contains(event.target))) onClose() }
    const keys = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose() }
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        const buttons = Array.from(ref.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement)
        buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus()
      }
    }
    window.addEventListener('pointerdown', close, true)
    window.addEventListener('keydown', keys, true)
    window.addEventListener('resize', onClose)
    window.addEventListener('scroll', onClose, true)
    return () => { window.removeEventListener('pointerdown', close, true); window.removeEventListener('keydown', keys, true); window.removeEventListener('resize', onClose); window.removeEventListener('scroll', onClose, true) }
  }, [onClose])
  return <div ref={ref} role="menu" className="drive-menu fixed z-[70] min-w-56 rounded-[10px] border p-1.5 shadow-[0_20px_60px_-15px_#000]" style={position}>
    {entries.map((entry, index) => entry === 'separator' ? <div key={`sep-${index}`} className="my-1.5 h-px bg-[#ffffff12]" /> : <button key={entry.label} role="menuitem" onClick={() => { onClose(); entry.onSelect() }} className={`flex w-full items-center gap-3 rounded-[6px] px-3 py-2 text-left text-sm outline-none transition focus:bg-[#ff5c3517] ${entry.danger ? 'text-[#ff7a6b]' : 'text-[#d9dee1] focus:text-[#f1f1ec]'}`}>
      {entry.icon ? <entry.icon className="size-4 shrink-0 opacity-80" strokeWidth={1.75} /> : <span className="size-4" />}<span className="flex-1">{entry.label}</span>
      {entry.hint && <span className="text-xs text-[#92969b]">{entry.hint}</span>}
      {entry.checked && <Check className="size-4 text-[#ff5c35]" strokeWidth={2.25} aria-label="kiválasztva" />}
      {entry.shortcut && <kbd className="[@media(hover:none)]:hidden font-mono text-[0.6875rem] text-[#7d878e]">{entry.shortcut}</kbd>}
    </button>)}
  </div>
}

/** Keeps the page behind an overlay still (iOS otherwise scrolls it through the backdrop). */
export function useScrollLock(active = true) {
  useEffect(() => {
    if (!active) return
    const root = document.documentElement
    const previous = [root.style.overflow, document.body.style.overflow]
    root.style.overflow = 'hidden'
    document.body.style.overflow = 'hidden'
    return () => { [root.style.overflow, document.body.style.overflow] = previous }
  }, [active])
}

/** Bottom action sheet: grouped rows, a separate cancel button, swipe down or tap outside to close. */
function ActionSheet({ entries, header, onClose }: { entries: MenuEntry[]; header?: MenuHeader; onClose: () => void }) {
  const [closing, setClosing] = useState<null | (() => void)>(null)
  const [drag, setDrag] = useState(0)
  const start = useRef<number | null>(null)
  const panel = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useScrollLock()
  // Leave with the slide-down animation, then run the chosen action.
  const dismiss = (then?: () => void) => { if (!closing) setClosing(() => () => { onClose(); then?.() }) }
  useEffect(() => {
    if (!closing) return
    const timer = window.setTimeout(closing, 200)
    return () => window.clearTimeout(timer)
  }, [closing])
  useEffect(() => {
    const keys = (event: KeyboardEvent) => { if (event.key === 'Escape') { event.preventDefault(); onClose() } }
    window.addEventListener('keydown', keys, true)
    window.addEventListener('resize', onClose)
    return () => { window.removeEventListener('keydown', keys, true); window.removeEventListener('resize', onClose) }
  }, [onClose])
  useEffect(() => { panel.current?.focus({ preventScroll: true }) }, [])
  // Separators split the entries into iOS-style groups.
  const groups = entries.reduce<Array<Exclude<MenuEntry, 'separator'>[]>>((all, entry) => {
    if (entry === 'separator') { if (all[all.length - 1].length) all.push([]) } else all[all.length - 1].push(entry)
    return all
  }, [[]]).filter((group) => group.length > 0)
  const row = 'flex min-h-[3rem] w-full items-center gap-3.5 px-4 text-left text-[1.03125rem] outline-none transition-colors active:bg-[#ffffff12] focus-visible:bg-[#ffffff0d]'
  return <div className="fixed inset-0 z-[70]" data-closing={closing ? '' : undefined}>
    <button aria-label="Bezárás" tabIndex={-1} onClick={() => dismiss()} className="vz-sheet-backdrop absolute inset-0 bg-black/55 backdrop-blur-[2px]" />
    <div ref={panel} role="menu" tabIndex={-1} aria-label={header?.title ?? 'Műveletek'}
      className="vz-action-sheet absolute inset-x-0 bottom-0 mx-auto flex max-h-[92dvh] max-w-lg flex-col px-2 pb-[max(0.5rem,var(--sab))] outline-none"
      style={drag ? { transform: `translateY(${drag}px)`, transition: 'none' } : undefined}
      onPointerDown={(event) => { if (event.pointerType !== 'mouse' && (list.current?.scrollTop ?? 0) <= 0) start.current = event.clientY }}
      onPointerMove={(event) => { if (start.current !== null) setDrag(Math.max(0, event.clientY - start.current)) }}
      onPointerUp={() => { if (start.current === null) return; start.current = null; if (drag > 90) dismiss(); setDrag(0) }}
      onPointerCancel={() => { start.current = null; setDrag(0) }}>
      <div className="mx-auto mb-2 mt-1 h-[5px] w-9 shrink-0 rounded-full bg-[#ffffff40]" aria-hidden />
      <div ref={list} className="min-h-0 overflow-y-auto overscroll-contain rounded-[14px] bg-[#1b1f26]">
        {header && <div className="flex items-center gap-3 border-b border-[#ffffff12] px-4 py-3">
          {header.icon}
          <div className="min-w-0 flex-1"><p className="truncate text-[0.9375rem] font-medium text-[#f1f1ec]">{header.title}</p>{header.subtitle && <p className="truncate text-[0.8125rem] text-[#92969b]">{header.subtitle}</p>}</div>
        </div>}
        {groups.map((group, groupIndex) => <div key={groupIndex} className={groupIndex > 0 ? 'border-t-[6px] border-[#12151a]' : ''}>
          {group.map((entry, index) => <button key={entry.label} role="menuitem" onClick={() => dismiss(entry.onSelect)}
            className={`${row} ${index > 0 ? 'shadow-[inset_0_1px_0_#ffffff0f]' : ''} ${entry.danger ? 'text-[#ff6b5e]' : 'text-[#eef1f2]'}`}>
            {entry.icon ? <entry.icon className={`size-[1.3rem] shrink-0 ${entry.danger ? '' : entry.checked ? 'text-[#ff5c35]' : 'text-[#a8aeb2]'}`} strokeWidth={1.75} /> : <span className="size-[1.3rem]" />}
            <span className="min-w-0 flex-1 truncate">{entry.label}</span>
            {entry.hint && <span className="text-[0.9375rem] text-[#92969b]">{entry.hint}</span>}
            {entry.checked && <Check className="size-5 shrink-0 text-[#ff5c35]" strokeWidth={2.25} aria-label="kiválasztva" />}
          </button>)}
        </div>)}
      </div>
      <button onClick={() => dismiss()} className="mt-2 flex min-h-[3.25rem] w-full shrink-0 items-center justify-center rounded-[14px] bg-[#1b1f26] text-[1.0625rem] font-semibold text-[#ff5c35] outline-none active:bg-[#252a33]">Mégse</button>
    </div>
  </div>
}

// ---- Phone / tablet tab bar ----------------------------------------------------

export type Tab = 'drive' | 'recent' | 'starred' | 'trash' | 'more'
const tabs: Array<{ id: Tab; label: string; icon: typeof HardDrive }> = [
  { id: 'drive', label: 'Meghajtó', icon: HardDrive },
  { id: 'recent', label: 'Legutóbbi', icon: Clock },
  { id: 'starred', label: 'Csillagos', icon: Star },
  { id: 'trash', label: 'Kuka', icon: Trash2 },
  { id: 'more', label: 'Továbbiak', icon: LayoutGrid },
]

export function TabBar({ active, hidden, onTab }: { active: Tab; hidden?: boolean; onTab: (tab: Tab) => void }) {
  return <nav aria-label="Fő navigáció" data-hidden={hidden || undefined} inert={hidden || undefined}
    className="vz-tabbar fixed inset-x-0 bottom-0 z-40 border-t border-[#ffffff12] bg-[#0c0e11]/85 pb-[var(--sab)] backdrop-blur-xl backdrop-saturate-150 lg:hidden">
    <div className="mx-auto flex h-[3.25rem] max-w-xl items-stretch">
      {tabs.map((tab) => {
        const current = tab.id === active
        return <button key={tab.id} onClick={() => onTab(tab.id)} aria-current={current ? 'page' : undefined}
          className={`flex flex-1 flex-col items-center justify-center gap-[3px] pt-1 text-[0.625rem] font-medium tracking-[0.01em] transition-colors active:opacity-60 ${current ? 'text-[#ff5c35]' : 'text-[#8b9399]'}`}>
          <tab.icon className="size-[1.375rem]" strokeWidth={current ? 2.1 : 1.6} aria-hidden />
          {tab.label}
        </button>
      })}
    </div>
  </nav>
}

export type ToastState = { message: string; tone?: 'error'; action?: { label: string; onClick: () => void } }

export function Toast({ toast, raised = false }: { toast: ToastState | null; raised?: boolean }) {
  return <div role="status" aria-live="polite" data-raised={raised || undefined} className="vz-toast fixed left-1/2 z-[70] w-max max-w-[calc(100vw-1.5rem)] -translate-x-1/2 transition-[bottom] duration-300">
    {toast && <div key={toast.message} className="toast-pop flex items-center gap-3 rounded-[6px] border border-[#ffffff1a] bg-[#161a20] py-2 pl-4 pr-2 text-sm text-[#f1f1ec] shadow-[0_18px_50px_-20px_#000]">
      {toast.tone === 'error' ? <AlertCircle className="size-4 shrink-0 text-[#ff6b5e]" /> : <span className="inline-block size-1.5 shrink-0 rounded-full bg-[#4fbf8b]" />}
      <span className="py-0.5 pr-2">{toast.message}</span>
      {toast.action && <button onClick={toast.action.onClick} className="rounded-[4px] px-2.5 py-1 font-medium text-[#ff8a6b] transition hover:bg-[#ff5c3517]">{toast.action.label}</button>}
    </div>}
  </div>
}

/** Smoothed upload speed (bytes/s) from successive progress snapshots. */
function useUploadRate(items: UploadItem[]) {
  const sample = useRef<{ bytes: number; at: number; rate: number } | null>(null)
  const [rate, setRate] = useState(0)
  const bytes = items.reduce((sum, item) => sum + (item.sizeBytes * item.progress) / 100, 0)
  const active = items.some((item) => item.status === 'uploading')
  useEffect(() => {
    const now = performance.now()
    const last = sample.current
    if (!active) { sample.current = null; setRate(0); return }
    if (!last || bytes < last.bytes) { sample.current = { bytes, at: now, rate: 0 }; return }
    const elapsed = (now - last.at) / 1000
    if (elapsed < 0.5) return
    const instant = (bytes - last.bytes) / elapsed
    const next = last.rate ? last.rate * 0.7 + instant * 0.3 : instant
    sample.current = { bytes, at: now, rate: next }
    setRate(next)
  }, [bytes, active])
  return rate
}

function formatEta(seconds: number) {
  if (seconds < 60) return 'kevesebb mint 1 perc'
  if (seconds < 3600) return `kb. ${Math.ceil(seconds / 60)} perc`
  const hours = Math.floor(seconds / 3600)
  return `kb. ${hours} óra ${Math.ceil((seconds % 3600) / 60)} perc`
}

'use client'

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, ChevronDown, Clock, HardDrive, History, Link2, Lock, Loader2, LogOut, Pause, Play, Plus, RotateCcw, CircleX, Settings2, Star, Trash2, LockOpen, X } from 'lucide-react'
import type { UploadItem } from '@/lib/files/types'
import type { SpaceSummary, Usage } from '@/lib/drive/api'
import { formatBytes } from '@/lib/drive/format'
import { FileGlyph } from './file-icon'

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

export function Sidebar({ spaces, activeToken, section, isOwner, usage, onSection, onSpace, onLock, onLogout, onNewVault, onVaultSettings, onDropItems, newButton }: {
  spaces: SpaceSummary[]; activeToken: string; section: Section; isOwner: boolean; usage: Usage | null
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
  return <div className="flex h-full flex-col">
    <div className="flex h-16 items-center gap-3 px-5"><Logo /><span className="vz-eyebrow pt-1 text-[0.625rem]">tárhely</span></div>
    <div className="px-3 pb-3 pt-1">{newButton}</div>
    <nav aria-label="Navigáció" className="space-y-0.5 px-3">
      {sections.filter((item) => isOwner || !item.ownerOnly).map((item) => {
        const current = !inProtected && section === item.id
        return <button key={item.id} onClick={() => onSection(item.id)} aria-current={current ? 'page' : undefined} className="vz-nav-item data-[drop=true]:bg-[#ff5c3524] data-[drop=true]:ring-1 data-[drop=true]:ring-[#ff5c35]" {...(item.id === 'drive' ? dropProps(driveToken) : {})}><item.icon className="size-[18px] shrink-0" strokeWidth={1.75} />{item.label}</button>
      })}
    </nav>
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
  const iconButton = 'flex size-7 items-center justify-center rounded-[4px] text-[#92969b] transition hover:bg-[#ffffff0d] hover:text-[#f1f1ec]'
  return <section aria-label="Feltöltések" className="vz-panel vz-upload-panel fixed bottom-4 right-4 z-40 w-[min(380px,calc(100vw-2rem))] overflow-hidden">
    <header className="vz-bar flex items-center gap-3 px-4 py-2.5">
      <div className="min-w-0 flex-1"><p className="truncate text-sm">{items.length === 0 ? preparing : title}</p>{(eta > 0 || (preparing && items.length > 0)) && <p className="truncate text-[0.6875rem] tabular-nums text-[#7d878e]">{[preparing && items.length > 0 ? preparing : null, eta > 0 ? `${formatBytes(rate)}/s · ${formatEta(eta)}` : null].filter(Boolean).join(' · ')}</p>}</div>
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

export type MenuEntry = { label: string; icon?: typeof HardDrive; onSelect: () => void; danger?: boolean; shortcut?: string } | 'separator'

export function ContextMenu({ at, entries, onClose }: { at: { x: number; y: number; above?: boolean } | null; entries: MenuEntry[]; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<{ left: number; top: number }>({ left: 0, top: 0 })
  useLayoutEffect(() => {
    if (!at || !ref.current) return
    const width = ref.current.offsetWidth
    const height = ref.current.offsetHeight
    setPosition({ left: Math.max(8, Math.min(at.x, window.innerWidth - width - 8)), top: Math.max(8, Math.min(at.above ? at.y - height : at.y, window.innerHeight - height - 8)) })
    ref.current.querySelector<HTMLButtonElement>('button')?.focus()
  }, [at])
  useEffect(() => {
    if (!at) return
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
  }, [at, onClose])
  if (!at) return null
  return <div ref={ref} role="menu" className="drive-menu fixed z-[70] min-w-56 rounded-[10px] border p-1.5 shadow-[0_20px_60px_-15px_#000]" style={position}>
    {entries.map((entry, index) => entry === 'separator' ? <div key={`sep-${index}`} className="my-1.5 h-px bg-[#ffffff12]" /> : <button key={entry.label} role="menuitem" onClick={() => { onClose(); entry.onSelect() }} className={`flex w-full items-center gap-3 rounded-[6px] px-3 py-2 text-left text-sm outline-none transition focus:bg-[#ff5c3517] ${entry.danger ? 'text-[#ff7a6b]' : 'text-[#d9dee1] focus:text-[#f1f1ec]'}`}>
      {entry.icon ? <entry.icon className="size-4 shrink-0 opacity-80" strokeWidth={1.75} /> : <span className="size-4" />}<span className="flex-1">{entry.label}</span>{entry.shortcut && <kbd className="[@media(hover:none)]:hidden font-mono text-[0.6875rem] text-[#7d878e]">{entry.shortcut}</kbd>}
    </button>)}
  </div>
}

export type ToastState = { message: string; tone?: 'error'; action?: { label: string; onClick: () => void } }

export function Toast({ toast, raised = false }: { toast: ToastState | null; raised?: boolean }) {
  return <div role="status" aria-live="polite" className={`fixed left-1/2 z-[70] -translate-x-1/2 transition-[bottom] ${raised ? 'bottom-[5.5rem]' : 'bottom-6'}`}>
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

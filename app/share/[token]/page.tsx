'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react'
import { useParams } from 'next/navigation'
import { Check, ChevronLeft, ChevronUp, Download, FolderOpen, Loader2, Plus, Upload, X } from 'lucide-react'
import { ApiError, SHARE_TOKEN_PREFIX } from '@/lib/api/client'
import { getPublicShare, publicContentUrl, removeOwnUpload, publicPreviewUrl, publicThumbnailUrl, publicZipUrl, unlockPublicShare, type PublicShare, type PublicShareFile } from '@/lib/drive/api'
import { compareNames, formatBytes, formatDate, formatExpiry } from '@/lib/drive/format'
import type { Folder, SharedFile } from '@/lib/files/types'
import { downloadFile } from '@/lib/files/share'
import { mediaSrc } from '@/lib/files/media-src'
import { FileViewer } from '@/components/shared-files/viewer'
import { Logo } from '@/components/drive/chrome'
import { PasswordScreen } from '@/components/drive/drive-root'
import { FileCard, FolderCard, NameBadge } from '@/components/drive/items'
import { droppedFiles, GuestUploadList, useGuestUploads, type GuestUploadItem } from '@/components/drive/guest-uploads'
import { readReceipts, writeReceipts, type Receipt } from '@/lib/drive/guest-receipts'
import { Modal } from '@/components/drive/dialogs'
import { FileGlyph } from '@/components/drive/file-icon'

const NAME_KEY = 'vz-guest-name'
const allowUploadFlag = (data: PublicShare | null) => Boolean(data?.share.allowUpload && data.share.kind === 'folder')
/** The share sheet can take files (iOS/Android): then "save to Photos" is one tap. */
const canShareFiles = () => {
  try { return typeof navigator !== 'undefined' && typeof navigator.canShare === 'function' && navigator.canShare({ files: [new File(['x'], 'x.jpg', { type: 'image/jpeg' })] }) } catch { return false }
}
const SHARE_SHEET_MAX_BYTES = 750 * 1024 ** 2
const GRID = 'grid grid-cols-2 gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(200px,1fr))] sm:gap-3'

/** Floating progress pill: one line while it works, the list on demand. */
function UploadTray({ uploads, notice, onDismiss, onUndo, canUndo }: { uploads: ReturnType<typeof useGuestUploads>; notice: string; onDismiss: () => void; onUndo?: (item: GuestUploadItem) => void; canUndo?: (item: GuestUploadItem) => boolean }) {
  const [open, setOpen] = useState(false)
  const { items, done, pending, failed } = uploads
  const live = items.filter((item) => !item.final)
  const total = live.reduce((sum, item) => sum + item.file.size, 0)
  const sent = live.reduce((sum, item) => sum + (item.status === 'done' ? item.file.size : item.file.size * item.progress / 100), 0)
  const percent = total ? Math.round((sent / total) * 100) : 0
  const working = pending > 0
  const title = working ? `Feltöltés · ${done + 1}/${done + pending}` : items.length === 0 ? notice : failed > 0 ? `${done} feltöltve · ${failed} sikertelen` : `${done} fájl feltöltve`
  return <div className="vz-upload-tray fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[calc(.75rem+var(--sab))]">
    <div className="w-full max-w-md overflow-hidden rounded-[18px] border border-[#ffffff14] bg-[#161a20e6] shadow-[0_20px_60px_-15px_#000] backdrop-blur-xl">
      {open && items.length > 0 && <div className="max-h-[50dvh] overflow-y-auto border-b border-[#ffffff0d] p-2"><GuestUploadList items={items} onRetry={uploads.retry} onRemove={uploads.remove} onUndo={onUndo} canUndo={canUndo} /></div>}
      <div className="flex items-center gap-3 px-4 py-3">
        <span className={`flex size-8 shrink-0 items-center justify-center rounded-full ${working ? 'bg-[#ff5c351f] text-[#ff5c35]' : failed > 0 || items.length === 0 ? 'bg-[#f2b36b1f] text-[#f2b36b]' : 'bg-[#4fbf8b1f] text-[#4fbf8b]'}`}>{working ? <Loader2 className="size-4 animate-spin" /> : failed > 0 || items.length === 0 ? <Upload className="size-4" /> : <Check className="size-4" strokeWidth={2.5} />}</span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm" aria-live="polite">{title}</p>
          {working && <div className="mt-1.5 h-[3px] overflow-hidden rounded-full bg-[#ffffff14]"><div className="h-full rounded-full bg-[#ff5c35] transition-[width] duration-300" style={{ width: `${percent}%` }} /></div>}
          {items.length > 0 && notice && <p className="mt-1 truncate text-xs text-[#f2b36b]">{notice}</p>}
        </div>
        {items.length > 0 && <button onClick={() => setOpen((value) => !value)} aria-label={open ? 'Lista elrejtése' : 'Részletek'} aria-expanded={open} className="flex size-8 items-center justify-center rounded-full text-[#9aa4aa] hover:bg-[#ffffff0d]"><ChevronUp className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`} /></button>}
        {!working && <button onClick={() => { setOpen(false); onDismiss() }} aria-label="Bezárás" className="flex size-8 items-center justify-center rounded-full text-[#9aa4aa] hover:bg-[#ffffff0d]"><X className="size-4" /></button>}
      </div>
    </div>
  </div>
}

const VIEWER_THEME = { '--primary': '#0c0e11', '--primary-foreground': '#f1f1ec' } as CSSProperties
const VIEWER_LABELS = { back: 'Vissza', copyLink: 'Link', download: 'Letöltés', downloadFile: 'Fájl letöltése', close: 'Bezárás', previous: 'Előző', next: 'Következő', unavailable: 'Nincs előnézet' }

function toShared(token: string, file: PublicShareFile, allowDownload: boolean): SharedFile {
  const kind = file.mimeType.startsWith('image/') ? 'image' : file.mimeType.startsWith('video/') ? 'video' : 'document'
  return {
    id: file.id, name: file.name, kind, sizeBytes: file.sizeBytes, status: file.status, color: 'bg-secondary', mimeType: file.mimeType,
    uploadedAt: Date.parse(file.uploadedAt), uploadedLabel: '', updatedAt: Date.parse(file.updatedAt ?? file.uploadedAt), folderId: file.folderId ?? 'all',
    // Without download rights the original image is not served: show the (large) thumbnail instead.
    src: mediaSrc(file.mimeType, { hasThumbnail: file.hasThumbnail, hasPreview: allowDownload && file.hasPreview }, { content: publicContentUrl(token, file.id), preview: publicPreviewUrl(token, file.id), thumbnail: publicThumbnailUrl(token, file.id) }, allowDownload),
    thumbnailUrl: file.hasThumbnail ? publicThumbnailUrl(token, file.id) : undefined,
    downloadUrl: allowDownload ? publicContentUrl(token, file.id, true) : undefined,
    width: file.width ?? undefined, height: file.height ?? undefined, durationSeconds: file.durationSeconds ?? undefined,
  }
}

function zip(url: string) {
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
}

export default function SharePage() {
  const { token } = useParams<{ token: string }>()
  const [state, setState] = useState<'loading' | 'password' | 'gone' | 'error' | 'ready'>('loading')
  const [data, setData] = useState<PublicShare | null>(null)
  const [folderId, setFolderState] = useState<string | null>(null)
  // Keep the open folder in the URL (?f=) so back/forward and reloads work.
  useEffect(() => {
    const read = () => setFolderState(new URLSearchParams(window.location.search).get('f'))
    read()
    window.addEventListener('popstate', read)
    return () => window.removeEventListener('popstate', read)
  }, [])
  const setFolderId = useCallback((next: string | null) => {
    setFolderState(next)
    const url = new URL(window.location.href)
    if (next) url.searchParams.set('f', next); else url.searchParams.delete('f')
    window.history.pushState(null, '', url)
    window.scrollTo({ top: 0 })
  }, [])
  const [viewerId, setViewerId] = useState<string | null>(null)

  const load = useCallback(async (quiet = false) => {
    try { setData(await getPublicShare(token)); setState('ready') } catch (error) {
      if (error instanceof ApiError && error.status === 401) setState('password')
      else if (error instanceof ApiError && (error.status === 404 || error.status === 410)) setState('gone')
      else if (!quiet) setState('error')
    }
  }, [token])
  useEffect(() => { void load() }, [load])

  // ---- Uploads (only when the owner opened the link for it) ----
  const [uploaderName, setUploaderName] = useState('')
  useEffect(() => { try { setUploaderName(window.localStorage.getItem(NAME_KEY) ?? '') } catch { /* private mode */ } }, [])
  const nameRef = useRef('')
  nameRef.current = uploaderName
  // New files show up in the listing shortly after they land (one refresh per burst).
  const refreshTimer = useRef<number | undefined>(undefined)
  const uploads = useGuestUploads({
    token: `${SHARE_TOKEN_PREFIX}${token}`,
    uploaderName: () => nameRef.current,
    onUploaded: (_item, result) => {
      if (result?.receipt) setMine((current) => { const next = { ...current, [result.file.id]: { receipt: result.receipt as string, at: Date.now() } }; writeReceipts(token, next); return next })
      window.clearTimeout(refreshTimer.current); refreshTimer.current = window.setTimeout(() => void load(true), 700)
    },
  })
  // Files this browser uploaded here (badge), and which of them can still be taken back.
  const [mine, setMine] = useState<Record<string, Receipt>>({})
  useEffect(() => { setMine(readReceipts(token)) }, [token])
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => { const timer = window.setInterval(() => setClock(Date.now()), 15_000); return () => window.clearInterval(timer) }, [])
  const undoMs = (data?.share.undoSeconds ?? 0) * 1000
  const canUndo = (fileId: string) => Boolean(mine[fileId] && allowUploadFlag(data) && clock - mine[fileId].at < undoMs - 5_000)
  const takeBack = async (fileIds: string[]) => {
    let failed = 0
    for (const id of fileIds) {
      try { await removeOwnUpload(token, id, mine[id].receipt) } catch { failed += 1; continue }
      setMine((current) => { const { [id]: _gone, ...rest } = current; writeReceipts(token, rest); return rest })
      for (const item of uploads.items) if (item.fileId === id) uploads.forget(item.id)
    }
    setNotice(failed ? `${failed} fájlt már nem lehetett visszavonni.` : '')
    await load(true)
  }

  // ---- Select several files: save them to the phone (share sheet) or download them ----
  const [selecting, setSelecting] = useState(false)
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const stopSelecting = () => { setSelecting(false); setPicked(new Set()); setSaving({ phase: 'idle' }) }
  const [saving, setSaving] = useState<{ phase: 'idle' } | { phase: 'preparing'; done: number; total: number } | { phase: 'ready'; files: File[] } | { phase: 'failed' }>({ phase: 'idle' })
  useEffect(() => () => window.clearTimeout(refreshTimer.current), [])
  const picker = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [notice, setNotice] = useState('')

  const allowDownload = Boolean(data?.share.allowDownload)
  const files = useMemo(() => {
    if (!data) return []
    const list = data.file ? [data.file] : data.files ?? []
    return list.map((file) => toShared(token, file, allowDownload))
  }, [data, token, allowDownload])
  const folders = useMemo<Folder[]>(() => (data?.folders ?? []).map((folder) => ({ id: folder.id, name: folder.name, parentId: folder.parentId, tone: '' })), [data])
  const rootId = data?.share.rootFolderId ?? null
  const current = folderId && folders.some((folder) => folder.id === folderId) ? folderId : rootId
  const folderById = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders])
  const shownFolders = useMemo(() => folders.filter((folder) => folder.parentId === current).sort((a, b) => compareNames(a.name, b.name)), [folders, current])
  const shownFiles = useMemo(() => data?.file ? files : files.filter((file) => file.folderId === current).sort((a, b) => compareNames(a.name, b.name)), [data, files, current])
  const trail = useMemo(() => {
    const out: Folder[] = []
    for (let cursor = current ? folderById.get(current) : undefined; cursor && cursor.id !== rootId; cursor = cursor.parentId ? folderById.get(cursor.parentId) : undefined) out.unshift(cursor)
    return out
  }, [current, folderById, rootId])

  const allowUpload = allowUploadFlag(data)
  const currentName = current ? folderById.get(current)?.name ?? data?.share.name ?? '' : data?.share.name ?? ''
  const maxFileBytes = data?.share.maxFileBytes ?? Infinity
  const addUploads = (list: File[]) => {
    if (!allowUpload || list.length === 0) return
    try { window.localStorage.setItem(NAME_KEY, nameRef.current.trim()) } catch { /* private mode */ }
    uploads.add(list, { folderId: current, folderName: currentName }, (file) => file.size > maxFileBytes ? `A fájl nagyobb, mint ${formatBytes(maxFileBytes)}.` : null)
  }
  const onDrop = (event: DragEvent) => {
    event.preventDefault()
    setDragging(false)
    if (!allowUpload) return
    const { files: dropped, skippedFolders } = droppedFiles(event.dataTransfer)
    setNotice(skippedFolders > 0 ? 'Mappát nem lehet feltölteni, csak fájlokat.' : '')
    addUploads(dropped)
  }
  const dragEvents = allowUpload ? {
    onDragOver: (event: DragEvent) => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); setDragging(true) } },
    onDragLeave: (event: DragEvent) => { if (!event.relatedTarget || !(event.currentTarget as Node).contains(event.relatedTarget as Node)) setDragging(false) },
    onDrop,
  } : {}

  const pageTitle = data ? (trail.length > 0 ? trail[trail.length - 1].name : data.share.name) : null
  const [sheet, setSheet] = useState(false)
  useEffect(() => { if (pageTitle) document.title = `${pageTitle} – vizitor tárhely` }, [pageTitle])

  if (state === 'loading') return <main className="min-h-dvh bg-[#0c0e11]" />
  if (state === 'password') return <PasswordScreen title="Védett link" submitLabel="Megnyitás" onSubmit={async (password) => { await unlockPublicShare(token, password); await load() }} />
  if (state !== 'ready' || !data) return <main className="flex min-h-dvh flex-col bg-[#0c0e11] px-5 text-[#f1f1ec]"><header className="flex h-20 items-center"><Logo /></header><div className="flex flex-1 items-center justify-center pb-24 text-center"><h1 className="vz-title text-[clamp(2rem,6vw,3rem)]">{state === 'gone' ? 'A link lejárt vagy nem létezik' : 'A link most nem érhető el'}</h1></div></main>

  const single = data.file ? files[0] : null
  const viewerIndex = viewerId ? shownFiles.findIndex((file) => file.id === viewerId) : -1
  const viewerFile = viewerIndex >= 0 ? shownFiles[viewerIndex] : null

  const parent = trail.length > 1 ? trail[trail.length - 2] : null
  const counts = [shownFolders.length > 0 ? `${shownFolders.length} mappa` : null, shownFiles.length > 0 || shownFolders.length === 0 ? `${shownFiles.length} fájl` : null].filter(Boolean).join(' · ')
  const meta = [single ? formatBytes(single.sizeBytes) : counts, data.share.expiresAt ? formatExpiry(data.share.expiresAt).toLowerCase() : null].filter(Boolean).join(' · ')
  // Only files can be picked: ones that may be downloaded, or the visitor's own (to take back).
  const selectable = shownFiles.filter((file) => allowDownload || mine[file.id])
  const pickedFiles = shownFiles.filter((file) => picked.has(file.id))
  const pickedBytes = pickedFiles.reduce((sum, file) => sum + file.sizeBytes, 0)
  const allMedia = pickedFiles.length > 0 && pickedFiles.every((file) => file.kind === 'image' || file.kind === 'video')
  const shareSheet = canShareFiles() && pickedBytes <= SHARE_SHEET_MAX_BYTES
  const undoable = pickedFiles.length > 0 && pickedFiles.every((file) => canUndo(file.id))
  const save = async () => {
    if (!allowDownload || pickedFiles.length === 0) return
    if (saving.phase === 'ready') {
      try { await navigator.share({ files: saving.files }); stopSelecting() } catch (error) { if (!(error instanceof DOMException && error.name === 'AbortError')) setSaving({ phase: 'failed' }) }
      return
    }
    if (!shareSheet) {
      // No share sheet (desktop): one download each, spaced so the browser lets them through.
      for (const [index, file] of pickedFiles.entries()) window.setTimeout(() => zip(publicContentUrl(token, file.id, true)), index * 450)
      stopSelecting()
      return
    }
    // The share sheet needs the files in hand; a second tap opens it (browsers require a fresh tap).
    const ready: File[] = []
    setSaving({ phase: 'preparing', done: 0, total: pickedFiles.length })
    try {
      for (const file of pickedFiles) {
        const response = await fetch(publicContentUrl(token, file.id, true), { credentials: 'include' })
        if (!response.ok) throw new Error(String(response.status))
        const blob = await response.blob()
        ready.push(new File([blob], file.name, { type: file.mimeType || blob.type }))
        setSaving({ phase: 'preparing', done: ready.length, total: pickedFiles.length })
      }
      setSaving({ phase: 'ready', files: ready })
    } catch { setSaving({ phase: 'failed' }) }
  }

  const pill = 'inline-flex h-11 items-center justify-center gap-2 rounded-full px-5 text-[0.9375rem] font-medium transition active:scale-[0.98]'

  return <main className="min-h-dvh bg-[#0c0e11] text-[#f1f1ec]" {...dragEvents}>
    <header className="mx-auto flex h-16 max-w-6xl items-center justify-between px-5 sm:h-20 sm:px-8"><Logo />
      {!single && selectable.length > 0 && <button onClick={() => selecting ? stopSelecting() : setSelecting(true)} className="rounded-full px-3 py-1.5 text-[0.9375rem] font-medium text-[#ff5c35] hover:bg-[#ff5c3514] active:opacity-60">{selecting ? 'Kész' : 'Kijelölés'}</button>}
    </header>
    <div className="mx-auto max-w-6xl px-5 pb-36 pt-3 sm:px-8 sm:pt-8">
      {trail.length > 0 && <button onClick={() => setFolderId(parent ? parent.id : null)} className="-ml-1.5 mb-3 inline-flex max-w-full items-center gap-0.5 rounded-full py-1 pl-0.5 pr-2.5 text-[0.9375rem] text-[#ff5c35] active:opacity-60"><ChevronLeft className="size-5 shrink-0" /><span className="truncate">{parent ? parent.name : data.share.name}</span></button>}
      <div className="flex flex-col gap-6 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          <h1 className="vz-title break-words text-[clamp(2.125rem,6vw,3.25rem)] leading-[1.05]">{pageTitle}</h1>
          <p className="mt-2 text-[0.875rem] text-[#7d878e]">{meta}</p>
        </div>
        {(allowDownload || allowUpload) && <div className={`grid shrink-0 gap-2.5 sm:flex ${allowDownload && allowUpload ? 'grid-cols-2' : 'grid-cols-1'}`}>
          {allowUpload && <button onClick={() => setSheet(true)} className={`${pill} bg-[#ff5c35] text-[#1c1612] hover:bg-[#ff744f]`}><Plus className="size-[18px]" strokeWidth={2.25} /> Feltöltés</button>}
          {allowDownload && <button onClick={() => single ? downloadFile(single) : zip(publicZipUrl(token))} className={`${pill} ${allowUpload ? 'bg-[#ffffff0f] text-[#f1f1ec] hover:bg-[#ffffff17]' : 'bg-[#ff5c35] text-[#1c1612] hover:bg-[#ff744f]'}`}><Download className="size-[18px]" /> Letöltés</button>}
        </div>}
      </div>

      {single ? <button onClick={() => setViewerId(single.id)} className="mt-8 block w-full overflow-hidden rounded-[16px] border border-[#ffffff0f] bg-[#111419] text-left">
        <div className="flex aspect-[4/3] max-h-[70vh] items-center justify-center sm:aspect-[16/9]">
          {single.kind === 'image' && single.src ? <img src={single.src} alt={single.name} decoding="async" className="size-full object-contain object-center" /> : single.thumbnailUrl ? <img src={single.thumbnailUrl} alt="" decoding="async" className="size-full object-contain object-center" /> : <FileGlyph name={single.name} size="lg" />}
        </div>
        <p className="truncate border-t border-[#ffffff0a] px-4 py-3 text-sm text-[#c9ced1]">{single.name}</p>
      </button> : <div className="vz-public mt-8 space-y-2.5 sm:mt-10" data-selecting={selecting || undefined} onClick={(event) => {
        if (event.detail > 1) return // a double click must not open the next level / viewer twice
        const key = (event.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key
        if (!key) return
        if (key.startsWith('d:')) { setPicked(new Set()); setFolderId(key.slice(2)) }
        else if (selecting) setPicked((current) => { const next = new Set(current); if (next.has(key.slice(2))) next.delete(key.slice(2)); else next.add(key.slice(2)); return next })
        else setViewerId(key.slice(2))
      }}>
        {shownFolders.length === 0 && shownFiles.length === 0 && <div className="flex flex-col items-center py-20 text-center">
          <span className="flex size-16 items-center justify-center rounded-full bg-[#ffffff08] text-[#5c656c]"><FolderOpen className="size-7" strokeWidth={1.5} /></span>
          <p className="mt-4 text-[1.0625rem] text-[#d9dee1]">Még üres</p>
          {allowUpload && <p className="mt-1 text-sm text-[#7d878e]">Tölts fel bele elsőként.</p>}
        </div>}
        {shownFolders.length > 0 && <div className={GRID}>{shownFolders.map((folder) => <FolderCard key={folder.id} folder={folder} selected={false} draggable={false} />)}</div>}
        {shownFiles.length > 0 && <div className={GRID}>{shownFiles.map((file) => <FileCard key={file.id} file={file} selected={picked.has(file.id)} draggable={false} badge={mine[file.id] ? <NameBadge tone="muted">Saját</NameBadge> : undefined} />)}</div>}
      </div>}
    </div>

    {allowUpload && <>
      <input ref={picker} type="file" multiple hidden onChange={(event) => { if (event.target.files) addUploads(Array.from(event.target.files)); event.target.value = '' }} />
      <Modal open={sheet} onOpenChange={setSheet} wide title="Feltöltés" description={<>ide: <span className="text-[#f1f1ec]">{currentName}</span></>}>
        <form className="mt-5" onSubmit={(event) => { event.preventDefault(); setSheet(false); picker.current?.click() }}>
          <input value={uploaderName} onChange={(event) => setUploaderName(event.target.value)} maxLength={80} autoComplete="name" aria-label="A neved" placeholder="A neved (nem kötelező)" className="h-12 w-full rounded-[10px] border border-[#ffffff14] bg-[#0c0e11] px-4 text-base text-[#f1f1ec] outline-none transition placeholder:text-[#5c656c] focus:border-[#ff5c3580]" />
          <button type="submit" className={`${pill} mt-3 w-full bg-[#ff5c35] text-[#1c1612] hover:bg-[#ff744f]`}>Fájlok kiválasztása</button>
          <p className="mt-3 text-center text-xs text-[#6b747b]">A link minden birtokosa látni fogja{Number.isFinite(maxFileBytes) ? ` · max. ${formatBytes(maxFileBytes)} / fájl` : ''}</p>
        </form>
      </Modal>
    </>}

    {selecting && <div className="fixed inset-x-0 bottom-0 z-40 flex justify-center px-3 pb-[calc(.75rem+var(--sab))]">
      <div className="flex w-full max-w-md items-center gap-2 rounded-[18px] border border-[#ffffff14] bg-[#161a20e6] p-2 pl-4 shadow-[0_20px_60px_-15px_#000] backdrop-blur-xl">
        <p className="min-w-0 flex-1 truncate text-sm" aria-live="polite">{saving.phase === 'preparing' ? `Előkészítés · ${saving.done}/${saving.total}` : saving.phase === 'failed' ? <span className="text-[#ff7a6b]">Nem sikerült. Próbáld újra.</span> : pickedFiles.length === 0 ? 'Koppints a fájlokra' : saving.phase === 'ready' ? `${pickedFiles.length} fájl kész` : `${pickedFiles.length} kijelölve`}</p>
        {undoable && <button onClick={() => { const ids = pickedFiles.map((file) => file.id); stopSelecting(); void takeBack(ids) }} className="h-10 shrink-0 rounded-full px-3.5 text-sm text-[#ff8a6b] hover:bg-[#ff5c3514]">Visszavonás</button>}
        {allowDownload && <button disabled={pickedFiles.length === 0 || saving.phase === 'preparing'} onClick={() => void save()} className="inline-flex h-10 shrink-0 items-center gap-2 rounded-full bg-[#ff5c35] px-4 text-sm font-medium text-[#1c1612] transition hover:bg-[#ff744f] disabled:opacity-40">
          {saving.phase === 'preparing' ? <Loader2 className="size-4 animate-spin" /> : <Download className="size-4" />}
          {saving.phase === 'ready' ? (allMedia ? 'Mentés a Fotókba' : 'Megosztás') : shareSheet ? 'Mentés' : 'Letöltés'}
        </button>}
      </div>
    </div>}

    {!selecting && (uploads.items.length > 0 || notice) && <UploadTray uploads={uploads} notice={notice} onUndo={(item) => { if (item.fileId && canUndo(item.fileId)) void takeBack([item.fileId]) }} canUndo={(item) => Boolean(item.fileId && canUndo(item.fileId))} onDismiss={() => { setNotice(''); uploads.clearFinished(); for (const item of uploads.items) if (item.status === 'failed') uploads.remove(item.id) }} />}

    {dragging && <div aria-hidden className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center bg-[#0c0e11cc] p-6 backdrop-blur-sm">
      <div className="flex w-full max-w-lg flex-col items-center gap-3 rounded-[18px] border-2 border-dashed border-[#ff5c35] bg-[#ff5c350d] px-6 py-14 text-center">
        <span className="flex size-14 items-center justify-center rounded-full bg-[#ff5c351f] text-[#ff5c35]"><Upload className="size-6" /></span>
        <p className="text-lg">Engedd el a feltöltéshez</p>
        <p className="text-sm text-[#9aa4aa]">ide: {currentName}</p>
      </div>
    </div>}

    {viewerFile && <div style={VIEWER_THEME}><FileViewer file={viewerFile} labels={VIEWER_LABELS} meta={`${formatBytes(viewerFile.sizeBytes)} · ${formatDate(viewerFile.updatedAt ?? viewerFile.uploadedAt)}`} hideShare hideDownload={!allowDownload} onClose={() => setViewerId(null)} onShare={() => {}} onDownload={() => { if (allowDownload) downloadFile(viewerFile) }}
      hasPrevious={viewerIndex > 0} hasNext={viewerIndex < shownFiles.length - 1} previousFile={shownFiles[viewerIndex - 1]} nextFile={shownFiles[viewerIndex + 1]}
      onPrevious={() => { if (viewerIndex > 0) setViewerId(shownFiles[viewerIndex - 1].id) }} onNext={() => { if (viewerIndex < shownFiles.length - 1) setViewerId(shownFiles[viewerIndex + 1].id) }}
      position={shownFiles.length > 1 ? { index: viewerIndex, total: shownFiles.length } : undefined} /></div>}
  </main>
}


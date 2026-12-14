'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent } from 'react'
import { useParams } from 'next/navigation'
import { Download, Pause, Play, Upload } from 'lucide-react'
import { ApiError, SHARE_TOKEN_PREFIX } from '@/lib/api/client'
import { getPublicShare, publicContentUrl, publicPreviewUrl, publicThumbnailUrl, publicZipUrl, unlockPublicShare, type PublicShare, type PublicShareFile } from '@/lib/drive/api'
import { compareNames, formatBytes, formatDate, formatExpiry } from '@/lib/drive/format'
import type { Folder, SharedFile } from '@/lib/files/types'
import { downloadFile } from '@/lib/files/share'
import { mediaSrc } from '@/lib/files/media-src'
import { FileViewer } from '@/components/shared-files/viewer'
import { Logo } from '@/components/drive/chrome'
import { PasswordScreen } from '@/components/drive/drive-root'
import { FileCard, FolderCard } from '@/components/drive/items'
import { droppedFiles, GuestUploadList, useGuestUploads } from '@/components/drive/guest-uploads'

const NAME_KEY = 'vz-guest-name'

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
    onUploaded: () => { window.clearTimeout(refreshTimer.current); refreshTimer.current = window.setTimeout(() => void load(true), 700) },
  })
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

  const allowUpload = Boolean(data?.share.allowUpload && data.share.kind === 'folder')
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
    setNotice(skippedFolders > 0 ? 'Mappát nem lehet feltölteni, csak fájlokat: nyisd meg a mappát, és a benne lévő fájlokat húzd ide.' : '')
    addUploads(dropped)
  }
  const dragEvents = allowUpload ? {
    onDragOver: (event: DragEvent) => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); setDragging(true) } },
    onDragLeave: (event: DragEvent) => { if (!event.relatedTarget || !(event.currentTarget as Node).contains(event.relatedTarget as Node)) setDragging(false) },
    onDrop,
  } : {}

  const pageTitle = data ? (trail.length > 0 ? trail[trail.length - 1].name : data.share.name) : null
  useEffect(() => { if (pageTitle) document.title = `${pageTitle} – vizitor tárhely` }, [pageTitle])

  if (state === 'loading') return <main className="min-h-dvh bg-[#0c0e11]" />
  if (state === 'password') return <PasswordScreen title="Védett link" submitLabel="Megnyitás" onSubmit={async (password) => { await unlockPublicShare(token, password); await load() }} />
  if (state !== 'ready' || !data) return <main className="flex min-h-dvh flex-col bg-[#0c0e11] px-5 text-[#f1f1ec]"><header className="flex h-20 items-center"><Logo /></header><div className="flex flex-1 items-center justify-center pb-24 text-center"><h1 className="vz-title text-[clamp(2rem,6vw,3rem)]">{state === 'gone' ? 'A link lejárt vagy nem létezik' : 'A link most nem érhető el'}</h1></div></main>

  const single = data.file ? files[0] : null
  const viewerIndex = viewerId ? shownFiles.findIndex((file) => file.id === viewerId) : -1
  const viewerFile = viewerIndex >= 0 ? shownFiles[viewerIndex] : null

  return <main className="min-h-dvh bg-[#0c0e11] text-[#f1f1ec]" {...dragEvents}>
    <header className="mx-auto flex h-20 max-w-6xl items-center justify-between px-5 sm:px-8"><Logo /></header>
    <div className="mx-auto max-w-6xl px-5 pb-24 pt-6 sm:px-8 sm:pt-10">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="min-w-0">
          {data.share.expiresAt && <p className="vz-eyebrow mb-3">{formatExpiry(data.share.expiresAt)}</p>}
          <h1 className="vz-title truncate text-[clamp(2rem,5vw,3.25rem)]">{trail.length > 0 ? trail[trail.length - 1].name : data.share.name}</h1>
        </div>
        {(allowDownload || allowUpload) && <div className="flex flex-wrap gap-2 max-sm:w-full [&>*]:max-sm:flex-1">
          {allowUpload && <button onClick={() => picker.current?.click()} className={`vz-btn ${allowDownload ? 'vz-btn-ghost' : 'vz-btn-orange'}`}><Upload className="size-4" /> Feltöltés</button>}
          {allowDownload && <button onClick={() => single ? downloadFile(single) : zip(publicZipUrl(token))} className="vz-btn vz-btn-orange"><Download className="size-4" /> {single ? `Letöltés · ${formatBytes(single.sizeBytes)}` : 'Letöltés ZIP-ben'}</button>}
        </div>}
      </div>

      {allowUpload && <section aria-label="Feltöltés" className="mt-8 rounded-[12px] border border-[#ffffff12] bg-[#111419] p-4 sm:p-5">
        <div className="flex flex-col gap-4 sm:flex-row sm:items-end">
          <div className="flex min-w-0 flex-1 items-start gap-3.5">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-[#ff5c351f] text-[#ff5c35]"><Upload className="size-[18px]" /></span>
            <div className="min-w-0">
              <p className="text-[0.9375rem] leading-6">Feltöltés ide: <span className="font-medium text-white">{currentName}</span></p>
              <p className="text-[0.8125rem] leading-5 text-[#7d878e]"><span className="hidden sm:inline">Húzd a fájlokat bárhová az oldalon, vagy </span><button onClick={() => picker.current?.click()} className="text-[#ff5c35] underline-offset-2 hover:underline sm:lowercase">Válaszd ki őket</button>{Number.isFinite(maxFileBytes) && ` · legfeljebb ${formatBytes(maxFileBytes)} fájlonként`}</p>
            </div>
          </div>
          <label className="block text-xs font-medium text-[#9aa4aa] sm:w-64">A neved <span className="text-[#6b747b]">(nem kötelező)</span>
            <input value={uploaderName} onChange={(event) => setUploaderName(event.target.value)} maxLength={80} autoComplete="name" placeholder="Hogy tudják, kitől jött" className="mt-1.5 h-10 w-full rounded-[6px] border border-[#ffffff1a] bg-[#0c0e11] px-3 text-sm text-[#f1f1ec] outline-none transition placeholder:text-[#5c656c] focus:border-[#ff5c3580]" />
          </label>
        </div>
        <input ref={picker} type="file" multiple hidden onChange={(event) => { if (event.target.files) addUploads(Array.from(event.target.files)); event.target.value = '' }} />
        {notice && <p role="status" className="mt-3 text-xs text-[#f2b36b]">{notice}</p>}
        {uploads.items.length > 0 && <div className="mt-4 border-t border-[#ffffff0d] pt-4">
          <div className="mb-3 flex items-center justify-between gap-3">
            <p className="text-sm text-[#c9ced1]" aria-live="polite">{uploads.pending === 0 && uploads.done > 0 ? <span className="text-[#4fbf8b]">{uploads.failed === 0 ? 'Minden fájl feltöltve.' : `${uploads.done} fájl feltöltve.`}</span> : `${uploads.done} / ${uploads.done + uploads.pending} feltöltve`}</p>
            <div className="flex items-center gap-4">
              {uploads.active && (uploads.active.status === 'paused'
                ? <button onClick={() => uploads.resume(uploads.active!.id)} className="inline-flex items-center gap-1.5 text-sm text-[#ff5c35]"><Play className="size-3.5" /> Folytatás</button>
                : <button onClick={() => uploads.pause(uploads.active!.id)} className="inline-flex items-center gap-1.5 text-sm text-[#9aa4aa] hover:text-[#f1f1ec]"><Pause className="size-3.5" /> Szünet</button>)}
              {uploads.done > 0 && <button onClick={uploads.clearFinished} className="text-sm text-[#9aa4aa] hover:text-[#f1f1ec]">Kész elemek elrejtése</button>}
            </div>
          </div>
          <GuestUploadList items={uploads.items} onRetry={uploads.retry} onRemove={uploads.remove} showTarget />
        </div>}
        <p className="mt-4 text-xs leading-5 text-[#6b747b]">Amit feltöltesz, a mappa tulajdonosa és mindenki látja, akinél ez a link megvan. Feltöltés után nem tudod törölni vagy átnevezni; azonos nevű fájl nem íródik felül.</p>
      </section>}

      {single ? <button onClick={() => setViewerId(single.id)} className="vz-panel mt-8 block w-full overflow-hidden text-left">
        <div className="vz-bar flex items-center gap-4 px-3.5 py-2.5"><span className="vz-path min-w-0 flex-1 truncate px-3 py-1">{single.name}</span></div>
        <div className="flex aspect-[16/9] max-h-[70vh] items-center justify-center bg-[#0c0e11]">
          {single.kind === 'image' && single.src ? <img src={single.src} alt={single.name} decoding="async" className="size-full object-contain object-center" /> : single.thumbnailUrl ? <img src={single.thumbnailUrl} alt="" decoding="async" className="size-full object-contain object-center" /> : <span className="font-mono text-sm text-[#92969b]">{formatBytes(single.sizeBytes)} · {formatDate(single.updatedAt ?? single.uploadedAt)}</span>}
        </div>
      </button> : <section className="vz-panel mt-8">
        <div className="vz-bar flex items-center gap-4 rounded-t-[12px] px-3.5 py-2.5">
                    <nav aria-label="Elérési út" className="vz-path flex min-w-0 flex-1 items-center overflow-x-auto px-2 py-1 [scrollbar-width:none]">
            <button onClick={() => setFolderId(null)} className="shrink-0 rounded-[4px] px-1.5 py-0.5 hover:text-[#ff5c35]">{data.share.name}</button>
            {trail.map((folder) => <span key={folder.id} className="flex shrink-0 items-center"><span className="mx-1 text-[#5c656c]">›</span><button onClick={() => setFolderId(folder.id)} className="rounded-[4px] px-1.5 py-0.5 hover:text-[#ff5c35]">{folder.name}</button></span>)}
          </nav>
        </div>
        <div className="min-h-[40vh] space-y-6 p-3.5" onClick={(event) => {
          if (event.detail > 1) return // a double click must not open the next level / viewer twice
          const key = (event.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key
          if (!key) return
          if (key.startsWith('d:')) setFolderId(key.slice(2)); else setViewerId(key.slice(2))
        }}>
          {shownFolders.length === 0 && shownFiles.length === 0 && <p className="py-20 text-center text-sm text-[#92969b]">{allowUpload ? 'Üres mappa. Húzz ide fájlokat, vagy használd a Feltöltés gombot.' : 'Üres mappa'}</p>}
          {shownFolders.length > 0 && <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]">{shownFolders.map((folder) => <FolderCard key={folder.id} folder={folder} selected={false} draggable={false} />)}</div>}
          {shownFiles.length > 0 && <div className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]">{shownFiles.map((file) => <FileCard key={file.id} file={file} selected={false} draggable={false} />)}</div>}
        </div>
        <div className="rounded-b-[12px] border-t border-[#ffffff0d] bg-[#161a20] px-4 py-2 text-xs text-[#7d878e]">{shownFolders.length > 0 && `${shownFolders.length} mappa · `}{shownFiles.length} fájl</div>
      </section>}
    </div>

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


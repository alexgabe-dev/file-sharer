'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Loader2, RotateCcw, X } from 'lucide-react'
import { formatBytes } from '@/lib/drive/format'
import { ResumableUpload } from '@/lib/uploads/resumable'
import { FileGlyph } from './file-icon'

/**
 * The upload queue of the public pages (file request links and share links that
 * accept uploads): one file at a time, each in parallel chunks, resumable.
 */
export type GuestUploadItem = {
  id: string; file: File; progress: number; status: 'queued' | 'uploading' | 'paused' | 'done' | 'failed'
  error?: string; preview?: string
  /** Where it goes (public folder id), and its name for the list. */
  folderId: string | null; folderName?: string
  /** Refused before upload (type, size): retrying cannot help. */
  final?: boolean
  /** Once stored: its id, and the receipt that lets this uploader take it back (share links). */
  fileId?: string; receipt?: string
}

type Options = {
  /** Upload token with its route prefix (REQUEST_TOKEN_PREFIX / SHARE_TOKEN_PREFIX). */
  token: string
  uploaderName: () => string
  onUploaded?: (item: GuestUploadItem, result?: { file: { id: string; name: string }; receipt?: string }) => void
}

export function useGuestUploads({ token, uploaderName, onUploaded }: Options) {
  const [items, setItems] = useState<GuestUploadItem[]>([])
  const engines = useRef(new Map<string, ResumableUpload>())
  const running = useRef(false)
  // The ref is the source of truth for the queue; state mirrors it for rendering.
  const itemsRef = useRef<GuestUploadItem[]>([])
  const commit = (next: GuestUploadItem[]) => { itemsRef.current = next; setItems(next) }
  const update = (id: string, patch: Partial<GuestUploadItem>) => commit(itemsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  const options = useRef({ uploaderName, onUploaded })
  options.current = { uploaderName, onUploaded }

  const pump = useCallback(() => {
    if (running.current) return
    const next = itemsRef.current.find((item) => item.status === 'queued')
    if (!next) return
    running.current = true
    update(next.id, { status: 'uploading' })
    const engine = new ResumableUpload(token, next.file, next.file.name, next.folderId, next.file.type.startsWith('video/') ? 'video' : next.file.type.startsWith('image/') ? 'image' : 'document', 3, {
      onProgress: (bytes) => update(next.id, { progress: next.file.size ? Math.min(99, Math.round((bytes / next.file.size) * 100)) : 0 }),
      onStatus: (status) => { if (status === 'paused') update(next.id, { status: 'paused' }); else if (status === 'uploading') update(next.id, { status: 'uploading' }) },
      onPersist: () => {}, onDeletePersist: () => {},
      onFile: (result) => { update(next.id, { status: 'done', progress: 100, fileId: result?.file.id, receipt: result?.receipt }); options.current.onUploaded?.(next, result) },
      onError: (message) => update(next.id, { status: 'failed', error: message }),
      onDone: () => { engines.current.delete(next.id); running.current = false; window.setTimeout(() => pumpRef.current(), 0) },
    }, undefined, options.current.uploaderName().trim() || undefined)
    engines.current.set(next.id, engine)
    void engine.start()
  }, [token])
  const pumpRef = useRef(pump)
  pumpRef.current = pump

  /** Queue files; `refuse` returns a reason for a file that must not be sent. */
  const add = (files: File[], target: { folderId: string | null; folderName?: string }, refuse?: (file: File) => string | null) => {
    const accepted: GuestUploadItem[] = files.map((file) => {
      const id = crypto.randomUUID()
      const reason = file.size === 0 ? 'Üres fájl.' : refuse?.(file) ?? null
      if (reason) return { id, file, progress: 0, status: 'failed', error: reason, final: true, ...target }
      return { id, file, progress: 0, status: 'queued', preview: file.type.startsWith('image/') && file.size < 25e6 ? URL.createObjectURL(file) : undefined, ...target }
    })
    commit([...itemsRef.current, ...accepted])
    pumpRef.current()
  }
  const retry = (id: string) => { update(id, { status: 'queued', progress: 0, error: undefined }); pumpRef.current() }
  const remove = (id: string) => {
    const item = itemsRef.current.find((entry) => entry.id === id)
    if (item?.preview) URL.revokeObjectURL(item.preview)
    commit(itemsRef.current.filter((entry) => entry.id !== id))
  }
  const clearFinished = () => {
    for (const item of itemsRef.current) if (item.status === 'done' && item.preview) URL.revokeObjectURL(item.preview)
    commit(itemsRef.current.filter((entry) => entry.status !== 'done'))
  }
  /** Forget a finished item (e.g. after its file was taken back). */
  const forget = (id: string) => remove(id)
  const pause = (id: string) => engines.current.get(id)?.pause()
  const resume = (id: string) => engines.current.get(id)?.resume()

  // Leaving mid-upload loses it: ask first.
  const busy = items.some((item) => item.status === 'queued' || item.status === 'uploading' || item.status === 'paused')
  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])
  useEffect(() => () => { for (const item of itemsRef.current) if (item.preview) URL.revokeObjectURL(item.preview) }, [])

  const done = items.filter((item) => item.status === 'done').length
  const pending = items.filter((item) => item.status === 'queued' || item.status === 'uploading' || item.status === 'paused').length
  const failed = items.length - done - pending
  const active = items.find((item) => item.status === 'uploading' || item.status === 'paused')
  return { items, add, retry, remove, forget, clearFinished, pause, resume, busy, done, pending, failed, active }
}

export function GuestUploadList({ items, onRetry, onRemove, showTarget = false, onUndo, canUndo }: { items: GuestUploadItem[]; onRetry: (id: string) => void; onRemove: (id: string) => void; showTarget?: boolean; onUndo?: (item: GuestUploadItem) => void; canUndo?: (item: GuestUploadItem) => boolean }) {
  return <ul className="space-y-1.5">{items.map((item) => <li key={item.id} className="flex items-center gap-3 rounded-[10px] border border-[#ffffff0d] bg-[#111419] p-2.5 pr-3">
    <span className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-[6px] bg-[#0c0e11]">{item.preview ? <img src={item.preview} alt="" className="size-full object-cover" /> : <FileGlyph name={item.file.name} size="sm" />}</span>
    <div className="min-w-0 flex-1">
      <p className="truncate font-mono text-[0.8125rem]">{item.file.name}</p>
      {item.status === 'failed' ? <p className="truncate text-xs text-[#ff7a6b]">{item.error ? translateUploadError(item.error) : 'Sikertelen'}</p>
        : <div className="mt-1.5 flex items-center gap-2"><div className="h-[3px] flex-1 overflow-hidden rounded-full bg-[#ffffff12]"><div className={`h-full rounded-full transition-[width] duration-300 ${item.status === 'done' ? 'bg-[#4fbf8b]' : 'bg-[#ff5c35]'}`} style={{ width: `${item.progress}%` }} /></div><span className="w-24 shrink-0 text-right text-[0.6875rem] tabular-nums text-[#7d878e]">{item.status === 'done' ? formatBytes(item.file.size) : item.status === 'queued' ? 'Várakozik' : item.status === 'paused' ? 'Szünetel' : `${item.progress}%`}</span></div>}
      {showTarget && item.folderName && item.status !== 'failed' && <p className="mt-1 truncate text-[0.6875rem] text-[#6b747b]">ide: {item.folderName}</p>}
    </div>
    {item.status === 'done' && onUndo && item.receipt && (canUndo?.(item) ?? true) ? <button onClick={() => onUndo(item)} className="shrink-0 rounded-full px-2.5 py-1 text-xs text-[#ff8a6b] hover:bg-[#ff5c3514]">Visszavonás</button>
      : item.status === 'done' ? <Check className="size-4 shrink-0 text-[#4fbf8b]" aria-label="Feltöltve" />
      : item.status === 'uploading' ? <Loader2 className="size-4 shrink-0 animate-spin text-[#7d878e]" aria-hidden />
      : item.status === 'failed' && !item.final && retryable(item.error) ? <button onClick={() => onRetry(item.id)} aria-label="Újra" title="Újra" className="flex size-8 items-center justify-center rounded-full text-[#9aa4aa] hover:bg-[#ffffff0d]"><RotateCcw className="size-3.5" /></button>
      : item.status === 'queued' || item.status === 'failed' ? <button onClick={() => onRemove(item.id)} aria-label="Eltávolítás" title="Eltávolítás" className="flex size-8 items-center justify-center rounded-full text-[#9aa4aa] hover:bg-[#ffffff0d]"><X className="size-3.5" /></button> : null}
  </li>)}</ul>
}

/** Errors no retry can fix. */
const retryable = (message?: string) => !/photos and videos|not supported|exceeds|disabled|no longer exists|target folder|expired|invalid or has/i.test(message ?? '')

/** Engine errors arrive as API messages in English; show the Hungarian equivalent. */
export function translateUploadError(message: string) {
  if (/photos and videos/i.test(message)) return 'Ide csak képek és videók tölthetők fel.'
  if (/not supported/i.test(message)) return 'Ez a fájltípus nem tölthető fel.'
  if (/exceeds the upload limit/i.test(message)) return 'A fájl túl nagy.'
  if (/uploads are disabled/i.test(message)) return 'A feltöltést kikapcsolták ennél a linknél.'
  if (/target folder/i.test(message)) return 'A célmappa már nem létezik.'
  if (/too many uploads/i.test(message)) return 'Túl sok feltöltés fut egyszerre. Próbáld újra kicsit később.'
  if (/expired|does not exist|invalid/i.test(message)) return 'A link lejárt.'
  if (/limit/i.test(message)) return 'Elérte a tárhely korlátját.'
  if (/password/i.test(message)) return 'A link jelszava megváltozott. Töltsd újra az oldalt.'
  return /[áéíóöőúüű]/i.test(message) ? message : 'A feltöltés nem sikerült. Próbáld újra.'
}

/** Files from a drop; folders cannot be uploaded through a link (guests cannot create folders). */
export function droppedFiles(data: DataTransfer): { files: File[]; skippedFolders: number } {
  const files: File[] = []
  let skippedFolders = 0
  const entries = Array.from(data.items ?? [])
  if (entries.length > 0 && typeof entries[0].webkitGetAsEntry === 'function') {
    for (const entry of entries) {
      if (entry.kind !== 'file') continue
      if (entry.webkitGetAsEntry()?.isDirectory) { skippedFolders += 1; continue }
      const file = entry.getAsFile()
      if (file) files.push(file)
    }
    return { files, skippedFolders }
  }
  return { files: Array.from(data.files), skippedFolders }
}

'use client'

import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { useParams } from 'next/navigation'
import { Check, ImagePlus, Loader2, Pause, Play, RotateCcw, Upload, X } from 'lucide-react'
import { ApiError, REQUEST_TOKEN_PREFIX } from '@/lib/api/client'
import { getPublicRequest, unlockPublicRequest, type PublicRequest } from '@/lib/drive/api'
import { formatBytes, formatExpiry } from '@/lib/drive/format'
import { ResumableUpload } from '@/lib/uploads/resumable'
import { Logo } from '@/components/drive/chrome'
import { PasswordScreen } from '@/components/drive/drive-root'
import { FileGlyph } from '@/components/drive/file-icon'

type Item = { id: string; file: File; progress: number; status: 'queued' | 'uploading' | 'paused' | 'done' | 'failed'; error?: string; preview?: string }

const MEDIA_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|mp4|mov|webm|m4v|3gp)$/i
const isMedia = (file: File) => file.type.startsWith('image/') || file.type.startsWith('video/') || MEDIA_EXT.test(file.name)

/** Public upload page of a file request link: drop files, see only your own uploads. */
export default function FileRequestPage() {
  const { token } = useParams<{ token: string }>()
  const [state, setState] = useState<'loading' | 'password' | 'gone' | 'error' | 'ready'>('loading')
  const [info, setInfo] = useState<PublicRequest | null>(null)
  const [name, setName] = useState('')
  const [items, setItems] = useState<Item[]>([])
  const [dragging, setDragging] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const engines = useRef(new Map<string, ResumableUpload>())
  const running = useRef(false)
  const nameRef = useRef('')
  nameRef.current = name

  const load = useCallback(async () => {
    try { setInfo(await getPublicRequest(token)); setState('ready') } catch (error) {
      if (error instanceof ApiError && error.status === 401) setState('password')
      else if (error instanceof ApiError && error.status === 404) setState('gone')
      else setState('error')
    }
  }, [token])
  useEffect(() => { void load() }, [load])
  useEffect(() => { document.title = info ? `${info.title} – vizitor tárhely` : 'vizitor tárhely' }, [info])

  // The ref is the source of truth for the queue; state mirrors it for rendering.
  const itemsRef = useRef<Item[]>([])
  const commit = (next: Item[]) => { itemsRef.current = next; setItems(next) }
  const update = (id: string, patch: Partial<Item>) => commit(itemsRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)))

  // One file at a time (each in parallel chunks): steady progress, kind to phones.
  const pump = useCallback(() => {
    if (running.current) return
    const next = itemsRef.current.find((item) => item.status === 'queued')
    if (!next) return
    running.current = true
    update(next.id, { status: 'uploading' })
    const engine = new ResumableUpload(`${REQUEST_TOKEN_PREFIX}${token}`, next.file, next.file.name, null, next.file.type.startsWith('video/') ? 'video' : 'image', 3, {
      onProgress: (bytes) => update(next.id, { progress: next.file.size ? Math.min(99, Math.round((bytes / next.file.size) * 100)) : 0 }),
      onStatus: (status) => { if (status === 'paused') update(next.id, { status: 'paused' }); else if (status === 'uploading') update(next.id, { status: 'uploading' }) },
      onPersist: () => {}, onDeletePersist: () => {},
      onFile: () => update(next.id, { status: 'done', progress: 100 }),
      onError: (message) => update(next.id, { status: 'failed', error: message }),
      onDone: () => { engines.current.delete(next.id); running.current = false; window.setTimeout(() => pumpRef.current(), 0) },
    }, undefined, nameRef.current.trim() || undefined)
    engines.current.set(next.id, engine)
    void engine.start()
  }, [token])
  const pumpRef = useRef(pump)
  pumpRef.current = pump

  const add = (files: FileList | File[]) => {
    if (!info) return
    const accepted: Item[] = []
    for (const file of Array.from(files)) {
      const id = crypto.randomUUID()
      if (info.imagesOnly && !isMedia(file)) { accepted.push({ id, file, progress: 0, status: 'failed', error: 'Ide csak képek és videók tölthetők fel.' }); continue }
      if (file.size > info.maxFileBytes) { accepted.push({ id, file, progress: 0, status: 'failed', error: `A fájl nagyobb, mint ${formatBytes(info.maxFileBytes)}.` }); continue }
      if (file.size === 0) { accepted.push({ id, file, progress: 0, status: 'failed', error: 'Üres fájl.' }); continue }
      accepted.push({ id, file, progress: 0, status: 'queued', preview: file.type.startsWith('image/') && file.size < 25e6 ? URL.createObjectURL(file) : undefined })
    }
    commit([...itemsRef.current, ...accepted])
    pumpRef.current()
  }

  // Leaving mid-upload loses it: ask first.
  const busy = items.some((item) => item.status === 'queued' || item.status === 'uploading')
  useEffect(() => {
    if (!busy) return
    const warn = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [busy])
  useEffect(() => () => { for (const item of itemsRef.current) if (item.preview) URL.revokeObjectURL(item.preview) }, [])

  const onDrop = (event: DragEvent) => { event.preventDefault(); setDragging(false); if (event.dataTransfer.files.length) add(event.dataTransfer.files) }

  if (state === 'loading') return <main className="min-h-dvh bg-[#0c0e11]" />
  if (state === 'password') return <PasswordScreen title="Védett feltöltési link" submitLabel="Tovább" onSubmit={async (password) => { await unlockPublicRequest(token, password); await load() }} />
  if (state !== 'ready' || !info) return <main className="flex min-h-dvh flex-col bg-[#0c0e11] px-5 text-[#f1f1ec]"><header className="flex h-20 items-center"><Logo /></header><div className="flex flex-1 items-center justify-center pb-24 text-center"><h1 className="vz-title text-[clamp(2rem,6vw,3rem)]">{state === 'gone' ? 'A link lejárt vagy nem létezik' : 'A link most nem érhető el'}</h1></div></main>

  const done = items.filter((item) => item.status === 'done').length
  const pending = items.filter((item) => item.status === 'queued' || item.status === 'uploading' || item.status === 'paused').length
  const failed = items.length - done - pending
  const active = items.find((item) => item.status === 'uploading' || item.status === 'paused')

  return <main className="min-h-dvh bg-[#0c0e11] text-[#f1f1ec]" onDragOver={(event) => { event.preventDefault(); setDragging(true) }} onDragLeave={(event) => { if (event.currentTarget === event.target) setDragging(false) }} onDrop={onDrop}>
    <header className="mx-auto flex h-20 max-w-3xl items-center px-5 sm:px-8"><Logo /></header>
    <div className="mx-auto max-w-3xl px-5 pb-24 pt-4 sm:px-8 sm:pt-8">
      {info.expiresAt && <p className="vz-eyebrow mb-3">{formatExpiry(info.expiresAt)}</p>}
      <h1 className="vz-title text-[clamp(2rem,6vw,3.25rem)]">{info.title}</h1>
      {info.message && <p className="mt-4 max-w-xl whitespace-pre-line text-[0.9375rem] leading-7 text-[#c9ced1]">{info.message}</p>}

      <label className="mt-8 block max-w-sm text-xs font-medium text-[#9aa4aa]">A neved <span className="text-[#6b747b]">(nem kötelező)</span>
        <input value={name} onChange={(event) => setName(event.target.value)} maxLength={80} autoComplete="name" placeholder="Hogy tudjuk, kitől jött" className="mt-1.5 h-11 w-full rounded-[6px] border border-[#ffffff1a] bg-[#111419] px-3.5 text-sm text-[#f1f1ec] outline-none transition placeholder:text-[#5c656c] focus:border-[#ff5c3580]" />
      </label>

      <button type="button" onClick={() => input.current?.click()} className={`mt-6 flex w-full flex-col items-center justify-center gap-4 rounded-[14px] border border-dashed px-6 py-14 text-center transition ${dragging ? 'border-[#ff5c35] bg-[#ff5c3512]' : 'border-[#ffffff26] bg-[#111419] hover:border-[#ff5c3580] hover:bg-[#ff5c3508]'}`}>
        <span className="flex size-14 items-center justify-center rounded-full bg-[#ff5c351f] text-[#ff5c35]">{info.imagesOnly ? <ImagePlus className="size-6" /> : <Upload className="size-6" />}</span>
        <span className="text-lg">{info.imagesOnly ? 'Képek és videók kiválasztása' : 'Fájlok kiválasztása'}</span>
        <span className="text-sm text-[#7d878e]"><span className="hidden sm:inline">vagy húzd ide őket · </span>legfeljebb {formatBytes(info.maxFileBytes)} fájlonként</span>
      </button>
      <input ref={input} type="file" multiple hidden accept={info.imagesOnly ? 'image/*,video/*,.heic,.heif' : undefined} onChange={(event) => { if (event.target.files) add(event.target.files); event.target.value = '' }} />

      {items.length > 0 && <section className="mt-8" aria-label="Feltöltések">
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-sm text-[#c9ced1]">{pending === 0 && done > 0 ? <span className="text-[#4fbf8b]">{failed === 0 ? 'Köszönjük, minden megérkezett.' : `Köszönjük, ${done} fájl megérkezett.`}</span> : `${done} / ${done + pending} feltöltve`}</p>
          {active && (active.status === 'paused' ? <button onClick={() => engines.current.get(active.id)?.resume()} className="inline-flex items-center gap-1.5 text-sm text-[#ff5c35]"><Play className="size-3.5" /> Folytatás</button> : <button onClick={() => engines.current.get(active.id)?.pause()} className="inline-flex items-center gap-1.5 text-sm text-[#9aa4aa] hover:text-[#f1f1ec]"><Pause className="size-3.5" /> Szünet</button>)}
        </div>
        <ul className="space-y-1.5">{items.map((item) => <li key={item.id} className="flex items-center gap-3 rounded-[10px] border border-[#ffffff0d] bg-[#111419] p-2.5 pr-3">
          <span className="flex size-11 shrink-0 items-center justify-center overflow-hidden rounded-[6px] bg-[#0c0e11]">{item.preview ? <img src={item.preview} alt="" className="size-full object-cover" /> : <FileGlyph name={item.file.name} size="sm" />}</span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-mono text-[0.8125rem]">{item.file.name}</p>
            {item.status === 'failed' ? <p className="truncate text-xs text-[#ff7a6b]">{item.error ? translate(item.error) : 'Sikertelen'}</p>
              : <div className="mt-1.5 flex items-center gap-2"><div className="h-[3px] flex-1 overflow-hidden rounded-full bg-[#ffffff12]"><div className={`h-full rounded-full transition-[width] duration-300 ${item.status === 'done' ? 'bg-[#4fbf8b]' : 'bg-[#ff5c35]'}`} style={{ width: `${item.progress}%` }} /></div><span className="w-24 shrink-0 text-right text-[0.6875rem] tabular-nums text-[#7d878e]">{item.status === 'done' ? formatBytes(item.file.size) : item.status === 'queued' ? 'Várakozik' : item.status === 'paused' ? 'Szünetel' : `${item.progress}%`}</span></div>}
          </div>
          {item.status === 'done' ? <Check className="size-4 shrink-0 text-[#4fbf8b]" aria-label="Feltöltve" />
            : item.status === 'uploading' ? <Loader2 className="size-4 shrink-0 animate-spin text-[#7d878e]" aria-hidden />
            : item.status === 'failed' && !/képek|nagyobb|Üres/.test(item.error ?? '') ? <button onClick={() => { update(item.id, { status: 'queued', progress: 0, error: undefined }); pumpRef.current() }} aria-label="Újra" title="Újra" className="flex size-8 items-center justify-center rounded-full text-[#9aa4aa] hover:bg-[#ffffff0d]"><RotateCcw className="size-3.5" /></button>
            : item.status === 'queued' || item.status === 'failed' ? <button onClick={() => commit(itemsRef.current.filter((entry) => entry.id !== item.id))} aria-label="Eltávolítás" title="Eltávolítás" className="flex size-8 items-center justify-center rounded-full text-[#9aa4aa] hover:bg-[#ffffff0d]"><X className="size-3.5" /></button> : null}
        </li>)}</ul>
        <p className="mt-6 text-xs leading-5 text-[#6b747b]">A feltöltött fájlokat csak a link tulajdonosa látja. Te sem látod, mi van már a mappában.</p>
      </section>}
    </div>
  </main>
}

/** Engine errors arrive as API messages in English; show the Hungarian equivalent. */
function translate(message: string) {
  if (/photos and videos/i.test(message)) return 'Ide csak képek és videók tölthetők fel.'
  if (/not supported/i.test(message)) return 'Ez a fájltípus nem tölthető fel.'
  if (/expired|does not exist/i.test(message)) return 'A link lejárt.'
  if (/limit/i.test(message)) return 'Elérte a tárhely korlátját.'
  if (/password/i.test(message)) return 'A link jelszava megváltozott. Töltsd újra az oldalt.'
  return /[áéíóöőúüű]/i.test(message) ? message : 'A feltöltés nem sikerült. Próbáld újra.'
}

'use client'

import { useCallback, useEffect, useRef, useState, type DragEvent } from 'react'
import { useParams } from 'next/navigation'
import { ImagePlus, Pause, Play, Upload } from 'lucide-react'
import { ApiError, REQUEST_TOKEN_PREFIX } from '@/lib/api/client'
import { getPublicRequest, unlockPublicRequest, type PublicRequest } from '@/lib/drive/api'
import { formatBytes, formatExpiry } from '@/lib/drive/format'
import { Logo } from '@/components/drive/chrome'
import { PasswordScreen } from '@/components/drive/drive-root'
import { droppedFiles, GuestUploadList, useGuestUploads } from '@/components/drive/guest-uploads'

const MEDIA_EXT = /\.(jpe?g|png|gif|webp|heic|heif|avif|mp4|mov|webm|m4v|3gp)$/i
const isMedia = (file: File) => file.type.startsWith('image/') || file.type.startsWith('video/') || MEDIA_EXT.test(file.name)

/** Public upload page of a file request link: drop files, see only your own uploads. */
export default function FileRequestPage() {
  const { token } = useParams<{ token: string }>()
  const [state, setState] = useState<'loading' | 'password' | 'gone' | 'error' | 'ready'>('loading')
  const [info, setInfo] = useState<PublicRequest | null>(null)
  const [name, setName] = useState('')
  const [dragging, setDragging] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const nameRef = useRef('')
  nameRef.current = name
  const uploads = useGuestUploads({ token: `${REQUEST_TOKEN_PREFIX}${token}`, uploaderName: () => nameRef.current })
  const { items, done, pending, failed, active } = uploads

  const load = useCallback(async () => {
    try { setInfo(await getPublicRequest(token)); setState('ready') } catch (error) {
      if (error instanceof ApiError && error.status === 401) setState('password')
      else if (error instanceof ApiError && error.status === 404) setState('gone')
      else setState('error')
    }
  }, [token])
  useEffect(() => { void load() }, [load])
  useEffect(() => { document.title = info ? `${info.title} – vizitor tárhely` : 'vizitor tárhely' }, [info])

  const add = (files: File[]) => {
    if (!info) return
    uploads.add(files, { folderId: null }, (file) => info.imagesOnly && !isMedia(file) ? 'Ide csak képek és videók tölthetők fel.' : file.size > info.maxFileBytes ? `A fájl nagyobb, mint ${formatBytes(info.maxFileBytes)}.` : null)
  }

  const onDrop = (event: DragEvent) => { event.preventDefault(); setDragging(false); const { files } = droppedFiles(event.dataTransfer); if (files.length) add(files) }

  if (state === 'loading') return <main className="min-h-dvh bg-[#0c0e11]" />
  if (state === 'password') return <PasswordScreen title="Védett feltöltési link" submitLabel="Tovább" onSubmit={async (password) => { await unlockPublicRequest(token, password); await load() }} />
  if (state !== 'ready' || !info) return <main className="flex min-h-dvh flex-col bg-[#0c0e11] px-5 text-[#f1f1ec]"><header className="flex h-20 items-center"><Logo /></header><div className="flex flex-1 items-center justify-center pb-24 text-center"><h1 className="vz-title text-[clamp(2rem,6vw,3rem)]">{state === 'gone' ? 'A link lejárt vagy nem létezik' : 'A link most nem érhető el'}</h1></div></main>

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
      <input ref={input} type="file" multiple hidden accept={info.imagesOnly ? 'image/*,video/*,.heic,.heif' : undefined} onChange={(event) => { if (event.target.files) add(Array.from(event.target.files)); event.target.value = '' }} />

      {items.length > 0 && <section className="mt-8" aria-label="Feltöltések">
        <div className="mb-3 flex items-center justify-between gap-3">
          <p className="text-sm text-[#c9ced1]">{pending === 0 && done > 0 ? <span className="text-[#4fbf8b]">{failed === 0 ? 'Köszönjük, minden megérkezett.' : `Köszönjük, ${done} fájl megérkezett.`}</span> : `${done} / ${done + pending} feltöltve`}</p>
          {active && (active.status === 'paused' ? <button onClick={() => uploads.resume(active.id)} className="inline-flex items-center gap-1.5 text-sm text-[#ff5c35]"><Play className="size-3.5" /> Folytatás</button> : <button onClick={() => uploads.pause(active.id)} className="inline-flex items-center gap-1.5 text-sm text-[#9aa4aa] hover:text-[#f1f1ec]"><Pause className="size-3.5" /> Szünet</button>)}
        </div>
        <GuestUploadList items={items} onRetry={uploads.retry} onRemove={uploads.remove} />
        <p className="mt-6 text-xs leading-5 text-[#6b747b]">A feltöltött fájlokat csak a link tulajdonosa látja. Te sem látod, mi van már a mappában.</p>
      </section>}
    </div>
  </main>
}

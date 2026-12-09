'use client'

import { useEffect, useRef, useState } from 'react'
import { Loader2 } from 'lucide-react'
import type { PDFDocumentProxy } from 'pdfjs-dist'
import type { PreviewKind } from '@/lib/files/preview'

const TEXT_LIMIT = 512 * 1024

type Props = { url: string; kind: PreviewKind; sizeBytes: number; onError: () => void }

/** In-viewer preview for PDFs, Word files and text. All are fetched with the session cookie; nothing is framed. */
export function DocumentPreview({ url, kind, sizeBytes, onError }: Props) {
  if (kind === 'pdf') return <PdfPreview url={url} onError={onError} />
  if (kind === 'docx') return <DocxPreview url={url} sizeBytes={sizeBytes} onError={onError} />
  return <TextPreview url={url} sizeBytes={sizeBytes} onError={onError} />
}

function Spinner() {
  return <div className="flex h-full items-center justify-center text-primary-foreground/50"><Loader2 className="size-6 animate-spin" /></div>
}

// ---- Text ----------------------------------------------------------------------

function TextPreview({ url, sizeBytes, onError }: { url: string; sizeBytes: number; onError: () => void }) {
  const [text, setText] = useState<string | null>(null)
  const truncated = sizeBytes > TEXT_LIMIT
  useEffect(() => {
    const controller = new AbortController()
    setText(null)
    fetch(url, { credentials: 'include', signal: controller.signal, headers: truncated ? { Range: `bytes=0-${TEXT_LIMIT - 1}` } : {} })
      .then((response) => { if (!response.ok) throw new Error(String(response.status)); return response.arrayBuffer() })
      .then((buffer) => {
        const bytes = new Uint8Array(buffer)
        // Binary data disguised as text: refuse instead of printing garbage.
        let zeros = 0
        for (let index = 0; index < Math.min(bytes.length, 4096); index++) if (bytes[index] === 0) zeros++
        if (zeros > 4) throw new Error('binary')
        setText(new TextDecoder('utf-8').decode(bytes))
      })
      .catch((error: unknown) => { if (!controller.signal.aborted) { void error; onError() } })
    return () => controller.abort()
  }, [url, truncated, onError])
  if (text === null) return <Spinner />
  return <div className="h-full overflow-auto overscroll-contain rounded-lg border border-primary-foreground/10 bg-[#0a0c0f]">
    <pre className="min-h-full whitespace-pre-wrap break-words p-5 font-mono text-[0.8125rem] leading-6 text-primary-foreground/85 [tab-size:4] sm:p-7">{text}</pre>
    {truncated && <p className="sticky bottom-0 border-t border-primary-foreground/10 bg-[#0a0c0f]/95 px-5 py-2.5 text-xs text-primary-foreground/50 backdrop-blur">Az első 512 KB látszik. A teljes fájlhoz töltsd le.</p>}
  </div>
}

// ---- PDF (pdf.js, loaded only when a PDF is opened) -----------------------------

let pdfjsPromise: Promise<typeof import('pdfjs-dist')> | null = null
function loadPdfjs() {
  pdfjsPromise ??= import('pdfjs-dist').then((pdfjs) => {
    if (!pdfjs.GlobalWorkerOptions.workerPort) pdfjs.GlobalWorkerOptions.workerPort = new Worker(new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url), { type: 'module' })
    return pdfjs
  })
  return pdfjsPromise
}

function PdfPreview({ url, onError }: { url: string; onError: () => void }) {
  const [doc, setDoc] = useState<PDFDocumentProxy | null>(null)
  const [ratio, setRatio] = useState(1.414)
  const [current, setCurrent] = useState(1)
  const scroller = useRef<HTMLDivElement>(null)

  useEffect(() => {
    let cancelled = false
    // PDF.js 6 tears a document down through its loading task (the document has no destroy()).
    let task: { destroy: () => Promise<void> } | null = null
    setDoc(null)
    loadPdfjs().then(async (pdfjs) => {
      const loading = pdfjs.getDocument({ url, withCredentials: true, useSystemFonts: true, disableRange: true })
      task = loading
      const loaded = await loading.promise
      const first = await loaded.getPage(1)
      const viewport = first.getViewport({ scale: 1 })
      if (cancelled) return
      setRatio(viewport.height / viewport.width)
      setDoc(loaded)
    }).catch(() => { if (!cancelled) onError() })
    return () => { cancelled = true; void task?.destroy() }
  }, [url, onError])

  // Page counter follows the page nearest the top of the viewport.
  useEffect(() => {
    const root = scroller.current
    if (!doc || !root) return
    const onScroll = () => {
      const pages = root.querySelectorAll<HTMLElement>('[data-page]')
      const top = root.getBoundingClientRect().top + root.clientHeight * 0.3
      for (const page of pages) { const rect = page.getBoundingClientRect(); if (rect.bottom > top) { setCurrent(Number(page.dataset.page)); break } }
    }
    root.addEventListener('scroll', onScroll, { passive: true })
    return () => root.removeEventListener('scroll', onScroll)
  }, [doc])

  if (!doc) return <Spinner />
  return <div className="relative h-full w-full">
    <div ref={scroller} className="h-full overflow-auto overscroll-contain">
      <div className="mx-auto flex max-w-[900px] flex-col gap-4 pb-6">
        {Array.from({ length: doc.numPages }, (_, index) => <PdfPage key={index} doc={doc} number={index + 1} ratio={ratio} root={scroller} />)}
      </div>
    </div>
    {doc.numPages > 1 && <span className="pointer-events-none absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full bg-black/70 px-3 py-1 text-xs tabular-nums text-white/80 backdrop-blur">{current} / {doc.numPages}</span>}
  </div>
}

function PdfPage({ doc, number, ratio, root }: { doc: PDFDocumentProxy; number: number; ratio: number; root: React.RefObject<HTMLDivElement | null> }) {
  const holder = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const [aspect, setAspect] = useState(ratio)
  const [rendered, setRendered] = useState(false)

  useEffect(() => {
    const element = holder.current
    if (!element) return
    let task: { cancel: () => void; promise: Promise<void> } | null = null
    let done = false
    // Render a page only when it comes near the viewport.
    const observer = new IntersectionObserver(async ([entry]) => {
      if (!entry.isIntersecting || done || task) return
      const page = await doc.getPage(number)
      const base = page.getViewport({ scale: 1 })
      setAspect(base.height / base.width)
      const width = element.clientWidth
      const scale = (width / base.width) * Math.min(window.devicePixelRatio || 1, 2)
      const viewport = page.getViewport({ scale })
      const target = canvas.current
      if (!target) return
      target.width = Math.floor(viewport.width)
      target.height = Math.floor(viewport.height)
      task = page.render({ canvas: target, viewport })
      try { await task.promise; done = true; setRendered(true) } catch { /* cancelled */ } finally { task = null }
    }, { root: root.current, rootMargin: '800px 0px' })
    observer.observe(element)
    return () => { observer.disconnect(); task?.cancel() }
  }, [doc, number, root])

  return <div ref={holder} data-page={number} className="relative w-full overflow-hidden rounded-[4px] bg-white shadow-[0_10px_40px_-12px_#000]" style={{ aspectRatio: `1 / ${aspect}` }}>
    <canvas ref={canvas} className={`block size-full transition-opacity duration-200 ${rendered ? 'opacity-100' : 'opacity-0'}`} />
  </div>
}

// ---- Word (.docx, docx-preview loaded only when one is opened) ----------------------

const DOCX_LIMIT = 40 * 1024 * 1024
const SAFE_LINK = /^(https?:|mailto:|#)/i

function DocxPreview({ url, sizeBytes, onError }: { url: string; sizeBytes: number; onError: () => void }) {
  const scroller = useRef<HTMLDivElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const styles = useRef<HTMLDivElement>(null)
  const [ready, setReady] = useState(false)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    if (sizeBytes > DOCX_LIMIT) { onError(); return }
    const controller = new AbortController()
    setReady(false)
    Promise.all([
      fetch(url, { credentials: 'include', signal: controller.signal }).then((response) => { if (!response.ok) throw new Error(String(response.status)); return response.arrayBuffer() }),
      import('docx-preview'),
    ]).then(async ([buffer, docx]) => {
      const target = body.current
      const styleTarget = styles.current
      if (!target || !styleTarget || controller.signal.aborted) return
      target.replaceChildren(); styleTarget.replaceChildren()
      // Embedded fonts would need blob: fonts, which the page's CSP rightly refuses.
      await docx.renderAsync(buffer, target, styleTarget, { className: 'vz-docx', inWrapper: true, ignoreFonts: true, breakPages: true, experimental: false, renderComments: false, renderChanges: false, useBase64URL: true })
      // Links from a document only lead out to the web or mail; anything else (javascript:, file:) is dropped.
      for (const link of target.querySelectorAll('a[href]')) {
        const href = link.getAttribute('href') ?? ''
        if (!SAFE_LINK.test(href)) link.removeAttribute('href')
        else if (!href.startsWith('#')) { link.setAttribute('target', '_blank'); link.setAttribute('rel', 'noopener noreferrer') }
      }
      if (!controller.signal.aborted) setReady(true)
    }).catch(() => { if (!controller.signal.aborted) onError() })
    return () => controller.abort()
  }, [url, sizeBytes, onError])

  // Pages keep their real (A4) width; on narrow screens the whole document is scaled down to fit.
  useEffect(() => {
    const root = scroller.current
    const target = body.current
    if (!ready || !root || !target) return
    const fit = () => {
      const page = target.querySelector<HTMLElement>('section.vz-docx')
      if (!page) return
      const available = root.clientWidth - 16
      setZoom(Math.min(1, available / page.offsetWidth))
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(root)
    return () => observer.disconnect()
  }, [ready])

  return <div ref={scroller} className="relative h-full w-full overflow-auto overscroll-contain">
    {!ready && <div className="absolute inset-0"><Spinner /></div>}
    <div ref={styles} hidden />
    <div ref={body} className={`vz-docx-host pb-6 transition-opacity duration-200 ${ready ? 'opacity-100' : 'opacity-0'}`} style={{ zoom }} />
  </div>
}

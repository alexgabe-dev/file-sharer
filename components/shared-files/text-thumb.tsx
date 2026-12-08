'use client'

import { useEffect, useRef, useState } from 'react'

const SNIPPET_BYTES = 2048
const cache = new Map<string, string | null>()

function decode(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, SNIPPET_BYTES))
  if (bytes.includes(0)) return null
  // A Range cut can split a multi-byte character: drop the broken tail instead of showing U+FFFD.
  return new TextDecoder('utf-8').decode(bytes).replace(/\uFFFD+$/, '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').replace(/\t/g, '  ')
}

/** First lines of a text file, fetched (first 2 KB only) once the card scrolls into view. */
export function TextThumb({ url, fallback }: { url: string; fallback: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [text, setText] = useState<string | null | undefined>(() => cache.get(url))

  useEffect(() => {
    if (text !== undefined || !ref.current) return
    const controller = new AbortController()
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return
      observer.disconnect()
      fetch(url, { credentials: 'include', signal: controller.signal, headers: { Range: `bytes=0-${SNIPPET_BYTES - 1}` } })
        .then((response) => { if (!response.ok) throw new Error(String(response.status)); return response.arrayBuffer() })
        .then((buffer) => { const value = decode(buffer); cache.set(url, value); setText(value) })
        .catch((error) => { if ((error as Error).name !== 'AbortError') { cache.set(url, null); setText(null) } })
    }, { rootMargin: '200px' })
    observer.observe(ref.current)
    return () => { observer.disconnect(); controller.abort() }
  }, [url, text])

  if (text === null || text === '') return <>{fallback}</>
  return <div ref={ref} aria-hidden className="relative size-full overflow-hidden bg-[#0f1215] px-3 pt-2.5">
    {text !== undefined && <pre className="whitespace-pre-wrap break-all font-mono text-[9px] leading-[1.45] text-[#b9c0c4]">{text.split('\n').slice(0, 24).join('\n')}</pre>}
    <span className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-[#0f1215] to-transparent" />
  </div>
}

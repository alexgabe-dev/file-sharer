'use client'

import { useState } from 'react'
import type { SharedFile } from '@/lib/files/types'
import { formatBytes } from '@/lib/drive/format'

// Alt-hover peek: a large preview next to the item, thumbnail first, then the original.
export function Peek({ file, anchor, pointerX }: { file: SharedFile; anchor: DOMRect; pointerX?: number }) {
  const [fullLoaded, setFullLoaded] = useState<string | null>(null)
  const vw = window.innerWidth
  const vh = window.innerHeight
  const ratio = file.width && file.height ? file.width / file.height : 4 / 3
  const maxW = Math.min(480, vw * 0.42)
  const maxH = Math.min(480, vh * 0.62)
  const width = Math.round(ratio >= maxW / maxH ? maxW : maxH * ratio)
  const height = Math.round(width / ratio)
  const gap = 14
  const total = height + 40
  // Next to the item where there is room, otherwise on the other side; vertically centred and clamped.
  // Wide list rows: follow the pointer so the name stays readable; cards: beside the card.
  const wide = anchor.width > 400
  const right = wide ? Math.max(pointerX ?? anchor.left, anchor.left + 220) + 24 : anchor.right + gap
  const leftEdge = wide ? (pointerX ?? anchor.left) - 24 : anchor.left - gap
  let left = right
  if (left + width > vw - 12) left = Math.max(12, leftEdge - width)
  const top = Math.min(Math.max(72, anchor.top + anchor.height / 2 - total / 2), vh - total - 12)
  const full = file.kind === 'image' ? file.src : undefined
  return <div aria-hidden className="vz-peek pointer-events-none fixed z-[65] overflow-hidden rounded-[12px] border border-[#ffffff1a] bg-[#111419] shadow-[0_30px_80px_-20px_#000000e6]" style={{ left, top, width }}>
    <div className="relative bg-[#0c0e11]" style={{ height }}>
      {file.thumbnailUrl && <img src={file.thumbnailUrl} alt="" className="absolute inset-0 size-full object-contain" />}
      {full && <img src={full} alt="" decoding="async" onLoad={() => setFullLoaded(full)} className={`absolute inset-0 size-full object-contain transition-opacity duration-200 ${fullLoaded === full ? 'opacity-100' : 'opacity-0'}`} />}
    </div>
    <div className="flex items-center gap-3 px-3 py-2.5 text-xs">
      <span className="min-w-0 flex-1 truncate font-mono text-[#e5e8ea]">{file.name}</span>
      <span className="shrink-0 tabular-nums text-[#7d878e]">{file.width && file.height ? `${file.width}×${file.height} · ` : ''}{formatBytes(file.sizeBytes)}</span>
    </div>
  </div>
}

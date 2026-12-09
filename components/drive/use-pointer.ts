'use client'

import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { SharedFile } from '@/lib/files/types'
import { keyFromEvent, type Item } from '@/lib/drive/workspace-model'

/** Hold Alt over an image or video (or with one selected) for a large preview. */
export function useAltPeek({ resolve, selected, paused }: { resolve: (key: string) => Item | null; selected: Set<string>; paused: boolean }) {
  const hoverRef = useRef<string | null>(null)
  const altRef = useRef(false)
  const pointerX = useRef<number | undefined>(undefined)
  const [peek, setPeek] = useState<{ file: SharedFile; anchor: DOMRect; x?: number } | null>(null)
  const showPeek = useCallback((key: string | null) => {
    const item = key ? resolve(key) : null
    const element = key ? document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) : null
    const previewable = item?.kind === 'file' && (item.file.kind === 'image' || item.file.kind === 'video') && Boolean(item.file.thumbnailUrl || item.file.src)
    if (!item || item.kind !== 'file' || !element || !previewable) { setPeek(null); return }
    setPeek((current) => current?.file.id === item.file.id ? current : { file: item.file, anchor: element.getBoundingClientRect(), x: pointerX.current })
  }, [resolve])
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key !== 'Alt' || event.repeat || paused) return
      event.preventDefault() // keeps Windows/Firefox from focusing the browser menu bar
      altRef.current = true
      showPeek(hoverRef.current ?? (selected.size === 1 ? [...selected][0] : null))
    }
    const up = (event: KeyboardEvent) => { if (event.key === 'Alt') { event.preventDefault(); altRef.current = false; setPeek(null) } }
    const reset = () => { altRef.current = false; setPeek(null) }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', reset)
    window.addEventListener('scroll', reset, { passive: true })
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', reset)
      window.removeEventListener('scroll', reset)
    }
  }, [showPeek, selected, paused])
  const onPointerOver = (event: React.PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    pointerX.current = event.clientX
    const key = keyFromEvent(event)
    if (key === hoverRef.current) return
    hoverRef.current = key
    if (altRef.current || event.altKey) { altRef.current = true; showPeek(key) }
  }
  const onPointerLeave = () => { hoverRef.current = null; setPeek(null) }
  return { peek, onPointerOver, onPointerLeave }
}

type Selection = { selected: Set<string>; setSelected: Dispatch<SetStateAction<Set<string>>>; anchorRef: MutableRefObject<string | null> }

/**
 * Pointer selection on the file area: rubber-band (marquee) selection by dragging on the empty
 * area with a mouse, and on the phone layout a long press that selects (like a phone's file manager).
 * `marqueeDone` / `longPressed` let the click that ends the gesture be ignored.
 */
export function usePointerSelection({ selected, setSelected, anchorRef, compact }: Selection & { compact: boolean }) {
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const marqueeDone = useRef(false)
  const gridRef = useRef<HTMLDivElement>(null)
  const longPressed = useRef(false)
  const lastPointer = useRef('mouse')

  const startLongPress = (event: React.PointerEvent) => {
    const key = keyFromEvent(event)
    if (!key || (event.target as HTMLElement).closest('[data-action], button')) return
    const x0 = event.clientX
    const y0 = event.clientY
    const cleanup = () => {
      window.clearTimeout(timer)
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', cleanup)
      window.removeEventListener('pointercancel', cleanup)
    }
    const move = (moved: PointerEvent) => { if (Math.hypot(moved.clientX - x0, moved.clientY - y0) > 10) cleanup() }
    const timer = window.setTimeout(() => {
      cleanup()
      longPressed.current = true
      navigator.vibrate?.(12)
      anchorRef.current = key
      setSelected((current) => new Set(current).add(key))
    }, 450)
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', cleanup)
    window.addEventListener('pointercancel', cleanup)
  }

  const onPointerDown = (event: React.PointerEvent) => {
    lastPointer.current = event.pointerType
    longPressed.current = false
    if (compact && event.button === 0) startLongPress(event)
    if (event.button !== 0 || event.pointerType !== 'mouse') return
    const origin = event.target as HTMLElement
    if (origin.closest('[data-key], button, a, input')) return
    event.preventDefault() // no text selection while dragging
    const startX = event.clientX + window.scrollX
    const startY = event.clientY + window.scrollY
    const base = event.ctrlKey || event.metaKey || event.shiftKey ? new Set(selected) : new Set<string>()
    let active = false
    let frame = 0
    let lastX = event.clientX
    let lastY = event.clientY
    const update = () => {
      frame = 0
      const x = lastX + window.scrollX
      const y = lastY + window.scrollY
      const left = Math.min(startX, x)
      const top = Math.min(startY, y)
      const width = Math.abs(x - startX)
      const height = Math.abs(y - startY)
      if (!active && width < 5 && height < 5) return
      active = true
      const box = { left: left - window.scrollX, top: top - window.scrollY, width, height }
      setMarquee(box)
      const hits = new Set(base)
      for (const element of gridRef.current?.querySelectorAll<HTMLElement>('[data-key]') ?? []) {
        const rect = element.getBoundingClientRect()
        const intersects = rect.right > box.left && rect.left < box.left + width && rect.bottom > box.top && rect.top < box.top + height
        if (intersects && element.dataset.key) hits.add(element.dataset.key)
      }
      setSelected(hits)
      // Auto-scroll near the viewport edges.
      if (lastY > window.innerHeight - 40) window.scrollBy(0, 14)
      else if (lastY < 90) window.scrollBy(0, -14)
    }
    const move = (moveEvent: PointerEvent) => { lastX = moveEvent.clientX; lastY = moveEvent.clientY; if (!frame) frame = window.requestAnimationFrame(update) }
    const scroll = () => { if (active && !frame) frame = window.requestAnimationFrame(update) }
    const up = () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('scroll', scroll)
      if (frame) window.cancelAnimationFrame(frame)
      if (active) { marqueeDone.current = true; setMarquee(null) }
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('scroll', scroll)
  }

  return { marquee, gridRef, marqueeDone, longPressed, lastPointer, onPointerDown }
}

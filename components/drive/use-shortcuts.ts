'use client'

import { useEffect, useRef, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { Folder } from '@/lib/files/types'
import { withTransition, type Item, type Nav } from '@/lib/drive/workspace-model'
import { folderKey } from './items'

export type ShortcutContext = {
  blocked: boolean // a dialog, the viewer or a menu is open
  selected: Set<string>
  setSelected: Dispatch<SetStateAction<Set<string>>>
  anchorRef: MutableRefObject<string | null>
  orderedKeys: string[]
  nav: Nav
  setNav: (next: Nav, reveal?: string) => void
  folderById: Map<string, Folder>
  view: 'grid' | 'list'
  setView: (value: 'grid' | 'list') => void
  inTrash: boolean
  searching: boolean
  isOwner: boolean
  pending: number
  modLabel: string
  resolve: (key: string) => Item | null
  openItem: (item: Item) => void
  openViewer: (fileId: string) => void
  focusKey: (key: string) => void
  focusSearch: () => void
  focusFilter?: () => void
  pickFiles: () => void
  toggleDetails: () => void
  toggleStar: (keys: string[]) => void
  trashKeys: (keys: string[]) => void
  setCut: (keys: string[]) => void
  paste: () => void
  notify: (message: string) => void
  showShortcuts: () => void
  rename: (item: Item) => void
  newFolder: () => void
  purge: (keys: string[]) => void
}

/**
 * Global keyboard shortcuts of the drive (ignored while typing or when a dialog/viewer is open).
 * Only keys the browser itself does not use: no ⌘/Ctrl+letter/number combos that open, find,
 * switch tabs or scroll. The listener is attached once and always sees the latest context.
 */
export function useDriveShortcuts(context: ShortcutContext) {
  const latest = useRef(context)
  latest.current = context
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => handleKey(event, latest.current)
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

function handleKey(event: KeyboardEvent, c: ShortcutContext) {
  const target = event.target as HTMLElement
  if (c.blocked || target.closest('input, textarea, select, [role=dialog], [role=menu]')) return
  // Space/Enter on a focused control belong to that control.
  if ((event.key === ' ' || event.key === 'Enter') && target.closest('button, a, summary') && !target.closest('[data-key]')) return
  const mod = event.metaKey || event.ctrlKey
  const plain = !mod && !event.altKey && !event.shiftKey
  const keys = [...c.selected]
  const lower = event.key.toLowerCase()
  const single = keys.length === 1 ? c.resolve(keys[0]) : null

  if (mod && event.key === 'Backspace' && keys.length === 0) return
  if (event.key === '?') { event.preventDefault(); c.showShortcuts(); return }
  // Quick Look: Space previews the selected file; without a previewable selection it keeps scrolling the page.
  if (event.key === ' ' && !mod) {
    const anchor = c.anchorRef.current
    const item = keys.length > 0 ? c.resolve(anchor && c.selected.has(anchor) ? anchor : keys[0]) : null
    if (item?.kind === 'file' && !c.inTrash) { event.preventDefault(); c.openViewer(item.file.id) }
    return
  }
  if (mod && lower === 'x' && keys.length > 0 && !c.inTrash && c.isOwner) {
    event.preventDefault()
    c.setCut(keys)
    c.notify(`${keys.length} elem kivágva · ${c.modLabel}V a beillesztéshez`)
    return
  }
  if (mod && lower === 'v' && c.pending > 0 && c.isOwner && c.nav.section === 'drive' && !c.searching) { event.preventDefault(); c.paste(); return }
  if (plain && lower === 'i') { c.toggleDetails(); return }
  if (plain && lower === 'v') { const value = c.view === 'list' ? 'grid' : 'list'; withTransition(() => c.setView(value)); return }
  if (event.key === 'Backspace' && keys.length === 0) {
    event.preventDefault()
    if (c.nav.section !== 'drive' || !c.nav.folderId) return
    const parent = c.folderById.get(c.nav.folderId)?.parentId ?? null
    c.setNav({ section: 'drive', folderId: parent }, folderKey(c.nav.folderId))
    return
  }
  if (moveSelection(event, c, mod)) return
  if (mod && lower === 'a') { event.preventDefault(); c.setSelected(new Set(c.orderedKeys)) }
  else if (event.key === 'Escape') { c.setSelected(new Set()); c.setCut([]) }
  else if ((event.key === 'Delete' || event.key === 'Backspace') && keys.length > 0) { event.preventDefault(); if (c.inTrash) c.purge(keys); else c.trashKeys(keys) }
  // preventDefault: otherwise the same keypress "clicks" the viewer's freshly focused close button.
  else if (event.key === 'Enter' && single) { event.preventDefault(); c.openItem(single) }
  else if (event.key === 'F2' && single && !c.inTrash) { event.preventDefault(); c.rename(single) }
  else if (event.key === '/') { event.preventDefault(); c.focusSearch() }
  else if (plain && lower === 'f' && c.focusFilter) { event.preventDefault(); c.focusFilter() }
  else if (!mod && lower === 's' && keys.length > 0 && !c.inTrash) c.toggleStar(keys)
  else if (!mod && event.shiftKey && lower === 'n' && !c.inTrash) c.newFolder()
  else if (!mod && lower === 'u' && !c.inTrash) c.pickFiles()
}

const ARROWS: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }

/** Arrow keys move (with Shift: extend) the selection; in the grid up/down jump a whole row. */
function moveSelection(event: KeyboardEvent, c: ShortcutContext, mod: boolean): boolean {
  const sideways = event.key === 'ArrowLeft' || event.key === 'ArrowRight'
  if (!(event.key in ARROWS) || mod || event.altKey || c.selected.size === 0 || c.orderedKeys.length === 0 || (c.view === 'list' && sideways)) return false
  event.preventDefault()
  const keys = c.orderedKeys
  const from = c.anchorRef.current ? keys.indexOf(c.anchorRef.current) : -1
  const step = ARROWS[event.key]
  // Grid: up/down go to the item visually above/below (rows differ in length between the folder and file
  // sections and the A–Z groups, so counting columns would drift).
  const target = c.view === 'grid' && !sideways && from >= 0 ? verticalNeighbour(keys, from, step > 0) : from < 0 ? 0 : from + step
  const next = keys[Math.max(0, Math.min(keys.length - 1, target))]
  if (event.shiftKey && c.anchorRef.current) {
    const anchorIndex = keys.indexOf(c.anchorRef.current)
    const nextIndex = keys.indexOf(next)
    c.setSelected((current) => new Set([...current, ...keys.slice(Math.min(anchorIndex, nextIndex), Math.max(anchorIndex, nextIndex) + 1)]))
  } else c.setSelected(new Set([next]))
  c.anchorRef.current = next
  c.focusKey(next)
  return true
}

function verticalNeighbour(keys: string[], from: number, down: boolean): number {
  const rectOf = (key: string) => document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.getBoundingClientRect()
  const here = rectOf(keys[from])
  if (!here) return from + (down ? 1 : -1)
  const centre = here.left + here.width / 2
  const rects = keys.map((key, index) => (index === from ? undefined : rectOf(key)))
  // The nearest row in that direction…
  let row: number | null = null
  for (const rect of rects) {
    if (!rect) continue
    if (down ? rect.top >= here.bottom - 2 && (row === null || rect.top < row) : rect.bottom <= here.top + 2 && (row === null || rect.top > row)) row = rect.top
  }
  if (row === null) return from
  // …and in it the item closest under/over the current one.
  let best = from
  let distance = Infinity
  rects.forEach((rect, index) => {
    if (!rect || Math.abs(rect.top - row!) > 4) return
    const gap = Math.abs(rect.left + rect.width / 2 - centre)
    if (gap < distance) { distance = gap; best = index }
  })
  return best
}

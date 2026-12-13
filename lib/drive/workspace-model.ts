import { useEffect, useState } from 'react'
import { flushSync } from 'react-dom'
import type { Folder, SharedFile } from '@/lib/files/types'
import type { Section } from '@/components/drive/chrome'

/** Shared types and small helpers of the drive workspace (components/drive/workspace.tsx). */

export type SortKey = 'name' | 'modified' | 'size'
export type Nav = { section: Section; folderId: string | null }
export type Item = { kind: 'folder'; folder: Folder } | { kind: 'file'; file: SharedFile }
/** Cut (⌘X) items waiting to be pasted, possibly into another space. */
export type Clipboard = { token: string; keys: string[] } | null

export const SECTION_TITLES: Record<Section, string> = { drive: '', starred: 'Csillagozott', recent: 'Legutóbbiak', shared: 'Megosztott linkek', activity: 'Napló', trash: 'Kuka' }

/** Accent- and case-insensitive search key ("Árvíztűrő" matches "arvizturo"). */
export const fold = (value: string) => value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()

/** Item keys ("f:<id>" files, "d:<id>" folders) split into the API's two id lists. */
export const splitKeys = (keys: string[]) => ({
  ids: keys.filter((key) => key.startsWith('f:')).map((key) => key.slice(2)),
  folderIds: keys.filter((key) => key.startsWith('d:')).map((key) => key.slice(2)),
})

/** The item key of the row/card an event happened in (delegated handlers). */
export const keyFromEvent = (event: { target: EventTarget }) => (event.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key ?? null

export function readNav(): Nav {
  if (typeof window === 'undefined') return { section: 'drive', folderId: null }
  const params = new URLSearchParams(window.location.search)
  const view = params.get('v') as Section | null
  const known = view && ['drive', 'starred', 'recent', 'shared', 'activity', 'trash'].includes(view)
  return { section: known ? view : 'drive', folderId: params.get('f') }
}

export function readPref<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  if (typeof window === 'undefined') return fallback
  const value = window.localStorage.getItem(key) as T | null
  return value && allowed.includes(value) ? value : fallback
}

/** Cross-fade between folders/views with the View Transitions API where supported (Chrome, Safari 18+). */
export function withTransition(update: () => void) {
  const start = (document as Document & { startViewTransition?: (callback: () => void) => unknown }).startViewTransition
  if (!start || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { update(); return }
  start.call(document, () => flushSync(update))
}

export function useMediaQuery(query: string) {
  // The workspace only renders in the browser, so the first paint already uses the right layout.
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches)
  useEffect(() => {
    const list = window.matchMedia(query)
    setMatches(list.matches)
    const onChange = () => setMatches(list.matches)
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [query])
  return matches
}

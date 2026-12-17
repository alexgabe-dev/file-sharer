'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import {
  ArrowDown, ArrowDownAZ, ArrowUp, CalendarDays, Check, ChevronDown, ChevronLeft, CircleCheck, Download, Eye, FolderInput, FolderPlus, FolderUp, Grid2X2, Inbox, Info,
  Keyboard, Link2, List, ListChecks, ListFilter, Minus, MoreHorizontal, Pencil, Plus, RotateCcw, Rows3, Scissors, Search, Star, StarOff, Trash2, Upload, Weight, X,
} from 'lucide-react'
import { useFileSpace } from '@/lib/files/use-file-space'
import { downloadFile } from '@/lib/files/share'
import {
  createFolder, emptyTrash, getUsage, listRequests, listShares, moveItems, purgeItems, requestUrl, restoreItems, revokeRequest,
  markFilesSeen, revokeShare, searchContent, shareUrl, trashItems, updateFile, updateFolder, zipUrl, type ShareLink, type SpaceSummary, type Usage,
} from '@/lib/drive/api'
import { errorMessage } from '@/lib/drive/errors'
import { formatBytes, formatDate } from '@/lib/drive/format'
import { keyLabels, useIsMac } from '@/lib/drive/keys'
import { collectDropped, collectFromInput } from '@/lib/drive/upload-tree'
import {
  fold, keyFromEvent, readNav, readPref, SECTION_TITLES, splitKeys, useMediaQuery, withTransition,
  type Clipboard, type Item, type Nav, type SortKey,
} from '@/lib/drive/workspace-model'
import { FileViewer } from '@/components/shared-files/viewer'
import { ContextMenu, ITEMS_MIME, Logo, Sidebar, TabBar, Toast, UploadPanel, useScrollLock, type MenuEntry, type MenuHeader, type Tab, type ToastState } from './chrome'
import { ConfirmDialog, copyText, MoveDialog, NameDialog, RequestDialog, ShareDialog, ShortcutsDialog, VaultDialog, type ShareTarget } from './dialogs'
import { FileCard, fileKey, FolderCard, folderKey, ListRow } from './items'
import { FileGlyph, FolderGlyph } from './file-icon'
import { Peek } from './peek'
import { DetailsPanel } from './details'
import { ActivityView } from './activity'
import { useDriveIndex } from './use-drive-index'
import { useDetails } from './use-details'
import { useAltPeek, usePointerSelection } from './use-pointer'
import { useDriveShortcuts } from './use-shortcuts'
import { usePasteUpload, useTreeUpload } from './use-uploads'
import { EmptyState, RequestLinks, SharedLinks, shortcutGroups, Skeleton, ToolbarButton, type SpacedRequest } from './workspace-parts'

export type { Clipboard } from '@/lib/drive/workspace-model'

const VIEWER_THEME = { '--primary': '#0c0e11', '--primary-foreground': '#f1f1ec' } as CSSProperties
const VIEWER_LABELS = {
  back: 'Vissza', copyLink: 'Megosztás', download: 'Letöltés', downloadFile: 'Fájl letöltése', close: 'Bezárás',
  previous: 'Előző', next: 'Következő', unavailable: 'Nincs előnézet',
}
const GRID = 'grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]'
const FOLDER_GRID = 'grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2 sm:grid-cols-[repeat(auto-fill,minmax(220px,1fr))]'
const FOLDER_GRID_DENSE = 'grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-1.5 sm:grid-cols-[repeat(auto-fill,minmax(190px,1fr))]'
/** From this many folders (sorted by name) the view groups them A–Z and shows a letter bar. */
const LETTER_GROUPS_FROM = 40
const letterOf = (name: string) => { const first = fold(name.trim()).charAt(0).toUpperCase(); return /[A-Z]/.test(first) ? first : '#' }
const RECENT_FOLDERS = 8
const LIST_COLUMNS = 'grid-cols-[auto_minmax(0,1fr)_8.5rem_9rem_5.5rem_auto]'
/** Actions the narrow selection bar already shows as buttons, left out of its "Továbbiak" menu. */
const BAR_ACTIONS = ['Letöltés', 'Letöltés ZIP-ben', 'Áthelyezés…', 'Kukába helyezés', 'Kijelölés']

type Dialog = null
  | { type: 'newFolder' } | { type: 'rename'; item: Item } | { type: 'move'; keys: string[]; place?: string }
  | { type: 'share'; target: ShareTarget } | { type: 'purge'; keys: string[] } | { type: 'empty' } | { type: 'shortcuts' }
  | { type: 'request'; folder: { id: string | null; name: string } } | { type: 'vault'; vault: SpaceSummary | null }

type Props = {
  space: SpaceSummary
  spaces: SpaceSummary[]
  isOwner: boolean
  onSpace: (token: string, nav?: Nav) => void
  onLock: (token: string) => void
  onLogout: () => void
  onSpacesChanged?: (goTo?: string | null) => Promise<void>
  clipboard?: Clipboard
  onClipboard?: (value: Clipboard) => void
}

const folderOf = (file: { folderId: string }) => (file.folderId === 'all' ? null : file.folderId)
const parentOf = (item: Item) => (item.kind === 'folder' ? item.folder.parentId ?? null : folderOf(item.file))
const keyOf = (item: Item) => (item.kind === 'file' ? fileKey(item.file.id) : folderKey(item.folder.id))

export function DriveWorkspace(props: Props) {
  const { space: summary, spaces, isOwner, onSpace, onLock, onLogout, onSpacesChanged, clipboard: sharedClipboard, onClipboard } = props
  const token = summary.token
  const space = useFileSpace(token, { drive: true })
  const { reload } = space
  const [nav, setNavState] = useState<Nav>(readNav)
  const [query, setQuery] = useState('')
  // Quick filter: narrows the open folder by name as you type (F).
  const [filter, setFilter] = useState('')
  const filterRef = useRef<HTMLInputElement>(null)
  const [dense, setDense] = useState(() => readPref('vz-density', 'normal', ['normal', 'dense'] as const) === 'dense')
  const [foldersOpen, setFoldersOpen] = useState(() => readPref('vz-folders', 'open', ['open', 'closed'] as const) === 'open')
  const [view, setView] = useState<'grid' | 'list'>(() => readPref('vz-view', 'list', ['grid', 'list'] as const))
  const [sortKey, setSortKey] = useState<SortKey>(() => readPref('vz-sort', 'name', ['name', 'modified', 'size'] as const))
  const [sortDesc, setSortDesc] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const anchorRef = useRef<string | null>(null)
  const [menu, setMenu] = useState<{ at: { x: number; y: number; above?: boolean }; entries: MenuEntry[]; header?: MenuHeader } | null>(null)
  // Phone "Kijelölés": taps pick items even before the first one is selected.
  const [selectMode, setSelectMode] = useState(false)
  const selecting = selected.size > 0 || selectMode
  const [viewerId, setViewerId] = useState<string | null>(null)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [shares, setShares] = useState<ShareLink[] | null>(null)
  const [requests, setRequests] = useState<SpacedRequest[] | null>(null)
  const [details, setDetailsState] = useState(false)
  // Details opened from a phone sheet describe that item without selecting it.
  const [detailsKeys, setDetailsKeys] = useState<Set<string> | null>(null)
  // The panel only reopens by itself where it sits beside the list; on narrow screens it would cover it.
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1280px)')
    setDetailsState(wide.matches && window.localStorage.getItem('vz-details') === '1')
    const onChange = () => { if (!wide.matches) setDetailsState(false) }
    wide.addEventListener('change', onChange)
    return () => wide.removeEventListener('change', onChange)
  }, [])
  const setDetails = useCallback((value: boolean | ((current: boolean) => boolean)) => setDetailsState((current) => {
    const next = typeof value === 'function' ? value(current) : value
    if (!next) setDetailsKeys(null)
    window.localStorage.setItem('vz-details', next ? '1' : '0')
    return next
  }), [])
  const [toast, setToast] = useState<ToastState | null>(null)
  const [drawer, setDrawer] = useState(false)
  // Open menu on a phone: the page behind it must not scroll (iOS scrolls it through the backdrop otherwise).
  useScrollLock(drawer)
  useEffect(() => {
    if (!drawer) return
    const onKey = (event: KeyboardEvent) => { if (event.key === 'Escape') setDrawer(false) }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [drawer])
  const [dragOver, setDragOver] = useState(false)
  const [dropKey, setDropKey] = useState<string | null>(null)
  const [dialog, setDialog] = useState<Dialog>(null)
  const closeDialog = (open: boolean) => { if (!open) setDialog(null) }
  // Cut (⌘X) items waiting to be pasted (⌘V) into another folder. They survive switching between
  // the drive and protected folders: the clipboard lives in DriveRoot.
  const [ownClipboard, setOwnClipboard] = useState<Clipboard>(null)
  const clipboard = onClipboard ? sharedClipboard ?? null : ownClipboard
  const setClipboard = onClipboard ?? setOwnClipboard
  const cut = useMemo(() => clipboard && clipboard.token === token ? clipboard.keys : [], [clipboard, token])
  const pending = clipboard?.keys.length ?? 0
  const setCut = useCallback((keys: string[]) => setClipboard(keys.length > 0 ? { token, keys } : null), [setClipboard, token])
  const mac = useIsMac()
  const K = keyLabels(mac)
  const fileInput = useRef<HTMLInputElement>(null)
  const folderInput = useRef<HTMLInputElement>(null)
  const reselectInput = useRef<HTMLInputElement>(null)
  const reselectTarget = useRef<string | null>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const toastTimer = useRef<number | undefined>(undefined)
  const coarse = useMemo(() => typeof window !== 'undefined' && window.matchMedia('(hover: none)').matches, [])
  // Phone layout (touch, or just a narrow window): a tap opens, the checkbox selects.
  const compact = useMediaQuery('(hover: none), (max-width: 767px)')
  // Phone: native-app chrome (navigation bar, large title, action sheets, docked toolbar).
  const phone = useMediaQuery('(max-width: 767px)')
  // The compact title appears in the navigation bar once the large one has scrolled under it.
  const titleRef = useRef<HTMLHeadingElement>(null)
  const [scrolled, setScrolled] = useState(false)
  useEffect(() => {
    const title = titleRef.current
    if (!phone || !title) { setScrolled(false); return }
    const observer = new IntersectionObserver(([entry]) => setScrolled(!entry.isIntersecting), { rootMargin: '-48px 0px 0px 0px' })
    observer.observe(title)
    return () => observer.disconnect()
  }, [phone, space.remoteError])

  const notify = useCallback((message: string, extra: Omit<ToastState, 'message'> = {}) => {
    setToast({ message, ...extra })
    window.clearTimeout(toastTimer.current)
    toastTimer.current = window.setTimeout(() => setToast(null), extra.action ? 6000 : extra.tone === 'error' ? 4500 : 2600)
  }, [])
  const fail = useCallback((error: unknown) => notify(errorMessage(error), { tone: 'error' }), [notify])
  // After navigation, select and scroll to this item once it is rendered ("Ugrás a helyére").
  const revealRef = useRef<string | null>(null)

  // ---- Navigation, mirrored in the URL so Back/Forward and reloads work ----
  const setNav = useCallback((next: Nav, reveal?: string) => {
    withTransition(() => {
      setNavState(next)
      setSelected(new Set())
      setSelectMode(false)
      setQuery('')
      setFilter('')
      setDrawer(false)
      revealRef.current = reveal ?? null
      window.scrollTo({ top: 0 })
    })
    const params = new URLSearchParams(window.location.search)
    params.set('s', token)
    if (next.section === 'drive') params.delete('v'); else params.set('v', next.section)
    if (next.folderId && next.section === 'drive') params.set('f', next.folderId); else params.delete('f')
    const url = `${window.location.pathname}?${params.toString()}`
    if (url !== `${window.location.pathname}${window.location.search}`) window.history.pushState(null, '', url)
  }, [token])
  useEffect(() => {
    const onPop = () => withTransition(() => { setNavState(readNav()); setSelected(new Set()); setSelectMode(false); setFilter(''); window.scrollTo({ top: 0 }) })
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [])

  const refreshUsage = useCallback(() => { getUsage(token).then(setUsage).catch(() => {}) }, [token])
  useEffect(() => { refreshUsage() }, [refreshUsage, space.files.length, space.trash.length])
  const refreshShares = useCallback(() => { if (isOwner) listShares(token).then(setShares).catch(() => setShares([])) }, [isOwner, token])
  useEffect(() => { if (nav.section === 'shared' || (details && !dialog)) refreshShares() }, [nav.section, refreshShares, details, dialog])
  // File requests live per space; this page gathers them from every open space.
  const openSpaces = useMemo(() => spaces.filter((item) => !item.locked), [spaces])
  const refreshRequests = useCallback(() => {
    if (!isOwner) return
    const label = (item: SpaceSummary) => (item.kind === 'drive' ? 'Saját meghajtó' : item.name)
    Promise.all(openSpaces.map((item) => listRequests(item.token)
      .then((list) => list.map((link) => ({ ...link, spaceToken: item.token, spaceName: label(item) })))
      .catch(() => [])))
      .then((all) => setRequests(all.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt))))
  }, [isOwner, openSpaces])
  useEffect(() => { if (nav.section === 'shared' && !dialog) refreshRequests() }, [nav.section, refreshRequests, dialog])

  const sync = useCallback(async () => { await reload(); refreshUsage() }, [reload, refreshUsage])

  // Content search (PDF, Word, text): asked from the server a moment after typing stops.
  const [contentHits, setContentHits] = useState<{ token: string; query: string; hits: Map<string, string | null> } | null>(null)
  useEffect(() => {
    const trimmed = query.trim()
    if (trimmed.length < 2) return
    let current = true
    const timer = setTimeout(() => {
      searchContent(token, trimmed)
        .then(({ results }) => { if (current) setContentHits({ token, query: trimmed, hits: new Map(results.map((hit) => [hit.fileId, hit.snippet])) }) })
        .catch(() => { /* name search still works */ })
    }, 250)
    return () => { current = false; clearTimeout(timer) }
  }, [query, token])
  // Results of an earlier query or another space are never shown.
  const liveHits = contentHits && contentHits.token === token && contentHits.query === query.trim() ? contentHits.hits : undefined

  const index = useDriveIndex({ data: space, summary, nav, query, filter, sortKey, sortDesc, contentHits: liveHits })
  const { filtering, filterWords, unfilteredCount, rootName, folders, folderById, childFolders, filesByFolder, fileById, pathOf, currentFolder, breadcrumb, searching } = index
  const { shownFolders, shownFiles, showLocation, orderedKeys: allKeys, resolve, itemName, trashNote, excerptOf } = index
  const inTrash = nav.section === 'trash'
  // Grid with the folder section collapsed: its folders are not on screen, so keyboard and "select all" skip them.
  const foldersHidden = view === 'grid' && !foldersOpen && !searching && !filtering && shownFiles.length > 0
  const orderedKeys = useMemo(() => foldersHidden ? allKeys.filter((key) => key.startsWith('f:')) : allKeys, [foldersHidden, allKeys])
  const toggleFolders = useCallback(() => setFoldersOpen((value) => { window.localStorage.setItem('vz-folders', value ? 'closed' : 'open'); return !value }), [])
  const toggleDense = useCallback(() => setDense((value) => { window.localStorage.setItem('vz-density', value ? 'normal' : 'dense'); return !value }), [])

  // Long folder lists sorted by name: A–Z groups with a letter bar to jump.
  const letterGroups = useMemo(() => {
    if (sortKey !== 'name' || searching || filtering || shownFolders.length < LETTER_GROUPS_FROM) return null
    const groups: Array<{ letter: string; folders: typeof shownFolders }> = []
    for (const folder of shownFolders) {
      const letter = letterOf(folder.name)
      const last = groups[groups.length - 1]
      if (last?.letter === letter) last.folders.push(folder); else groups.push({ letter, folders: [folder] })
    }
    return groups
  }, [sortKey, searching, filtering, shownFolders])

  // Recently opened folders of this space, for the sidebar (kept in this browser only).
  const recentKey = `vz-recent-folders:${token}`
  const [recentIds, setRecentIds] = useState<string[]>(() => {
    try { return JSON.parse(window.localStorage.getItem(recentKey) ?? '[]') as string[] } catch { return [] }
  })
  useEffect(() => {
    const id = nav.section === 'drive' ? nav.folderId : null
    if (!id) return
    setRecentIds((current) => {
      const next = [id, ...current.filter((item) => item !== id)].slice(0, 20)
      window.localStorage.setItem(recentKey, JSON.stringify(next))
      return next
    })
  }, [nav.section, nav.folderId, recentKey])

  // The current folder disappeared (deleted elsewhere / bad URL): go to the root.
  useEffect(() => {
    if (nav.folderId && !space.remoteLoading && !currentFolder) setNav({ section: 'drive', folderId: null })
  }, [nav.folderId, currentFolder, space.remoteLoading, setNav])

  // ---- Actions ---------------------------------------------------------------
  const run = useCallback(async (work: () => Promise<unknown>, done?: string) => {
    try { await work(); if (done) notify(done) } catch (error) { fail(error) } finally { void sync() }
  }, [notify, fail, sync])

  /** Move keys from `from` (default: this space) into a folder of `to` (default: this space). */
  const moveKeys = useCallback(async (keys: string[], targetFolderId: string | null, to: string = token, from: string = token) => {
    const self = targetFolderId ? folderKey(targetFolderId) : ''
    const { ids, folderIds } = splitKeys(keys.filter((key) => from !== to || key !== self))
    if (ids.length + folderIds.length === 0) return
    try {
      const result = await moveItems(from, ids, folderIds, targetFolderId, to !== from ? to : undefined)
      const count = ids.length + folderIds.length
      const place = to !== token ? spaces.find((item) => item.token === to) : undefined
      const where = place ? ` ide: ${place.kind === 'drive' ? 'Saját meghajtó' : place.name}` : ''
      const links = result.revokedLinks ? ` · ${result.revokedLinks} link megszűnt` : ''
      notify(`${count} elem áthelyezve${where}${links}`)
    } catch (error) { fail(error); throw error } finally { void sync() }
  }, [token, spaces, notify, fail, sync])
  const moveTo = useCallback((keys: string[], targetFolderId: string | null, to?: string) => {
    void moveKeys(keys, targetFolderId, to).catch(() => {})
  }, [moveKeys])
  const paste = useCallback(() => {
    if (!clipboard) return
    const { token: from, keys } = clipboard
    setClipboard(null)
    void moveKeys(keys, nav.folderId, token, from).catch(() => {})
  }, [clipboard, setClipboard, moveKeys, nav.folderId, token])
  const cutKeys = useCallback((keys: string[]) => {
    setCut(keys)
    notify(`${keys.length} elem kivágva · ${K.mod}V a beillesztéshez`)
  }, [setCut, notify, K.mod])

  const openItem = useCallback((item: Item) => {
    if (item.kind === 'folder') { if (!inTrash) setNav({ section: 'drive', folderId: item.folder.id }); return }
    if (!inTrash) setViewerId(item.file.id)
  }, [inTrash, setNav])

  const download = useCallback((keys: string[]) => {
    const items = keys.map(resolve).filter((item): item is Item => item !== null)
    if (items.length === 1 && items[0].kind === 'file') { downloadFile(items[0].file); return }
    const { ids, folderIds } = splitKeys(items.map(keyOf))
    const anchor = document.createElement('a')
    anchor.href = zipUrl(token, ids, folderIds)
    anchor.rel = 'noopener'
    document.body.appendChild(anchor)
    anchor.click()
    anchor.remove()
    notify('A ZIP letöltése elindult')
  }, [resolve, token, notify])

  const toggleStar = useCallback((keys: string[]) => {
    const items = keys.map(resolve).filter((item): item is Item => item !== null)
    const star = !items.every((item) => (item.kind === 'folder' ? item.folder.starred : item.file.starred))
    const update = (item: Item) => item.kind === 'folder'
      ? updateFolder(token, item.folder.id, { starred: star })
      : updateFile(token, item.file.id, { starred: star })
    void run(() => Promise.all(items.map(update)), star ? 'Csillagozva' : 'Csillag eltávolítva')
  }, [resolve, run, token])

  const trashKeys = useCallback((keys: string[]) => {
    if (keys.length === 0) return
    const { ids, folderIds } = splitKeys(keys)
    setSelected(new Set())
    const undo = () => { setToast(null); void run(() => restoreItems(token, ids, folderIds), 'Visszaállítva') }
    void (async () => {
      try {
        await trashItems(token, ids, folderIds)
        notify(`${keys.length} elem a kukába került`, { action: { label: 'Visszavonás', onClick: undo } })
      } catch (error) { fail(error) } finally { void sync() }
    })()
  }, [token, notify, fail, sync, run])

  const restoreKeys = useCallback((keys: string[]) => {
    if (keys.length === 0) return
    const { ids, folderIds } = splitKeys(keys)
    setSelected(new Set())
    void run(() => restoreItems(token, ids, folderIds), `${keys.length} elem visszaállítva`)
  }, [run, token])

  const startShare = useCallback((item: Item) => {
    const target: ShareTarget = item.kind === 'folder'
      ? { kind: 'folder', id: item.folder.id, name: item.folder.name }
      : { kind: 'file', id: item.file.id, name: item.file.name }
    setDialog({ type: 'share', target })
  }, [])
  const requestHere = useCallback(() => {
    setDialog({ type: 'request', folder: { id: nav.folderId, name: currentFolder?.name ?? rootName } })
  }, [nav.folderId, currentFolder, rootName])
  const copyLink = useCallback(async (link: ShareLink) => {
    try { await navigator.clipboard.writeText(shareUrl(link.token)); notify('Link vágólapra másolva') } catch { window.prompt('Link másolása:', shareUrl(link.token)) }
  }, [notify])

  // ---- Uploads: plain files, whole folder trees, and pasted files ------------
  const { preparing, setPreparing, uploadTree } = useTreeUpload({ token, space, sync, fail })
  const uploadTarget = nav.section === 'drive' && !searching ? nav.folderId : null
  usePasteUpload({ enabled: nav.section === 'drive' && !searching, folderId: uploadTarget, notify, uploadTree })

  // ---- Menus -----------------------------------------------------------------
  const itemEntries = useCallback((keys: string[]): MenuEntry[] => {
    const items = keys.map(resolve).filter((item): item is Item => item !== null)
    const single = items.length === 1 ? items[0] : null
    if (inTrash) return [
      { label: 'Visszaállítás', icon: RotateCcw, onSelect: () => restoreKeys(keys) },
      'separator',
      { label: 'Végleges törlés', icon: Trash2, danger: true, onSelect: () => setDialog({ type: 'purge', keys }) },
    ]
    const allStarred = items.every((item) => (item.kind === 'folder' ? item.folder.starred : item.file.starred))
    const entries: MenuEntry[] = []
    // On touch a tap already opens, so the sheet leaves "Megnyitás" out.
    if (single && !compact) entries.push({ label: 'Megnyitás', icon: Eye, onSelect: () => openItem(single), shortcut: single.kind === 'file' ? 'Space' : '↵' })
    if (single && compact && !selectMode) entries.push({ label: 'Kijelölés', icon: CircleCheck, onSelect: () => { setSelectMode(true); setSelected(new Set(keys)) } })
    const zip = items.length > 1 || single?.kind === 'folder'
    entries.push({ label: zip ? 'Letöltés ZIP-ben' : 'Letöltés', icon: Download, onSelect: () => download(keys) })
    if (single && isOwner) entries.push({ label: 'Megosztás linkkel', icon: Link2, onSelect: () => startShare(single) })
    if (single?.kind === 'folder' && isOwner) {
      const folder = { id: single.folder.id, name: single.folder.name }
      entries.push({ label: 'Fájlkérő link…', icon: Inbox, onSelect: () => setDialog({ type: 'request', folder }) })
    }
    entries.push('separator')
    if (single) entries.push({ label: 'Átnevezés', icon: Pencil, onSelect: () => setDialog({ type: 'rename', item: single }), shortcut: 'F2' })
    entries.push({ label: 'Áthelyezés…', icon: FolderInput, onSelect: () => setDialog({ type: 'move', keys }) })
    entries.push({ label: allStarred ? 'Csillag eltávolítása' : 'Csillagozás', icon: allStarred ? StarOff : Star, onSelect: () => toggleStar(keys), shortcut: 'S' })
    if (isOwner && !searching) entries.push({ label: 'Kivágás', icon: Scissors, onSelect: () => cutKeys(keys), shortcut: `${K.mod}X` })
    if (single && (searching || nav.section !== 'drive')) {
      entries.push({ label: 'Ugrás a helyére', icon: FolderInput, onSelect: () => setNav({ section: 'drive', folderId: parentOf(single) }, keys[0]) })
    }
    entries.push({ label: 'Részletek', icon: Info, onSelect: () => { if (compact && !keys.every((key) => selected.has(key))) setDetailsKeys(new Set(keys)); setDetails(true) }, shortcut: 'I' })
    entries.push('separator', { label: 'Kukába helyezés', icon: Trash2, danger: true, onSelect: () => trashKeys(keys), shortcut: K.del })
    return entries
  }, [resolve, inTrash, restoreKeys, openItem, download, isOwner, startShare, toggleStar, searching, nav.section, setNav, trashKeys, K.mod, K.del, cutKeys, setDetails, compact, selectMode, selected])

  const createEntries = useMemo<MenuEntry[]>(() => [
    { label: 'Új mappa', icon: FolderPlus, onSelect: () => setDialog({ type: 'newFolder' }), shortcut: `${K.shift}N` },
    'separator',
    { label: 'Fájlok feltöltése', icon: Upload, onSelect: () => fileInput.current?.click(), shortcut: 'U' },
    { label: 'Mappa feltöltése', icon: FolderUp, onSelect: () => folderInput.current?.click() },
    ...(pending > 0 && isOwner ? ['separator' as const, { label: `Beillesztés ide (${pending})`, icon: FolderInput, shortcut: `${K.mod}V`, onSelect: paste }] : []),
    ...(isOwner ? ['separator' as const, { label: 'Fájlkérő link ide…', icon: Inbox, onSelect: requestHere }] : []),
  ], [pending, paste, K.mod, K.shift, isOwner, requestHere])
  const closeMenu = useCallback(() => setMenu(null), [])
  const openMenu = (at: { x: number; y: number; above?: boolean }, entries: MenuEntry[], header?: MenuHeader) => setMenu({ at, entries, header })
  /** Who an action sheet is about: the item's name and icon, or how many are selected. */
  const headerFor = (keys: string[]): MenuHeader | undefined => {
    const items = keys.map(resolve).filter((item): item is Item => item !== null)
    if (items.length === 0) return undefined
    if (items.length > 1) {
      const bytes = items.reduce((sum, item) => sum + (item.kind === 'file' ? item.file.sizeBytes : 0), 0)
      return { title: `${items.length} elem kijelölve`, subtitle: bytes > 0 ? formatBytes(bytes) : undefined }
    }
    const [item] = items
    if (item.kind === 'folder') return { title: item.folder.name, subtitle: 'Mappa', icon: <FolderGlyph className="h-[27px] w-[34px] shrink-0" /> }
    const { file } = item
    const icon = file.thumbnailUrl && file.kind !== 'document'
      ? <img src={file.thumbnailUrl} alt="" className="size-10 shrink-0 rounded-[8px] object-cover" />
      : <FileGlyph name={file.name} mimeType={file.mimeType} />
    return { title: file.name, subtitle: `${formatBytes(file.sizeBytes)} · ${formatDate(file.updatedAt ?? file.uploadedAt)}`, icon }
  }

  // ---- Pointer: marquee / long-press selection and the Alt peek ---------------
  const pointer = usePointerSelection({ selected, setSelected, anchorRef, compact })
  const { peek, onPointerOver, onPointerLeave } = useAltPeek({ resolve, selected, paused: Boolean(dialog || viewerId) })

  // ---- Delegated click/keyboard handling: no per-item closures ----------------
  const selectWith = useCallback((key: string, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    setSelected((current) => {
      if (event.shiftKey && anchorRef.current) {
        const from = orderedKeys.indexOf(anchorRef.current)
        const to = orderedKeys.indexOf(key)
        if (from >= 0 && to >= 0) return new Set(orderedKeys.slice(Math.min(from, to), Math.max(from, to) + 1))
      }
      anchorRef.current = key
      if (event.metaKey || event.ctrlKey) {
        const next = new Set(current)
        if (next.has(key)) next.delete(key); else next.add(key)
        return next
      }
      return new Set([key])
    })
  }, [orderedKeys])
  const toggleKey = (key: string) => selectWith(key, { shiftKey: false, metaKey: true, ctrlKey: false })
  /** The keys an action on `key` applies to: the whole selection if it is part of it. */
  const keysFor = (key: string) => {
    if (selected.has(key)) return [...selected]
    setSelected(new Set([key]))
    return [key]
  }

  const onContentClick = (event: React.MouseEvent) => {
    if (pointer.marqueeDone.current) { pointer.marqueeDone.current = false; return }
    if (pointer.longPressed.current) { pointer.longPressed.current = false; return }
    const element = event.target as HTMLElement
    const key = keyFromEvent(event)
    if (!key) { if (element === event.currentTarget || element.dataset.surface) setSelected(new Set()); return }
    const action = element.closest<HTMLElement>('[data-action]')?.dataset.action
    if (action === 'menu') {
      // Touch: the sheet is about this item only and leaves no selection behind when it closes.
      const keys = compact && !selecting ? [key] : keysFor(key)
      const rect = element.closest('button')!.getBoundingClientRect()
      openMenu({ x: rect.right - 224, y: rect.bottom + 4 }, itemEntries(keys), headerFor(keys))
      return
    }
    if (action === 'toggle') { toggleKey(key); return }
    // Touch: a tap opens (like a phone file manager) unless a selection is in progress.
    if (compact && !selecting && !event.shiftKey) { const item = resolve(key); if (item) openItem(item); return }
    // With a selection in progress a plain click adds/removes, so several items can be picked without Ctrl.
    // Clicking the only selected item again clears it.
    if (selecting && !event.shiftKey) { toggleKey(key); return }
    selectWith(key, event)
  }
  const onContentDoubleClick = (event: React.MouseEvent) => {
    const key = keyFromEvent(event)
    const item = key ? resolve(key) : null
    if (item) openItem(item)
  }
  const onContentContextMenu = (event: React.MouseEvent) => {
    event.preventDefault()
    // A touch long press selects instead; the ⋮ button has the menu.
    if (compact && pointer.lastPointer.current !== 'mouse') return
    const at = { x: event.clientX, y: event.clientY }
    const key = keyFromEvent(event)
    if (!key) { if (!inTrash && nav.section === 'drive') openMenu(at, createEntries); return }
    if (!selected.has(key)) anchorRef.current = key
    const keys = keysFor(key)
    openMenu(at, itemEntries(keys), headerFor(keys))
  }

  // ---- Drag and drop: internal drag (move) and external drag (upload) share the drop handlers ----
  const onDragStart = (event: React.DragEvent) => {
    const key = keyFromEvent(event)
    if (!key || inTrash) { event.preventDefault(); return }
    event.dataTransfer.setData(ITEMS_MIME, JSON.stringify(keysFor(key)))
    event.dataTransfer.effectAllowed = 'move'
  }
  const dropFolderOf = (event: React.DragEvent): string | null | undefined => {
    const crumb = (event.target as HTMLElement).closest<HTMLElement>('[data-crumb]')
    if (crumb) return crumb.dataset.crumb === 'root' ? null : crumb.dataset.crumb
    const key = keyFromEvent(event)
    return key?.startsWith('d:') ? key.slice(2) : undefined
  }
  const onDragOver = (event: React.DragEvent) => {
    const types = Array.from(event.dataTransfer.types)
    const internal = types.includes(ITEMS_MIME)
    const external = types.includes('Files')
    if ((!internal && !external) || inTrash) return
    const target = dropFolderOf(event)
    if (internal && target === undefined) { setDropKey(null); return }
    event.preventDefault()
    event.dataTransfer.dropEffect = internal ? 'move' : 'copy'
    setDropKey(target === undefined ? null : target === null ? 'root' : folderKey(target))
    if (external) setDragOver(true)
  }
  const onDragLeave = (event: React.DragEvent) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node)) { setDragOver(false); setDropKey(null) }
  }
  const onDrop = async (event: React.DragEvent) => {
    event.preventDefault()
    setDragOver(false)
    setDropKey(null)
    const target = dropFolderOf(event)
    const raw = event.dataTransfer.getData(ITEMS_MIME)
    if (raw) {
      if (target === undefined) return
      const dragged = JSON.parse(raw) as string[]
      if (target && dragged.length === 1 && dragged[0] === folderKey(target)) { notify('Mappa nem helyezhető saját magába.', { tone: 'error' }); return }
      setSelected(new Set())
      moveTo(dragged, target)
      return
    }
    if (!event.dataTransfer.types.includes('Files')) return
    // Reading a big folder tree takes a moment: say so at once, and report a failure instead of doing nothing.
    setPreparing('Mappák beolvasása…')
    try {
      const entries = await collectDropped(event.dataTransfer)
      if (entries.length === 0) { setPreparing(null); notify('Nem találtam feltölthető fájlt a behúzott mappákban.', { tone: 'error' }); return }
      void uploadTree(entries, target === undefined ? uploadTarget : target)
    } catch (error) { setPreparing(null); fail(error) }
  }

  // Keyboard focus follows the selection anchor, so arrows, Enter and Tab work together.
  const focusKey = useCallback((key: string) => {
    const element = document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)
    element?.focus({ preventScroll: true })
    element?.scrollIntoView({ block: 'nearest' })
  }, [])
  const selectFirst = () => {
    const first = orderedKeys[0]
    if (!first) return
    setSelected(new Set([first]))
    anchorRef.current = first
    focusKey(first)
  }
  const setViewPref = useCallback((value: 'grid' | 'list') => { setView(value); window.localStorage.setItem('vz-view', value) }, [])

  useDriveShortcuts({
    blocked: Boolean(dialog || viewerId || menu), selected, setSelected, anchorRef, orderedKeys, nav, setNav, folderById,
    view, setView: setViewPref, inTrash, searching, isOwner, pending, modLabel: K.mod, resolve, openItem,
    openViewer: setViewerId, focusKey, focusSearch: () => searchRef.current?.focus(), focusFilter: () => filterRef.current?.focus(), pickFiles: () => fileInput.current?.click(),
    toggleDetails: () => setDetails((value) => !value), toggleStar, trashKeys, setCut, paste, notify,
    showShortcuts: () => setDialog({ type: 'shortcuts' }), rename: (item) => setDialog({ type: 'rename', item }),
    newFolder: () => setDialog({ type: 'newFolder' }), purge: (keys) => setDialog({ type: 'purge', keys }),
  })

  // "Ugrás a helyére": select and show the item once the target folder has rendered.
  useEffect(() => {
    const key = revealRef.current
    if (!key || !orderedKeys.includes(key)) return
    revealRef.current = null
    setSelected(new Set([key]))
    anchorRef.current = key
    window.requestAnimationFrame(() => focusKey(key))
  }, [orderedKeys, focusKey])

  // Closing the tab mid-upload: ask first (paused uploads survive a reload anyway).
  const uploadsRunning = space.queue.some((item) => ['queued', 'preparing', 'uploading', 'finalizing'].includes(item.status))
  useEffect(() => {
    if (!uploadsRunning) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [uploadsRunning])

  // ---- Derived view state -------------------------------------------------------
  const viewerIndex = viewerId ? shownFiles.findIndex((file) => file.id === viewerId) : -1
  const viewerFile = viewerIndex >= 0 ? shownFiles[viewerIndex] : viewerId ? fileById.get(viewerId) : undefined
  // A guest upload stops being "new" once the owner has looked at it.
  const viewedNewId = viewerFile?.isNew ? viewerFile.id : null
  useEffect(() => {
    if (!viewedNewId || !isOwner) return
    markFilesSeen(token, [viewedNewId]).then(() => reload()).catch(() => {})
  }, [viewedNewId, isOwner, token, reload])
  const sectionTitle = searching ? 'Keresés' : nav.section === 'drive' ? currentFolder?.name ?? rootName : SECTION_TITLES[nav.section]
  // Browser tab title follows the open folder / view.
  const tabTitle = searching ? `„${query.trim()}”` : nav.section === 'drive' ? currentFolder?.name ?? rootName : SECTION_TITLES[nav.section]
  useEffect(() => { document.title = `${tabTitle} – vizitor tárhely` }, [tabTitle])
  const totalShown = shownFolders.length + shownFiles.length
  const count = selected.size
  const selectedBytes = useMemo(() => [...selected].reduce((sum, key) => sum + (key.startsWith('f:') ? fileById.get(key.slice(2))?.sizeBytes ?? 0 : 0), 0), [selected, fileById])
  const setSort = (key: SortKey) => {
    if (key === sortKey) setSortDesc((value) => !value)
    else { setSortKey(key); setSortDesc(key !== 'name'); window.localStorage.setItem('vz-sort', key) }
  }
  const sortIcon = (key: SortKey) => sortKey === key ? (sortDesc ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />) : null
  const allSelected = orderedKeys.length > 0 && orderedKeys.every((key) => selected.has(key))
  const someSelected = !allSelected && orderedKeys.some((key) => selected.has(key))
  const selectAll = useCallback(() => setSelected(new Set(orderedKeys)), [orderedKeys])
  const folderMeta = (id: string) => {
    const total = (childFolders.get(id)?.length ?? 0) + (filesByFolder.get(id)?.length ?? 0)
    return total === 0 ? 'Üres' : `${total} elem`
  }
  const sortLabels: Record<SortKey, { label: string; icon: typeof List; asc: string; desc: string }> = {
    name: { label: 'Név', icon: ArrowDownAZ, asc: 'A–Z', desc: 'Z–A' },
    modified: { label: 'Dátum', icon: CalendarDays, asc: 'legrégebbi elöl', desc: 'legújabb elöl' },
    size: { label: 'Méret', icon: Weight, asc: 'legkisebb elöl', desc: 'legnagyobb elöl' },
  }
  /** The phone navigation bar's "…" sheet: select, view, sort and the folder's own actions. */
  const optionsEntries = (): MenuEntry[] => {
    const filesView = nav.section !== 'shared' && nav.section !== 'activity'
    const entries: MenuEntry[] = []
    if (filesView && totalShown > 0) entries.push({ label: 'Kijelölés', icon: CircleCheck, onSelect: () => setSelectMode(true) })
    if (filesView) {
      entries.push('separator',
        { label: 'Lista', icon: List, checked: view === 'list', onSelect: () => setViewPref('list') },
        { label: 'Rács', icon: Grid2X2, checked: view === 'grid', onSelect: () => setViewPref('grid') },
        'separator',
        ...(['name', 'modified', 'size'] as const).map((key) => ({
          label: sortLabels[key].label, icon: sortLabels[key].icon, checked: sortKey === key, onSelect: () => setSort(key),
          hint: sortKey === key ? (sortDesc ? sortLabels[key].desc : sortLabels[key].asc) : undefined,
        })))
    }
    if (nav.section === 'drive' && !searching) {
      entries.push('separator', { label: 'Új mappa', icon: FolderPlus, onSelect: () => setDialog({ type: 'newFolder' }) })
      if (pending > 0 && isOwner) entries.push({ label: `Beillesztés ide (${pending})`, icon: FolderInput, onSelect: paste })
      if (isOwner) entries.push({ label: 'Fájlkérő link ide…', icon: Inbox, onSelect: requestHere })
    }
    if (inTrash && space.trash.length + space.trashFolders.length > 0) entries.push('separator', { label: 'Kuka ürítése', icon: Trash2, danger: true, onSelect: () => setDialog({ type: 'empty' }) })
    return entries.filter((entry, at, list) => entry !== 'separator' || (at > 0 && at < list.length - 1 && list[at - 1] !== 'separator'))
  }
  const locationOf = (folderId: string | null, deletedAt?: number) => inTrash ? trashNote(folderId, deletedAt) : showLocation ? pathOf(folderId) : undefined

  useScrollLock(details && phone)
  const detailsState = useDetails({ open: details, selected: detailsKeys ?? selected, resolve, filesByFolder, childFolders, folderById, pathOf, nav, searching, rootName, shares, isOwner })

  if (space.remoteError) return <main className="flex min-h-dvh items-center justify-center p-6 text-center">
    <div>
      <h1 className="vz-title text-4xl">A tárhely nem érhető el</h1>
      <button onClick={() => window.location.reload()} className="vz-btn vz-btn-orange mt-6">Újratöltés</button>
    </div>
  </main>

  // ---- Render pieces --------------------------------------------------------------
  const newButton = <button className="vz-btn vz-btn-orange w-full justify-between" onClick={(event) => {
    const rect = event.currentTarget.getBoundingClientRect()
    openMenu({ x: rect.left, y: rect.bottom + 6 }, createEntries)
  }}>
    <span className="flex items-center gap-2"><Plus className="size-4" strokeWidth={2.25} /> Új</span>
  </button>

  const canManage = isOwner && onSpacesChanged
  const starredFolders = folders.filter((folder) => folder.starred).sort((a, b) => a.name.localeCompare(b.name, 'hu'))
  const quick = {
    starred: starredFolders.slice(0, 12).map(({ id, name }) => ({ id, name })),
    recent: recentIds.map((id) => folderById.get(id)).filter((folder): folder is NonNullable<typeof folder> => Boolean(folder) && !folder!.starred)
      .slice(0, RECENT_FOLDERS).map(({ id, name }) => ({ id, name })),
    current: nav.section === 'drive' ? nav.folderId : null,
    onOpen: (id: string) => setNav({ section: 'drive', folderId: id }),
    onDrop: isOwner && !inTrash ? (id: string, keys: string[]) => { setSelected(new Set()); moveTo(keys, id) } : undefined,
  }
  const sidebar = <Sidebar spaces={spaces} activeToken={token} section={nav.section} isOwner={isOwner} usage={usage} quick={quick}
    onLock={onLock} onLogout={onLogout} newButton={newButton}
    onSection={(section) => {
      const drive = spaces.find((item) => item.kind === 'drive')
      if (summary.kind !== 'drive' && drive) onSpace(drive.token, { section, folderId: null }); else setNav({ section, folderId: null })
    }}
    onSpace={(next) => { if (next !== token) onSpace(next, { section: 'drive', folderId: null }); else setNav({ section: 'drive', folderId: null }) }}
    onNewVault={canManage ? () => setDialog({ type: 'vault', vault: null }) : undefined}
    onVaultSettings={canManage ? (vault) => setDialog({ type: 'vault', vault }) : undefined}
    onDropItems={isOwner && !inTrash ? (to, keys) => {
      setSelected(new Set())
      if (spaces.find((item) => item.token === to)?.locked) setDialog({ type: 'move', keys, place: to }); else moveTo(keys, null, to)
    } : undefined} />

  const selectAllLabel = allSelected ? 'Kijelölés megszüntetése' : 'Összes kijelölése'
  const selectAllBox = <button type="button" role="checkbox" aria-checked={allSelected ? true : someSelected ? 'mixed' : false}
    aria-label={selectAllLabel} title={allSelected ? selectAllLabel : `${selectAllLabel} (${K.mod}A)`}
    onClick={(event) => { event.preventDefault(); if (allSelected) setSelected(new Set()); else selectAll() }}
    className={`flex size-5 shrink-0 items-center justify-center rounded-md border transition ${allSelected || someSelected ? 'border-[#ff5c35] bg-[#ff5c35] text-[#1c1612]' : 'border-[#7d878e66] hover:border-[#ff5c35]'}`}>
    {allSelected ? <Check className="size-3.5" strokeWidth={3} /> : someSelected ? <Minus className="size-3.5" strokeWidth={3} /> : null}
  </button>

  const info = detailsState.info
  const detailsPanel = !details ? null : info ? <DetailsPanel target={info.target} location={info.location} links={detailsState.links}
    onLocation={info.parent !== undefined && (nav.section !== 'drive' || searching || (info.parent ?? null) !== nav.folderId)
      ? () => setNav({ section: 'drive', folderId: info.parent ?? null }, info.item ? keyOf(info.item) : undefined)
      : undefined}
    onShare={isOwner && info.item && !inTrash ? () => startShare(info.item!) : undefined} onCopy={copyLink} onClose={() => setDetails(false)} />
    : <div className="flex h-full flex-col">
      <header className="flex h-16 items-center justify-between border-b border-[#ffffff0d] px-5">
        <h2 className="vz-eyebrow">Részletek</h2>
        <button onClick={() => setDetails(false)} aria-label="Részletek bezárása" className="flex size-8 items-center justify-center rounded-full text-[#7d878e] hover:bg-[#ffffff0d]"><X className="size-4" /></button>
      </header>
      <p className="p-5 text-sm text-[#7d878e]">Jelölj ki egy elemet.</p>
    </div>

  const search = <label className="flex h-10 min-w-0 flex-1 items-center gap-3 rounded-[6px] border border-[#ffffff14] bg-[#111419] px-3.5 transition focus-within:border-[#ff5c3580] max-md:gap-2 max-md:rounded-[10px] max-md:border-transparent max-md:bg-[#ffffff0f] max-md:px-2.5 lg:max-w-xl">
    <Search className="size-4 shrink-0 text-[#7d878e]" />
    <input ref={searchRef} value={query} placeholder={inTrash ? 'Keresés a kukában' : 'Keresés a tárhelyen'} aria-label="Keresés"
      className="min-w-0 flex-1 bg-transparent text-sm outline-none focus-visible:outline-none placeholder:text-[#6b747b]"
      onChange={(event) => { setQuery(event.target.value); setSelected(new Set()) }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); setQuery(''); event.currentTarget.blur() }
        else if ((event.key === 'ArrowDown' || event.key === 'Enter') && orderedKeys[0]) { event.preventDefault(); event.currentTarget.blur(); selectFirst() }
      }} />
    {query
      ? <button onClick={() => setQuery('')} aria-label="Keresés törlése" className="-mr-2 flex size-10 shrink-0 items-center justify-center rounded-full text-[#7d878e] hover:text-[#f1f1ec] md:size-7"><X className="size-4" /></button>
      : <kbd className="hidden rounded-[3px] border border-[#ffffff1a] px-1.5 font-mono text-[0.625rem] text-[#7d878e] sm:block">/</kbd>}
  </label>

  const linksPage = <>
    <RequestLinks requests={requests} pathOf={pathOf} currentToken={token}
      onCopy={async (link) => { await copyText(requestUrl(link.token)); notify('Link vágólapra másolva') }}
      onRevoke={(link) => void run(async () => { await revokeRequest(link.spaceToken, link.id); refreshRequests() }, 'Link visszavonva')}
      onOpen={(link) => {
        const target = { section: 'drive' as const, folderId: link.folderId }
        if (link.spaceToken === token) setNav(target); else onSpace(link.spaceToken, target)
      }} />
    <SharedLinks shares={shares} fileById={fileById} folderById={folderById} pathOf={pathOf} onCopy={copyLink}
      onRevoke={(link) => void run(async () => { await revokeShare(token, link.id); refreshShares() }, 'Link visszavonva')}
      onOpen={(link) => {
        const targetId = link.targetId
        if (!targetId) return
        if (link.kind === 'folder') { setNav({ section: 'drive', folderId: targetId }); return }
        const file = fileById.get(targetId)
        setNav({ section: 'drive', folderId: file ? folderOf(file) : null })
        window.setTimeout(() => setSelected(new Set([fileKey(targetId)])), 0)
      }} />
  </>

  const crumbClass = (key: string) => (dropKey === key ? 'bg-[#ff5c3526] text-[#ff5c35]' : '')
  const breadcrumbs = nav.section === 'drive' && !searching ? <>
    <button data-crumb="root" onClick={() => setNav({ section: 'drive', folderId: null })} className={`shrink-0 rounded-[4px] px-1.5 py-0.5 transition hover:text-[#ff5c35] ${crumbClass('root')}`}>
      {summary.kind === 'drive' ? 'meghajtó' : summary.name.toLowerCase()}
    </button>
    {breadcrumb.map((folder, position) => {
      const last = position === breadcrumb.length - 1
      return <span key={folder.id} className="flex shrink-0 items-center">
        <span className="mx-1 text-[#5c656c]">›</span>
        <button data-crumb={folder.id} onClick={() => setNav({ section: 'drive', folderId: folder.id })} aria-current={last ? 'page' : undefined}
          className={`rounded-[4px] px-1.5 py-0.5 transition hover:text-[#ff5c35] ${last ? 'text-[#f1f1ec]' : ''} ${crumbClass(folderKey(folder.id))}`}>{folder.name}</button>
      </span>
    })}
  </> : <span className="truncate px-1.5">{searching ? `„${query.trim()}”` : sectionTitle.toLowerCase()}</span>

  const viewButton = (value: 'grid' | 'list', label: string, Icon: typeof List) => <button onClick={() => setViewPref(value)} aria-label={label} title={label} aria-pressed={view === value}
    className={`flex size-10 items-center justify-center rounded-[4px] transition md:size-8 ${view === value ? 'bg-[#ff5c351f] text-[#ff5c35]' : 'text-[#7d878e] hover:text-[#f1f1ec]'}`}>
    <Icon className="size-4" />
  </button>

  const columnHeader = view === 'list' && totalShown > 0
    ? <div role="row" className={`hidden h-[41px] ${LIST_COLUMNS} items-center gap-4 border-b border-[#ffffff0d] px-6 text-[0.6875rem] uppercase tracking-[0.1em] text-[#7d878e] md:grid`}>
      {selectAllBox}
      <button onClick={() => setSort('name')} className="flex items-center gap-1.5 text-left uppercase hover:text-[#f1f1ec]">Név {sortIcon('name')}</button>
      <span>Típus</span>
      <button onClick={() => setSort('modified')} className="flex items-center gap-1.5 uppercase hover:text-[#f1f1ec]">Módosítva {sortIcon('modified')}</button>
      <button onClick={() => setSort('size')} className="flex items-center justify-end gap-1.5 uppercase hover:text-[#f1f1ec]">Méret {sortIcon('size')}</button>
      <span className="w-8" />
    </div>
    : <div className="flex h-[41px] items-center justify-end gap-3 border-b border-[#ffffff0d] px-4 text-[0.6875rem] uppercase tracking-[0.1em] text-[#7d878e]">
      {totalShown > 0 && <label className="mr-auto flex cursor-pointer items-center gap-2.5 pl-[7px] normal-case tracking-normal hover:text-[#f1f1ec]">
        {selectAllBox}<span className="text-[0.75rem]">Összes</span>
      </label>}
      <span>Rendezés</span>
      {(['name', 'modified', 'size'] as const).map((key) => <button key={key} onClick={() => setSort(key)}
        className={`flex items-center gap-1 uppercase transition hover:text-[#f1f1ec] ${sortKey === key ? 'text-[#ff5c35]' : ''}`}>
        {{ name: 'Név', modified: 'Dátum', size: 'Méret' }[key]}{sortIcon(key)}
      </button>)}
    </div>

  const draggable = !inTrash && !coarse
  const words = filtering ? filterWords : undefined
  const folderRow = (folder: (typeof shownFolders)[number]) => <ListRow key={folder.id} item={{ kind: 'folder', folder }} selected={selected.has(folderKey(folder.id))} words={words} dense={dense}
    dropTarget={dropKey === folderKey(folder.id)} draggable={draggable} location={locationOf(folder.parentId ?? null, folder.deletedAt)} meta={folderMeta(folder.id)} />
  const folderCard = (folder: (typeof shownFolders)[number]) => <FolderCard key={folder.id} folder={folder} selected={selected.has(folderKey(folder.id))} words={words} dense={dense}
    dropTarget={dropKey === folderKey(folder.id)} draggable={draggable} location={showLocation ? pathOf(folder.parentId ?? null) : undefined} meta={folderMeta(folder.id)} />
  const letterHeading = (letter: string, count: number, grid: boolean) => <p key={`l-${letter}`} id={`vz-letter-${letter}`} data-surface="true"
    className={`vz-letter flex items-baseline gap-2 px-1 font-mono text-[0.8125rem] text-[#ff5c35] ${grid ? 'col-span-full pt-3 first:pt-0' : 'px-3 pb-1 pt-4 first:pt-1'}`}>
    {letter}<span data-surface="true" className="text-[0.6875rem] text-[#5c656c]">{count}</span></p>
  const items = space.remoteLoading ? <Skeleton view={view} />
    : totalShown === 0 ? (filtering
      ? <div data-surface="true" className="flex min-h-[30vh] flex-col items-center justify-center gap-4 p-10 text-center">
        <p className="text-sm text-[#92969b]">Nincs „{filter.trim()}” nevű elem ebben a mappában.</p>
        <div className="flex gap-2">
          <button onClick={() => setFilter('')} className="vz-btn vz-btn-ghost">Szűrés törlése</button>
          <button onClick={() => { setQuery(filter); setFilter(''); searchRef.current?.focus() }} className="vz-btn vz-btn-orange"><Search className="size-4" /> Keresés a teljes tárhelyen</button>
        </div>
      </div>
      : <EmptyState section={nav.section} searching={searching} onUpload={() => fileInput.current?.click()} onNewFolder={() => setDialog({ type: 'newFolder' })} />)
      : view === 'list' ? <div data-surface="true" className="max-md:-mx-2">
        {letterGroups ? letterGroups.flatMap((group) => [letterHeading(group.letter, group.folders.length, false), ...group.folders.map(folderRow)]) : shownFolders.map(folderRow)}
        {shownFiles.map((file) => <ListRow key={file.id} item={{ kind: 'file', file }} selected={selected.has(fileKey(file.id))} words={words} dense={dense}
          draggable={draggable} location={locationOf(folderOf(file), file.deletedAt)} excerpt={excerptOf(file.id)} />)}
      </div> : <div data-surface="true" className="space-y-6 p-2">
        {shownFolders.length > 0 && <div data-surface="true">
          <button type="button" onClick={toggleFolders} disabled={shownFiles.length === 0 || filtering || searching} aria-expanded={!foldersHidden}
            className="vz-eyebrow group/fold mb-3 flex items-center gap-1.5 px-1 transition enabled:hover:text-[#f1f1ec] disabled:cursor-default">
            {shownFiles.length > 0 && !filtering && !searching && <ChevronDown className={`size-3.5 transition ${foldersHidden ? '-rotate-90' : ''}`} />}
            Mappák <span className="font-mono tracking-normal text-[#5c656c]">{shownFolders.length}</span>
            {foldersHidden && <span className="normal-case tracking-normal text-[#5c656c]">· elrejtve</span>}
          </button>
          {!foldersHidden && <div data-surface="true" className={dense ? FOLDER_GRID_DENSE : FOLDER_GRID}>
            {letterGroups ? letterGroups.flatMap((group) => [letterHeading(group.letter, group.folders.length, true), ...group.folders.map(folderCard)]) : shownFolders.map(folderCard)}
          </div>}
        </div>}
        {shownFiles.length > 0 && <div data-surface="true">
          <p className="vz-eyebrow mb-3 px-1">Fájlok <span className="font-mono tracking-normal text-[#5c656c]">{shownFiles.length}</span></p>
          <div data-surface="true" className={GRID}>{shownFiles.map((file) => <FileCard key={file.id} file={file} selected={selected.has(fileKey(file.id))} words={words}
            draggable={draggable} location={showLocation ? pathOf(folderOf(file)) : undefined} excerpt={excerptOf(file.id)} />)}</div>
        </div>}
      </div>

  // Letter bar: jump to a group and select its first folder, so the arrows continue from there.
  const jumpTo = (letter: string) => {
    const group = letterGroups?.find((item) => item.letter === letter)
    if (!group) return
    if (foldersHidden) setFoldersOpen(true)
    const key = folderKey(group.folders[0].id)
    setSelected(new Set([key]))
    anchorRef.current = key
    window.requestAnimationFrame(() => {
      document.getElementById(`vz-letter-${letter}`)?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`)?.focus({ preventScroll: true })
    })
  }
  const letterBar = letterGroups && !(view === 'grid' && foldersHidden) && <div className="flex h-9 items-center gap-0.5 overflow-x-auto border-b border-[#ffffff0d] px-4 [scrollbar-width:none]" aria-label="Ugrás betűre">
    {letterGroups.map((group) => <button key={group.letter} onClick={() => jumpTo(group.letter)} title={`${group.letter} · ${group.folders.length} mappa`}
      className="flex h-7 min-w-7 shrink-0 items-center justify-center rounded-[4px] px-1 font-mono text-xs text-[#a8aeb2] transition hover:bg-[#ff5c351f] hover:text-[#ff5c35]">{group.letter}</button>)}
  </div>

  const filesView = nav.section !== 'shared' && nav.section !== 'activity'
  const filterBox = filesView && !searching && unfilteredCount > 0 && <label className="vz-field flex h-9 w-44 shrink-0 items-center gap-2 rounded-[6px] border border-[#ffffff12] bg-[#0c0e11] px-2.5 transition focus-within:w-64 focus-within:border-[#ff5c3580] xl:w-56 xl:focus-within:w-72" title="Szűrés ebben a mappában (F)">
    <ListFilter className={`size-4 shrink-0 ${filter ? 'text-[#ff5c35]' : 'text-[#7d878e]'}`} />
    <input ref={filterRef} value={filter} placeholder="Szűrés itt" aria-label="Szűrés ebben a mappában"
      className="min-w-0 flex-1 bg-transparent text-sm outline-none focus-visible:outline-none placeholder:text-[#6b747b]"
      onChange={(event) => { setFilter(event.target.value); setSelected(new Set()) }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') { event.preventDefault(); if (filter) setFilter(''); else event.currentTarget.blur() }
        else if (event.key === 'Enter' && orderedKeys[0]) {
          // Enter opens the first match: type a few letters of a folder's name, Enter, and you are in.
          event.preventDefault()
          const first = resolve(orderedKeys[0])
          if (first) openItem(first)
        } else if (event.key === 'ArrowDown' && orderedKeys[0]) { event.preventDefault(); event.currentTarget.blur(); selectFirst() }
      }} />
    {filter
      ? <button type="button" onClick={() => { setFilter(''); filterRef.current?.focus() }} aria-label="Szűrés törlése" className="-mr-1 flex size-6 shrink-0 items-center justify-center rounded-full text-[#7d878e] hover:text-[#f1f1ec]"><X className="size-3.5" /></button>
      : <kbd className="rounded-[3px] border border-[#ffffff1a] px-1.5 font-mono text-[0.625rem] text-[#7d878e]">F</kbd>}
  </label>

  const dropLabel = dropKey && dropKey !== 'root' ? folderById.get(dropKey.slice(2))?.name : currentFolder?.name ?? 'meghajtó'
  const filesPanel = <section aria-label="Fájlok" className={`vz-panel vz-files relative mt-4 md:mt-6 ${selecting ? 'mb-20' : ''}`}>
    {/* Window bar + column header stay visible while scrolling long lists. On a phone the "…" sheet has these. */}
    <div className="vz-stick-under sticky top-16 z-20 rounded-t-[12px] bg-[#111419] max-md:hidden">
      <div className="vz-bar flex items-center gap-4 rounded-t-[12px] px-3.5 py-2.5">
        <nav aria-label="Elérési út" className="vz-path flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-2 py-1 [scrollbar-width:none]">{breadcrumbs}</nav>
        {filterBox}
        <button onClick={() => setDetails((value) => !value)} aria-label="Részletek" title="Részletek (I)" aria-pressed={details}
          className={`flex size-9 shrink-0 items-center justify-center rounded-[6px] border transition ${details ? 'border-[#ff5c3540] bg-[#ff5c351f] text-[#ff5c35]' : 'border-[#ffffff12] bg-[#0c0e11] text-[#7d878e] hover:text-[#f1f1ec]'}`}>
          <Info className="size-4" />
        </button>
        <div className="flex shrink-0 rounded-[6px] border border-[#ffffff12] bg-[#0c0e11] p-0.5" role="group" aria-label="Nézet">
          {viewButton('list', 'Lista', List)}
          {viewButton('grid', 'Rács', Grid2X2)}
        </div>
        {filesView && <button onClick={toggleDense} aria-label="Tömör nézet" title="Tömör nézet: több elem fér a képernyőre" aria-pressed={dense}
          className={`flex size-9 shrink-0 items-center justify-center rounded-[6px] border transition ${dense ? 'border-[#ff5c3540] bg-[#ff5c351f] text-[#ff5c35]' : 'border-[#ffffff12] bg-[#0c0e11] text-[#7d878e] hover:text-[#f1f1ec]'}`}>
          <Rows3 className="size-4" />
        </button>}
      </div>
      {columnHeader}
      {letterBar}
    </div>

    {/* Content */}
    <div ref={pointer.gridRef} role="grid" aria-multiselectable="true" aria-label={sectionTitle} data-surface="true" data-selecting={selecting || undefined}
      tabIndex={count === 0 && totalShown > 0 ? 0 : -1} className="relative min-h-[50vh] select-none p-1.5 outline-none max-md:px-0 sm:p-2"
      onFocus={(event) => { if (event.target === event.currentTarget && count === 0) selectFirst() }}
      onPointerDown={pointer.onPointerDown} onPointerOver={onPointerOver} onPointerLeave={onPointerLeave}
      onClick={onContentClick} onDoubleClick={onContentDoubleClick} onContextMenu={onContentContextMenu} onDragStart={onDragStart}>
      {items}
      {dragOver && !inTrash && <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-[10px] border-2 border-dashed border-[#ff5c35] bg-[#0c0e11d9]">
        <div className="text-center">
          <Upload className="mx-auto size-8 text-[#ff5c35]" />
          <p className="vz-title mt-4 text-2xl">Feltöltés ide</p>
          <p className="mt-2 font-mono text-sm text-[#92969b]">{dropLabel}</p>
        </div>
      </div>}
    </div>

    {/* Status bar */}
    <div className={`flex items-center justify-between gap-3 rounded-b-[12px] border-t border-[#ffffff0d] bg-[#161a20] px-4 py-2 text-xs text-[#7d878e] max-md:justify-center max-md:border-0 max-md:bg-transparent max-md:py-4 max-md:text-[0.8125rem] ${totalShown === 0 ? 'max-md:hidden' : ''}`}>
      <span>
        {shownFolders.length > 0 && `${shownFolders.length} mappa · `}{shownFiles.length} fájl
        {shownFiles.length > 0 && ` · ${formatBytes(shownFiles.reduce((sum, file) => sum + file.sizeBytes, 0))}`}
        {filtering && <> · <span className="text-[#ff8a6b]">szűrve, összesen {unfilteredCount} elem</span></>}
      </span>
      {filtering && <button onClick={() => setFilter('')} className="text-[#92969b] hover:text-[#ff5c35]">Szűrés törlése</button>}
    </div>
  </section>

  // Narrow screens: the rarer actions move into a menu so the bar fits 320 px.
  const moreMenu = (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    const entries: MenuEntry[] = [
      ...(!allSelected ? [{ label: 'Összes kijelölése', icon: ListChecks, onSelect: selectAll }] : []),
      ...(count > 0 ? itemEntries([...selected]) : []).filter((entry) => entry === 'separator' || !BAR_ACTIONS.includes(entry.label)),
    ]
    // No separator at either end or twice in a row.
    const tidy = entries.filter((entry, at, list) => entry !== 'separator' || (at > 0 && at < list.length - 1 && list[at - 1] !== 'separator'))
    openMenu({ x: Math.max(8, rect.right - 232), y: rect.top - 12, above: true }, tidy, count > 0 ? headerFor([...selected]) : undefined)
  }
  const clearSelection = () => { setSelected(new Set()); setSelectMode(false) }
  const none = count === 0
  const selectionActions = inTrash ? <>
    <ToolbarButton icon={RotateCcw} label="Visszaállítás" disabled={none} onClick={() => restoreKeys([...selected])} />
    <ToolbarButton icon={Trash2} label="Végleges törlés" danger disabled={none} onClick={() => setDialog({ type: 'purge', keys: [...selected] })} />
  </> : <>
    <ToolbarButton icon={Download} label="Letöltés" disabled={none} onClick={() => download([...selected])} />
    {isOwner && count === 1 && <ToolbarButton icon={Link2} label="Megosztás" className="max-sm:hidden" onClick={() => { const item = resolve([...selected][0]); if (item) startShare(item) }} />}
    <ToolbarButton icon={FolderInput} label="Áthelyezés" disabled={none} onClick={() => setDialog({ type: 'move', keys: [...selected] })} />
    <ToolbarButton icon={Star} label="Csillagozás" className="max-sm:hidden" disabled={none} onClick={() => toggleStar([...selected])} />
    <ToolbarButton icon={Trash2} label="Kukába" danger disabled={none} onClick={() => trashKeys([...selected])} />
    <ToolbarButton icon={MoreHorizontal} label="Továbbiak" className="sm:hidden" disabled={none && allSelected} onClick={moreMenu} />
  </>
  const selectionBar = selecting && !viewerId && !dialog && !(phone && details) && (phone
    // Phone: a toolbar docked to the bottom edge, in place of the tab bar.
    ? <div role="toolbar" aria-label="Kijelölt elemek" className="vz-selbar fixed inset-x-0 bottom-0 z-[60] border-t border-[#ffffff12] bg-[#12151a]/90 pb-[var(--sab)] backdrop-blur-xl backdrop-saturate-150">
      <div className="flex h-[3.25rem] items-center gap-0.5 px-2">
        <button onClick={clearSelection} className="h-10 shrink-0 rounded-full px-3 text-[0.9375rem] font-semibold text-[#ff5c35] active:opacity-60">Kész</button>
        <span className="min-w-0 flex-1 truncate text-center text-[0.8125rem] tabular-nums text-[#a8aeb2]">{none ? 'Koppints az elemekre' : <><span className="font-medium text-[#f1f1ec]">{count}</span> kijelölve</>}</span>
        {selectionActions}
      </div>
    </div>
    : <div role="toolbar" aria-label="Kijelölt elemek"
      className={`vz-selbar fixed bottom-5 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-[#ffffff14] bg-[#161a20f2] p-1.5 pl-2 shadow-[0_18px_50px_-12px_#000000cc] backdrop-blur-md lg:left-[calc(50%+8rem)] ${details ? 'xl:left-[calc(50%-2rem)]' : ''}`}>
      <button onClick={clearSelection} aria-label="Kijelölés megszüntetése" title="Kijelölés megszüntetése (Esc)"
        className="flex size-9 items-center justify-center rounded-full text-[#a8aeb2] transition hover:bg-[#ffffff0d] hover:text-[#f1f1ec]"><X className="size-4" /></button>
      <span className="whitespace-nowrap px-1.5 text-sm tabular-nums sm:px-2" title={selectedBytes > 0 ? formatBytes(selectedBytes) : undefined}>
        <span className="text-[#ff5c35]">{count}</span><span className="max-sm:sr-only"> kijelölve</span>
      </span>
      <span className="mx-1 h-5 w-px bg-[#ffffff14] sm:mx-1.5" aria-hidden />
      {!allSelected && <ToolbarButton icon={ListChecks} label={`Összes kijelölése (${K.mod}A)`} onClick={selectAll} className="max-sm:hidden" />}
      {selectionActions}
    </div>)

  const moveKeysOf = dialog?.type === 'move' ? dialog.keys : []
  const renameItem = dialog?.type === 'rename' ? dialog.item : null
  const purgeKeys = dialog?.type === 'purge' ? dialog.keys : []
  const purgeLabel = purgeKeys.length === 1 ? `„${itemName(purgeKeys[0])}”` : `${purgeKeys.length} elem`
  const dialogs = <>
    <ShortcutsDialog open={dialog?.type === 'shortcuts'} onOpenChange={closeDialog} groups={shortcutGroups(K, mac)} />
    <NameDialog open={dialog?.type === 'newFolder'} onOpenChange={closeDialog} title="Új mappa" label="Mappa neve" initial="Névtelen mappa" submitLabel="Létrehozás"
      onSubmit={async (name) => {
        try { await createFolder(token, name, uploadTarget); await sync(); notify(`„${name}” létrehozva`) } catch (error) { fail(error); throw error }
      }} />
    <NameDialog open={dialog?.type === 'rename'} onOpenChange={closeDialog} title="Átnevezés" label="Új név" submitLabel="Mentés"
      initial={renameItem ? (renameItem.kind === 'folder' ? renameItem.folder.name : renameItem.file.name) : ''}
      onSubmit={async (name) => {
        if (!renameItem) return
        try {
          if (renameItem.kind === 'folder') await updateFolder(token, renameItem.folder.id, { name }); else await updateFile(token, renameItem.file.id, { name })
          await sync()
        } catch (error) { fail(error); throw error }
      }} />
    <MoveDialog open={dialog?.type === 'move'} onOpenChange={closeDialog} folders={folders} rootLabel={rootName}
      movingFolderIds={splitKeys(moveKeysOf).folderIds}
      sourceFolderIds={moveKeysOf.map((key) => { const item = resolve(key); return item ? parentOf(item) : null })}
      startFolderId={nav.section === 'drive' ? nav.folderId : null} count={moveKeysOf.length}
      places={isOwner ? spaces : []} currentToken={token} startToken={dialog?.type === 'move' ? dialog.place : undefined}
      onUnlocked={() => { void onSpacesChanged?.() }}
      onMove={async (target, to) => { if (dialog?.type !== 'move') return; setSelected(new Set()); await moveKeys(dialog.keys, target, to) }} />
    <RequestDialog open={dialog?.type === 'request'} onOpenChange={closeDialog} spaceToken={token} folder={dialog?.type === 'request' ? dialog.folder : null}
      notify={notify} onChange={refreshRequests} />
    <VaultDialog open={dialog?.type === 'vault'} onOpenChange={closeDialog} vault={dialog?.type === 'vault' ? dialog.vault : null}
      onCreated={(created) => { notify(`„${created.name}” létrehozva`); void onSpacesChanged?.(created.token) }}
      onUpdated={() => { notify('Mentve'); void onSpacesChanged?.() }}
      onDeleted={(deleted) => { notify('Védett mappa törölve'); void onSpacesChanged?.(deleted === token ? null : undefined) }} />
    <ShareDialog open={dialog?.type === 'share'} onOpenChange={closeDialog} spaceToken={token} target={dialog?.type === 'share' ? dialog.target : null} notify={notify} />
    <ConfirmDialog open={dialog?.type === 'purge'} onOpenChange={closeDialog} title="Végleges törlés?" confirmLabel="Végleges törlés"
      description={dialog?.type === 'purge' ? `${purgeLabel} véglegesen törlődik. Nem vonható vissza.` : ''}
      onConfirm={async () => {
        if (dialog?.type !== 'purge') return
        const { ids, folderIds } = splitKeys(dialog.keys)
        setSelected(new Set())
        await run(() => purgeItems(token, ids, folderIds), 'Véglegesen törölve')
      }} />
    <ConfirmDialog open={dialog?.type === 'empty'} onOpenChange={closeDialog} title="Kuka ürítése?" description="Nem vonható vissza." confirmLabel="Kuka ürítése"
      onConfirm={async () => { setSelected(new Set()); await run(() => emptyTrash(token), 'A kuka kiürült') }} />
  </>

  const viewer = viewerFile && <div style={VIEWER_THEME}>
    <FileViewer file={viewerFile} labels={VIEWER_LABELS} hideShare={!isOwner}
      meta={`${formatBytes(viewerFile.sizeBytes)} · ${formatDate(viewerFile.updatedAt ?? viewerFile.uploadedAt)}`}
      onClose={() => setViewerId(null)} onShare={() => startShare({ kind: 'file', file: viewerFile })} onDownload={() => downloadFile(viewerFile)}
      hasPrevious={viewerIndex > 0} hasNext={viewerIndex >= 0 && viewerIndex < shownFiles.length - 1}
      previousFile={shownFiles[viewerIndex - 1]} nextFile={shownFiles[viewerIndex + 1]}
      onPrevious={() => { if (viewerIndex > 0) setViewerId(shownFiles[viewerIndex - 1].id) }}
      onNext={() => { if (viewerIndex < shownFiles.length - 1) setViewerId(shownFiles[viewerIndex + 1].id) }}
      position={viewerIndex >= 0 ? { index: viewerIndex, total: shownFiles.length } : undefined} />
  </div>

  const pickInto = (files: FileList | null, tree: boolean) => {
    if (!files?.length) return
    void uploadTree(tree ? collectFromInput(files) : Array.from(files).map((file) => ({ file, dirs: [] })), uploadTarget)
  }

  // ---- Phone navigation bar: back to the parent folder, compact title, "…" sheet ----
  const parentCrumb = breadcrumb.length > 1 ? breadcrumb[breadcrumb.length - 2] : null
  const rootLabel = summary.kind === 'drive' ? 'Meghajtó' : summary.name
  const back = nav.section === 'drive' && !searching && nav.folderId
    ? { label: parentCrumb?.name ?? rootLabel, go: () => setNav({ section: 'drive', folderId: parentCrumb?.id ?? null }) }
    : null
  const openOptions = (event: React.MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect()
    openMenu({ x: rect.right - 232, y: rect.bottom + 6 }, optionsEntries())
  }
  const navBar = <header data-scrolled={scrolled || undefined} className="vz-navbar vz-stick sticky top-0 z-30 border-b backdrop-blur-xl backdrop-saturate-150">
    <div className="relative flex h-12 items-center gap-1 px-1.5">
      {back
        ? <button onClick={back.go} className="flex h-11 min-w-0 max-w-[34%] items-center text-[#ff5c35] active:opacity-50" aria-label={`Vissza: ${back.label}`}>
          <ChevronLeft className="size-7 shrink-0" strokeWidth={2.25} /><span className="-ml-0.5 truncate text-[1.0625rem]">{back.label}</span>
        </button>
        : <span className="flex h-11 items-center pl-2.5"><Logo className="h-[18px]" /></span>}
      <p className="vz-navtitle pointer-events-none absolute left-1/2 max-w-[42%] -translate-x-1/2 truncate text-[1.0625rem] font-semibold" aria-hidden>{sectionTitle}</p>
      <button onClick={openOptions} aria-label="Nézet, rendezés és továbbiak" className="ml-auto flex size-11 items-center justify-center rounded-full text-[#ff5c35] active:opacity-50">
        <span className="flex size-[1.875rem] items-center justify-center rounded-full bg-[#ff5c351f]"><MoreHorizontal className="size-[1.125rem]" strokeWidth={2.25} /></span>
      </button>
    </div>
  </header>

  const activeTab: Tab = drawer || summary.kind !== 'drive' || nav.section === 'shared' || nav.section === 'activity' ? 'more' : nav.section
  const onTab = (tab: Tab) => {
    if (tab === 'more') { setDrawer(true); return }
    // Tapping the open tab again goes back to its top level, like a native app.
    if (tab === activeTab && summary.kind === 'drive') {
      if (tab === 'drive' && (nav.folderId || searching)) setNav({ section: 'drive', folderId: null })
      else window.scrollTo({ top: 0, behavior: 'smooth' })
      return
    }
    const drive = spaces.find((item) => item.kind === 'drive')
    if (summary.kind !== 'drive' && drive) onSpace(drive.token, { section: tab, folderId: null }); else setNav({ section: tab, folderId: null })
  }

  return <div className="flex min-h-dvh bg-[#0c0e11] text-[#f1f1ec]">
    {/* Sidebar: fixed on desktop, drawer on phones and tablets ("Továbbiak") */}
    <aside className="vz-stick vz-full-height sticky top-0 hidden h-dvh w-64 shrink-0 border-r border-[#ffffff0d] bg-[#0c0e11] lg:block">{sidebar}</aside>
    {drawer && <div className="fixed inset-0 z-50 touch-none overscroll-none lg:hidden" role="dialog" aria-modal="true" aria-label="Navigáció">
      <button aria-label="Bezárás" onClick={() => setDrawer(false)} className="vz-drawer-backdrop absolute inset-0 bg-black/60" />
      <aside className="vz-drawer absolute inset-y-0 left-0 w-[min(18rem,85vw)] touch-pan-y overflow-y-auto overscroll-contain border-r border-[#ffffff12] bg-[#0c0e11] shadow-2xl">{sidebar}</aside>
    </div>}

    <main className="min-w-0 flex-1" data-details={details || undefined} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      {phone ? navBar
        : <header className="vz-stick sticky top-0 z-30 border-b border-[#ffffff0d] bg-[#0c0e11]/90 backdrop-blur-xl">
          <div className="flex h-16 items-center gap-3 px-4 sm:px-6 lg:px-10">
            {search}
            <button onClick={() => setDialog({ type: 'shortcuts' })} aria-label="Billentyűparancsok" title="Billentyűparancsok (?)"
              className="ml-auto hidden size-10 items-center justify-center rounded-[6px] text-[#7d878e] transition hover:bg-[#ffffff0a] hover:text-[#f1f1ec] [@media(hover:hover)]:flex">
              <Keyboard className="size-[18px]" strokeWidth={1.75} />
            </button>
          </div>
        </header>}

      <div className="px-4 pb-[calc(8rem+var(--vz-tabbar))] pt-1 sm:px-6 md:pt-8 lg:px-10 lg:pt-9">
        {/* Heading */}
        {phone ? <div>
          {summary.kind === 'vault' && <p className="vz-eyebrow mt-1">Védett mappa</p>}
          <h1 ref={titleRef} className="vz-title truncate pb-1 text-[2.125rem] leading-[1.15]">{sectionTitle}</h1>
          <div className="mt-2.5 flex">{search}</div>
        </div>
        : <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            {summary.kind === 'vault' && <p className="vz-eyebrow mb-3">Védett mappa</p>}
            <h1 className="vz-title truncate text-[clamp(2rem,3.6vw,3rem)]">{sectionTitle}</h1>
          </div>
          <div className="flex items-center gap-2">
            {inTrash && space.trash.length + space.trashFolders.length > 0 && <button onClick={() => setDialog({ type: 'empty' })} className="vz-btn border-[#ffffff26] text-[#ff7a6b] hover:bg-[#ff5f5714]">
              <Trash2 className="size-4" /> Kuka ürítése
            </button>}
            {nav.section === 'drive' && !searching && <>
              {isOwner && <button onClick={requestHere} aria-label="Fájlkérő link" title="Fájlkérő link: mások feltölthetnek ide" className="vz-btn vz-btn-ghost hidden px-3 md:inline-flex">
                <Inbox className="size-4" />
              </button>}
              <button onClick={() => setDialog({ type: 'newFolder' })} className="vz-btn vz-btn-ghost hidden sm:inline-flex"><FolderPlus className="size-4" /> Új mappa</button>
              <button onClick={() => fileInput.current?.click()} className="vz-btn vz-btn-orange hidden sm:inline-flex"><Upload className="size-4" /> Feltöltés</button>
            </>}
          </div>
        </div>}

        {nav.section === 'activity' ? <ActivityView notify={notify} /> : nav.section === 'shared' ? linksPage : filesPanel}
      </div>

      {/* Phone create button, above the tab bar */}
      {!inTrash && nav.section !== 'shared' && nav.section !== 'activity' && <button aria-label="Új" tabIndex={selecting ? -1 : undefined} aria-hidden={selecting || undefined}
        data-away={selecting || undefined}
        className="vz-fab fixed right-4 z-30 flex size-14 items-center justify-center rounded-full bg-[#ff5c35] text-[#1c1612] shadow-[0_12px_40px_-8px_#ff5c3580] sm:hidden"
        onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); openMenu({ x: rect.right - 230, y: rect.top - 190 }, createEntries, { title: `Új elem ide: ${sectionTitle}` }) }}>
        <Plus className="size-6" strokeWidth={2.25} />
      </button>}
    </main>
    {/* Details: docked on wide screens, side sheet on tablets, bottom sheet on phones */}
    {details && <aside aria-label="Részletek" className="vz-details vz-stick vz-full-height sticky top-0 hidden h-dvh w-80 shrink-0 border-l border-[#ffffff0d] bg-[#0e1014] xl:block">{detailsPanel}</aside>}
    {details && phone && <button aria-label="Részletek bezárása" tabIndex={-1} onClick={() => setDetails(false)} className="vz-sheet-backdrop fixed inset-0 z-[55] bg-black/55" />}
    {details && <div className="vz-details-sheet fixed z-[55] overflow-hidden bg-[#0e1014] shadow-[0_0_60px_#000] max-md:inset-x-0 max-md:bottom-0 max-md:h-[min(86dvh,46rem)] max-md:rounded-t-[20px] max-md:border-t max-md:border-[#ffffff17] md:inset-y-0 md:right-0 md:w-[min(20rem,90vw)] md:border-l md:border-[#ffffff12] xl:hidden">{detailsPanel}</div>}

    <TabBar active={activeTab} hidden={selecting || Boolean(viewerId) || Boolean(dialog)} onTab={onTab} />
    <input ref={fileInput} type="file" multiple className="sr-only" tabIndex={-1} onChange={(event) => { pickInto(event.target.files, false); event.target.value = '' }} />
    <input ref={folderInput} type="file" multiple className="sr-only" tabIndex={-1} {...{ webkitdirectory: '', directory: '' }}
      onChange={(event) => { pickInto(event.target.files, true); event.target.value = '' }} />
    <input ref={reselectInput} type="file" className="sr-only" tabIndex={-1} onChange={(event) => {
      const file = event.target.files?.[0]
      const target = reselectTarget.current
      reselectTarget.current = null
      if (file && target) void space.reselectFile(target, file).catch(() => {})
      event.target.value = ''
    }} />

    <UploadPanel preparing={preparing} items={space.queue} onCancel={space.cancelUpload} onRetry={space.retryUpload} onPause={space.pauseUpload}
      onResume={space.resumeUpload} onPauseAll={space.pauseAll} onResumeAll={space.resumeAll} onCancelAll={space.cancelAll}
      onReselect={(id) => { reselectTarget.current = id; reselectInput.current?.click() }}
      onClearFinished={() => space.queue.forEach((item) => space.cancelUpload(item.id))} />
    <ContextMenu at={menu?.at ?? null} entries={menu?.entries ?? []} header={menu?.header} onClose={closeMenu} />
    {selectionBar}
    <Toast toast={toast} raised={selecting} />
    {peek && <Peek key={peek.file.id} file={peek.file} anchor={peek.anchor} pointerX={peek.x} />}
    {cut.length > 0 && <style>{`${cut.map((key) => `[data-key="${CSS.escape(key)}"]`).join(',')}{opacity:.45}`}</style>}
    {pointer.marquee && <div className="vz-marquee" style={pointer.marquee} />}
    {dialogs}
    {viewer}
  </div>
}

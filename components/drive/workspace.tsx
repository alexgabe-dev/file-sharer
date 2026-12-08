'use client'

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { flushSync } from 'react-dom'
import { ArrowDown, ArrowUp, Copy, Download, Eye, FolderInput, Inbox, MoreHorizontal, FolderPlus, FolderUp, Grid2X2, Info, ListChecks, Check, Minus, Keyboard, Link2, List, Menu, Scissors, Pencil, Plus, RotateCcw, Search, Star, StarOff, Trash2, Upload, X } from 'lucide-react'
import { useFileSpace } from '@/lib/files/use-file-space'
import type { Folder, SharedFile } from '@/lib/files/types'
import { downloadFile } from '@/lib/files/share'
import { ApiError } from '@/lib/api/client'
import { createFolder, createFolderTree, listFolders, emptyTrash, getUsage, listRequests, listShares, moveItems, purgeItems, requestUrl, restoreItems, revokeRequest, revokeShare, shareUrl, trashItems, updateFile, updateFolder, zipUrl, type ShareLink, type SpaceSummary, type UploadRequest, type Usage } from '@/lib/drive/api'
import { errorMessage } from '@/lib/drive/errors'
import { compareNames, formatBytes, formatDate, formatExpiry } from '@/lib/drive/format'
import { collectDropped, collectFromInput, type TreeFile } from '@/lib/drive/upload-tree'
import { FileViewer } from '@/components/shared-files/viewer'
import { ContextMenu, ITEMS_MIME, Sidebar, Toast, UploadPanel, type MenuEntry, type Section, type ToastState } from './chrome'
import { ConfirmDialog, copyText, MoveDialog, NameDialog, RequestDialog, ShareDialog, ShortcutsDialog, VaultDialog, type ShortcutGroup, type ShareTarget } from './dialogs'
import { keyLabels, useIsMac } from '@/lib/drive/keys'
import { FileCard, fileKey, FolderCard, folderKey, ListRow } from './items'
import { FileGlyph, FolderGlyph } from './file-icon'
import { Peek } from './peek'
import { DetailsPanel, type DetailsTarget } from './details'
import { ActivityView } from './activity'

type SortKey = 'name' | 'modified' | 'size'
type Nav = { section: Section; folderId: string | null }
type Item = { kind: 'folder'; folder: Folder } | { kind: 'file'; file: SharedFile }

const VIEWER_THEME = { '--primary': '#0c0e11', '--primary-foreground': '#f1f1ec' } as CSSProperties
const VIEWER_LABELS = { back: 'Vissza', copyLink: 'Megosztás', download: 'Letöltés', downloadFile: 'Fájl letöltése', close: 'Bezárás', previous: 'Előző', next: 'Következő', unavailable: 'Nincs előnézet' }
/** Top-level folders uploaded together before the next ones start. */
const FOLDER_BATCH = 10

/** Accent- and case-insensitive search key ("Árvíztűrő" matches "arvizturo"). */
const fold = (value: string) => value.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()

function readNav(): Nav {
  if (typeof window === 'undefined') return { section: 'drive', folderId: null }
  const params = new URLSearchParams(window.location.search)
  const view = params.get('v') as Section | null
  return { section: view && ['drive', 'starred', 'recent', 'shared', 'activity', 'trash'].includes(view) ? view : 'drive', folderId: params.get('f') }
}

function readPref<T extends string>(key: string, fallback: T, allowed: readonly T[]): T {
  if (typeof window === 'undefined') return fallback
  const value = window.localStorage.getItem(key) as T | null
  return value && allowed.includes(value) ? value : fallback
}

export type Clipboard = { token: string; keys: string[] } | null

export function DriveWorkspace({ space: summary, spaces, isOwner, onSpace, onLock, onLogout, onSpacesChanged, clipboard: sharedClipboard, onClipboard }: { space: SpaceSummary; spaces: SpaceSummary[]; isOwner: boolean; onSpace: (token: string, nav?: Nav) => void; onLock: (token: string) => void; onLogout: () => void; onSpacesChanged?: (goTo?: string | null) => Promise<void>; clipboard?: Clipboard; onClipboard?: (value: Clipboard) => void }) {
  const token = summary.token
  const space = useFileSpace(token, { drive: true })
  const { reload } = space
  const [nav, setNavState] = useState<Nav>(readNav)
  const [query, setQuery] = useState('')
  const [view, setView] = useState<'grid' | 'list'>(() => readPref('vz-view', 'list', ['grid', 'list'] as const))
  const [sortKey, setSortKey] = useState<SortKey>(() => readPref('vz-sort', 'name', ['name', 'modified', 'size'] as const))
  const [sortDesc, setSortDesc] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(() => new Set())
  const anchorRef = useRef<string | null>(null)
  const [menu, setMenu] = useState<{ at: { x: number; y: number; above?: boolean }; entries: MenuEntry[] } | null>(null)
  const [viewerId, setViewerId] = useState<string | null>(null)
  const [usage, setUsage] = useState<Usage | null>(null)
  const [shares, setShares] = useState<ShareLink[] | null>(null)
  const [requests, setRequests] = useState<Array<UploadRequest & { spaceToken: string; spaceName: string }> | null>(null)
  const [details, setDetailsState] = useState(false)
  // The panel only reopens by itself where it sits beside the list; on narrow screens it would cover it.
  useEffect(() => {
    const wide = window.matchMedia('(min-width: 1280px)')
    setDetailsState(wide.matches && window.localStorage.getItem('vz-details') === '1')
    const onChange = () => { if (!wide.matches) setDetailsState(false) }
    wide.addEventListener('change', onChange)
    return () => wide.removeEventListener('change', onChange)
  }, [])
  const setDetails = useCallback((value: boolean | ((current: boolean) => boolean)) => setDetailsState((current) => { const next = typeof value === 'function' ? value(current) : value; window.localStorage.setItem('vz-details', next ? '1' : '0'); return next }), [])
  const [toast, setToast] = useState<ToastState | null>(null)
  const [drawer, setDrawer] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [dropKey, setDropKey] = useState<string | null>(null)
  const [dialog, setDialog] = useState<null | { type: 'newFolder' } | { type: 'rename'; item: Item } | { type: 'move'; keys: string[]; place?: string } | { type: 'share'; target: ShareTarget } | { type: 'purge'; keys: string[] } | { type: 'empty' } | { type: 'shortcuts' } | { type: 'request'; folder: { id: string | null; name: string } } | { type: 'vault'; vault: SpaceSummary | null }>(null)
  // Cut (⌘X) items waiting to be pasted (⌘V) into another folder.
  // Cut items survive switching between the drive and protected folders: the clipboard lives in DriveRoot.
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
      setQuery('')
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
    const onPop = () => withTransition(() => { setNavState(readNav()); setSelected(new Set()); window.scrollTo({ top: 0 }) })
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
    Promise.all(openSpaces.map((item) => listRequests(item.token).then((list) => list.map((link) => ({ ...link, spaceToken: item.token, spaceName: item.kind === 'drive' ? 'Saját meghajtó' : item.name }))).catch(() => [])))
      .then((all) => setRequests(all.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt))))
  }, [isOwner, openSpaces])
  useEffect(() => { if (nav.section === 'shared' && !dialog) refreshRequests() }, [nav.section, refreshRequests, dialog])

  const sync = useCallback(async () => { await reload(); refreshUsage() }, [reload, refreshUsage])

  // ---- Indexes (computed once per data change, O(n)) -------------------------
  const folders = useMemo(() => space.folders.filter((folder) => folder.id !== 'all'), [space.folders])
  const folderById = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders])
  const childFolders = useMemo(() => {
    const map = new Map<string | null, Folder[]>()
    for (const folder of folders) { const key = folder.parentId ?? null; const list = map.get(key); if (list) list.push(folder); else map.set(key, [folder]) }
    return map
  }, [folders])
  const filesByFolder = useMemo(() => {
    const map = new Map<string | null, SharedFile[]>()
    for (const file of space.files) { const key = file.folderId === 'all' ? null : file.folderId; const list = map.get(key); if (list) list.push(file); else map.set(key, [file]) }
    return map
  }, [space.files])
  const fileById = useMemo(() => new Map([...space.files, ...space.trash].map((file) => [file.id, file])), [space.files, space.trash])
  const trashFolderById = useMemo(() => new Map(space.trashFolders.map((folder) => [folder.id, folder])), [space.trashFolders])

  const pathCache = useMemo(() => new Map<string, string>(), [folderById])
  const pathOf = useCallback((folderId: string | null): string => {
    if (!folderId || folderId === 'all') return summary.kind === 'drive' ? 'Saját meghajtó' : summary.name
    const cached = pathCache.get(folderId)
    if (cached) return cached
    const folder = folderById.get(folderId)
    const value = folder ? `${pathOf(folder.parentId ?? null)} / ${folder.name}` : ''
    pathCache.set(folderId, value)
    return value
  }, [folderById, pathCache, summary])

  // The current folder disappeared (deleted elsewhere / bad URL): go to the root.
  const currentFolder = nav.folderId ? folderById.get(nav.folderId) : undefined
  const rootName = summary.kind === 'drive' ? 'Saját meghajtó' : summary.name
  useEffect(() => { if (nav.folderId && !space.remoteLoading && !currentFolder) setNav({ section: 'drive', folderId: null }) }, [nav.folderId, currentFolder, space.remoteLoading, setNav])

  const breadcrumb = useMemo(() => {
    const trail: Folder[] = []
    for (let cursor = currentFolder; cursor; cursor = cursor.parentId ? folderById.get(cursor.parentId) : undefined) trail.unshift(cursor)
    return trail
  }, [currentFolder, folderById])

  // ---- What is on screen ----------------------------------------------------
  const searching = query.trim().length > 0
  const { shownFolders, shownFiles, showLocation } = useMemo(() => {
    let outFolders: Folder[] = []
    let outFiles: SharedFile[] = []
    let location = false
    if (searching) {
      const needle = fold(query.trim())
      const pool = nav.section === 'trash' ? { folders: space.trashFolders, files: space.trash } : { folders, files: space.files }
      outFolders = pool.folders.filter((folder) => fold(folder.name).includes(needle))
      outFiles = pool.files.filter((file) => fold(file.name).includes(needle))
      location = true
    } else if (nav.section === 'drive') {
      outFolders = childFolders.get(nav.folderId) ?? []
      outFiles = filesByFolder.get(nav.folderId) ?? []
    } else if (nav.section === 'starred') {
      outFolders = folders.filter((folder) => folder.starred)
      outFiles = space.files.filter((file) => file.starred)
      location = true
    } else if (nav.section === 'recent') {
      outFiles = [...space.files].sort((a, b) => (b.updatedAt ?? b.uploadedAt) - (a.updatedAt ?? a.uploadedAt)).slice(0, 200)
      location = true
      return { shownFolders: [], shownFiles: outFiles, showLocation: location }
    } else if (nav.section === 'trash') {
      outFolders = space.trashFolders
      outFiles = space.trash
    }
    const direction = sortDesc ? -1 : 1
    const byName = (a: string, b: string) => compareNames(a, b) * direction
    const sortedFolders = [...outFolders].sort((a, b) => (sortKey === 'modified' ? ((a.updatedAt ?? 0) - (b.updatedAt ?? 0)) * direction || byName(a.name, b.name) : byName(a.name, b.name)))
    const sortedFiles = [...outFiles].sort((a, b) => sortKey === 'size' ? (a.sizeBytes - b.sizeBytes) * direction : sortKey === 'modified' ? ((a.updatedAt ?? a.uploadedAt) - (b.updatedAt ?? b.uploadedAt)) * direction : byName(a.name, b.name))
    return { shownFolders: sortedFolders, shownFiles: sortedFiles, showLocation: location }
  }, [searching, query, nav, space.trashFolders, space.trash, space.files, folders, childFolders, filesByFolder, sortKey, sortDesc])

  const orderedKeys = useMemo(() => [...shownFolders.map((folder) => folderKey(folder.id)), ...shownFiles.map((file) => fileKey(file.id))], [shownFolders, shownFiles])
  const inTrash = nav.section === 'trash'

  const resolve = useCallback((key: string): Item | null => {
    const id = key.slice(2)
    if (key.startsWith('d:')) { const folder = folderById.get(id) ?? trashFolderById.get(id); return folder ? { kind: 'folder', folder } : null }
    const file = fileById.get(id)
    return file ? { kind: 'file', file } : null
  }, [folderById, trashFolderById, fileById])
  const itemName = useCallback((key: string) => { const item = resolve(key); return item ? (item.kind === 'folder' ? item.folder.name : item.file.name) : '' }, [resolve])
  // Trash rows: where the item was and when it was deleted.
  const trashNote = useCallback((folderId: string | null, deletedAt?: number) => `${pathOf(folderId)} · törölve ${formatDate(deletedAt)}`, [pathOf])
  const selection = useMemo(() => {
    const ids: string[] = []
    const folderIds: string[] = []
    for (const key of selected) (key.startsWith('d:') ? folderIds : ids).push(key.slice(2))
    return { ids, folderIds, count: selected.size }
  }, [selected])

  // ---- Actions ---------------------------------------------------------------
  const run = useCallback(async (work: () => Promise<unknown>, done?: string) => {
    try { await work(); if (done) notify(done) } catch (error) { fail(error) } finally { void sync() }
  }, [notify, fail, sync])

  /** Move keys from `from` (default: this space) into a folder of `to` (default: this space). */
  const moveKeys = useCallback(async (keys: string[], targetFolderId: string | null, to: string = token, from: string = token) => {
    const { ids, folderIds } = splitKeys(keys.filter((key) => from !== to || key !== (targetFolderId ? folderKey(targetFolderId) : '')))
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
  const moveTo = useCallback((keys: string[], targetFolderId: string | null, to?: string) => { void moveKeys(keys, targetFolderId, to).catch(() => {}) }, [moveKeys])
  const paste = useCallback(() => {
    if (!clipboard) return
    const { token: from, keys } = clipboard
    setClipboard(null)
    void moveKeys(keys, nav.folderId, token, from).catch(() => {})
  }, [clipboard, setClipboard, moveKeys, nav.folderId, token])

  const openItem = useCallback((item: Item) => {
    if (item.kind === 'folder') { if (!inTrash) setNav({ section: 'drive', folderId: item.folder.id }); return }
    if (!inTrash) setViewerId(item.file.id)
  }, [inTrash, setNav])

  const download = useCallback((keys: string[]) => {
    const items = keys.map(resolve).filter((item): item is Item => item !== null)
    if (items.length === 1 && items[0].kind === 'file') { downloadFile(items[0].file); return }
    const ids = items.flatMap((item) => (item.kind === 'file' ? [item.file.id] : []))
    const folderIds = items.flatMap((item) => (item.kind === 'folder' ? [item.folder.id] : []))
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
    void run(() => Promise.all(items.map((item) => (item.kind === 'folder' ? updateFolder(token, item.folder.id, { starred: star }) : updateFile(token, item.file.id, { starred: star })))), star ? 'Csillagozva' : 'Csillag eltávolítva')
  }, [resolve, run, token])


  const trashKeys = useCallback((keys: string[]) => {
    if (keys.length === 0) return
    const { ids, folderIds } = splitKeys(keys)
    setSelected(new Set())
    void (async () => {
      try {
        await trashItems(token, ids, folderIds)
        notify(`${keys.length} elem a kukába került`, { action: { label: 'Visszavonás', onClick: () => { setToast(null); void run(() => restoreItems(token, ids, folderIds), 'Visszaállítva') } } })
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
    setDialog({ type: 'share', target: item.kind === 'folder' ? { kind: 'folder', id: item.folder.id, name: item.folder.name } : { kind: 'file', id: item.file.id, name: item.file.name } })
  }, [])

  // ---- Uploads: plain files and whole folder trees ---------------------------
  // ---- Folder uploads in batches ---------------------------------------------
  // A drop of many folders goes a few top-level folders at a time: their folders are created in one
  // request, their files upload, and only then the next batch starts. The panel shows where it is.
  const [preparing, setPreparing] = useState<string | null>(null)
  const ensureFolders = useCallback(async (paths: string[], baseFolderId: string | null): Promise<Map<string, string | null>> => {
    const ensured = new Map<string, string | null>([['', baseFolderId]])
    if (paths.length === 0) return ensured
    const allPaths = new Set<string>()
    for (const path of paths) { const parts = path.split('/'); for (let depth = 1; depth <= parts.length; depth += 1) allPaths.add(parts.slice(0, depth).join('/')) }
    try {
      const { folders: map } = await createFolderTree(token, baseFolderId, paths)
      // The server answers with NFC-normalised, trimmed keys; look ours up the same way.
      const norm = (path: string) => path.split('/').map((part) => part.normalize('NFC').trim()).join('/')
      for (const path of allPaths) ensured.set(path, map[norm(path)] ?? null)
      return ensured
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error
    }
    // Older server without the tree endpoint: one folder at a time.
    const same = (x: string, y: string) => x.normalize('NFC').trim() === y.normalize('NFC').trim()
    let known = (await listFolders(token)).map((folder) => ({ id: folder.id, name: folder.name, parentId: folder.parentId ?? null }))
    for (const path of [...allPaths].sort((x, y) => x.split('/').length - y.split('/').length)) {
      const parts = path.split('/')
      const parentId = ensured.get(parts.slice(0, -1).join('/')) ?? null
      const name = parts[parts.length - 1]
      const hit = known.find((folder) => folder.parentId === parentId && same(folder.name, name))
      if (hit) { ensured.set(path, hit.id); continue }
      try {
        const created = (await createFolder(token, name, parentId)).folder
        known.push({ id: created.id, name: created.name, parentId })
        ensured.set(path, created.id)
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'FOLDER_EXISTS') throw error
        known = (await listFolders(token)).map((folder) => ({ id: folder.id, name: folder.name, parentId: folder.parentId ?? null }))
        const again = known.find((folder) => folder.parentId === parentId && same(folder.name, name))
        if (!again) throw error
        ensured.set(path, again.id)
      }
    }
    return ensured
  }, [token])

  const uploadTree = useCallback(async (entries: TreeFile[], baseFolderId: string | null) => {
    if (entries.length === 0) return
    // One group per top-level folder; loose files form their own group.
    const groups = new Map<string, TreeFile[]>()
    for (const entry of entries) { const key = entry.dirs[0] ?? ''; const list = groups.get(key); if (list) list.push(entry); else groups.set(key, [entry]) }
    const keys = [...groups.keys()]
    const folderCount = keys.filter(Boolean).length
    const run = space.uploadRun()
    const fmt = (value: number) => value.toLocaleString('hu-HU')
    try {
      for (let start = 0; start < keys.length; start += FOLDER_BATCH) {
        if (space.uploadRun() !== run) break
        const batch = keys.slice(start, start + FOLDER_BATCH).flatMap((key) => groups.get(key) ?? [])
        if (folderCount > FOLDER_BATCH) setPreparing(`Mappák: ${fmt(Math.min(start + 1, folderCount))}–${fmt(Math.min(start + FOLDER_BATCH, folderCount))} / ${fmt(folderCount)}`)
        else if (folderCount > 0) setPreparing('Mappák létrehozása…')
        const paths = [...new Set(batch.map((entry) => entry.dirs.join('/')))].filter(Boolean)
        const ensured = await ensureFolders(paths, baseFolderId)
        if (space.uploadRun() !== run) break
        if (paths.length > 0) void sync()
        const byFolder = new Map<string | null, File[]>()
        for (const entry of batch) { const target = ensured.get(entry.dirs.join('/')) ?? baseFolderId; const list = byFolder.get(target); if (list) list.push(entry.file); else byFolder.set(target, [entry.file]) }
        for (const [folderId, files] of byFolder) space.addFiles(files, folderId)
        if (start + FOLDER_BATCH < keys.length) await space.whenIdle()
      }
    } catch (error) { fail(error) } finally { setPreparing(null) }
  }, [ensureFolders, sync, fail, space])

  const uploadTarget = nav.section === 'drive' && !searching ? nav.folderId : null

  // Ctrl+V / Cmd+V: files copied in Explorer or Finder (or a screenshot) upload into the open folder.
  const pasteTarget = useRef<{ enabled: boolean; folderId: string | null }>({ enabled: false, folderId: null })
  pasteTarget.current = { enabled: nav.section === 'drive' && !searching, folderId: uploadTarget }
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const transfer = event.clipboardData
      if (!transfer || !Array.from(transfer.types).includes('Files')) return
      const target = event.target as HTMLElement | null
      if (target?.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return
      event.preventDefault()
      if (!pasteTarget.current.enabled) { notify('Beillesztéshez nyisd meg a meghajtót vagy egy mappát'); return }
      const folderId = pasteTarget.current.folderId
      void collectDropped(transfer).then((entries) => {
        // A screenshot arrives as "image.png": give it a name that will still make sense later.
        const now = new Date(); const pad = (value: number) => String(value).padStart(2, '0')
        const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`
        const isShot = (entry: TreeFile) => entry.dirs.length === 0 && /^image\.(png|jpe?g|gif|webp)$/i.test(entry.file.name)
        const shots = entries.filter(isShot).length
        let shot = 0
        const named = entries.map((entry) => {
          if (!isShot(entry)) return entry
          shot += 1
          const name = `Beillesztett kép ${stamp}${shots > 1 ? ` (${shot})` : ''}.${entry.file.name.split('.').pop()}`
          return { ...entry, file: new File([entry.file], name, { type: entry.file.type, lastModified: Date.now() }) }
        })
        if (named.length > 0) void uploadTree(named, folderId)
      })
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [uploadTree, notify])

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
    if (single) entries.push({ label: 'Megnyitás', icon: Eye, onSelect: () => openItem(single), shortcut: single.kind === 'file' ? 'Space' : '↵' })
    entries.push({ label: items.length > 1 || single?.kind === 'folder' ? 'Letöltés ZIP-ben' : 'Letöltés', icon: Download, onSelect: () => download(keys) })
    if (single && isOwner) entries.push({ label: 'Megosztás linkkel', icon: Link2, onSelect: () => startShare(single) })
    if (single?.kind === 'folder' && isOwner) entries.push({ label: 'Fájlkérő link…', icon: Inbox, onSelect: () => setDialog({ type: 'request', folder: { id: single.folder.id, name: single.folder.name } }) })
    entries.push('separator')
    if (single) entries.push({ label: 'Átnevezés', icon: Pencil, onSelect: () => setDialog({ type: 'rename', item: single }), shortcut: 'F2' })
    entries.push({ label: 'Áthelyezés…', icon: FolderInput, onSelect: () => setDialog({ type: 'move', keys }) })
    entries.push({ label: allStarred ? 'Csillag eltávolítása' : 'Csillagozás', icon: allStarred ? StarOff : Star, onSelect: () => toggleStar(keys), shortcut: 'S' })
    if (!inTrash && isOwner && !searching) entries.push({ label: 'Kivágás', icon: Scissors, onSelect: () => { setCut(keys); notify(`${keys.length} elem kivágva · ${K.mod}V a beillesztéshez`) }, shortcut: `${K.mod}X` })
    if (searching || nav.section !== 'drive') {
      const first = single
      if (first) entries.push({ label: 'Ugrás a helyére', icon: FolderInput, onSelect: () => setNav({ section: 'drive', folderId: first.kind === 'folder' ? first.folder.parentId ?? null : (first.file.folderId === 'all' ? null : first.file.folderId) }, keys[0]) })
    }
    entries.push({ label: 'Részletek', icon: Info, onSelect: () => setDetails(true), shortcut: 'I' })
    entries.push('separator', { label: 'Kukába helyezés', icon: Trash2, danger: true, onSelect: () => trashKeys(keys), shortcut: K.del })
    return entries
  }, [resolve, inTrash, restoreKeys, openItem, download, isOwner, startShare, toggleStar, searching, nav.section, setNav, trashKeys, K.mod, notify, setDetails])

  const createEntries = useMemo<MenuEntry[]>(() => [
    { label: 'Új mappa', icon: FolderPlus, onSelect: () => setDialog({ type: 'newFolder' }), shortcut: `${K.shift}N` },
    'separator',
    { label: 'Fájlok feltöltése', icon: Upload, onSelect: () => fileInput.current?.click(), shortcut: 'U' },
    { label: 'Mappa feltöltése', icon: FolderUp, onSelect: () => folderInput.current?.click() },
    ...(pending > 0 && isOwner ? ['separator' as const, { label: `Beillesztés ide (${pending})`, icon: FolderInput, shortcut: `${K.mod}V`, onSelect: paste }] : []),
    ...(isOwner ? ['separator' as const, { label: 'Fájlkérő link ide…', icon: Inbox, onSelect: () => setDialog({ type: 'request', folder: { id: nav.folderId, name: currentFolder?.name ?? rootName } }) }] : []),
  ], [pending, paste, K.mod, nav.folderId, run, token, isOwner, currentFolder, rootName])

  // ---- Delegated pointer/keyboard handling: no per-item closures --------------
  const keyFromEvent = (event: { target: EventTarget }) => (event.target as HTMLElement).closest<HTMLElement>('[data-key]')?.dataset.key ?? null

  const selectWith = useCallback((key: string, event: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
    setSelected((current) => {
      if (event.shiftKey && anchorRef.current) {
        const from = orderedKeys.indexOf(anchorRef.current)
        const to = orderedKeys.indexOf(key)
        if (from >= 0 && to >= 0) return new Set(orderedKeys.slice(Math.min(from, to), Math.max(from, to) + 1))
      }
      anchorRef.current = key
      if (event.metaKey || event.ctrlKey) { const next = new Set(current); if (next.has(key)) next.delete(key); else next.add(key); return next }
      return new Set([key])
    })
  }, [orderedKeys])

  const onContentClick = (event: React.MouseEvent) => {
    if (marqueeDone.current) { marqueeDone.current = false; return }
    if (longPressed.current) { longPressed.current = false; return }
    const key = keyFromEvent(event)
    if (!key) { if (event.target === event.currentTarget || (event.target as HTMLElement).dataset.surface) setSelected(new Set()); return }
    const action = (event.target as HTMLElement).closest<HTMLElement>('[data-action]')?.dataset.action
    if (action === 'menu') {
      const keys = selected.has(key) ? [...selected] : [key]
      if (!selected.has(key)) setSelected(new Set([key]))
      const rect = (event.target as HTMLElement).closest('button')!.getBoundingClientRect()
      setMenu({ at: { x: rect.right - 224, y: rect.bottom + 4 }, entries: itemEntries(keys) })
      return
    }
    if (action === 'toggle') { selectWith(key, { shiftKey: event.shiftKey, metaKey: true, ctrlKey: false }); return }
    // Touch: a tap opens (like a phone file manager) unless a selection is in progress.
    if (compact && selected.size === 0 && !event.shiftKey) { const item = resolve(key); if (item) openItem(item); return }
    // With a selection in progress a plain click adds/removes, so several items can be picked without Ctrl.
    // Clicking the only selected item again clears it.
    if (selected.size > 0 && !event.shiftKey) { selectWith(key, { shiftKey: false, metaKey: true, ctrlKey: false }); return }
    selectWith(key, event)
  }
  const onContentDoubleClick = (event: React.MouseEvent) => { const key = keyFromEvent(event); const item = key ? resolve(key) : null; if (item) openItem(item) }
  const onContentContextMenu = (event: React.MouseEvent) => {
    event.preventDefault()
    // A touch long press selects instead (see startLongPress); the ⋮ button has the menu.
    if (compact && lastPointer.current !== 'mouse') return
    const key = keyFromEvent(event)
    if (!key) { if (!inTrash && nav.section === 'drive') setMenu({ at: { x: event.clientX, y: event.clientY }, entries: createEntries }); return }
    const keys = selected.has(key) ? [...selected] : [key]
    if (!selected.has(key)) { setSelected(new Set([key])); anchorRef.current = key }
    setMenu({ at: { x: event.clientX, y: event.clientY }, entries: itemEntries(keys) })
  }

  // Internal drag (move) and external drag (upload) share the drop handlers.
  const onDragStart = (event: React.DragEvent) => {
    const key = keyFromEvent(event)
    if (!key || inTrash) { event.preventDefault(); return }
    const keys = selected.has(key) ? [...selected] : [key]
    if (!selected.has(key)) setSelected(new Set([key]))
    event.dataTransfer.setData(ITEMS_MIME, JSON.stringify(keys))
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
    if (!internal && !external) return
    if (inTrash) return
    const target = dropFolderOf(event)
    if (internal && target === undefined) { setDropKey(null); return }
    event.preventDefault()
    event.dataTransfer.dropEffect = internal ? 'move' : 'copy'
    setDropKey(target === undefined ? null : target === null ? 'root' : folderKey(target))
    if (external) setDragOver(true)
  }
  const onDragLeave = (event: React.DragEvent) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) { setDragOver(false); setDropKey(null) } }
  const onDrop = async (event: React.DragEvent) => {
    event.preventDefault()
    setDragOver(false)
    setDropKey(null)
    const target = dropFolderOf(event)
    const raw = event.dataTransfer.getData(ITEMS_MIME)
    if (raw) {
      if (target === undefined) return
      const dragged = JSON.parse(raw) as string[]
      if (target && dragged.includes(folderKey(target))) { if (dragged.length === 1) notify('Mappa nem helyezhető saját magába.', { tone: 'error' }); }
      const keys = dragged.filter((key) => key !== (target ? folderKey(target) : ''))
      const ids = keys.filter((key) => key.startsWith('f:')).map((key) => key.slice(2))
      const folderIds = keys.filter((key) => key.startsWith('d:')).map((key) => key.slice(2))
      if (ids.length + folderIds.length === 0) return
      setSelected(new Set())
      void run(() => moveItems(token, ids, folderIds, target), `${ids.length + folderIds.length} elem áthelyezve`)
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

  // Global shortcuts (ignored while typing or when a dialog/viewer is open).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement
      if (dialog || viewerId || menu || target.closest('input, textarea, select, [role=dialog], [role=menu]')) return
      // Space/Enter on a focused control belong to that control.
      if ((event.key === ' ' || event.key === 'Enter') && target.closest('button, a, summary') && !target.closest('[data-key]')) return
      const mod = event.metaKey || event.ctrlKey
      const keys = [...selected]
      const lower = event.key.toLowerCase()
      const goUp = () => {
        if (nav.section !== 'drive' || !nav.folderId) return
        const parent = folderById.get(nav.folderId)?.parentId ?? null
        setNav({ section: 'drive', folderId: parent }, folderKey(nav.folderId))
      }
      // Only keys the browser itself does not use: no ⌘/Ctrl+letter/number combos that open, find, switch tabs or scroll.
      if (mod && event.key === 'Backspace' && keys.length === 0) return
      if (event.key === '?' ) { event.preventDefault(); setDialog({ type: 'shortcuts' }); return }
      // Quick Look: Space previews the selected file.
      if (event.key === ' ' && !mod) {
        const item = keys.length > 0 ? resolve(anchorRef.current && selected.has(anchorRef.current) ? anchorRef.current : keys[0]) : null
        // Without a previewable selection Space keeps scrolling the page.
        if (item?.kind === 'file' && !inTrash) { event.preventDefault(); setViewerId(item.file.id) }
        return
      }
      if (mod && lower === 'x' && keys.length > 0 && !inTrash && isOwner) { event.preventDefault(); setCut(keys); notify(`${keys.length} elem kivágva · ${K.mod}V a beillesztéshez`); return }
      if (mod && lower === 'v' && pending > 0 && isOwner && nav.section === 'drive' && !searching) {
        event.preventDefault()
        paste()
        return
      }
      if (!mod && !event.altKey && lower === 'i' && !event.shiftKey) { setDetails((value) => !value); return }
      if (!mod && !event.altKey && lower === 'v' && !event.shiftKey) { const value = view === 'list' ? 'grid' : 'list'; withTransition(() => setView(value)); window.localStorage.setItem('vz-view', value); return }
      if (event.key === 'Backspace' && keys.length === 0) { event.preventDefault(); goUp(); return }
      const arrows: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1 }
      if (event.key in arrows && !mod && !event.altKey && selected.size > 0 && orderedKeys.length > 0 && !(view === 'list' && (event.key === 'ArrowLeft' || event.key === 'ArrowRight'))) {
        event.preventDefault()
        const from = anchorRef.current ? orderedKeys.indexOf(anchorRef.current) : -1
        let step = arrows[event.key]
        // In the grid, up/down jump a whole row.
        if (view === 'grid' && (event.key === 'ArrowDown' || event.key === 'ArrowUp') && from >= 0) {
          const current = document.querySelector<HTMLElement>(`[data-key="${CSS.escape(orderedKeys[from])}"]`)
          const columns = current?.parentElement ? Math.max(1, Math.round(current.parentElement.clientWidth / (current.offsetWidth + 10))) : 1
          step *= columns
        }
        const next = orderedKeys[Math.max(0, Math.min(orderedKeys.length - 1, from < 0 ? 0 : from + step))]
        if (event.shiftKey && anchorRef.current) {
          const anchorIndex = orderedKeys.indexOf(anchorRef.current)
          setSelected((current) => new Set([...current, ...orderedKeys.slice(Math.min(anchorIndex, orderedKeys.indexOf(next)), Math.max(anchorIndex, orderedKeys.indexOf(next)) + 1)]))
        } else setSelected(new Set([next]))
        anchorRef.current = next
        focusKey(next)
        return
      }
      if (mod && event.key.toLowerCase() === 'a') { event.preventDefault(); setSelected(new Set(orderedKeys)) }
      else if (event.key === 'Escape') { setSelected(new Set()); setCut([]) }
      else if ((event.key === 'Delete' || event.key === 'Backspace') && keys.length > 0) { event.preventDefault(); if (inTrash) setDialog({ type: 'purge', keys }); else trashKeys(keys) }
      // preventDefault: otherwise the same keypress "clicks" the viewer's freshly focused close button.
      else if (event.key === 'Enter' && keys.length === 1) { event.preventDefault(); const item = resolve(keys[0]); if (item) openItem(item) }
      else if (event.key === 'F2' && keys.length === 1 && !inTrash) { event.preventDefault(); const item = resolve(keys[0]); if (item) setDialog({ type: 'rename', item }) }
      else if (event.key === '/') { event.preventDefault(); searchRef.current?.focus() }
      else if (!mod && event.key.toLowerCase() === 's' && keys.length > 0 && !inTrash) toggleStar(keys)
      else if (!mod && event.shiftKey && event.key.toLowerCase() === 'n' && !inTrash) setDialog({ type: 'newFolder' })
      else if (!mod && event.key.toLowerCase() === 'u' && !inTrash) fileInput.current?.click()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [dialog, viewerId, menu, orderedKeys, selected, inTrash, trashKeys, resolve, openItem, toggleStar, view, focusKey, nav, folderById, setNav, cut, isOwner, notify, K.mod, searching, run, token, setDetails, pending, paste])

  // "Ugrás a helyére": select and show the item once the target folder has rendered.
  useEffect(() => {
    const key = revealRef.current
    if (!key || !orderedKeys.includes(key)) return
    revealRef.current = null
    setSelected(new Set([key]))
    anchorRef.current = key
    window.requestAnimationFrame(() => focusKey(key))
  }, [orderedKeys, focusKey])

  // ---- Alt peek: hold Alt over an image (or with one selected) for a large preview ----
  const hoverRef = useRef<string | null>(null)
  const altRef = useRef(false)
  const [peek, setPeek] = useState<{ file: SharedFile; anchor: DOMRect; x?: number } | null>(null)
  const pointerX = useRef<number | undefined>(undefined)
  const showPeek = useCallback((key: string | null) => {
    const item = key ? resolve(key) : null
    const element = key ? document.querySelector<HTMLElement>(`[data-key="${CSS.escape(key)}"]`) : null
    if (!item || item.kind !== 'file' || !element || !(item.file.kind === 'image' || item.file.kind === 'video') || !(item.file.thumbnailUrl || item.file.src)) { setPeek(null); return }
    setPeek((current) => current?.file.id === item.file.id ? current : { file: item.file, anchor: element.getBoundingClientRect(), x: pointerX.current })
  }, [resolve])
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      if (event.key !== 'Alt' || event.repeat || dialog || viewerId) return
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
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); window.removeEventListener('blur', reset); window.removeEventListener('scroll', reset) }
  }, [showPeek, selected, dialog, viewerId])
  const onContentPointerOver = (event: React.PointerEvent) => {
    if (event.pointerType !== 'mouse') return
    pointerX.current = event.clientX
    const key = keyFromEvent(event)
    if (key === hoverRef.current) return
    hoverRef.current = key
    if (altRef.current || event.altKey) { altRef.current = true; showPeek(key) }
  }
  const onContentPointerLeave = () => { hoverRef.current = null; setPeek(null) }

  // ---- Marquee (rubber-band) selection: drag on the empty area -----------------
  const [marquee, setMarquee] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const marqueeDone = useRef(false)
  const gridRef = useRef<HTMLDivElement>(null)
  // Phone layout: a long press selects (the checkboxes then appear), like a phone's file manager.
  const longPressed = useRef(false)
  const lastPointer = useRef('mouse')
  const startLongPress = (event: React.PointerEvent) => {
    const key = keyFromEvent(event)
    if (!key || (event.target as HTMLElement).closest('[data-action], button')) return
    const x0 = event.clientX
    const y0 = event.clientY
    const cleanup = () => { window.clearTimeout(timer); window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', cleanup); window.removeEventListener('pointercancel', cleanup) }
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

  const onContentPointerDown = (event: React.PointerEvent) => {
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
      const left = Math.min(startX, x); const top = Math.min(startY, y)
      const width = Math.abs(x - startX); const height = Math.abs(y - startY)
      if (!active && width < 5 && height < 5) return
      active = true
      setMarquee({ left: left - window.scrollX, top: top - window.scrollY, width, height })
      const hits = new Set(base)
      for (const element of gridRef.current?.querySelectorAll<HTMLElement>('[data-key]') ?? []) {
        const rect = element.getBoundingClientRect()
        const intersects = rect.right > left - window.scrollX && rect.left < left - window.scrollX + width && rect.bottom > top - window.scrollY && rect.top < top - window.scrollY + height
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

  // ---- Viewer -----------------------------------------------------------------
  const viewerFiles = shownFiles
  const viewerIndex = viewerId ? viewerFiles.findIndex((file) => file.id === viewerId) : -1
  const viewerFile = viewerIndex >= 0 ? viewerFiles[viewerIndex] : viewerId ? fileById.get(viewerId) : undefined

  // ---- Render -------------------------------------------------------------------
  const sectionTitle = searching ? 'Keresés' : nav.section === 'drive' ? (currentFolder?.name ?? (summary.kind === 'drive' ? 'Saját meghajtó' : summary.name)) : { starred: 'Csillagozott', recent: 'Legutóbbiak', shared: 'Megosztott linkek', activity: 'Napló', trash: 'Kuka', drive: '' }[nav.section]
  const eyebrow = summary.kind === 'vault' ? 'Védett mappa' : null
  const totalShown = shownFolders.length + shownFiles.length
  const selectedBytes = useMemo(() => [...selected].reduce((sum, key) => sum + (key.startsWith('f:') ? fileById.get(key.slice(2))?.sizeBytes ?? 0 : 0), 0), [selected, fileById])
  const setSort = (key: SortKey) => {
    if (key === sortKey) setSortDesc((value) => !value)
    else { setSortKey(key); setSortDesc(key !== 'name'); window.localStorage.setItem('vz-sort', key) }
  }
  const setViewPref = (value: 'grid' | 'list') => { setView(value); window.localStorage.setItem('vz-view', value) }

  const newButton = <button onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setMenu({ at: { x: rect.left, y: rect.bottom + 6 }, entries: createEntries }) }} className="vz-btn vz-btn-orange w-full justify-between"><span className="flex items-center gap-2"><Plus className="size-4" strokeWidth={2.25} /> Új</span></button>

  const sidebar = <Sidebar spaces={spaces} activeToken={token} section={nav.section} isOwner={isOwner} usage={usage}
    onSection={(section) => { const drive = spaces.find((item) => item.kind === 'drive'); if (summary.kind !== 'drive' && drive) onSpace(drive.token, { section, folderId: null }); else setNav({ section, folderId: null }) }}
    onSpace={(next) => { if (next !== token) onSpace(next, { section: 'drive', folderId: null }); else setNav({ section: 'drive', folderId: null }) }}
    onLock={onLock} onLogout={onLogout} newButton={newButton}
    onNewVault={isOwner && onSpacesChanged ? () => setDialog({ type: 'vault', vault: null }) : undefined}
    onVaultSettings={isOwner && onSpacesChanged ? (vault) => setDialog({ type: 'vault', vault }) : undefined}
    onDropItems={isOwner && !inTrash ? (to, keys) => { setSelected(new Set()); if (spaces.find((item) => item.token === to)?.locked) setDialog({ type: 'move', keys, place: to }); else moveTo(keys, null, to) } : undefined} />

  const sortIcon = (key: SortKey) => sortKey === key ? (sortDesc ? <ArrowDown className="size-3" /> : <ArrowUp className="size-3" />) : null

  // Closing the tab mid-upload: ask first (paused uploads survive a reload anyway).
  const uploadsRunning = space.queue.some((item) => ['queued', 'preparing', 'uploading', 'finalizing'].includes(item.status))
  useEffect(() => {
    if (!uploadsRunning) return
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault() }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [uploadsRunning])

  // Browser tab title follows the open folder / view.
  const tabTitle = searching ? `„${query.trim()}”` : nav.section === 'drive' ? (nav.folderId ? folderById.get(nav.folderId)?.name : undefined) ?? (summary.kind === 'drive' ? 'Saját meghajtó' : summary.name) : { starred: 'Csillagozott', recent: 'Legutóbbiak', shared: 'Megosztott linkek', activity: 'Napló', trash: 'Kuka', drive: '' }[nav.section]
  useEffect(() => { document.title = `${tabTitle} – vizitor tárhely` }, [tabTitle])

  // ---- Select all (header checkbox, toolbar button, ⌘/Ctrl+A) -----------------
  const allSelected = orderedKeys.length > 0 && orderedKeys.every((key) => selected.has(key))
  const someSelected = !allSelected && orderedKeys.some((key) => selected.has(key))
  const selectAll = useCallback(() => setSelected(new Set(orderedKeys)), [orderedKeys])
  const selectAllBox = <button type="button" role="checkbox" aria-checked={allSelected ? true : someSelected ? 'mixed' : false} aria-label={allSelected ? 'Kijelölés megszüntetése' : 'Összes kijelölése'} title={allSelected ? 'Kijelölés megszüntetése' : `Összes kijelölése (${K.mod}A)`}
    onClick={(event) => { event.preventDefault(); if (allSelected) setSelected(new Set()); else selectAll() }}
    className={`flex size-5 shrink-0 items-center justify-center rounded-md border transition ${allSelected || someSelected ? 'border-[#ff5c35] bg-[#ff5c35] text-[#1c1612]' : 'border-[#7d878e66] hover:border-[#ff5c35]'}`}>
    {allSelected ? <Check className="size-3.5" strokeWidth={3} /> : someSelected ? <Minus className="size-3.5" strokeWidth={3} /> : null}
  </button>

  // ---- Details panel target: the selection, else the open folder --------------
  const detailsTarget = useMemo<{ target: DetailsTarget; location: string | null; parent: string | null | undefined; item: Item | null } | null>(() => {
    if (!details) return null
    const keys = [...selected]
    const folderStats = (folderId: string | null) => {
      let files = 0, subfolders = 0, bytes = 0
      const stack: Array<string | null> = [folderId]
      while (stack.length) {
        const id = stack.pop()!
        for (const file of filesByFolder.get(id) ?? []) { files++; bytes += file.sizeBytes }
        for (const child of childFolders.get(id) ?? []) { subfolders++; stack.push(child.id) }
      }
      return { files, folders: subfolders, bytes }
    }
    if (keys.length > 1) {
      let bytes = 0
      for (const key of keys) { const item = resolve(key); if (item?.kind === 'file') bytes += item.file.sizeBytes; else if (item) bytes += folderStats(item.folder.id).bytes }
      return { target: { kind: 'many', count: keys.length, bytes }, location: null, parent: undefined, item: null }
    }
    const item = keys.length === 1 ? resolve(keys[0]) : null
    if (item?.kind === 'file') { const parent = item.file.folderId === 'all' ? null : item.file.folderId; return { target: { kind: 'file', file: item.file }, location: pathOf(parent), parent, item } }
    if (item?.kind === 'folder') { const parent = item.folder.parentId ?? null; return { target: { kind: 'folder', folder: item.folder, ...folderStats(item.folder.id) }, location: pathOf(parent), parent, item } }
    if (nav.section !== 'drive' || searching) return null
    const open = nav.folderId ? folderById.get(nav.folderId) : undefined
    const folder: Folder = open ?? { id: 'root', name: summary.kind === 'drive' ? 'Saját meghajtó' : summary.name, tone: '' }
    return { target: { kind: 'folder', folder, ...folderStats(nav.folderId) }, location: open ? pathOf(open.parentId ?? null) : null, parent: open ? open.parentId ?? null : undefined, item: open ? { kind: 'folder', folder: open } : null }
  }, [details, selected, resolve, filesByFolder, childFolders, pathOf, nav, searching, folderById, summary])
  const detailsLinks = useMemo(() => {
    if (!detailsTarget?.item || !isOwner) return null
    if (shares === null) return []
    const item = detailsTarget.item
    return shares.filter((link) => item.kind === 'file' ? link.kind === 'file' && link.targetId === item.file.id : link.kind === 'folder' && link.targetId === item.folder.id)
  }, [detailsTarget, shares, isOwner])
  const copyLink = useCallback(async (link: ShareLink) => { try { await navigator.clipboard.writeText(shareUrl(link.token)); notify('Link vágólapra másolva') } catch { window.prompt('Link másolása:', shareUrl(link.token)) } }, [notify])
  const detailsPanel = details ? (detailsTarget ? <DetailsPanel target={detailsTarget.target} location={detailsTarget.location} links={detailsLinks}
    onLocation={detailsTarget.parent !== undefined && (nav.section !== 'drive' || searching || (detailsTarget.parent ?? null) !== nav.folderId) ? () => setNav({ section: 'drive', folderId: detailsTarget.parent ?? null }, detailsTarget.item ? (detailsTarget.item.kind === 'file' ? fileKey(detailsTarget.item.file.id) : folderKey(detailsTarget.item.folder.id)) : undefined) : undefined}
    onShare={isOwner && detailsTarget.item && !inTrash ? () => startShare(detailsTarget.item!) : undefined} onCopy={copyLink} onClose={() => setDetails(false)} />
    : <div className="flex h-full flex-col"><header className="flex h-16 items-center justify-between border-b border-[#ffffff0d] px-5"><h2 className="vz-eyebrow">Részletek</h2><button onClick={() => setDetails(false)} aria-label="Részletek bezárása" className="flex size-8 items-center justify-center rounded-full text-[#7d878e] hover:bg-[#ffffff0d]"><X className="size-4" /></button></header><p className="p-5 text-sm text-[#7d878e]">Jelölj ki egy elemet.</p></div>) : null

  if (space.remoteError) return <main className="flex min-h-dvh items-center justify-center p-6 text-center"><div><h1 className="vz-title text-4xl">A tárhely nem érhető el</h1><button onClick={() => window.location.reload()} className="vz-btn vz-btn-orange mt-6">Újratöltés</button></div></main>

  return <div className="flex min-h-dvh bg-[#0c0e11] text-[#f1f1ec]">
    {/* Sidebar: fixed on desktop, drawer on mobile */}
    <aside className="sticky top-0 hidden h-dvh w-64 shrink-0 border-r border-[#ffffff0d] bg-[#0c0e11] lg:block">{sidebar}</aside>
    {drawer && <div className="fixed inset-0 z-50 lg:hidden" role="dialog" aria-modal="true" aria-label="Navigáció"><button aria-label="Bezárás" onClick={() => setDrawer(false)} className="absolute inset-0 bg-black/60" /><aside className="absolute inset-y-0 left-0 w-[min(18rem,85vw)] border-r border-[#ffffff12] bg-[#0c0e11] shadow-2xl">{sidebar}</aside></div>}

    <main className="min-w-0 flex-1" data-details={details || undefined} onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop}>
      {/* Top bar */}
      <header className="sticky top-0 z-30 border-b border-[#ffffff0d] bg-[#0c0e11]/90 backdrop-blur-xl">
        <div className="flex h-16 items-center gap-3 px-4 sm:px-6 lg:px-10">
          <button onClick={() => setDrawer(true)} aria-label="Menü" className="flex size-10 items-center justify-center rounded-[4px] text-[#a8aeb2] hover:bg-[#ffffff0a] lg:hidden"><Menu className="size-5" /></button>
          <label className="flex h-10 min-w-0 flex-1 items-center gap-3 rounded-[6px] border border-[#ffffff14] bg-[#111419] px-3.5 transition focus-within:border-[#ff5c3580] lg:max-w-xl">
            <Search className="size-4 shrink-0 text-[#7d878e]" />
            <input ref={searchRef} value={query} onChange={(event) => { setQuery(event.target.value); setSelected(new Set()) }} onKeyDown={(event) => {
              if (event.key === 'Escape') { event.preventDefault(); setQuery(''); event.currentTarget.blur() }
              else if ((event.key === 'ArrowDown' || event.key === 'Enter') && orderedKeys[0]) { event.preventDefault(); event.currentTarget.blur(); setSelected(new Set([orderedKeys[0]])); anchorRef.current = orderedKeys[0]; focusKey(orderedKeys[0]) }
            }} placeholder={inTrash ? 'Keresés a kukában' : 'Keresés a tárhelyen'} aria-label="Keresés" className="min-w-0 flex-1 bg-transparent text-sm outline-none focus-visible:outline-none placeholder:text-[#6b747b]" />
            {query ? <button onClick={() => setQuery('')} aria-label="Keresés törlése" className="-mr-2 flex size-10 shrink-0 items-center justify-center rounded-full text-[#7d878e] hover:text-[#f1f1ec] md:size-7"><X className="size-4" /></button> : <kbd className="hidden rounded-[3px] border border-[#ffffff1a] px-1.5 font-mono text-[0.625rem] text-[#7d878e] sm:block">/</kbd>}
          </label>
          <button onClick={() => setDialog({ type: 'shortcuts' })} aria-label="Billentyűparancsok" title="Billentyűparancsok (?)" className="ml-auto hidden size-10 items-center justify-center rounded-[6px] text-[#7d878e] transition hover:bg-[#ffffff0a] hover:text-[#f1f1ec] [@media(hover:hover)]:flex"><Keyboard className="size-[18px]" strokeWidth={1.75} /></button>
        </div>
      </header>

      <div className="px-4 pb-32 pt-8 sm:px-6 lg:px-10 lg:pt-12">
        {/* Heading */}
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div className="min-w-0">
            {eyebrow && <p className="vz-eyebrow mb-3">{eyebrow}</p>}
            <h1 className="vz-title truncate text-[clamp(2rem,4.2vw,3.4rem)]">{sectionTitle}</h1>
          </div>
          <div className="flex items-center gap-2">
            {inTrash && (space.trash.length + space.trashFolders.length > 0) && <button onClick={() => setDialog({ type: 'empty' })} className="vz-btn border-[#ffffff26] text-[#ff7a6b] hover:bg-[#ff5f5714]"><Trash2 className="size-4" /> Kuka ürítése</button>}
            {nav.section === 'drive' && !searching && <>
              {isOwner && <button onClick={() => setDialog({ type: 'request', folder: { id: nav.folderId, name: currentFolder?.name ?? rootName } })} aria-label="Fájlkérő link" title="Fájlkérő link: mások feltölthetnek ide" className="vz-btn vz-btn-ghost hidden px-3 md:inline-flex"><Inbox className="size-4" /></button>}
              <button onClick={() => setDialog({ type: 'newFolder' })} className="vz-btn vz-btn-ghost hidden sm:inline-flex"><FolderPlus className="size-4" /> Új mappa</button>
              <button onClick={() => fileInput.current?.click()} className="vz-btn vz-btn-orange hidden sm:inline-flex"><Upload className="size-4" /> Feltöltés</button>
            </>}
          </div>
        </div>

        {nav.section === 'activity' ? <ActivityView notify={notify} /> : nav.section === 'shared' ? <><RequestLinks requests={requests} pathOf={pathOf} onCopy={async (link) => { await copyText(requestUrl(link.token)); notify('Link vágólapra másolva') }} onRevoke={(link) => void run(async () => { await revokeRequest(link.spaceToken, link.id); refreshRequests() }, 'Link visszavonva')} onOpen={(link) => { if (link.spaceToken === token) setNav({ section: 'drive', folderId: link.folderId }); else onSpace(link.spaceToken, { section: 'drive', folderId: link.folderId }) }} currentToken={token} /><SharedLinks shares={shares} fileById={fileById} folderById={folderById} pathOf={pathOf} onCopy={async (link) => { try { await navigator.clipboard.writeText(shareUrl(link.token)); notify('Link vágólapra másolva') } catch { window.prompt('Link másolása:', shareUrl(link.token)) } }} onRevoke={(link) => void run(async () => { await revokeShare(token, link.id); refreshShares() }, 'Link visszavonva')} onOpen={(link) => {
          if (!link.targetId) return
          if (link.kind === 'folder') setNav({ section: 'drive', folderId: link.targetId })
          else { const file = fileById.get(link.targetId); setNav({ section: 'drive', folderId: file && file.folderId !== 'all' ? file.folderId : null }); window.setTimeout(() => setSelected(new Set([fileKey(link.targetId as string)])), 0) }
        }} /></> : <section aria-label="Fájlok" className={`vz-panel relative mt-8 ${selection.count > 0 ? 'mb-20' : ''}`}>
          {/* Window bar + column header stay visible while scrolling long lists. */}
          <div className="sticky top-16 z-20 rounded-t-[12px] bg-[#111419]">
          <div className="vz-bar flex items-center gap-4 rounded-t-[12px] px-3.5 py-2.5">
            <nav aria-label="Elérési út" className="vz-path flex min-w-0 flex-1 items-center gap-0.5 overflow-x-auto px-2 py-1 [scrollbar-width:none]">
              {nav.section === 'drive' && !searching ? <>
                <button data-crumb="root" onClick={() => setNav({ section: 'drive', folderId: null })} className={`shrink-0 rounded-[4px] px-1.5 py-0.5 transition hover:text-[#ff5c35] ${dropKey === 'root' ? 'bg-[#ff5c3526] text-[#ff5c35]' : ''}`}>{summary.kind === 'drive' ? 'meghajtó' : summary.name.toLowerCase()}</button>
                {breadcrumb.map((folder, index) => <span key={folder.id} className="flex shrink-0 items-center"><span className="mx-1 text-[#5c656c]">›</span><button data-crumb={folder.id} onClick={() => setNav({ section: 'drive', folderId: folder.id })} aria-current={index === breadcrumb.length - 1 ? 'page' : undefined} className={`rounded-[4px] px-1.5 py-0.5 transition hover:text-[#ff5c35] ${index === breadcrumb.length - 1 ? 'text-[#f1f1ec]' : ''} ${dropKey === folderKey(folder.id) ? 'bg-[#ff5c3526] text-[#ff5c35]' : ''}`}>{folder.name}</button></span>)}
              </> : <span className="truncate px-1.5">{searching ? `„${query.trim()}”` : sectionTitle.toLowerCase()}</span>}
            </nav>
            <button onClick={() => setDetails((value) => !value)} aria-label="Részletek" title="Részletek (I)" aria-pressed={details} className={`flex size-9 shrink-0 items-center justify-center rounded-[6px] border transition ${details ? 'border-[#ff5c3540] bg-[#ff5c351f] text-[#ff5c35]' : 'border-[#ffffff12] bg-[#0c0e11] text-[#7d878e] hover:text-[#f1f1ec]'}`}><Info className="size-4" /></button>
            <div className="flex shrink-0 rounded-[6px] border border-[#ffffff12] bg-[#0c0e11] p-0.5" role="group" aria-label="Nézet">
              <button onClick={() => setViewPref('list')} aria-label="Lista" title="Lista" aria-pressed={view === 'list'} className={`flex size-10 items-center justify-center rounded-[4px] transition md:size-8 ${view === 'list' ? 'bg-[#ff5c351f] text-[#ff5c35]' : 'text-[#7d878e] hover:text-[#f1f1ec]'}`}><List className="size-4" /></button>
              <button onClick={() => setViewPref('grid')} aria-label="Rács" title="Rács" aria-pressed={view === 'grid'} className={`flex size-10 items-center justify-center rounded-[4px] transition md:size-8 ${view === 'grid' ? 'bg-[#ff5c351f] text-[#ff5c35]' : 'text-[#7d878e] hover:text-[#f1f1ec]'}`}><Grid2X2 className="size-4" /></button>
            </div>
          </div>

          {view === 'list' && totalShown > 0 ? <div className="hidden h-[41px] grid-cols-[auto_minmax(0,1fr)_8.5rem_9rem_5.5rem_auto] items-center gap-4 border-b border-[#ffffff0d] px-6 text-[0.6875rem] uppercase tracking-[0.1em] text-[#7d878e] md:grid" role="row">
            {selectAllBox}<button onClick={() => setSort('name')} className="flex items-center gap-1.5 text-left uppercase hover:text-[#f1f1ec]">Név {sortIcon('name')}</button><span>Típus</span><button onClick={() => setSort('modified')} className="flex items-center gap-1.5 uppercase hover:text-[#f1f1ec]">Módosítva {sortIcon('modified')}</button><button onClick={() => setSort('size')} className="flex items-center justify-end gap-1.5 uppercase hover:text-[#f1f1ec]">Méret {sortIcon('size')}</button><span className="w-8" />
          </div> : <div className="flex h-[41px] items-center justify-end gap-3 border-b border-[#ffffff0d] px-4 text-[0.6875rem] uppercase tracking-[0.1em] text-[#7d878e]">
            {totalShown > 0 && <label className="mr-auto flex cursor-pointer items-center gap-2.5 pl-[7px] normal-case tracking-normal hover:text-[#f1f1ec]">{selectAllBox}<span className="text-[0.75rem]">Összes</span></label>}
            <span>Rendezés</span>
            {(['name', 'modified', 'size'] as const).map((key) => <button key={key} onClick={() => setSort(key)} className={`flex items-center gap-1 uppercase transition hover:text-[#f1f1ec] ${sortKey === key ? 'text-[#ff5c35]' : ''}`}>{{ name: 'Név', modified: 'Dátum', size: 'Méret' }[key]}{sortIcon(key)}</button>)}
          </div>}
          </div>

          {/* Content */}
          <div ref={gridRef} role="grid" aria-multiselectable="true" aria-label={sectionTitle} data-surface="true" data-selecting={selected.size > 0 || undefined} tabIndex={selected.size === 0 && totalShown > 0 ? 0 : -1} onFocus={(event) => { if (event.target === event.currentTarget && selected.size === 0 && orderedKeys[0]) { setSelected(new Set([orderedKeys[0]])); anchorRef.current = orderedKeys[0]; focusKey(orderedKeys[0]) } }} className="relative min-h-[50vh] select-none p-1.5 outline-none sm:p-2" onPointerDown={onContentPointerDown} onPointerOver={onContentPointerOver} onPointerLeave={onContentPointerLeave} onClick={onContentClick} onDoubleClick={onContentDoubleClick} onContextMenu={onContentContextMenu} onDragStart={onDragStart}>
            {space.remoteLoading ? <Skeleton view={view} /> : totalShown === 0 ? <EmptyState section={nav.section} searching={searching} onUpload={() => fileInput.current?.click()} onNewFolder={() => setDialog({ type: 'newFolder' })} /> : view === 'list' ? <div data-surface="true">
              {shownFolders.map((folder) => <ListRow key={folder.id} item={{ kind: 'folder', folder }} selected={selected.has(folderKey(folder.id))} dropTarget={dropKey === folderKey(folder.id)} draggable={!inTrash && !coarse} location={inTrash ? trashNote(folder.parentId ?? null, folder.deletedAt) : showLocation ? pathOf(folder.parentId ?? null) : undefined} />)}
              {shownFiles.map((file) => <ListRow key={file.id} item={{ kind: 'file', file }} selected={selected.has(fileKey(file.id))} draggable={!inTrash && !coarse} location={inTrash ? trashNote(file.folderId === 'all' ? null : file.folderId, file.deletedAt) : showLocation ? pathOf(file.folderId === 'all' ? null : file.folderId) : undefined} />)}
            </div> : <div data-surface="true" className="space-y-6 p-2">
              {shownFolders.length > 0 && <div data-surface="true"><p className="vz-eyebrow mb-3 px-1">Mappák</p><div data-surface="true" className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]">{shownFolders.map((folder) => <FolderCard key={folder.id} folder={folder} selected={selected.has(folderKey(folder.id))} dropTarget={dropKey === folderKey(folder.id)} draggable={!inTrash && !coarse} location={showLocation ? pathOf(folder.parentId ?? null) : undefined} />)}</div></div>}
              {shownFiles.length > 0 && <div data-surface="true"><p className="vz-eyebrow mb-3 px-1">Fájlok</p><div data-surface="true" className="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-2.5 sm:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]">{shownFiles.map((file) => <FileCard key={file.id} file={file} selected={selected.has(fileKey(file.id))} draggable={!inTrash && !coarse} location={showLocation ? pathOf(file.folderId === 'all' ? null : file.folderId) : undefined} />)}</div></div>}
            </div>}

            {dragOver && !inTrash && <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded-[10px] border-2 border-dashed border-[#ff5c35] bg-[#0c0e11d9]">
              <div className="text-center"><Upload className="mx-auto size-8 text-[#ff5c35]" /><p className="vz-title mt-4 text-2xl">Feltöltés ide</p><p className="mt-2 font-mono text-sm text-[#92969b]">{dropKey && dropKey !== 'root' ? folderById.get(dropKey.slice(2))?.name : (currentFolder?.name ?? 'meghajtó')}</p></div>
            </div>}
          </div>

          {/* Status bar */}
          <div className="flex items-center justify-between gap-3 rounded-b-[12px] border-t border-[#ffffff0d] bg-[#161a20] px-4 py-2 text-xs text-[#7d878e]">
            <span>{shownFolders.length > 0 && `${shownFolders.length} mappa · `}{shownFiles.length} fájl{shownFiles.length > 0 && ` · ${formatBytes(shownFiles.reduce((sum, file) => sum + file.sizeBytes, 0))}`}</span>
          </div>
        </section>}
      </div>

      {/* Mobile create button */}
      {!inTrash && nav.section !== 'shared' && nav.section !== 'activity' && <button tabIndex={selection.count > 0 ? -1 : undefined} aria-hidden={selection.count > 0 || undefined} onClick={(event) => { const rect = event.currentTarget.getBoundingClientRect(); setMenu({ at: { x: rect.right - 230, y: rect.top - 190 }, entries: createEntries }) }} aria-label="Új" data-away={selection.count > 0 || undefined} className="vz-fab fixed bottom-6 right-5 z-30 flex size-14 items-center justify-center rounded-full bg-[#ff5c35] text-[#1c1612] shadow-[0_12px_40px_-8px_#ff5c3580] sm:hidden" style={{ marginBottom: 'env(safe-area-inset-bottom)' }}><Plus className="size-6" strokeWidth={2.25} /></button>}
    </main>
    {/* Details: docked on wide screens, sliding sheet on smaller ones */}
    {details && <aside aria-label="Részletek" className="vz-details sticky top-0 hidden h-dvh w-80 shrink-0 border-l border-[#ffffff0d] bg-[#0e1014] xl:block">{detailsPanel}</aside>}
    {details && <div className="fixed inset-y-0 right-0 z-[55] w-[min(20rem,90vw)] border-l border-[#ffffff12] bg-[#0e1014] shadow-[0_0_60px_#000] xl:hidden vz-details-sheet">{detailsPanel}</div>}

    <input ref={fileInput} type="file" multiple className="sr-only" tabIndex={-1} onChange={(event) => { if (event.target.files?.length) void uploadTree(Array.from(event.target.files).map((file) => ({ file, dirs: [] })), uploadTarget); event.target.value = '' }} />
    <input ref={folderInput} type="file" multiple className="sr-only" tabIndex={-1} {...{ webkitdirectory: '', directory: '' }} onChange={(event) => { if (event.target.files?.length) void uploadTree(collectFromInput(event.target.files), uploadTarget); event.target.value = '' }} />
    <input ref={reselectInput} type="file" className="sr-only" tabIndex={-1} onChange={(event) => { const file = event.target.files?.[0]; const target = reselectTarget.current; reselectTarget.current = null; if (file && target) void space.reselectFile(target, file).catch(() => {}); event.target.value = '' }} />

    <UploadPanel preparing={preparing} items={space.queue} onCancel={space.cancelUpload} onRetry={space.retryUpload} onPause={space.pauseUpload} onResume={space.resumeUpload} onPauseAll={space.pauseAll} onResumeAll={space.resumeAll} onCancelAll={space.cancelAll} onReselect={(id) => { reselectTarget.current = id; reselectInput.current?.click() }} onClearFinished={() => space.queue.forEach((item) => space.cancelUpload(item.id))} />
    <ContextMenu at={menu?.at ?? null} entries={menu?.entries ?? []} onClose={() => setMenu(null)} />
    {selection.count > 0 && !viewerId && <div role="toolbar" aria-label="Kijelölt elemek" className={`vz-selbar fixed bottom-5 left-1/2 z-[60] flex -translate-x-1/2 items-center gap-0.5 rounded-full border border-[#ffffff14] bg-[#161a20f2] p-1.5 pl-2 shadow-[0_18px_50px_-12px_#000000cc] backdrop-blur-md lg:left-[calc(50%+8rem)] ${details ? 'xl:left-[calc(50%-2rem)]' : ''}`}>
      <button onClick={() => setSelected(new Set())} aria-label="Kijelölés megszüntetése" title="Kijelölés megszüntetése (Esc)" className="flex size-9 items-center justify-center rounded-full text-[#a8aeb2] transition hover:bg-[#ffffff0d] hover:text-[#f1f1ec]"><X className="size-4" /></button>
      <span className="whitespace-nowrap px-1.5 text-sm tabular-nums sm:px-2" title={selectedBytes > 0 ? formatBytes(selectedBytes) : undefined}><span className="text-[#ff5c35]">{selection.count}</span><span className="max-sm:sr-only"> kijelölve</span></span>
      <span className="mx-1 h-5 w-px bg-[#ffffff14] sm:mx-1.5" aria-hidden />
      {!allSelected && <ToolbarButton icon={ListChecks} label={`Összes kijelölése (${K.mod}A)`} onClick={selectAll} className="max-sm:hidden" />}
      {inTrash ? <>
        <ToolbarButton icon={RotateCcw} label="Visszaállítás" onClick={() => restoreKeys([...selected])} />
        <ToolbarButton icon={Trash2} label="Végleges törlés" danger onClick={() => setDialog({ type: 'purge', keys: [...selected] })} />
      </> : <>
        <ToolbarButton icon={Download} label="Letöltés" onClick={() => download([...selected])} />
        {isOwner && selection.count === 1 && <ToolbarButton icon={Link2} label="Megosztás" className="max-sm:hidden" onClick={() => { const item = resolve([...selected][0]); if (item) startShare(item) }} />}
        <ToolbarButton icon={FolderInput} label="Áthelyezés" onClick={() => setDialog({ type: 'move', keys: [...selected] })} />
        <ToolbarButton icon={Star} label="Csillagozás" className="max-sm:hidden" onClick={() => toggleStar([...selected])} />
        <ToolbarButton icon={Trash2} label="Kukába" danger onClick={() => trashKeys([...selected])} />
      </>}
      {/* Narrow screens: the rarer actions move into a menu so the bar fits 320 px. */}
      {!inTrash && <ToolbarButton icon={MoreHorizontal} label="Továbbiak" className="sm:hidden" onClick={(event) => {
        const rect = event.currentTarget.getBoundingClientRect()
        const keys = [...selected]
        setMenu({ at: { x: Math.max(8, rect.right - 232), y: rect.top - 12, above: true }, entries: [...(!allSelected ? [{ label: 'Összes kijelölése', icon: ListChecks, onSelect: selectAll }] : []), ...itemEntries(keys).filter((entry) => entry === 'separator' || !['Letöltés', 'Letöltés ZIP-ben', 'Áthelyezés…', 'Kukába helyezés'].includes(entry.label))].filter((entry, index, list) => entry !== 'separator' || (index > 0 && index < list.length - 1 && list[index - 1] !== 'separator')) })
      }} />}
    </div>}
    <Toast toast={toast} raised={selection.count > 0} />
    {peek && <Peek key={peek.file.id} file={peek.file} anchor={peek.anchor} pointerX={peek.x} />}
    {cut.length > 0 && <style>{`${cut.map((key) => `[data-key="${CSS.escape(key)}"]`).join(',')}{opacity:.45}`}</style>}
    <ShortcutsDialog open={dialog?.type === 'shortcuts'} onOpenChange={(open) => { if (!open) setDialog(null) }} groups={shortcutGroups(K, mac)} />
    {marquee && <div className="vz-marquee" style={marquee} />}

    <NameDialog open={dialog?.type === 'newFolder'} onOpenChange={(open) => { if (!open) setDialog(null) }} title="Új mappa" label="Mappa neve" initial="Névtelen mappa" submitLabel="Létrehozás" onSubmit={async (name) => { try { await createFolder(token, name, uploadTarget); await sync(); notify(`„${name}” létrehozva`) } catch (error) { fail(error); throw error } }} />
    <NameDialog open={dialog?.type === 'rename'} onOpenChange={(open) => { if (!open) setDialog(null) }} title="Átnevezés" label="Új név" initial={dialog?.type === 'rename' ? (dialog.item.kind === 'folder' ? dialog.item.folder.name : dialog.item.file.name) : ''} submitLabel="Mentés" onSubmit={async (name) => {
      if (dialog?.type !== 'rename') return
      const item = dialog.item
      try { if (item.kind === 'folder') await updateFolder(token, item.folder.id, { name }); else await updateFile(token, item.file.id, { name }); await sync() } catch (error) { fail(error); throw error }
    }} />
    <MoveDialog open={dialog?.type === 'move'} onOpenChange={(open) => { if (!open) setDialog(null) }} folders={folders} rootLabel={summary.kind === 'drive' ? 'Saját meghajtó' : summary.name}
      movingFolderIds={dialog?.type === 'move' ? splitKeys(dialog.keys).folderIds : []}
      sourceFolderIds={dialog?.type === 'move' ? dialog.keys.map((key) => { const item = resolve(key); return item?.kind === 'folder' ? item.folder.parentId ?? null : item && item.file.folderId !== 'all' ? item.file.folderId : null }) : []}
      startFolderId={nav.section === 'drive' ? nav.folderId : null} count={dialog?.type === 'move' ? dialog.keys.length : 0}
      places={isOwner ? spaces : []} currentToken={token} startToken={dialog?.type === 'move' ? dialog.place : undefined} onUnlocked={() => { void onSpacesChanged?.() }}
      onMove={async (target, to) => { if (dialog?.type !== 'move') return; const keys = dialog.keys; setSelected(new Set()); await moveKeys(keys, target, to) }} />
    <RequestDialog open={dialog?.type === 'request'} onOpenChange={(open) => { if (!open) setDialog(null) }} spaceToken={token} folder={dialog?.type === 'request' ? dialog.folder : null} notify={notify} onChange={refreshRequests} />
    <VaultDialog open={dialog?.type === 'vault'} onOpenChange={(open) => { if (!open) setDialog(null) }} vault={dialog?.type === 'vault' ? dialog.vault : null}
      onCreated={(created) => { notify(`„${created.name}” létrehozva`); void onSpacesChanged?.(created.token) }}
      onUpdated={() => { notify('Mentve'); void onSpacesChanged?.() }}
      onDeleted={(deleted) => { notify('Védett mappa törölve'); void onSpacesChanged?.(deleted === token ? null : undefined) }} />
    <ShareDialog open={dialog?.type === 'share'} onOpenChange={(open) => { if (!open) setDialog(null) }} spaceToken={token} target={dialog?.type === 'share' ? dialog.target : null} notify={notify} />
    <ConfirmDialog open={dialog?.type === 'purge'} onOpenChange={(open) => { if (!open) setDialog(null) }} title="Végleges törlés?" description={dialog?.type === 'purge' ? `${dialog.keys.length === 1 ? `„${itemName(dialog.keys[0])}”` : `${dialog.keys.length} elem`} véglegesen törlődik. Nem vonható vissza.` : ''} confirmLabel="Végleges törlés" onConfirm={async () => { if (dialog?.type !== 'purge') return; const { ids, folderIds } = splitKeys(dialog.keys); setSelected(new Set()); await run(() => purgeItems(token, ids, folderIds), 'Véglegesen törölve') }} />
    <ConfirmDialog open={dialog?.type === 'empty'} onOpenChange={(open) => { if (!open) setDialog(null) }} title="Kuka ürítése?" description="Nem vonható vissza." confirmLabel="Kuka ürítése" onConfirm={async () => { setSelected(new Set()); await run(() => emptyTrash(token), 'A kuka kiürült') }} />

    {viewerFile && <div style={VIEWER_THEME}><FileViewer file={viewerFile} labels={VIEWER_LABELS} meta={`${formatBytes(viewerFile.sizeBytes)} · ${formatDate(viewerFile.updatedAt ?? viewerFile.uploadedAt)}`} hideShare={!isOwner} onClose={() => setViewerId(null)} onShare={() => startShare({ kind: 'file', file: viewerFile })} onDownload={() => downloadFile(viewerFile)}
      hasPrevious={viewerIndex > 0} hasNext={viewerIndex >= 0 && viewerIndex < viewerFiles.length - 1} previousFile={viewerFiles[viewerIndex - 1]} nextFile={viewerFiles[viewerIndex + 1]}
      onPrevious={() => { if (viewerIndex > 0) setViewerId(viewerFiles[viewerIndex - 1].id) }} onNext={() => { if (viewerIndex < viewerFiles.length - 1) setViewerId(viewerFiles[viewerIndex + 1].id) }}
      position={viewerIndex >= 0 ? { index: viewerIndex, total: viewerFiles.length } : undefined} /></div>}
  </div>
}

function shortcutGroups(K: ReturnType<typeof keyLabels>, mac: boolean): ShortcutGroup[] {
  return [
    { title: 'Navigáció', items: [[['↑↓←→'], 'Mozgás a kijelöltből'], [['↵'], 'Megnyitás'], [[mac ? '⌫' : 'Backspace'], 'Szülőmappa (ha nincs kijelölés)'], [['/'], 'Keresés'], [['V'], 'Lista / rács nézet']] },
    { title: 'Kijelölés', items: [[[`${K.mod}A`], 'Összes kijelölése'], [[`${K.shift}↑↓`], 'Kijelölés bővítése'], [['Klikk'], 'Hozzáadás / elvétel'], [['Esc'], 'Kijelölés megszüntetése']] },
    { title: 'Műveletek', items: [[['Space'], 'Gyorsnézet'], [[mac ? '⌥' : 'Alt'], 'Kép előnézet (tartsd)'], [['F2'], 'Átnevezés'], [['I'], 'Részletek panel'], [[`${K.mod}X`, `${K.mod}V`], 'Kivágás és beillesztés'], [['S'], 'Csillagozás'], [[K.del], 'Kukába'], [['U'], 'Feltöltés'], [[`${K.shift}N`], 'Új mappa']] },
    { title: 'Gyorsnézet', items: [[['←', '→'], 'Előző / következő'], [['Space', 'Esc'], 'Bezárás']] },
  ]
}

const splitKeys = (keys: string[]) => ({ ids: keys.filter((key) => key.startsWith('f:')).map((key) => key.slice(2)), folderIds: keys.filter((key) => key.startsWith('d:')).map((key) => key.slice(2)) })

// Cross-fade between folders/views with the View Transitions API where supported (Chrome, Safari 18+).
function withTransition(update: () => void) {
  const start = (document as Document & { startViewTransition?: (callback: () => void) => unknown }).startViewTransition
  if (!start || window.matchMedia('(prefers-reduced-motion: reduce)').matches) { update(); return }
  start.call(document, () => flushSync(update))
}

function ToolbarButton({ icon: Icon, label, onClick, danger = false, className = '' }: { icon: typeof Download; label: string; onClick: (event: React.MouseEvent<HTMLButtonElement>) => void; danger?: boolean; className?: string }) {
  return <button onClick={onClick} title={label} aria-label={label} className={`${className} flex size-10 shrink-0 sm:size-9 items-center justify-center rounded-full transition ${danger ? 'text-[#ff7a6b] hover:bg-[#ff5c351f]' : 'text-[#d9dee1] hover:bg-[#ffffff0d] hover:text-[#ff5c35]'}`}><Icon className="size-[18px]" strokeWidth={1.75} /></button>
}

function Skeleton({ view }: { view: 'grid' | 'list' }) {
  if (view === 'grid') return <div className="grid grid-cols-[repeat(auto-fill,minmax(200px,1fr))] gap-2.5 p-2">{Array.from({ length: 8 }, (_, index) => <div key={index} className="aspect-[5/4] animate-pulse rounded-[10px] bg-[#161a20]" style={{ animationDelay: `${index * 60}ms` }} />)}</div>
  return <div className="space-y-1 p-1">{Array.from({ length: 7 }, (_, index) => <div key={index} className="flex h-[60px] items-center gap-4 px-3"><div className="h-[38px] w-[30px] animate-pulse rounded bg-[#161a20]" /><div className="h-3 animate-pulse rounded bg-[#161a20]" style={{ width: `${30 + ((index * 17) % 35)}%`, animationDelay: `${index * 60}ms` }} /></div>)}</div>
}

function EmptyState({ section, searching, onUpload, onNewFolder }: { section: Section; searching: boolean; onUpload: () => void; onNewFolder: () => void }) {
  const title = searching ? 'Nincs találat' : section === 'trash' ? 'A kuka üres' : section === 'starred' ? 'Nincs csillagozott elem' : section === 'recent' ? 'Még nincs fájl' : 'Üres mappa'
  return <div data-surface="true" className="flex min-h-[46vh] flex-col items-center justify-center px-6 py-16 text-center">
    {/* One quiet icon per situation, nothing that looks like real content. */}
    {searching ? <Search className="size-12 text-[#5c656c]" strokeWidth={1.25} aria-hidden /> : section === 'trash' ? <Trash2 className="size-12 text-[#5c656c]" strokeWidth={1.25} aria-hidden /> : section === 'starred' ? <Star className="size-12 text-[#5c656c]" strokeWidth={1.25} aria-hidden /> : <FolderGlyph className="h-16 w-20 opacity-50" />}
    <h2 className="vz-title mt-8 text-[1.75rem]">{title}</h2>
    {section === 'drive' && !searching && <div className="mt-7 flex flex-wrap justify-center gap-2"><button onClick={onUpload} className="vz-btn vz-btn-orange"><Upload className="size-4" /> Fájlok feltöltése</button><button onClick={onNewFolder} className="vz-btn vz-btn-ghost"><FolderPlus className="size-4" /> Új mappa</button></div>}
  </div>
}

function SharedLinks({ shares, fileById, folderById, pathOf, onCopy, onRevoke, onOpen }: { shares: ShareLink[] | null; fileById: Map<string, SharedFile>; folderById: Map<string, Folder>; pathOf: (id: string | null) => string; onCopy: (link: ShareLink) => void; onRevoke: (link: ShareLink) => void; onOpen: (link: ShareLink) => void }) {
  return <section className="vz-panel mt-8 overflow-hidden">
    <div className="vz-bar flex items-center gap-4 px-3.5 py-2.5"><span className="vz-path flex-1 px-3 py-1">nyilvános linkek</span></div>
    {shares === null ? <Skeleton view="list" /> : shares.length === 0 ? <div className="flex min-h-[40vh] flex-col items-center justify-center p-10 text-center"><Link2 className="size-8 text-[#ff5c35]" /><h2 className="vz-title mt-6 text-[1.75rem]">Nincs aktív link</h2></div> : <ul className="p-1.5">{shares.map((link) => {
      const file = link.kind === 'file' && link.targetId ? fileById.get(link.targetId) : undefined
      const folder = link.kind === 'folder' && link.targetId ? folderById.get(link.targetId) : undefined
      return <li key={link.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 rounded-[8px] px-3 py-3 transition hover:bg-[#ff5c3512] md:grid-cols-[auto_minmax(0,1fr)_10rem_6rem_auto]">
        {link.kind === 'folder' ? <FolderGlyph className="h-[27px] w-[34px]" /> : <FileGlyph name={link.targetName} mimeType={file?.mimeType} />}
        <button onClick={() => onOpen(link)} className="min-w-0 text-left"><p className="truncate font-mono text-sm text-[#eef1f2] hover:text-[#ff5c35]">{link.targetName}</p><p className="truncate text-xs text-[#7d878e]">{link.kind === 'folder' ? pathOf(folder?.parentId ?? null) : pathOf(file && file.folderId !== 'all' ? file.folderId : null)}{link.hasPassword && ' · jelszóval'}{!link.allowDownload && ' · letöltés tiltva'}</p></button>
        <span className="hidden text-[0.8125rem] text-[#9aa4aa] md:block">{formatExpiry(link.expiresAt)}</span>
        <span className="hidden text-right text-[0.8125rem] tabular-nums text-[#9aa4aa] md:block" title={link.lastAccessedAt ? `Utoljára: ${formatDate(Date.parse(link.lastAccessedAt))}` : undefined}>{link.accessCount}× megnyitva</span>
        <span className="flex items-center gap-1"><button onClick={() => onCopy(link)} aria-label="Link másolása" className="flex size-9 items-center justify-center rounded-[4px] text-[#a8aeb2] hover:bg-[#ffffff0a] hover:text-[#ff5c35]"><Copy className="size-4" /></button><button onClick={() => onRevoke(link)} aria-label="Visszavonás" className="flex size-9 items-center justify-center rounded-[4px] text-[#a8aeb2] hover:bg-[#ff5f5714] hover:text-[#ff7a6b]"><X className="size-4" /></button></span>
      </li>
    })}</ul>}
  </section>
}


type SpacedRequest = UploadRequest & { spaceToken: string; spaceName: string }
function RequestLinks({ requests, currentToken, pathOf, onCopy, onRevoke, onOpen }: { requests: SpacedRequest[] | null; currentToken: string; pathOf: (id: string | null) => string; onCopy: (link: SpacedRequest) => void; onRevoke: (link: SpacedRequest) => void; onOpen: (link: SpacedRequest) => void }) {
  if (!requests || requests.length === 0) return null
  return <section className="vz-panel mt-8 overflow-hidden">
    <div className="vz-bar flex items-center gap-4 px-3.5 py-2.5"><span className="vz-path flex-1 px-3 py-1">fájlkérő linkek</span></div>
    <ul className="p-1.5">{requests.map((link) => <li key={link.id} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-4 rounded-[8px] px-3 py-3 transition hover:bg-[#ff5c3512] md:grid-cols-[auto_minmax(0,1fr)_10rem_6rem_auto]">
      <span className="flex h-[27px] w-[34px] items-center justify-center text-[#ff5c35]"><Inbox className="size-5" strokeWidth={1.75} /></span>
      <button onClick={() => onOpen(link)} className="min-w-0 text-left"><p className="truncate text-sm text-[#eef1f2] hover:text-[#ff5c35]">{link.title}</p><p className="truncate text-xs text-[#7d878e]">{link.spaceToken === currentToken ? pathOf(link.folderId) : [link.spaceName, link.folderName].filter(Boolean).join(' / ')}{link.hasPassword && ' · jelszóval'}{link.imagesOnly && ' · csak képek'}</p></button>
      <span className="hidden text-[0.8125rem] text-[#9aa4aa] md:block">{formatExpiry(link.expiresAt)}</span>
      <span className="hidden text-right text-[0.8125rem] tabular-nums text-[#9aa4aa] md:block" title={link.lastUploadAt ? `Utoljára: ${formatDate(Date.parse(link.lastUploadAt))}` : undefined}>{link.uploadCount} feltöltés</span>
      <span className="flex items-center gap-1"><button onClick={() => onCopy(link)} aria-label="Link másolása" className="flex size-9 items-center justify-center rounded-[4px] text-[#a8aeb2] hover:bg-[#ffffff0a] hover:text-[#ff5c35]"><Copy className="size-4" /></button><button onClick={() => onRevoke(link)} aria-label="Visszavonás" className="flex size-9 items-center justify-center rounded-[4px] text-[#a8aeb2] hover:bg-[#ff5f5714] hover:text-[#ff7a6b]"><X className="size-4" /></button></span>
    </li>)}</ul>
  </section>
}

function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(false)
  useEffect(() => {
    const list = window.matchMedia(query)
    setMatches(list.matches)
    const onChange = () => setMatches(list.matches)
    list.addEventListener('change', onChange)
    return () => list.removeEventListener('change', onChange)
  }, [query])
  return matches
}

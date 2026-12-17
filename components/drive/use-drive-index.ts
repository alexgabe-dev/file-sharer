'use client'

import { useCallback, useMemo } from 'react'
import type { Folder, SharedFile } from '@/lib/files/types'
import type { SpaceSummary } from '@/lib/drive/api'
import { compareNames, formatDate } from '@/lib/drive/format'
import { fold, type Item, type Nav, type SortKey } from '@/lib/drive/workspace-model'
import { fileKey, folderKey } from './items'

type Data = { folders: Folder[]; files: SharedFile[]; trash: SharedFile[]; trashFolders: Folder[] }

/**
 * Everything derived from the loaded files and folders: lookup indexes (built once per data change,
 * O(n)), paths, the breadcrumb, and what the current view shows in which order.
 */
export function useDriveIndex({ data, summary, nav, query, filter = '', sortKey, sortDesc, contentHits }: { data: Data; summary: SpaceSummary; nav: Nav; query: string; filter?: string; sortKey: SortKey; sortDesc: boolean; contentHits?: ReadonlyMap<string, string | null> }) {
  const rootName = summary.kind === 'drive' ? 'Saját meghajtó' : summary.name

  // ---- Indexes ----
  const folders = useMemo(() => data.folders.filter((folder) => folder.id !== 'all'), [data.folders])
  const folderById = useMemo(() => new Map(folders.map((folder) => [folder.id, folder])), [folders])
  const childFolders = useMemo(() => groupBy(folders, (folder) => folder.parentId ?? null), [folders])
  const filesByFolder = useMemo(() => groupBy(data.files, (file) => (file.folderId === 'all' ? null : file.folderId)), [data.files])
  const fileById = useMemo(() => new Map([...data.files, ...data.trash].map((file) => [file.id, file])), [data.files, data.trash])
  const trashFolderById = useMemo(() => new Map(data.trashFolders.map((folder) => [folder.id, folder])), [data.trashFolders])

  // A fresh cache whenever the folder index changes.
  const pathCache = useMemo(() => { void folderById; return new Map<string, string>() }, [folderById])
  const pathOf = useCallback((folderId: string | null): string => {
    if (!folderId || folderId === 'all') return rootName
    const cached = pathCache.get(folderId)
    if (cached) return cached
    const folder = folderById.get(folderId)
    const value = folder ? `${pathOf(folder.parentId ?? null)} / ${folder.name}` : ''
    pathCache.set(folderId, value)
    return value
  }, [folderById, pathCache, rootName])

  const currentFolder = nav.folderId ? folderById.get(nav.folderId) : undefined
  const breadcrumb = useMemo(() => {
    const trail: Folder[] = []
    for (let cursor = currentFolder; cursor; cursor = cursor.parentId ? folderById.get(cursor.parentId) : undefined) trail.unshift(cursor)
    return trail
  }, [currentFolder, folderById])

  // ---- What is on screen ----
  const searching = query.trim().length > 0
  // The quick filter narrows down what the open folder/view already shows (by name only, instantly).
  const filterWords = useMemo(() => fold(filter.trim()).split(/\s+/).filter(Boolean), [filter])
  const filtering = !searching && filterWords.length > 0
  const { shownFolders: allFolders, shownFiles: allFiles, showLocation } = useMemo(() => {
    let outFolders: Folder[] = []
    let outFiles: SharedFile[] = []
    let location = false
    if (searching) {
      // Every word must be in the name (in any order); files also match by their content
      // (PDF, Word, text), found by the server.
      const words = fold(query.trim()).split(/\s+/).filter(Boolean)
      const named = (name: string) => { const haystack = fold(name); return words.every((word) => haystack.includes(word)) }
      const pool = nav.section === 'trash' ? { folders: data.trashFolders, files: data.trash } : { folders, files: data.files }
      outFolders = pool.folders.filter((folder) => named(folder.name))
      outFiles = pool.files.filter((file) => named(file.name) || Boolean(contentHits?.has(file.id)))
      location = true
    } else if (nav.section === 'drive') {
      outFolders = childFolders.get(nav.folderId) ?? []
      outFiles = filesByFolder.get(nav.folderId) ?? []
    } else if (nav.section === 'starred') {
      outFolders = folders.filter((folder) => folder.starred)
      outFiles = data.files.filter((file) => file.starred)
      location = true
    } else if (nav.section === 'recent') {
      const recent = [...data.files].sort((a, b) => (b.updatedAt ?? b.uploadedAt) - (a.updatedAt ?? a.uploadedAt)).slice(0, 200)
      return { shownFolders: [], shownFiles: recent, showLocation: true }
    } else if (nav.section === 'trash') {
      outFolders = data.trashFolders
      outFiles = data.trash
    }
    const direction = sortDesc ? -1 : 1
    const byName = (a: string, b: string) => compareNames(a, b) * direction
    const sortedFolders = [...outFolders].sort((a, b) => sortKey === 'modified'
      ? ((a.updatedAt ?? 0) - (b.updatedAt ?? 0)) * direction || byName(a.name, b.name)
      : byName(a.name, b.name))
    const sortedFiles = [...outFiles].sort((a, b) => sortKey === 'size'
      ? (a.sizeBytes - b.sizeBytes) * direction
      : sortKey === 'modified' ? ((a.updatedAt ?? a.uploadedAt) - (b.updatedAt ?? b.uploadedAt)) * direction : byName(a.name, b.name))
    return { shownFolders: sortedFolders, shownFiles: sortedFiles, showLocation: location }
  }, [searching, query, nav, data.trashFolders, data.trash, data.files, folders, childFolders, filesByFolder, sortKey, sortDesc, contentHits])

  const { shownFolders, shownFiles } = useMemo(() => {
    if (!filtering) return { shownFolders: allFolders, shownFiles: allFiles }
    const named = (name: string) => { const haystack = fold(name); return filterWords.every((word) => haystack.includes(word)) }
    return { shownFolders: allFolders.filter((folder) => named(folder.name)), shownFiles: allFiles.filter((file) => named(file.name)) }
  }, [filtering, filterWords, allFolders, allFiles])
  /** What the view would show without the quick filter ("12 / 200"). */
  const unfilteredCount = allFolders.length + allFiles.length

  const orderedKeys = useMemo(() => [...shownFolders.map((folder) => folderKey(folder.id)), ...shownFiles.map((file) => fileKey(file.id))], [shownFolders, shownFiles])

  const resolve = useCallback((key: string): Item | null => {
    const id = key.slice(2)
    if (key.startsWith('d:')) { const folder = folderById.get(id) ?? trashFolderById.get(id); return folder ? { kind: 'folder', folder } : null }
    const file = fileById.get(id)
    return file ? { kind: 'file', file } : null
  }, [folderById, trashFolderById, fileById])
  const itemName = useCallback((key: string) => { const item = resolve(key); return item ? (item.kind === 'folder' ? item.folder.name : item.file.name) : '' }, [resolve])
  // Trash rows: where the item was and when it was deleted.
  const trashNote = useCallback((folderId: string | null, deletedAt?: number) => `${pathOf(folderId)} · törölve ${formatDate(deletedAt)}`, [pathOf])

  /** The matched passage of a file found by its content (search only). */
  const excerptOf = useCallback((fileId: string) => (searching ? contentHits?.get(fileId) ?? null : null), [searching, contentHits])

  return { excerptOf, filtering, filterWords, unfilteredCount, rootName, folders, folderById, childFolders, filesByFolder, fileById, pathOf, currentFolder, breadcrumb, searching, shownFolders, shownFiles, showLocation, orderedKeys, resolve, itemName, trashNote }
}

function groupBy<T>(items: T[], keyOf: (item: T) => string | null) {
  const map = new Map<string | null, T[]>()
  for (const item of items) { const key = keyOf(item); const list = map.get(key); if (list) list.push(item); else map.set(key, [item]) }
  return map
}

'use client'

import { useMemo } from 'react'
import type { Folder, SharedFile } from '@/lib/files/types'
import type { ShareLink } from '@/lib/drive/api'
import type { Item, Nav } from '@/lib/drive/workspace-model'
import type { DetailsTarget } from './details'

export type DetailsInfo = { target: DetailsTarget; location: string | null; parent: string | null | undefined; item: Item | null }

type Options = {
  open: boolean
  selected: Set<string>
  resolve: (key: string) => Item | null
  filesByFolder: Map<string | null, SharedFile[]>
  childFolders: Map<string | null, Folder[]>
  folderById: Map<string, Folder>
  pathOf: (id: string | null) => string
  nav: Nav
  searching: boolean
  rootName: string
  shares: ShareLink[] | null
  isOwner: boolean
}

/** What the details panel describes: the selection, else the open folder; plus its share links. */
export function useDetails({ open, selected, resolve, filesByFolder, childFolders, folderById, pathOf, nav, searching, rootName, shares, isOwner }: Options) {
  const info = useMemo<DetailsInfo | null>(() => {
    if (!open) return null
    const keys = [...selected]
    const folderStats = (folderId: string | null) => {
      let files = 0
      let subfolders = 0
      let bytes = 0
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
      for (const key of keys) {
        const item = resolve(key)
        if (item?.kind === 'file') bytes += item.file.sizeBytes
        else if (item) bytes += folderStats(item.folder.id).bytes
      }
      return { target: { kind: 'many', count: keys.length, bytes }, location: null, parent: undefined, item: null }
    }
    const item = keys.length === 1 ? resolve(keys[0]) : null
    if (item?.kind === 'file') {
      const parent = item.file.folderId === 'all' ? null : item.file.folderId
      return { target: { kind: 'file', file: item.file }, location: pathOf(parent), parent, item }
    }
    if (item?.kind === 'folder') {
      const parent = item.folder.parentId ?? null
      return { target: { kind: 'folder', folder: item.folder, ...folderStats(item.folder.id) }, location: pathOf(parent), parent, item }
    }
    if (nav.section !== 'drive' || searching) return null
    const current = nav.folderId ? folderById.get(nav.folderId) : undefined
    const folder: Folder = current ?? { id: 'root', name: rootName, tone: '' }
    return {
      target: { kind: 'folder', folder, ...folderStats(nav.folderId) },
      location: current ? pathOf(current.parentId ?? null) : null,
      parent: current ? current.parentId ?? null : undefined,
      item: current ? { kind: 'folder', folder: current } : null,
    }
  }, [open, selected, resolve, filesByFolder, childFolders, pathOf, nav, searching, folderById, rootName])

  const links = useMemo(() => {
    if (!info?.item || !isOwner) return null
    if (shares === null) return []
    const item = info.item
    return shares.filter((link) => item.kind === 'file'
      ? link.kind === 'file' && link.targetId === item.file.id
      : link.kind === 'folder' && link.targetId === item.folder.id)
  }, [info, shares, isOwner])

  return { info, links }
}

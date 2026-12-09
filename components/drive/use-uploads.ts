'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import type { useFileSpace } from '@/lib/files/use-file-space'
import { ensureFolderPaths } from '@/lib/drive/folder-tree'
import { collectDropped, type TreeFile } from '@/lib/drive/upload-tree'

/** Top-level folders uploaded together before the next ones start. */
const FOLDER_BATCH = 10

type Space = ReturnType<typeof useFileSpace>

/**
 * Uploads of plain files and whole folder trees. A drop of many folders goes a few top-level
 * folders at a time: their folders are created in one request, their files upload, and only then
 * the next batch starts. `preparing` is what the upload panel shows meanwhile.
 */
export function useTreeUpload({ token, space, sync, fail }: { token: string; space: Space; sync: () => Promise<void>; fail: (error: unknown) => void }) {
  const [preparing, setPreparing] = useState<string | null>(null)
  const uploadTree = useCallback(async (entries: TreeFile[], baseFolderId: string | null) => {
    if (entries.length === 0) return
    // One group per top-level folder; loose files form their own group.
    const groups = new Map<string, TreeFile[]>()
    for (const entry of entries) {
      const key = entry.dirs[0] ?? ''
      const list = groups.get(key)
      if (list) list.push(entry); else groups.set(key, [entry])
    }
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
        const ensured = await ensureFolderPaths(token, paths, baseFolderId)
        if (space.uploadRun() !== run) break
        if (paths.length > 0) void sync()
        const byFolder = new Map<string | null, File[]>()
        for (const entry of batch) {
          const target = ensured.get(entry.dirs.join('/')) ?? baseFolderId
          const list = byFolder.get(target)
          if (list) list.push(entry.file); else byFolder.set(target, [entry.file])
        }
        for (const [folderId, files] of byFolder) space.addFiles(files, folderId)
        if (start + FOLDER_BATCH < keys.length) await space.whenIdle()
      }
    } catch (error) { fail(error) } finally { setPreparing(null) }
  }, [token, sync, fail, space])
  return { preparing, setPreparing, uploadTree }
}

/** A screenshot arrives as "image.png": give it a name that will still make sense later. */
function nameScreenshots(entries: TreeFile[]): TreeFile[] {
  const now = new Date()
  const pad = (value: number) => String(value).padStart(2, '0')
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}.${pad(now.getMinutes())}.${pad(now.getSeconds())}`
  const isShot = (entry: TreeFile) => entry.dirs.length === 0 && /^image\.(png|jpe?g|gif|webp)$/i.test(entry.file.name)
  const shots = entries.filter(isShot).length
  let shot = 0
  return entries.map((entry) => {
    if (!isShot(entry)) return entry
    shot += 1
    const name = `Beillesztett kép ${stamp}${shots > 1 ? ` (${shot})` : ''}.${entry.file.name.split('.').pop()}`
    return { ...entry, file: new File([entry.file], name, { type: entry.file.type, lastModified: Date.now() }) }
  })
}

/** Ctrl+V / Cmd+V: files copied in Explorer or Finder (or a screenshot) upload into the open folder. */
export function usePasteUpload({ enabled, folderId, notify, uploadTree }: { enabled: boolean; folderId: string | null; notify: (message: string) => void; uploadTree: (entries: TreeFile[], folderId: string | null) => Promise<void> }) {
  const target = useRef({ enabled, folderId })
  target.current = { enabled, folderId }
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const transfer = event.clipboardData
      if (!transfer || !Array.from(transfer.types).includes('Files')) return
      const origin = event.target as HTMLElement | null
      if (origin?.closest('input, textarea, [contenteditable="true"], [role="dialog"]')) return
      event.preventDefault()
      if (!target.current.enabled) { notify('Beillesztéshez nyisd meg a meghajtót vagy egy mappát'); return }
      const into = target.current.folderId
      void collectDropped(transfer).then((entries) => {
        const named = nameScreenshots(entries)
        if (named.length > 0) void uploadTree(named, into)
      })
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [uploadTree, notify])
}

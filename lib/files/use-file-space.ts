'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { MockFileSpaceRepository } from './mock-repository'
import type { FileSort, Folder, SharedFile, UploadItem } from './types'
import { createId, fileKindFor } from './utils'
import { HttpFileSpaceRepository } from './http-repository'
import { ResumableUpload } from '@/lib/uploads/resumable'
import { deleteUpload, getUploadBlob, getUploadRecords, putUploadBlob, putUploadRecord, type PersistedUpload } from '@/lib/uploads/idb'
import { unsupportedFileReason } from '@/lib/uploads/validate'
import { cancelUpload as cancelUploadSession } from '@/lib/api/client'

const MAX_CONCURRENT_UPLOADS = 3
const CHUNK_CONCURRENCY = 3
const mockRepository = new MockFileSpaceRepository()
/** The drive (tarhely) accepts any file type; the backend still decides. */
const ALLOW_ANY = process.env.NEXT_PUBLIC_APP_MODE === 'drive'
const rejectReason = (name: string) => unsupportedFileReason(name, ALLOW_ANY)

type PendingUpload = { item: UploadItem; file: File; record: PersistedUpload }

export function useFileSpace(remoteToken?: string, options: { drive?: boolean } = {}) {
  const drive = Boolean(options.drive)
  const repository = useMemo(() => (remoteToken ? new HttpFileSpaceRepository(remoteToken, { drive }) : mockRepository), [remoteToken, drive])

  const [files, setFiles] = useState<SharedFile[]>(() => repository.listFiles())
  const [trash, setTrash] = useState<SharedFile[]>(() => repository.listTrash())
  const [folders, setFolders] = useState<Folder[]>(() => repository.listFolders())
  const [trashFolders, setTrashFolders] = useState<Folder[]>(() => repository.listTrashFolders?.() ?? [])
  const [queue, setQueue] = useState<UploadItem[]>([])
  const [remoteError, setRemoteError] = useState(false)
  const [remoteLoading, setRemoteLoading] = useState(Boolean(remoteToken))

  const pending = useRef<PendingUpload[]>([])
  const engines = useRef(new Map<string, ResumableUpload>())
  const activeUploads = useRef(0)
  const pausedRef = useRef(false)
  // Cancelled uploads: late writes (IndexedDB saves, a server session opened mid-cancel) are undone, never kept.
  const cancelled = useRef(new Set<string>())
  // Batched folder uploads wait for the line to empty; "cancel all" bumps the run so no next batch starts.
  const idleWaiters = useRef<Array<() => void>>([])
  const run = useRef(0)
  const checkIdle = useCallback(() => {
    if (pending.current.length > 0 || activeUploads.current > 0) return
    idleWaiters.current.splice(0).forEach((resolve) => resolve())
  }, [])
  const pumpRef = useRef<() => void>(() => {})

  const refresh = useCallback(() => {
    setFiles(repository.listFiles())
    setTrash(repository.listTrash())
    setFolders(repository.listFolders())
    setTrashFolders(repository.listTrashFolders?.() ?? [])
  }, [repository])

  /** Re-fetch everything (after server-side mutations such as move/rename). */
  const reload = useCallback(async () => {
    await repository.load()
    refresh()
  }, [repository, refresh])

  const hasProcessing = useMemo(
    () => files.some((file) => file.status === 'processing') || trash.some((file) => file.status === 'processing'),
    [files, trash],
  )

  useEffect(() => {
    if (!remoteToken) return
    let active = true
    repository.load().then(() => {
      if (!active) return
      refresh()
      setRemoteLoading(false)
    }).catch(() => {
      if (!active) return
      setRemoteError(true)
      setRemoteLoading(false)
    })
    return () => { active = false }
  }, [repository, remoteToken, refresh])

  // Poll the backend only while processing files exist; stop automatically.
  useEffect(() => {
    if (!remoteToken || !hasProcessing) return
    const timer = window.setInterval(() => {
      repository.refreshFiles().then(() => refresh()).catch(() => { /* transient */ })
    }, 2500)
    return () => window.clearInterval(timer)
  }, [remoteToken, hasProcessing, repository, refresh])

  const updateItem = useCallback((id: string, patch: Partial<UploadItem>) => {
    setQueue((items) => items.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }, [])

  const removeItem = useCallback((id: string) => {
    setQueue((items) => items.filter((item) => item.id !== id))
  }, [])

  const startEngine = useCallback((token: string, item: UploadItem, file: File, record: PersistedUpload) => {
    const engine = new ResumableUpload(token, file, item.name, item.folderId, item.kind, CHUNK_CONCURRENCY, {
      onStatus: (status) => updateItem(item.id, { status }),
      onProgress: (bytes) => updateItem(item.id, { progress: item.sizeBytes ? Math.min(100, Math.round((bytes / item.sizeBytes) * 100)) : 0 }),
      onFile: () => {
        updateItem(item.id, { status: 'complete', progress: 100 })
        void repository.refreshFiles().then(() => refresh())
        window.setTimeout(() => removeItem(item.id), 1200)
      },
      onError: (message, retryable) => updateItem(item.id, { status: 'failed', error: message, retryable }),
      onPersist: (next) => {
        if (cancelled.current.has(item.id)) {
          if (next.uploadId && token) void cancelUploadSession(token, next.uploadId).catch(() => {})
          void deleteUpload(record.localId).catch(() => {})
          return
        }
        void putUploadRecord(next).catch(() => {})
      },
      onDeletePersist: () => { void deleteUpload(record.localId).catch(() => {}) },
      onDone: () => {
        engines.current.delete(item.id)
        activeUploads.current -= 1
        pumpRef.current()
        checkIdle()
      },
    }, record)
    engines.current.set(item.id, engine)
    void engine.start()
  }, [repository, refresh, removeItem, updateItem, checkIdle])

  const runMockUpload = useCallback((item: UploadItem, file: File) => {
    updateItem(item.id, { status: 'preparing', progress: 0 })
    repository.uploadFile(file, item.folderId, (progress) => {
      updateItem(item.id, { progress, status: 'uploading' })
    }).then(() => {
      updateItem(item.id, { status: 'complete', progress: 100 })
      refresh()
      window.setTimeout(() => removeItem(item.id), 1200)
    }).catch((error) => {
      updateItem(item.id, { status: 'failed', error: error instanceof Error ? error.message : 'Upload failed' })
    })
  }, [repository, refresh, removeItem, updateItem])

  const pump = useCallback(() => {
    if (pausedRef.current) return
    while (activeUploads.current < MAX_CONCURRENT_UPLOADS && pending.current.length > 0) {
      const next = pending.current.shift()
      if (!next) break
      activeUploads.current += 1
      if (remoteToken) startEngine(remoteToken, next.item, next.file, next.record)
      else runMockUpload(next.item, next.file)
    }
  }, [remoteToken, startEngine, runMockUpload])

  useEffect(() => {
    pumpRef.current = pump
  }, [pump])

  const addFiles = useCallback((list: FileList | File[], folderId: string | null) => {
    const files = Array.from(list)
    if (files.length === 0) return
    const entries: PendingUpload[] = []
    const rejected: UploadItem[] = []
    for (const file of files) {
      const reason = rejectReason(file.name)
      if (reason) {
        // Never persist unsupported files: they must not become recoverable.
        rejected.push({ id: createId('upload'), name: file.name, sizeBytes: file.size, kind: fileKindFor(file), progress: 0, status: 'failed', folderId, error: reason, retryable: false })
        continue
      }
      const id = createId('upload')
      const item: UploadItem = { id, name: file.name, sizeBytes: file.size, kind: fileKindFor(file), progress: 0, status: 'queued', folderId }
      const record: PersistedUpload = { localId: id, uploadId: null, token: remoteToken ?? '', name: file.name, sizeBytes: file.size, kind: item.kind, folderId, lastModified: file.lastModified, chunkSizeBytes: 0, totalChunks: 0, receivedChunks: [], createdAt: Date.now() }
      entries.push({ item, file, record })
    }
    // Added while everything is paused: they wait as paused, and start with "Összes folytatása".
    const status: UploadItem['status'] = pausedRef.current ? 'paused' : 'queued'
    setQueue((items) => [...rejected, ...entries.map((entry) => ({ ...entry.item, status })), ...items])
    if (remoteToken) {
      entries.forEach((entry) => {
        const id = entry.item.id
        // Record first (small and quick, so a reload right away still knows about the upload), then the
        // file itself, which can take a while for big files. A cancel in between removes both.
        void putUploadRecord(entry.record)
          .then(() => putUploadBlob(id, entry.file))
          .then(() => { if (cancelled.current.has(id)) return deleteUpload(id) })
          .catch(() => {})
      })
      pending.current.push(...entries)
      pump()
    } else {
      entries.forEach((entry) => runMockUpload(entry.item, entry.file))
    }
  }, [remoteToken, pump, runMockUpload])

  const restoreAndStart = useCallback(async (id: string) => {
    if (!remoteToken) return
    const record = (await getUploadRecords()).find((entry) => entry.localId === id)
    const blob = await getUploadBlob(id)
    if (!blob) {
      updateItem(id, { status: 'reselect', error: 'Válaszd ki újra a fájlt a folytatáshoz.' })
      return
    }
    const name = record?.name ?? (blob as File).name ?? 'file'
    const reason = rejectReason(name)
    if (reason) {
      updateItem(id, { status: 'failed', error: reason, retryable: false })
      if (record?.uploadId) void cancelUploadSession(remoteToken, record.uploadId).catch(() => {})
      void deleteUpload(id).catch(() => {})
      return
    }
    const item: UploadItem = { id, name, sizeBytes: blob.size, kind: record?.kind ?? fileKindFor(blob as File), progress: 0, status: 'queued', folderId: record?.folderId ?? null }
    updateItem(id, { status: 'queued', progress: 0, error: undefined })
    const finalRecord: PersistedUpload = record ?? { localId: id, uploadId: null, token: remoteToken, name, sizeBytes: blob.size, kind: item.kind, folderId: item.folderId, lastModified: (blob as File).lastModified ?? 0, chunkSizeBytes: 0, totalChunks: 0, receivedChunks: [], createdAt: Date.now() }
    pending.current.push({ item, file: blob as File, record: finalRecord })
    pump()
  }, [remoteToken, pump, updateItem])

  const cancelUpload = useCallback((id: string) => {
    cancelled.current.add(id)
    pending.current = pending.current.filter((entry) => entry.item.id !== id)
    const engine = engines.current.get(id)
    if (engine) engine.cancel()
    engines.current.delete(id)
    setQueue((items) => items.filter((item) => item.id !== id))
    checkIdle()
    // Always clean the persisted recovery record and any lingering server
    // session, even when there is no in-memory engine (restored "paused" item).
    if (!remoteToken) return
    void getUploadRecords().then((records) => {
      const record = records.find((entry) => entry.localId === id)
      if (record?.uploadId) void cancelUploadSession(remoteToken, record.uploadId).catch(() => {})
    }).catch(() => {})
    void deleteUpload(id).catch(() => {})
  }, [remoteToken, checkIdle])

  const pauseUpload = useCallback((id: string) => {
    engines.current.get(id)?.pause()
  }, [])

  const resumeUpload = useCallback((id: string) => {
    const engine = engines.current.get(id)
    if (engine) { engine.resume(); return }
    // Waiting in line while everything was paused: start this one now.
    const waiting = pending.current.find((entry) => entry.item.id === id)
    if (waiting && remoteToken) {
      pending.current = pending.current.filter((entry) => entry !== waiting)
      activeUploads.current += 1
      updateItem(id, { status: 'queued' })
      startEngine(remoteToken, waiting.item, waiting.file, waiting.record)
      return
    }
    void restoreAndStart(id).catch(() => {})
  }, [restoreAndStart, remoteToken, startEngine, updateItem])

  const retryUpload = useCallback((id: string) => {
    void restoreAndStart(id).catch(() => {})
  }, [restoreAndStart])

  const reselectFile = useCallback(async (id: string, file: File) => {
    if (!remoteToken) return
    const reason = rejectReason(file.name)
    if (reason) {
      updateItem(id, { status: 'failed', error: reason, retryable: false })
      void deleteUpload(id).catch(() => {})
      return
    }
    const record = (await getUploadRecords()).find((entry) => entry.localId === id)
    if (record && (record.name !== file.name || record.sizeBytes !== file.size)) {
      updateItem(id, { status: 'failed', error: 'Ez nem ugyanaz a fájl, mint az eredeti.', retryable: false })
      return
    }
    void putUploadBlob(id, file).catch(() => {})
    const item: UploadItem = { id, name: file.name, sizeBytes: file.size, kind: fileKindFor(file), progress: 0, status: 'queued', folderId: record?.folderId ?? null }
    updateItem(id, { status: 'queued', progress: 0, error: undefined })
    const finalRecord: PersistedUpload = record ?? { localId: id, uploadId: null, token: remoteToken, name: file.name, sizeBytes: file.size, kind: item.kind, folderId: item.folderId, lastModified: file.lastModified, chunkSizeBytes: 0, totalChunks: 0, receivedChunks: [], createdAt: Date.now() }
    pending.current.push({ item, file, record: finalRecord })
    pump()
  }, [remoteToken, pump, updateItem])

  const pauseAll = useCallback(() => {
    pausedRef.current = true
    engines.current.forEach((engine) => engine.pause())
    // Files still waiting their turn are paused too, so nothing reads "Várakozik" while everything stands still.
    const waiting = new Set(pending.current.map((entry) => entry.item.id))
    setQueue((items) => items.map((item) => item.status === 'queued' && waiting.has(item.id) ? { ...item, status: 'paused' } : item))
  }, [])

  const resumeAll = useCallback(() => {
    pausedRef.current = false
    engines.current.forEach((engine) => engine.resume())
    const waiting = new Set(pending.current.map((entry) => entry.item.id))
    setQueue((items) => items.map((item) => item.status === 'paused' && waiting.has(item.id) ? { ...item, status: 'queued' } : item))
    // Paused after a reload: no engine and not waiting in line, so it starts again from its saved state.
    queue.filter((item) => item.status === 'paused' && !engines.current.has(item.id) && !waiting.has(item.id)).forEach((item) => { void restoreAndStart(item.id).catch(() => {}) })
    pumpRef.current()
  }, [queue, restoreAndStart])

  const retryFailed = useCallback(() => {
    queue.filter((item) => item.status === 'failed' && item.retryable !== false).forEach((item) => { void restoreAndStart(item.id).catch(() => {}) })
  }, [queue, restoreAndStart])

  const cancelFailed = useCallback(() => {
    const failedIds = queue.filter((item) => item.status === 'failed').map((item) => item.id)
    failedIds.forEach((id) => cancelUpload(id))
  }, [queue, cancelUpload])

  /** Kill switch: stop everything not yet finished; queued files never start. */
  const cancelAll = useCallback(() => {
    const ids = new Set([...pending.current.map((entry) => entry.item.id), ...queue.filter((item) => item.status !== 'complete').map((item) => item.id)])
    run.current += 1
    pending.current = []
    ids.forEach((id) => cancelUpload(id))
    checkIdle()
  }, [queue, cancelUpload, checkIdle])

  /** Resolves once nothing is waiting or uploading (paused uploads keep it waiting). */
  const whenIdle = useCallback(() => new Promise<void>((resolve) => { idleWaiters.current.push(resolve); checkIdle() }), [checkIdle])
  const uploadRun = useCallback(() => run.current, [])

  // Restore persisted uploads for this space on load (offer manual resume).
  useEffect(() => {
    if (!remoteToken) return
    let active = true
    void getUploadRecords().then((records) => {
      if (!active) return
      const mine = records.filter((record) => record.token === remoteToken)
      if (mine.length === 0) return
      // Drop unsupported records so they never resurrect as recoverable "paused" uploads.
      mine.filter((record) => rejectReason(record.name)).forEach((record) => {
        void deleteUpload(record.localId).catch(() => {})
      })
      // Same order as they were picked (records come back from IndexedDB in key order).
      const recoverable = mine.filter((record) => !rejectReason(record.name)).sort((a, b) => a.createdAt - b.createdAt || a.name.localeCompare(b.name, 'hu', { numeric: true }))
      if (recoverable.length === 0) return
      void Promise.all(recoverable.map((record) => getUploadBlob(record.localId))).then((blobs) => {
        if (!active) return
        setQueue((items) => {
          const restored: UploadItem[] = recoverable.map((record, index) => {
            const hasBlob = Boolean(blobs[index])
            return {
              id: record.localId,
              name: record.name,
              sizeBytes: record.sizeBytes,
              kind: record.kind,
              progress: hasBlob && record.chunkSizeBytes ? Math.min(100, Math.round((record.receivedChunks.length * record.chunkSizeBytes) / record.sizeBytes)) : 0,
              status: hasBlob ? 'paused' : 'reselect',
              folderId: record.folderId,
              error: hasBlob ? undefined : 'Válaszd ki újra a fájlt a folytatáshoz.',
            }
          })
          const existing = new Set(items.map((item) => item.id))
          return [...restored.filter((item) => !existing.has(item.id)), ...items]
        })
      }).catch(() => {})
    }).catch(() => {})
    return () => { active = false }
  }, [remoteToken])

  useEffect(() => () => {
    engines.current.forEach((engine) => engine.cancel())
    pending.current = []
  }, [])

  const createFolder = useCallback(async (name: string) => {
    const folder = await repository.createFolder(name)
    refresh()
    return folder
  }, [refresh, repository])

  const moveToTrash = useCallback(async (ids: string[]) => {
    const moved = await repository.deleteFiles(ids)
    refresh()
    return moved
  }, [refresh, repository])

  const restore = useCallback(async (ids: string[]) => {
    const restored = await repository.restoreFiles(ids)
    refresh()
    return restored
  }, [refresh, repository])

  const permanentlyDelete = useCallback(async (ids: string[]) => {
    await repository.permanentlyDeleteFiles(ids)
    refresh()
  }, [refresh, repository])

  return { reload, trashFolders, files, trash, folders, queue, addFiles, cancelUpload, retryUpload, pauseUpload, resumeUpload, reselectFile, pauseAll, resumeAll, retryFailed, cancelFailed, cancelAll, whenIdle, uploadRun, createFolder, moveToTrash, restore, permanentlyDelete, remoteError, remoteLoading }
}

export function useVisibleFiles(source: SharedFile[], activeFolderId: string, query: string, sort: FileSort, showingTrash: boolean) {
  return useMemo(() => source
    .filter((file) => (showingTrash || activeFolderId === 'all' || file.folderId === activeFolderId) && file.name.toLowerCase().includes(query.toLowerCase()))
    .sort((a, b) => sort === 'Oldest' ? a.uploadedAt - b.uploadedAt : sort === 'Name' ? a.name.localeCompare(b.name) : sort === 'Largest' ? b.sizeBytes - a.sizeBytes : b.uploadedAt - a.uploadedAt), [source, activeFolderId, query, sort, showingTrash])
}

export function folderFileCount(folder: Folder, files: SharedFile[]) {
  return folder.id === 'all' ? files.length : files.filter((file) => file.folderId === folder.id).length
}

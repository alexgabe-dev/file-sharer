import type { FileKind } from '@/lib/files/types'

export type PersistedUpload = {
  localId: string
  uploadId: string | null
  token: string
  name: string
  sizeBytes: number
  kind: FileKind
  folderId: string | null
  lastModified: number
  chunkSizeBytes: number
  totalChunks: number
  receivedChunks: number[]
  createdAt: number
}

const DB_NAME = 'shared-files-uploads'
const DB_VERSION = 1
const RECORDS = 'records'
const BLOBS = 'blobs'

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION)
      request.onupgradeneeded = () => {
        const db = request.result
        if (!db.objectStoreNames.contains(RECORDS)) db.createObjectStore(RECORDS, { keyPath: 'localId' })
        if (!db.objectStoreNames.contains(BLOBS)) db.createObjectStore(BLOBS, { keyPath: 'localId' })
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    } catch (error) {
      reject(error)
    }
  })
}

function request<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
}

async function withStore<T>(storeName: string, mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await openDb()
  try {
    const store = db.transaction(storeName, mode).objectStore(storeName)
    return await request(run(store))
  } finally {
    db.close()
  }
}

// Record writes and deletes run one after another in call order. Each call opens its own connection,
// so without this a delete issued after a put could land first and a cancelled upload would come back.
let recordChain: Promise<unknown> = Promise.resolve()
function serial<T>(run: () => Promise<T>): Promise<T> {
  const next = recordChain.then(run, run)
  recordChain = next.catch(() => {})
  return next
}

export function putUploadRecord(record: PersistedUpload): Promise<void> {
  return serial(async () => { await withStore(RECORDS, 'readwrite', (store) => store.put(record)) })
}

export async function getUploadRecords(): Promise<PersistedUpload[]> {
  const result = await withStore(RECORDS, 'readonly', (store) => store.getAll())
  return result as PersistedUpload[]
}

export function deleteUploadRecord(localId: string): Promise<void> {
  return serial(async () => { await withStore(RECORDS, 'readwrite', (store) => store.delete(localId)) })
}

export async function putUploadBlob(localId: string, blob: Blob): Promise<void> {
  await withStore(BLOBS, 'readwrite', (store) => store.put({ localId, blob }))
}

export async function getUploadBlob(localId: string): Promise<Blob | undefined> {
  const result = await withStore(BLOBS, 'readonly', (store) => store.get(localId))
  const entry = result as { localId: string; blob: Blob } | undefined
  return entry?.blob
}

/**
 * Forget an upload. The record goes first, in order with other record writes and in its own
 * transaction, so it is never stuck behind a large file still being written to the blob store
 * (a reload in that window would otherwise bring a cancelled upload back). The blob follows.
 */
export function deleteUpload(localId: string): Promise<void> {
  const record = serial(async () => { await withStore(RECORDS, 'readwrite', (store) => store.delete(localId)) })
  const blob = withStore(BLOBS, 'readwrite', (store) => store.delete(localId)).then(() => undefined)
  return Promise.all([record, blob]).then(() => undefined)
}

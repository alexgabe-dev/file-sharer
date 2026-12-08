/** A file plus the folder path (relative to the drop target) it should land in. */
export type TreeFile = { file: File; dirs: string[] }

type FsEntry = { isFile: boolean; isDirectory: boolean; name: string }
type FsFileEntry = FsEntry & { file: (ok: (file: File) => void, fail: (error: unknown) => void) => void }
type FsDirEntry = FsEntry & { createReader: () => { readEntries: (ok: (entries: FsEntry[]) => void, fail: (error: unknown) => void) => void } }

const readFile = (entry: FsFileEntry) => new Promise<File>((resolve, reject) => entry.file(resolve, reject))

async function readAll(entry: FsDirEntry): Promise<FsEntry[]> {
  const reader = entry.createReader()
  const out: FsEntry[] = []
  // readEntries returns batches (Chrome: 100); call until it returns none.
  for (;;) {
    const batch = await new Promise<FsEntry[]>((resolve, reject) => reader.readEntries(resolve, reject))
    if (batch.length === 0) return out
    out.push(...batch)
  }
}

const IGNORED = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini'])

async function walk(entry: FsEntry, dirs: string[], out: TreeFile[]) {
  if (IGNORED.has(entry.name)) return
  // One unreadable file or folder (too long a path, no permission) is skipped, not the whole drop.
  try {
    if (entry.isFile) { out.push({ file: await readFile(entry as FsFileEntry), dirs }); return }
    if (entry.isDirectory) for (const child of await readAll(entry as FsDirEntry)) await walk(child, [...dirs, entry.name], out)
  } catch { /* skipped */ }
}

/** Files from a drag-and-drop, including whole folder trees where the browser supports it. */
export async function collectDropped(transfer: DataTransfer): Promise<TreeFile[]> {
  const items = Array.from(transfer.items ?? []).filter((item) => item.kind === 'file')
  const entries = items.map((item) => (item as DataTransferItem & { webkitGetAsEntry?: () => FsEntry | null }).webkitGetAsEntry?.() ?? null)
  if (entries.length === 0 || entries.some((entry) => entry === null)) return Array.from(transfer.files).map((file) => ({ file, dirs: [] }))
  const out: TreeFile[] = []
  for (const entry of entries) await walk(entry as FsEntry, [], out)
  return out
}

/** Files from an <input webkitdirectory> selection. */
export function collectFromInput(list: FileList): TreeFile[] {
  return Array.from(list).filter((file) => !IGNORED.has(file.name)).map((file) => {
    const parts = (file.webkitRelativePath || file.name).split('/').filter(Boolean)
    return { file, dirs: parts.slice(0, -1) }
  })
}

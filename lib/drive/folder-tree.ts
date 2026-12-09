import { ApiError } from '@/lib/api/client'
import { createFolder, createFolderTree, listFolders } from '@/lib/drive/api'

/**
 * Make sure every folder path ("a/b/c", relative to `baseFolderId`) exists and return path → folder id
 * ('' maps to the base). One request on current servers; older ones get one folder at a time.
 */
export async function ensureFolderPaths(token: string, paths: string[], baseFolderId: string | null): Promise<Map<string, string | null>> {
  const ensured = new Map<string, string | null>([['', baseFolderId]])
  if (paths.length === 0) return ensured
  const allPaths = new Set<string>()
  for (const path of paths) {
    const parts = path.split('/')
    for (let depth = 1; depth <= parts.length; depth += 1) allPaths.add(parts.slice(0, depth).join('/'))
  }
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
  const fetchKnown = async () => (await listFolders(token)).map((folder) => ({ id: folder.id, name: folder.name, parentId: folder.parentId ?? null }))
  let known = await fetchKnown()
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
      known = await fetchKnown()
      const again = known.find((folder) => folder.parentId === parentId && same(folder.name, name))
      if (!again) throw error
      ensured.set(path, again.id)
    }
  }
  return ensured
}

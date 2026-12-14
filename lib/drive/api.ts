import { apiBaseUrl, apiDelete, apiGet, apiJson } from '@/lib/api/client'
import type { ApiFile, ApiFolder } from '@/lib/api/types'

export type SpaceSummary = { token: string; name: string; kind: 'drive' | 'vault' | 'space'; locked: boolean; custom?: boolean }
export type Usage = { usedBytes: number; fileCount: number; trashBytes: number; trashCount: number; quotaBytes: number; maxFiles: number; maxUploadBytes: number; total?: { usedBytes: number; fileCount: number; trashBytes: number; diskFreeBytes: number | null } | null }
export type ShareLink = {
  id: string; token: string; kind: 'file' | 'folder'; targetId: string | null; targetName: string
  hasPassword: boolean; allowDownload: boolean; allowUpload: boolean; uploadCount: number; uploadBytes: number; maxUploadFiles: number | null; maxUploadBytes: number | null; downloadCount: number; lastUploadAt: string | null; expiresAt: string | null; createdAt: string; accessCount: number; lastAccessedAt: string | null
}
export type ShareOptions = { expiresInDays?: number | null; password?: string | null; allowDownload?: boolean; allowUpload?: boolean; maxUploadFiles?: number | null; maxUploadBytes?: number | null }

const space = (token: string) => `/api/v1/spaces/${encodeURIComponent(token)}`

export const listSpaces = () => apiGet<SpaceSummary[]>('/api/v1/spaces')
export const unlockSpace = (token: string, password: string) => apiJson<{ unlocked: boolean }>(`${space(token)}/unlock`, { body: { password } })
export const lockSpace = (token: string) => apiJson<{ locked: boolean }>(`${space(token)}/lock`, { body: {} })
// Owner-created protected folders
export const createVault = (name: string, password: string) => apiJson<{ space: SpaceSummary }>('/api/v1/spaces', { body: { name, password } })
export const updateVault = (token: string, changes: { name?: string; password?: string }) => apiJson<{ space: SpaceSummary }>(space(token), { method: 'PATCH', body: changes })
export const deleteVault = (token: string) => apiDelete<{ deleted: boolean }>(space(token))
export const getUsage = (token: string) => apiGet<Usage>(`${space(token)}/usage`)
/** Files whose name or content (PDF, Word, text) has every word; snippets mark matches with \u0002 … \u0003. */
export const searchContent = (token: string, query: string) => apiGet<{ results: Array<{ fileId: string; snippet: string | null }> }>(`${space(token)}/search?q=${encodeURIComponent(query)}`)

export const listFolders = (token: string) => apiGet<ApiFolder[]>(`${space(token)}/folders`)
/** Find-or-create a whole folder tree in one request: path ("a/b/c") → folder id. */
export const createFolderTree = (token: string, parentId: string | null, paths: string[]) => apiJson<{ folders: Record<string, string>; created: number }>(`${space(token)}/folders/tree`, { body: { parentId, paths } })
export const createFolder = (token: string, name: string, parentId: string | null) => apiJson<{ folder: ApiFolder }>(`${space(token)}/folders`, { body: { name, parentId } })
export const updateFolder = (token: string, id: string, patch: { name?: string; parentId?: string | null; starred?: boolean }) => apiJson<{ folder: ApiFolder }>(`${space(token)}/folders/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch })
export const updateFile = (token: string, id: string, patch: { name?: string; folderId?: string | null; starred?: boolean }) => apiJson<{ file: ApiFile }>(`${space(token)}/files/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch })
/** Move into a folder of this space, or — with `targetSpace` — of another one (drive ⇄ protected folders). */
export const moveItems = (token: string, ids: string[], folderIds: string[], targetFolderId: string | null, targetSpace?: string) => apiJson<{ moved: number; revokedLinks?: number }>(`${space(token)}/move`, { body: { ids, folderIds, targetFolderId, ...(targetSpace ? { targetSpace } : {}) } })
export const trashItems = (token: string, ids: string[], folderIds: string[]) => apiJson<{ files: ApiFile[] }>(`${space(token)}/trash`, { body: { ids, folderIds } })
export const restoreItems = (token: string, ids: string[], folderIds: string[]) => apiJson<{ files: ApiFile[] }>(`${space(token)}/restore`, { body: { ids, folderIds } })
export const purgeItems = (token: string, ids: string[], folderIds: string[]) => apiDelete<{ deleted: number }>(`${space(token)}/trash`, { ids, folderIds })
export const emptyTrash = (token: string) => apiDelete<{ deleted: number }>(`${space(token)}/trash`, { all: true })

export function zipUrl(token: string, ids: string[], folderIds: string[]) {
  const params = new URLSearchParams()
  if (ids.length) params.set('ids', ids.join(','))
  if (folderIds.length) params.set('folderIds', folderIds.join(','))
  return `${apiBaseUrl()}${space(token)}/download?${params.toString()}`
}

export const listShares = (token: string) => apiGet<ShareLink[]>(`${space(token)}/shares`)
export const createShare = (token: string, target: { fileId?: string; folderId?: string }, options: ShareOptions) => apiJson<{ share: ShareLink }>(`${space(token)}/shares`, { body: { ...target, ...options } })
export const updateShare = (token: string, id: string, options: ShareOptions) => apiJson<{ share: ShareLink }>(`${space(token)}/shares/${encodeURIComponent(id)}`, { method: 'PATCH', body: options })
export const revokeShare = (token: string, id: string) => apiDelete<{ revoked: boolean }>(`${space(token)}/shares/${encodeURIComponent(id)}`)
export const shareUrl = (shareToken: string) => `${typeof window === 'undefined' ? '' : window.location.origin}/share/${encodeURIComponent(shareToken)}`

// ---- Public (anonymous) share access --------------------------------------

export type PublicShareFile = Omit<ApiFile, 'slug' | 'starred' | 'deletedAt'>
export type PublicShareFolder = { id: string; name: string; parentId: string | null }
export type PublicShare = {
  share: { name: string; kind: 'file' | 'folder'; allowDownload: boolean; allowUpload: boolean; expiresAt: string | null; rootFolderId?: string; maxFileBytes?: number; chunkSizeBytes?: number; undoSeconds?: number; remainingFiles?: number | null; remainingBytes?: number | null }
  file?: PublicShareFile
  folders?: PublicShareFolder[]
  files?: PublicShareFile[]
}
const publicBase = (shareToken: string) => `/api/v1/public/shares/${encodeURIComponent(shareToken)}`
export const getPublicShare = (shareToken: string) => apiGet<PublicShare>(publicBase(shareToken))
export const unlockPublicShare = (shareToken: string, password: string) => apiJson<{ unlocked: boolean }>(`${publicBase(shareToken)}/unlock`, { body: { password } })
export const publicContentUrl = (shareToken: string, fileId: string, download = false) => `${apiBaseUrl()}${publicBase(shareToken)}/files/${encodeURIComponent(fileId)}/content${download ? '?download=1' : ''}`
export const publicThumbnailUrl = (shareToken: string, fileId: string) => `${apiBaseUrl()}${publicBase(shareToken)}/files/${encodeURIComponent(fileId)}/thumbnail`
export const publicPreviewUrl = (shareToken: string, fileId: string) => `${apiBaseUrl()}${publicBase(shareToken)}/files/${encodeURIComponent(fileId)}/preview`
export const publicZipUrl = (shareToken: string) => `${apiBaseUrl()}${publicBase(shareToken)}/download`

// ---- File request links (anyone can upload into one folder, sees nothing) ----

export type UploadRequest = {
  id: string; token: string; title: string; message: string | null; folderId: string | null; folderName: string | null
  hasPassword: boolean; imagesOnly: boolean; expiresAt: string | null; createdAt: string; uploadCount: number; lastUploadAt: string | null
}
export const listRequests = (token: string) => apiGet<UploadRequest[]>(`${space(token)}/requests`)
export const createRequest = (token: string, input: { title: string; message?: string; folderId: string | null; password?: string; expiresInDays: number | null; imagesOnly: boolean }) => apiJson<{ request: UploadRequest }>(`${space(token)}/requests`, { body: input })
export const revokeRequest = (token: string, id: string) => apiDelete<{ revoked: boolean }>(`${space(token)}/requests/${encodeURIComponent(id)}`)
export const requestUrl = (requestToken: string) => `${typeof window === 'undefined' ? '' : window.location.origin}/feltoltes/${encodeURIComponent(requestToken)}`

export type PublicRequest = { title: string; message: string | null; imagesOnly: boolean; expiresAt: string | null; maxFileBytes: number; chunkSizeBytes: number }
const requestBase = (requestToken: string) => `/api/v1/public/requests/${encodeURIComponent(requestToken)}`
export const getPublicRequest = (requestToken: string) => apiGet<PublicRequest>(requestBase(requestToken))
export const unlockPublicRequest = (requestToken: string, password: string) => apiJson<{ unlocked: boolean }>(`${requestBase(requestToken)}/unlock`, { body: { password } })

// ---- Activity log and signed-in devices (owner) ------------------------------------
export type Device = { browser: string; os: string; mobile: boolean }
export type ActivityEntry = {
  id: number; at: string; startedAt: string; actor: 'owner' | 'member' | 'request' | 'share' | 'anonymous'; actorName: string | null
  action: string; target: string | null; detail: string | null; count: number
  space: { name: string | null; kind: string | null; token: string | null; locked: boolean } | null
  device: Device | null; ip: string | null; current: boolean
}
export type SessionInfo = { id: string; createdAt: string; lastSeenAt: string; role: 'owner' | 'member'; device: Device | null; ip: string | null; current: boolean }
export const listActivity = (before?: number) => apiGet<{ entries: ActivityEntry[]; nextBefore: number | null }>(`/api/v1/naplo${before ? `?before=${before}` : ''}`)
export const listSessions = () => apiGet<SessionInfo[]>('/api/v1/eszkozok')
export const revokeSession = (id: string) => apiDelete<{ revoked: boolean }>(`/api/v1/eszkozok/${encodeURIComponent(id)}`)
export const revokeOtherSessions = () => apiJson<{ revoked: number }>('/api/v1/eszkozok/tobbi-kijelentkeztetese', { body: {} })

// ---- Passkeys (owner) -----------------------------------------------------------------
export type PasskeyInfo = { id: string; name: string; synced: boolean; createdAt: string; lastUsedAt: string | null }
export type SecurityState = { twoFactor: boolean; email: string | null; passkeys: PasskeyInfo[]; rpId: string }
export const getSecurity = () => apiGet<SecurityState>('/api/v1/passkeys')
export const passkeyRegistrationOptions = () => apiJson<unknown>('/api/v1/passkeys/options', { body: {} })
export const addPasskey = (response: unknown, name: string) => apiJson<SecurityState & { passkey: PasskeyInfo }>('/api/v1/passkeys', { body: { response, name } })
export const renamePasskey = (id: string, name: string) => apiJson<SecurityState>(`/api/v1/passkeys/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name } })
export const removePasskey = (id: string) => apiDelete<SecurityState>(`/api/v1/passkeys/${encodeURIComponent(id)}`)

// ---- Link statistics, guest undo, "new" badges, upload e-mails ----
export type ShareEvent = { at: string; kind: 'open' | 'download' | 'upload' | 'delete'; count: number; detail: string | null; device: string | null; ip: string | null }
export type ShareStats = { totals: { opens: number; visitors: number; downloads: number; uploads: number; uploadBytes: number }; events: ShareEvent[] }
export const getShareStats = (token: string, id: string) => apiGet<ShareStats>(`${space(token)}/shares/${encodeURIComponent(id)}/events`)
export const removeOwnUpload = (shareToken: string, fileId: string, receipt: string) => apiDelete<{ removed: boolean }>(`${publicBase(shareToken)}/files/${encodeURIComponent(fileId)}`, undefined, { 'X-Upload-Receipt': receipt })
export const markFilesSeen = (token: string, ids: string[]) => apiJson<{ seen: number }>(`${space(token)}/files/seen`, { body: { ids } })
export type NotificationState = { configured: boolean; missing: string[]; recipient: string | null; lastSentAt: string | null; waitingUploads: number; quietMinutes: number }
export const getNotifications = () => apiGet<NotificationState>('/api/v1/notifications')
export const sendTestNotification = () => apiJson<{ sent: boolean; recipient: string }>('/api/v1/notifications/test', { body: {} })

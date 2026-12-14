export type ApiSpace = { token: string; name: string; createdAt: string; updatedAt: string }
export type ApiFolder = { id: string; name: string; createdAt: string; parentId?: string | null; starred?: boolean; updatedAt?: string; deletedAt?: string | null }
export type FileStatus = 'processing' | 'ready' | 'failed'
export type ApiFile = { id: string; name: string; mimeType: string; sizeBytes: number; uploadedAt: string; folderId: string | null; status: FileStatus; width: number | null; height: number | null; durationSeconds: number | null; hasThumbnail: boolean; hasPreview?: boolean; slug: string | null; starred?: boolean; updatedAt?: string; deletedAt?: string | null; uploaderName?: string | null; isNew?: boolean }
export type ApiErrorBody = { error?: { code?: string; message?: string } }

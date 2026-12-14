import { contentUrl, downloadUrl, previewUrl, thumbnailUrl } from '@/lib/api/client'
import { mediaSrc } from './media-src'
import type { ApiFile } from '@/lib/api/types'
import type { SharedFile } from './types'

const kind = (mime: string): SharedFile['kind'] => mime.startsWith('image/') ? 'image' : mime.startsWith('video/') ? 'video' : 'document'

export function apiFileToShared(token: string, file: ApiFile): SharedFile {
  const fileKind = kind(file.mimeType)
  return {
    id: file.id,
    name: file.name,
    kind: fileKind,
    sizeBytes: file.sizeBytes,
    uploadedLabel: new Date(file.uploadedAt).toLocaleDateString(),
    uploadedAt: Date.parse(file.uploadedAt),
    src: mediaSrc(file.mimeType, file, { content: contentUrl(token, file.id), preview: previewUrl(token, file.id), thumbnail: thumbnailUrl(token, file.id) }),
    thumbnailUrl: file.hasThumbnail ? thumbnailUrl(token, file.id) : undefined,
    downloadUrl: downloadUrl(token, file.id),
    status: file.status,
    width: file.width ?? undefined,
    height: file.height ?? undefined,
    durationSeconds: file.durationSeconds ?? undefined,
    slug: file.slug ?? undefined,
    color: 'bg-secondary',
    folderId: file.folderId ?? 'all',
    mimeType: file.mimeType,
    starred: Boolean(file.starred),
    updatedAt: Date.parse(file.updatedAt ?? file.uploadedAt),
    deletedAt: file.deletedAt ? Date.parse(file.deletedAt) : undefined,
    uploaderName: file.uploaderName ?? undefined,
    isNew: Boolean(file.isNew),
  }
}

import { memo } from 'react'
import { extensionOf } from '@/lib/drive/format'

/** Tag colours by family, matching the extension chips on vizitor.hu/adatok. */
const families: Array<{ color: string; label: string; ext: string[] }> = [
  { color: '#e2675a', label: 'PDF', ext: ['pdf'] },
  { color: '#7fa7e8', label: 'Dokumentum', ext: ['doc', 'docx', 'odt', 'rtf', 'pages', 'txt', 'md'] },
  { color: '#3fa86b', label: 'Táblázat', ext: ['xls', 'xlsx', 'ods', 'numbers'] },
  { color: '#4fbf8b', label: 'Adat', ext: ['csv', 'tsv'] },
  { color: '#e0b84f', label: 'Kód', ext: ['json', 'xml', 'js', 'ts', 'tsx', 'html', 'css', 'py', 'sql', 'sh', 'yml', 'yaml'] },
  { color: '#f0a03c', label: 'Bemutató', ext: ['ppt', 'pptx', 'odp', 'key'] },
  { color: '#ff5c35', label: 'Archívum', ext: ['zip', 'rar', '7z', 'tar', 'gz'] },
  { color: '#c38cf2', label: 'Hang', ext: ['mp3', 'm4a', 'wav', 'flac', 'ogg', 'aac'] },
  { color: '#e8a0c0', label: 'Kép', ext: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'svg', 'psd', 'ai'] },
  { color: '#ff8a6b', label: 'Videó', ext: ['mp4', 'mov', 'webm', 'mkv', 'avi'] },
]
const byExt = new Map(families.flatMap((family) => family.ext.map((ext) => [ext, family] as const)))

export function fileFamily(name: string, mimeType = '') {
  const ext = extensionOf(name)
  const family = byExt.get(ext) ?? (mimeType.startsWith('image/') ? byExt.get('jpg') : mimeType.startsWith('video/') ? byExt.get('mp4') : undefined)
  return { ext: ext.slice(0, 4).toUpperCase(), color: family?.color ?? '#9aa4aa', label: family?.label ?? 'Fájl' }
}

const sizes = { sm: 'h-[30px] w-6', md: 'h-[42px] w-[34px]', lg: 'h-[84px] w-[68px] vz-lg' }

export const FileGlyph = memo(function FileGlyph({ name, mimeType, size = 'md' }: { name: string; mimeType?: string; size?: keyof typeof sizes }) {
  const { ext, color } = fileFamily(name, mimeType)
  return <span className={`vz-file ${sizes[size]}`} aria-hidden>
    <svg viewBox="0 0 32 40"><path d="M5 1h15l11 11v23a4 4 0 0 1-4 4H5a4 4 0 0 1-4-4V5a4 4 0 0 1 4-4z" /><path className="vz-fold" d="M20 1v8a3 3 0 0 0 3 3h8" /></svg>
    {ext && size !== 'sm' && <b style={{ background: color }}>{ext}</b>}
    {size === 'sm' && <i className="absolute bottom-[22%] left-[18%] h-[3px] w-[64%] rounded-full" style={{ background: color }} />}
  </span>
})

export const FolderGlyph = memo(function FolderGlyph({ className = 'h-6 w-[30px]' }: { className?: string }) {
  return <svg className={`vz-folder shrink-0 ${className}`} viewBox="0 0 40 32" aria-hidden><path d="M2 6a4 4 0 0 1 4-4h9.2a4 4 0 0 1 3 1.4L20.6 6H34a4 4 0 0 1 4 4v16a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4z" /><path className="vz-folder-tab" d="M2 11h36v15a4 4 0 0 1-4 4H6a4 4 0 0 1-4-4z" /></svg>
})

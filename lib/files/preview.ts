import type { SharedFile } from './types'

const TEXT_MIME = new Set(['application/json', 'application/xml', 'application/javascript', 'application/x-javascript', 'application/x-yaml', 'application/yaml', 'application/x-sh', 'application/sql', 'application/toml', 'application/x-httpd-php', 'application/ld+json', 'application/x-ndjson'])
const TEXT_EXT = new Set(['txt', 'md', 'markdown', 'csv', 'tsv', 'log', 'json', 'jsonc', 'xml', 'yml', 'yaml', 'toml', 'ini', 'cfg', 'conf', 'env', 'sh', 'bash', 'zsh', 'ps1', 'bat', 'sql', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'css', 'scss', 'html', 'htm', 'vue', 'svelte', 'php', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h', 'cpp', 'hpp', 'cs', 'swift', 'srt', 'vtt', 'gitignore', 'dockerfile', 'tex', 'rtf'])

export type PreviewKind = 'pdf' | 'text' | 'docx'

/** Documents the viewer can show itself (PDF via pdf.js, Word via docx-preview, text as plain text). */
export function previewKind(file: Pick<SharedFile, 'name' | 'mimeType'>): PreviewKind | null {
  const mime = (file.mimeType ?? '').toLowerCase()
  const ext = file.name.includes('.') ? file.name.split('.').pop()!.toLowerCase() : file.name.toLowerCase()
  if (mime === 'application/pdf' || ext === 'pdf') return 'pdf'
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === 'docx' || ext === 'docm' || ext === 'dotx') return 'docx'
  if (mime.startsWith('text/') || TEXT_MIME.has(mime) || TEXT_EXT.has(ext)) return 'text'
  return null
}

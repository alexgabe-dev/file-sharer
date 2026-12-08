const sizeUnits = ['B', 'KB', 'MB', 'GB', 'TB']

/** Human file size with Hungarian decimal comma (1,5 MB). */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const exponent = Math.min(sizeUnits.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)))
  const value = bytes / 1024 ** exponent
  return `${value.toLocaleString('hu-HU', { maximumFractionDigits: value < 10 && exponent > 0 ? 1 : 0 })} ${sizeUnits[exponent]}`
}

const dateFormat = new Intl.DateTimeFormat('hu-HU', { year: 'numeric', month: 'short', day: 'numeric' })
const timeFormat = new Intl.DateTimeFormat('hu-HU', { hour: '2-digit', minute: '2-digit' })
const relative = new Intl.RelativeTimeFormat('hu-HU', { numeric: 'auto' })

/** Compact "modified" label: relative for today/yesterday, a date otherwise. */
export function formatDate(timestamp?: number): string {
  if (!timestamp || !Number.isFinite(timestamp)) return '—'
  const diffMs = Date.now() - timestamp
  if (diffMs < 60_000) return 'épp most'
  if (diffMs < 3_600_000) return relative.format(-Math.round(diffMs / 60_000), 'minute')
  const date = new Date(timestamp)
  const today = new Date()
  if (date.toDateString() === today.toDateString()) return timeFormat.format(date)
  const yesterday = new Date(today)
  yesterday.setDate(today.getDate() - 1)
  if (date.toDateString() === yesterday.toDateString()) return `tegnap ${timeFormat.format(date)}`
  return dateFormat.format(date)
}

export function formatExpiry(iso: string | null): string {
  if (!iso) return 'Nem jár le'
  const ms = Date.parse(iso) - Date.now()
  if (ms <= 0) return 'Lejárt'
  const days = Math.ceil(ms / 86_400_000)
  return days <= 1 ? 'Lejár 24 órán belül' : `Lejár ${days} nap múlva`
}

const collator = new Intl.Collator('hu', { numeric: true, sensitivity: 'base' })
export const compareNames = (a: string, b: string) => collator.compare(a, b)

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : ''
}

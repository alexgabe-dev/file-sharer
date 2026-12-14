/**
 * Receipts of the files this browser uploaded through a share link. Only the
 * receipt lets the uploader take a fresh file back; the server keeps its hash.
 * Kept per link in localStorage, for a month (the "Saját" badge), then dropped.
 */
export type Receipt = { receipt: string; at: number }

const KEEP_MS = 30 * 86400_000
const keyOf = (shareToken: string) => `vz-receipts:${shareToken}`

export function readReceipts(shareToken: string): Record<string, Receipt> {
  try {
    const raw = JSON.parse(window.localStorage.getItem(keyOf(shareToken)) ?? '{}') as Record<string, Receipt>
    const now = Date.now()
    return Object.fromEntries(Object.entries(raw).filter(([, value]) => value && typeof value.receipt === 'string' && typeof value.at === 'number' && now - value.at < KEEP_MS))
  } catch { return {} }
}

export function writeReceipts(shareToken: string, receipts: Record<string, Receipt>) {
  try { window.localStorage.setItem(keyOf(shareToken), JSON.stringify(receipts)) } catch { /* private mode: the badge just won't survive a reload */ }
}

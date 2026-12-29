import type Database from 'better-sqlite3'
import type { FastifyRequest } from 'fastify'

export type ActivityAction =
  | 'login' | 'login_failed' | 'logout' | 'session_revoked'
  | 'upload' | 'folder_create' | 'rename' | 'move' | 'trash' | 'restore' | 'purge'
  | 'share_create' | 'share_revoke' | 'request_create' | 'request_revoke'
  | 'vault_create' | 'vault_update' | 'vault_delete' | 'vault_unlock_failed'
  | 'blog_save' | 'blog_publish' | 'blog_schedule' | 'blog_unpublish' | 'blog_delete' | 'blog_restore' | 'blog_image' | 'blog_settings'
  | 'second_factor_failed' | 'passkey_add' | 'passkey_remove'

export type Actor = { actor: 'owner' | 'member' | 'request' | 'share' | 'anonymous'; name?: string | null; sessionId?: string | null }

export type ActivityEntry = { action: ActivityAction; spaceId?: string | null; target?: string | null; detail?: string | null; count?: number }

/** Events from the same person in a burst become one row: "Kati uploaded 12 photos". */
const MERGE_WINDOW_MS = 10 * 60_000
const MERGEABLE = new Set<ActivityAction>(['upload', 'folder_create', 'login_failed', 'vault_unlock_failed', 'second_factor_failed'])
/**
 * A folder upload creates a whole tree, each subfolder with a different parent: those merge
 * regardless of the parent, and the row keeps the first (top) folder and where it was made.
 */
const KEEP_FIRST = new Set<ActivityAction>(['folder_create'])
const RETENTION_DAYS = 365

export function actorOf(request: FastifyRequest): Actor {
  const session = request.accessSession
  if (!session) return { actor: 'anonymous' }
  return { actor: session.scope === 'owner' ? 'owner' : 'member', sessionId: session.id }
}

let lastPrune = 0

export function logActivity(db: Database.Database, who: Actor, entry: ActivityEntry, ip?: string | null) {
  const now = new Date()
  const at = now.toISOString()
  const count = entry.count ?? 1
  try {
    if (MERGEABLE.has(entry.action)) {
      const since = new Date(now.getTime() - MERGE_WINDOW_MS).toISOString()
      const keepFirst = KEEP_FIRST.has(entry.action)
      const recent = db.prepare(`SELECT id FROM activity_log WHERE notified_at IS NULL AND action = ? AND actor = ? AND COALESCE(actor_name, '') = ? AND COALESCE(session_id, '') = ? AND COALESCE(space_id, '') = ? AND (? OR COALESCE(detail, '') = ?) AND COALESCE(ip, '') = ? AND at >= ? ORDER BY id DESC LIMIT 1`)
        .get(entry.action, who.actor, who.name ?? '', who.sessionId ?? '', entry.spaceId ?? '', keepFirst ? 1 : 0, entry.detail ?? '', ip ?? '', since) as { id: number } | undefined
      if (recent) {
        if (keepFirst) db.prepare('UPDATE activity_log SET count = count + ?, at = ? WHERE id = ?').run(count, at, recent.id)
        else db.prepare('UPDATE activity_log SET count = count + ?, at = ?, target_name = COALESCE(?, target_name) WHERE id = ?').run(count, at, entry.target ?? null, recent.id)
        return
      }
    }
    db.prepare('INSERT INTO activity_log (at, started_at, actor, actor_name, session_id, space_id, action, target_name, detail, count, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(at, at, who.actor, who.name ?? null, who.sessionId ?? null, entry.spaceId ?? null, entry.action, entry.target ?? null, entry.detail ?? null, count, ip ?? null)
    if (now.getTime() - lastPrune > 3600_000) {
      lastPrune = now.getTime()
      db.prepare('DELETE FROM activity_log WHERE at < ?').run(new Date(now.getTime() - RETENTION_DAYS * 86400_000).toISOString())
    }
  } catch {
    // The log must never break the action it describes.
  }
}

/** "a.jpg" for one item, "a.jpg" + count for many: the reader sees "a.jpg és 4 további". */
export function summarize(names: string[]): { target: string | null; count: number } {
  return { target: names[0] ?? null, count: Math.max(1, names.length) }
}

// ---- Device labels from the User-Agent -------------------------------------------

export function deviceLabel(userAgent: string | null | undefined): { browser: string; os: string; mobile: boolean } {
  const ua = userAgent ?? ''
  // AI connections (see mcp/oauth.ts): "vizitor-mcp/1 (ChatGPT)".
  const connector = /^vizitor-mcp\/1 \((.*)\)$/.exec(ua)
  if (connector) return { browser: connector[1] || 'MI-csatlakozó', os: 'MI-csatlakozó', mobile: false }
  // The desktop uploader: "vizitor-desktop/1 (vizitor drop)".
  const desktop = /^vizitor-desktop\/1 \((.*)\)$/.exec(ua)
  if (desktop) return { browser: desktop[1] || 'Asztali feltöltő', os: 'Asztali feltöltő', mobile: false }
  const browser = /Edg\//.test(ua) ? 'Edge'
    : /OPR\/|Opera/.test(ua) ? 'Opera'
    : /SamsungBrowser/.test(ua) ? 'Samsung Internet'
    : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
    : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
    : /Safari\//.test(ua) ? 'Safari'
    : 'Ismeretlen böngésző'
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? 'Android'
    : /Windows/.test(ua) ? 'Windows'
    : /Mac OS X|Macintosh/.test(ua) ? 'macOS'
    : /Linux/.test(ua) ? 'Linux'
    : 'Ismeretlen rendszer'
  return { browser, os, mobile: /Mobi|iPhone|Android/.test(ua) }
}

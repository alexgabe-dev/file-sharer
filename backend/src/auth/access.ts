import type Database from 'better-sqlite3'
import type { config } from '../config'
import type { SpaceRow } from '../files/model'

export type SessionScope = 'owner' | 'legacy'
export type AccessSession = { id: string; scope: SessionScope }

export type SpaceAccess = 'ok' | 'locked' | 'hidden'

/** Whether the owner role exists in this deployment. */
export const ownerConfigured = (settings: typeof config) => Boolean(settings.ownerPasswordHash || settings.ownerPassword)

/**
 * Decide whether a session may use a space.
 * - owner: every space; vaults (the legacy one and owner-created protected
 *   folders) additionally need a per-session unlock.
 * - legacy (the original shared password): only the vault space when one is
 *   configured; everything otherwise (pre-drive behaviour).
 * Spaces a session may not use are reported as hidden (404), never as 403,
 * so their existence is not disclosed.
 */
export function spaceAccess(db: Database.Database, settings: typeof config, session: AccessSession | null, space: SpaceRow): SpaceAccess {
  if (settings.authDisabled) return 'ok'
  if (!session) return 'hidden'
  const isLegacyVault = Boolean(settings.vaultSpaceToken) && space.public_token === settings.vaultSpaceToken
  const isVault = isLegacyVault || space.kind === 'vault'
  if (session.scope === 'owner') {
    if (!isVault) return 'ok'
    const unlocked = db.prepare('SELECT 1 FROM session_unlocks WHERE session_id = ? AND space_id = ?').get(session.id, space.id)
    return unlocked ? 'ok' : 'locked'
  }
  // Owner-created protected folders are never visible to the shared password.
  if (space.kind === 'vault' && !isLegacyVault) return 'hidden'
  if (!settings.vaultSpaceToken) return 'ok'
  return isLegacyVault ? 'ok' : 'hidden'
}

export function unlockSpace(db: Database.Database, sessionId: string, spaceId: string) {
  db.prepare('INSERT INTO session_unlocks (session_id, space_id, unlocked_at) VALUES (?, ?, ?) ON CONFLICT(session_id, space_id) DO NOTHING').run(sessionId, spaceId, new Date().toISOString())
}

export function lockSpace(db: Database.Database, sessionId: string, spaceId: string) {
  db.prepare('DELETE FROM session_unlocks WHERE session_id = ? AND space_id = ?').run(sessionId, spaceId)
}

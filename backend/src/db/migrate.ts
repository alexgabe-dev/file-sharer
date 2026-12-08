import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import type Database from 'better-sqlite3'

/** Migrations that rebuild tables declare this header so FK actions never fire during the copy. */
const NO_FOREIGN_KEYS = '-- migrate:no-foreign-keys'

export function migrate(db: Database.Database, migrationsDir: string) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at TEXT NOT NULL)')
  const applied = new Set(db.prepare('SELECT version FROM schema_migrations').all().map((row) => (row as { version: string }).version))
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith('.sql')).sort()) {
    if (applied.has(file)) continue
    const sql = readFileSync(join(migrationsDir, file), 'utf8')
    const disableForeignKeys = sql.startsWith(NO_FOREIGN_KEYS)
    // PRAGMA foreign_keys is a no-op inside a transaction, so toggle it around it.
    if (disableForeignKeys) db.pragma('foreign_keys = OFF')
    try {
      db.transaction(() => {
        db.exec(sql)
        if (disableForeignKeys) {
          const violations = db.pragma('foreign_key_check') as unknown[]
          if (violations.length > 0) throw new Error(`Migration ${file} left ${violations.length} foreign key violation(s)`)
        }
        db.prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(file, new Date().toISOString())
      })()
    } finally {
      if (disableForeignKeys) db.pragma('foreign_keys = ON')
    }
  }
}

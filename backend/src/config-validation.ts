import { parse, resolve, sep } from 'node:path'
import type { config } from './config'

/** Fail fast on clearly-unsafe or invalid configuration before opening resources. */
export function validateConfig(settings: typeof config) {
  const root = resolve(settings.storageRoot)
  if (!root || root === parse(root).root || root === sep) {
    throw new Error('FILE_STORAGE_ROOT must be a dedicated directory, not the filesystem root.')
  }
  if (settings.frontendOrigins.length === 0) throw new Error('FRONTEND_ORIGIN must specify at least one exact origin.')
  if (!Number.isInteger(settings.port) || settings.port < 1 || settings.port > 65535) throw new Error('PORT is invalid.')
  for (const [name, token] of [['DRIVE_SPACE_TOKEN', settings.driveSpaceToken], ['VAULT_SPACE_TOKEN', settings.vaultSpaceToken]] as const) {
    if (token && (token.length < 16 || !/^[A-Za-z0-9_-]+$/.test(token))) throw new Error(`${name} must be at least 16 URL-safe characters.`)
  }
  if (settings.driveSpaceToken && settings.driveSpaceToken === settings.vaultSpaceToken) throw new Error('DRIVE_SPACE_TOKEN and VAULT_SPACE_TOKEN must differ.')
  if (Boolean(settings.blogCmsUrl) !== Boolean(settings.blogCmsApiKey)) throw new Error('BLOG_CMS_URL and BLOG_CMS_API_KEY must be set together.')
  // The API key travels with every request: https, or the CMS on this very machine.
  if (settings.blogCmsUrl && !/^(https:\/\/|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$)/.test(settings.blogCmsUrl)) throw new Error('BLOG_CMS_URL must be an https:// address (or http://127.0.0.1).')
  if (settings.uploadChunkSizeBytes < 1) throw new Error('UPLOAD_CHUNK_SIZE_BYTES must be positive.')
}

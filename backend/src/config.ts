import 'dotenv/config'

function required(name: string, fallback?: string) { const value = process.env[name] ?? fallback; if (!value) throw new Error(`Missing ${name}`); return value }

function numberFrom(name: string, fallback: number) {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) throw new Error(`Invalid ${name}`)
  return value
}

export const config = {
  port: Number(process.env.PORT ?? 3001),
  databasePath: required('DATABASE_PATH', './data/shared-files.db'),
  storageRoot: required('FILE_STORAGE_ROOT', './data/storage'),
  frontendOrigins: required('FRONTEND_ORIGIN', 'http://localhost:3000').split(',').map((origin) => origin.trim()).filter(Boolean),
  publicApiBaseUrl: required('PUBLIC_API_BASE_URL', 'http://localhost:3001').replace(/\/$/, ''),

  // Operational safety.
  logLevel: process.env.LOG_LEVEL ?? 'info',
  shutdownGracePeriodMs: numberFrom('SHUTDOWN_GRACE_PERIOD_MS', 15 * 1000),
  minFreeDiskBytes: numberFrom('MIN_FREE_DISK_BYTES', 1024 * 1024 * 1024),
  backupRoot: required('BACKUP_ROOT', './backups'),
  backupRetentionDays: numberFrom('BACKUP_RETENTION_DAYS', 7),
  appVersion: process.env.npm_package_version ?? 'unknown',

  // Password gate / sessions.
  accessPasswordHash: process.env.ACCESS_PASSWORD_HASH ?? '',
  accessPassword: process.env.ACCESS_PASSWORD ?? '',
  sessionTtlDays: numberFrom('SESSION_TTL_DAYS', 30),
  sessionCookieName: required('SESSION_COOKIE_NAME', 'barnus_session'),
  // Comma-separated; the domain the request host belongs to is used, so one API
  // can serve several frontends (e.g. barnus.vizitor.hu and tarhely.vizitor.hu).
  sessionCookieDomain: process.env.SESSION_COOKIE_DOMAIN ?? '',
  // Owner (full drive) password. Prefer the bcrypt hash; plaintext is dev-only.
  ownerPasswordHash: process.env.OWNER_PASSWORD_HASH ?? '',
  ownerPassword: process.env.OWNER_PASSWORD ?? '',
  // The owner's private drive space, created on startup when set.
  driveSpaceToken: process.env.DRIVE_SPACE_TOKEN ?? '',
  driveSpaceName: process.env.DRIVE_SPACE_NAME ?? 'Saját meghajtó',
  // A space that the legacy shared password unlocks (e.g. the Barnus album).
  // The owner sees it as a locked folder that must be unlocked with that password.
  vaultSpaceToken: process.env.VAULT_SPACE_TOKEN ?? '',
  authRateLimitMax: numberFrom('AUTH_RATE_LIMIT_MAX', 5),
  authRateLimitWindowMs: numberFrom('AUTH_RATE_LIMIT_WINDOW_MS', 60 * 1000),
  // Internal test/dev switch; production always enforces auth.
  authDisabled: false,

  // E-mail digest of uploads by others (file request links, shared password).
  // Sent through Resend, like vizitor.hu. Off unless RESEND_API_KEY and NOTIFY_EMAIL_TO are set.
  resendApiKey: process.env.RESEND_API_KEY ?? '',
  resendFromEmail: process.env.RESEND_FROM_EMAIL ?? 'vizitor tárhely <info@vizitor.hu>',
  notifyEmailTo: process.env.NOTIFY_EMAIL_TO ?? '',
  // Wait this long after the last upload of a burst before e-mailing it.
  notifyQuietMs: Math.max(10 * 60 * 1000, numberFrom('NOTIFY_QUIET_MS', 10 * 60 * 1000)),
  // Link in the e-mail; defaults to the first FRONTEND_ORIGIN.
  publicAppUrl: process.env.PUBLIC_APP_URL ?? '',

  // Two-step owner sign-in: after the password, a passkey (Touch ID, Face ID, Windows Hello)
  // or a 6-digit code e-mailed to OWNER_EMAIL (default: NOTIFY_EMAIL_TO). On as soon as either is
  // available (e-mail configured or a passkey added); TWO_FACTOR=off is the emergency switch.
  twoFactorEnabled: (process.env.TWO_FACTOR ?? 'on') !== 'off',
  ownerEmail: process.env.OWNER_EMAIL ?? process.env.NOTIFY_EMAIL_TO ?? '',
  // Passkeys are bound to this domain. Default: the host of PUBLIC_APP_URL or the tarhely origin.
  webauthnRpId: process.env.WEBAUTHN_RP_ID ?? '',

  // AI connector (MCP + OAuth) at <api>/mcp. Off unless MCP_ENABLED=true.
  mcpEnabled: (process.env.MCP_ENABLED ?? 'false') === 'true',
  // The API's public origin, e.g. https://api.tarhely.vizitor.hu (default: taken from the request).
  mcpPublicUrl: (process.env.MCP_PUBLIC_URL ?? '').replace(/\/$/, ''),

  // The vizitor.hu blog (Payload CMS) in the AI connector. Off unless both are set.
  blogCmsUrl: (process.env.BLOG_CMS_URL ?? '').replace(/\/$/, ''),
  // API key of a CMS user of its own (role: Szerkesztő), so it can be revoked there.
  blogCmsApiKey: process.env.BLOG_CMS_API_KEY ?? '',
  blogSiteUrl: (process.env.BLOG_SITE_URL ?? 'https://vizitor.hu').replace(/\/$/, ''),

  // Upload and quota limits.
  maxUploadBytes: numberFrom('MAX_UPLOAD_BYTES', 1024 * 1024 * 1024),
  maxFilesPerSpace: numberFrom('MAX_FILES_PER_SPACE', 10000),
  maxSpaceStorageBytes: numberFrom('MAX_SPACE_STORAGE_BYTES', 10 * 1024 * 1024 * 1024),
  uploadConcurrency: numberFrom('UPLOAD_CONCURRENCY', 3),
  // Drive mode accepts any file type; unknown types are always served as downloads.
  allowAnyFileType: (process.env.ALLOW_ANY_FILE_TYPE ?? 'true') !== 'false',

  // Resumable/chunked uploads.
  uploadChunkSizeBytes: numberFrom('UPLOAD_CHUNK_SIZE_BYTES', 8 * 1024 * 1024),
  maxUploadChunks: numberFrom('MAX_UPLOAD_CHUNKS', 8192),
  uploadSessionTtlMs: numberFrom('UPLOAD_SESSION_TTL_MS', 24 * 60 * 60 * 1000),
  uploadSessionCleanupIntervalMs: numberFrom('UPLOAD_SESSION_CLEANUP_INTERVAL_MS', 15 * 60 * 1000),

  // Abuse protection (single process, in-memory).
  rateLimitMax: numberFrom('RATE_LIMIT_MAX', 300),
  rateLimitWindowMs: numberFrom('RATE_LIMIT_WINDOW_MS', 60 * 1000),
  /** Signed-in browsers: a big folder upload is thousands of chunk requests a minute. */
  sessionRateLimitMax: numberFrom('SESSION_RATE_LIMIT_MAX', 6000),

  // Temporary upload cleanup.
  tempFileMaxAgeMs: numberFrom('TEMP_FILE_MAX_AGE_MS', 60 * 60 * 1000),
  tempCleanupIntervalMs: numberFrom('TEMP_CLEANUP_INTERVAL_MS', 15 * 60 * 1000),

  // Media processing (FFmpeg/ffprobe + Sharp).
  ffmpegPath: required('FFMPEG_PATH', 'ffmpeg'),
  ffprobePath: required('FFPROBE_PATH', 'ffprobe'),
  mediaProcessingConcurrency: numberFrom('MEDIA_PROCESSING_CONCURRENCY', 1),
  mediaProcessingTimeoutMs: numberFrom('MEDIA_PROCESSING_TIMEOUT_MS', 120 * 1000),
  mediaRetryDelayMs: numberFrom('MEDIA_RETRY_DELAY_MS', 15 * 1000),
  processingMaxAttempts: numberFrom('PROCESSING_MAX_ATTEMPTS', 3),
  thumbnailMaxDimension: numberFrom('THUMBNAIL_MAX_DIMENSION', 512),
  maxProcessableImagePixels: numberFrom('MAX_PROCESSABLE_IMAGE_PIXELS', 50 * 1000 * 1000),
  maxProcessableVideoDurationSeconds: numberFrom('MAX_PROCESSABLE_VIDEO_DURATION_SECONDS', 24 * 60 * 60),
}

# Operations

Practical runbook for running the Fastify backend on a single Ubuntu VPS behind nginx. The frontend runs on Vercel and calls this API directly over HTTPS.

## Quick reference (production VPS)

| What | Value |
| --- | --- |
| Code | `/opt/file-sharer` (git checkout of `main`) |
| systemd service | `file-sharer` (runs as user `file-sharer`) |
| Listens on | `127.0.0.1:7878` (nginx → `api.tarhely.vizitor.hu`) |
| Config | `/opt/file-sharer/backend/.env` (readable with `sudo`) |
| Database | `/var/lib/file-sharer/database/shared-files.db` |
| Files | `/var/lib/file-sharer/storage` |
| Backups | `/var/backups/file-sharer` |
| Frontend | Vercel → `tarhely.vizitor.hu` (legacy: `barnus.vizitor.hu`) |

Update after a push to `main` (run as your login user from `/opt/file-sharer`):

```bash
cd /opt/file-sharer && git checkout -- package-lock.json && git pull && npm ci && npm run backend:build && sudo systemctl restart file-sharer
```

Then check it (expects `"status":"ready"`; give it a few seconds after the restart):

```bash
curl -s http://127.0.0.1:7878/health/ready; echo
```

If it is not ready: `sudo systemctl status file-sharer --no-pager` and `sudo journalctl -u file-sharer -n 50 --no-pager`.

The CLI commands (`backend:backup`, `backend:restore`, `backend:status`, `backend:reconcile`) read `.env` from the current directory, i.e. `/opt/file-sharer/.env`, not `backend/.env` like the service. Without the config they fall back to development paths and fail (e.g. `EACCES ... /opt/file-sharer/backups`). Always run them with `env DOTENV_CONFIG_PATH=/opt/file-sharer/backend/.env`, as in the examples below.

Migrations: `014` (upload-enabled share links), `015` (link limits, statistics, guest undo, „Új” flag) and `016` (blog permission, deleted articles) run automatically at the first restart after the update; back up before releases that add migrations.

## Service user

Create a dedicated non-root user that owns only the application, database, storage, and backup directories.

```bash
sudo useradd --system --home /opt/file-sharer --shell /usr/sbin/nologin file-sharer
sudo mkdir -p /opt/file-sharer /var/lib/file-sharer/database /var/lib/file-sharer/storage /var/backups/file-sharer
sudo chown -R file-sharer:file-sharer /opt/file-sharer /var/lib/file-sharer
```

The backend never runs as root, binds only to `127.0.0.1`, and is reached only through nginx. FFmpeg/Sharp run under the same service user.

## Storage layout

```
/var/lib/file-sharer/
  database/shared-files.db      # SQLite (+ -wal/-shm)
  storage/
    objects/                    # original file binaries
    thumbs/                     # generated WebP thumbnails/posters
    upload-sessions/            # in-progress chunk data (not backed up)
    tmp/                        # transient assembly/write temp files
/var/backups/file-sharer/       # created by backend:backup
```

## Environment

Copy `backend/.env.example` to `backend/.env` and set production values:

```ini
PORT=7878
DATABASE_PATH=/var/lib/file-sharer/database/shared-files.db
FILE_STORAGE_ROOT=/var/lib/file-sharer/storage
FRONTEND_ORIGIN=https://tarhely.vizitor.hu,https://barnus.vizitor.hu
PUBLIC_API_BASE_URL=https://api.tarhely.vizitor.hu
LOG_LEVEL=info                  # requests are not logged; only warnings/errors and lifecycle events
SHUTDOWN_GRACE_PERIOD_MS=15000
MIN_FREE_DISK_BYTES=1073741824
BACKUP_ROOT=/var/backups/file-sharer
BACKUP_RETENTION_DAYS=7
ACCESS_PASSWORD_HASH=           # bcrypt hash of the shared password (required in production)
SESSION_TTL_DAYS=30
SESSION_COOKIE_NAME=barnus_session
SESSION_COOKIE_DOMAIN=.tarhely.vizitor.hu,.barnus.vizitor.hu
AUTH_RATE_LIMIT_MAX=5
AUTH_RATE_LIMIT_WINDOW_MS=60000
MCP_ENABLED=false               # AI connector at <api>/mcp (see docs/MCP.md)
MCP_PUBLIC_URL=https://api.tarhely.vizitor.hu
BLOG_CMS_URL=                   # vizitor.hu blog in the connector, with BLOG_CMS_API_KEY (see docs/MCP.md)
BLOG_CMS_API_KEY=
TWO_FACTOR=on                   # owner second step: passkey or e-mail code ("off" = emergency switch)
OWNER_EMAIL=                    # e-mail code recipient (default: NOTIFY_EMAIL_TO)
WEBAUTHN_RP_ID=                 # default: hostname of the frontend origin (tarhely.vizitor.hu)
```

### Two-step sign-in

The owner login asks for a second step once e-mail is configured (`RESEND_API_KEY` + `OWNER_EMAIL`/`NOTIFY_EMAIL_TO`) or at least one passkey is registered: a passkey (Touch ID, Face ID, Windows Hello) or a 6-digit code sent by e-mail (valid 10 minutes, 5 attempts). Passkeys are added in Napló → „kétlépcsős belépés”. The MCP connector approval page asks for the same step. Existing sessions stay valid. If you get locked out, set `TWO_FACTOR=off` in `backend/.env` and `sudo systemctl restart file-sharer`; turn it back on afterwards.

`FRONTEND_ORIGIN` is the exact Vercel production origin (comma-separated for previews if needed). Never use a wildcard. Generate `ACCESS_PASSWORD_HASH` with `node -e "console.log(require('bcryptjs').hashSync(process.argv[1], 12))" 'your-password'`.

### Content search

The drive search also looks inside PDF, Word (.docx) and text files. A background worker reads each file once after upload and stores its text in an SQLite full-text index (`file_text`, migration 013); searching never reads files. After the upgrade that adds it, the existing files are indexed on the first start; this runs in the background, one file at a time, so the API stays responsive. Scanned PDFs without a text layer cannot be searched (no OCR). Large files are capped (60 MB documents, 8 MB text files, 400 000 characters each).

## systemd

```bash
sudo cp docs/file-sharer.service.example /etc/systemd/system/file-sharer.service
sudo systemctl daemon-reload
sudo systemctl enable --now file-sharer
sudo systemctl status file-sharer
```

Logs: `journalctl -u file-sharer -f`. Logs are structured JSON (pino). Requests are not logged one by one (bot scans would drown everything else); server errors (5xx) are, with the request id, method, redacted URL and the stack trace.

## Health checks

- `GET /health/live` — process is running.
- `GET /health/ready` — SQLite reachable + storage writable; returns 503 otherwise.

```bash
curl -s http://127.0.0.1:7878/health/live
curl -s http://127.0.0.1:7878/health/ready
```

## Deployment sequence

The quick-reference command above is the normal update. Spelled out, with an optional backup first:

```bash
cd /opt/file-sharer

# 1. back up (optional, recommended before releases with migrations)
sudo -u file-sharer env DOTENV_CONFIG_PATH=/opt/file-sharer/backend/.env npm run backend:backup

# 2. deploy code (as your login user; package-lock.json is reset so the pull never conflicts)
git checkout -- package-lock.json
git pull
npm ci

# 3. build
npm run backend:build

# 4. restart: migrations run automatically on startup
sudo systemctl restart file-sharer

# 5. health check
curl -s http://127.0.0.1:7878/health/ready
```

Migrations are forward-only and recorded in `schema_migrations`; startup also runs them idempotently and fails fast on malformed state. `backend:migrate` also backfills file slugs for pre-existing files (idempotent), so `/f/:slug` links work immediately after upgrading. The frontend deploys independently on Vercel.

## Restart behavior

systemd sends `SIGTERM`; the backend stops scheduling new media jobs, drains in-flight HTTP within `SHUTDOWN_GRACE_PERIOD_MS`, closes SQLite, and exits. Interrupted resumable upload sessions and unfinished media jobs are requeued on next startup.

## Disk capacity

Before creating a new upload session the backend checks free space against `MIN_FREE_DISK_BYTES` and rejects with `INSUFFICIENT_SERVER_STORAGE` rather than hitting `ENOSPC`. Keep `MIN_FREE_DISK_BYTES` above your largest expected single file.

## Local status

```bash
sudo -u file-sharer env DOTENV_CONFIG_PATH=/opt/file-sharer/backend/.env npm run backend:status
```

Reports DB reachability + migration version, storage writability + free space, FFmpeg/ffprobe availability, and active job/session counts (admin CLI only, not a public endpoint).

## Reconciliation

```bash
sudo -u file-sharer env DOTENV_CONFIG_PATH=/opt/file-sharer/backend/.env npm run backend:reconcile           # report drift
sudo -u file-sharer env DOTENV_CONFIG_PATH=/opt/file-sharer/backend/.env npm run backend:reconcile -- --repair  # safe repairs only
```

Never run with `--repair` without first reviewing the report. It never deletes original user files. Expired/revoked access sessions are swept both by an in-process interval and by `backend:reconcile --repair`.

## Vercel frontend

Set `NEXT_PUBLIC_API_BASE_URL=https://api.tarhely.vizitor.hu` and `NEXT_PUBLIC_APP_MODE=drive` in Vercel (the legacy single-space `barnus.vizitor.hu` project uses `NEXT_PUBLIC_SPACE_TOKEN` instead: a routing identifier, not a secret — access is gated by the session cookie). There is no localhost fallback in production; the frontend uploads and streams directly to the API origin, never through Vercel. `next.config.mjs` keeps images unoptimized so the API serves media directly, and emits `Referrer-Policy: strict-origin-when-cross-origin` + `X-Content-Type-Options: nosniff`. The layout also sets `robots: noindex` so private `/f/*` links never reach search engines.

## Rollback

Backend: restore the previous code, run `backend:migrate` (no-op for already-applied migrations), restart, health-check. If a migration has already applied data changes, roll back the database from the last backup (see `docs/BACKUP_RESTORE.md`) rather than editing the schema.

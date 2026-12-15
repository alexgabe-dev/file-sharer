# Ubuntu Deployment

The frontend runs on Vercel; the API, SQLite database, and media files live on a single Ubuntu VPS. nginx terminates TLS in front of the Fastify backend (see `docs/nginx.conf.example`).

## System packages

Install FFmpeg for video metadata and poster generation. Media thumbnails use Sharp, whose prebuilt binaries ship their own libvips and require no extra OS packages (no `libvips` system install needed). HEIC/HEIF decoding depends on the Sharp/libvips build; when unavailable, the original is still stored and downloadable with a generic fallback preview.

```bash
sudo apt-get update
sudo apt-get install -y ffmpeg
```

Verify:

```bash
ffmpeg -version
ffprobe -version
```

Do not bundle FFmpeg into the frontend and never run it on Vercel.

## Node runtime

Use the same major Node version locally and on the VPS. `sharp` uses N-API (ABI-stable), so it works across Node versions without native rebuilds.

## Environment

Copy `backend/.env.example` to `backend/.env` and set the deployment values. Media-relevant variables:

- `FFMPEG_PATH` / `FFPROBE_PATH` — defaults `ffmpeg` / `ffprobe`
- `MEDIA_PROCESSING_CONCURRENCY` — bounded FFmpeg/Sharp workers (default `1`)
- `MEDIA_PROCESSING_TIMEOUT_MS` — kill stuck jobs (default `120000`)
- `THUMBNAIL_MAX_DIMENSION` — default `512`
- `MAX_PROCESSABLE_IMAGE_PIXELS` / `MAX_PROCESSABLE_VIDEO_DURATION_SECONDS` — safety guards
- `PROCESSING_MAX_ATTEMPTS` — retry budget before a file stays `failed`

Resumable-upload variables:

- `UPLOAD_CHUNK_SIZE_BYTES` — chunk size (default `8388608` = 8 MiB); balances request count vs retry cost
- `MAX_UPLOAD_CHUNKS` — hard cap on declared chunk count (default `8192`)
- `UPLOAD_SESSION_TTL_MS` — how long an unfinished session is resumable (default 24 h)
- `UPLOAD_SESSION_CLEANUP_INTERVAL_MS` — stale-session sweep interval

nginx only needs `client_max_body_size` above one chunk (~16 MiB) for the chunk `PUT` requests, plus `proxy_request_buffering off`. Keep `proxy_read_timeout`/`proxy_send_timeout` long for slow mobile networks.

## Authentication & sessions

The app is private: there are no user accounts, only one deployment password that every visitor enters once. The backend enforces the password gate on **every** private route (spaces, files, folders, thumbnails, content, range requests, uploads, mutations); the only public routes are `/health/live`, `/health/ready`, and `/api/v1/auth/*`. Bypassing the frontend and calling the API directly still requires a valid session cookie.

Set these in `backend/.env`:

```ini
# Production: a bcrypt hash of the shared password (see below). Prefer this over plaintext.
ACCESS_PASSWORD_HASH=$2b$12$...
# Development only: plaintext password, hashed once at startup. Do NOT set in production.
#ACCESS_PASSWORD=dev-password
SESSION_TTL_DAYS=30
SESSION_COOKIE_NAME=barnus_session
SESSION_COOKIE_DOMAIN=.barnus.vizitor.hu
AUTH_RATE_LIMIT_MAX=5
AUTH_RATE_LIMIT_WINDOW_MS=60000
```

Generate a bcrypt hash (use Node, matching the backend's `bcryptjs`):

```bash
node -e "console.log(require('bcryptjs').hashSync(process.argv[1], 12))" 'your-password'
```

If neither `ACCESS_PASSWORD_HASH` nor `ACCESS_PASSWORD` is set, the backend still starts but login always fails with the generic "Invalid password." — the app is effectively locked. Do not expose the password through any `NEXT_PUBLIC_*` variable and never put it in the frontend bundle.

The session cookie is `HttpOnly`, `Secure` (over HTTPS), `SameSite=Lax`, `Path=/`, and scoped to `SESSION_COOKIE_DOMAIN` (`.barnus.vizitor.hu`), which both `barnus.vizitor.hu` and `api.barnus.vizitor.hu` share. A separate non-HttpOnly `barnus_csrf` cookie carries the double-submit CSRF token; state-changing requests must echo it in `X-CSRF-Token`. Sessions are stored server-side in SQLite (`access_sessions`, token hashed with SHA-256); expired/revoked sessions are rejected and swept by maintenance. Logins are rate-limited per IP (`AUTH_RATE_LIMIT_MAX` per `AUTH_RATE_LIMIT_WINDOW_MS`).

## Tárhely (tarhely.vizitor.hu)

The same repository serves a second frontend: a private drive with nested folders, share links and the barnus space as a password-protected folder. One backend serves both.

Backend (`backend/.env`):

```ini
OWNER_PASSWORD_HASH=$2b$12$...            # owner password, bcrypt
DRIVE_SPACE_TOKEN=<32 random chars>       # created at startup
VAULT_SPACE_TOKEN=<existing barnus space token>
ACCESS_PASSWORD_HASH=$2b$12$...           # unchanged barnus password
SESSION_COOKIE_DOMAIN=.barnus.vizitor.hu,.tarhely.vizitor.hu
FRONTEND_ORIGIN=https://barnus.vizitor.hu,https://tarhely.vizitor.hu
```

Generate a token with `node -e "console.log(require('crypto').randomBytes(24).toString('base64url'))"`.

Access rules:

- Owner password: full access to the drive, share links, and the protected folder after unlocking it (per session) with the barnus password.
- Barnus password: only the barnus space, exactly as before. `barnus.vizitor.hu` and the `/f/<slug>` links keep working.
- Share links (`/share/<token>`): one file or folder, optional password, expiry, download toggle, revocable. Folder links can also allow uploads; see „Megosztó linkek” below.

DNS + nginx: point `tarhely.vizitor.hu` to Vercel and `api.tarhely.vizitor.hu` to the VPS; add `api.tarhely.vizitor.hu` to `server_name` and the TLS certificate (`certbot --nginx -d api.barnus.vizitor.hu -d api.tarhely.vizitor.hu`).

Vercel: a second project from this repository with

```ini
NEXT_PUBLIC_APP_MODE=drive
NEXT_PUBLIC_API_BASE_URL=https://api.tarhely.vizitor.hu
```

Drive mode sends `noindex`, `no-referrer`, HSTS and a strict CSP, serves `robots.txt` with `Disallow: /`, and has no analytics.

### E-mail értesítés feltöltésekről

Ha valaki fájlkérő linken vagy a közös jelszóval tölt fel, a backend egy összesítő levelet küld
(„Kati 12 fájlt töltött fel a »Képek Barnusról« fájlkérő linken”). Egy menetből egy levél lesz:
10 perc csend után megy ki. A levél fájlneveket nem tartalmaz. Kikapcsolva marad, amíg ezek nincsenek beállítva:

```
RESEND_API_KEY=re_...                                       # ugyanúgy, mint a vizitor.hu-n
NOTIFY_EMAIL_TO=te@example.com
RESEND_FROM_EMAIL="vizitor tárhely <info@vizitor.hu>"       # nem kötelező, ez az alapértelmezés
PUBLIC_APP_URL=https://tarhely.vizitor.hu                   # a levélben lévő link, nem kötelező
NOTIFY_QUIET_MS=600000                                      # legalább 10 perc
```

A `vizitor.hu` domain a Resendben már hitelesítve van, így a feladó bármely `@vizitor.hu` cím lehet.
Külön, csak küldésre jogosult, a `vizitor.hu` domainre korlátozott API-kulcs ajánlott. A kulcs a VPS
`.env` fájljába kerül, Gitbe nem. Ha a küldés nem sikerül, a backend percenként újrapróbálja
(Idempotency-Key-jel, így duplán nem megy ki), két nap után elengedi.

A megosztó linken át érkező vendégfeltöltésekről is megy levél. A beállítást a Tevékenység oldal
„E-mail értesítés” paneljén lehet ellenőrizni: mutatja, hogy be van-e állítva (és ha nem, melyik
változó hiányzik), a címzettet részben kitakarva, az utolsó kiküldést és a várakozó feltöltéseket.
A „Próbalevél küldése” gomb azonnal küld egy tesztlevelet; ha a Resend elutasítja, `NOTIFY_FAILED`
hibát ad.

### Megosztó linkek

Mappára szóló linknél a „Feltöltés engedélyezése” kapcsolóval a látogatók fájlt is tölthetnek fel
a megosztott mappába (és annak almappáiba). Ami ehhez tartozik:

- **Feltöltési keret linkenként:** fájlszám és összméret (alapértelmezés 200 fájl / 2 GB, a
  megosztó ablakban állítható vagy korlátlanra tehető). Ha betelt, a feltöltés `SHARE_UPLOAD_LIMIT`
  hibával áll le. A keret a tárhely saját kvótáján felül érvényes.
- **Saját feltöltések visszavonása:** a vendég a feltöltés után 10 percig törölheti a saját fájlját.
  A backend minden feltöltéshez egyszeri nyugtát ad, csak a SHA-256 hash-ét tárolja; a böngésző a
  nyugtát `localStorage`-ban tartja (`vz-receipts:<token>`, 30 napig). Törléskor a nyugta az
  `X-Upload-Receipt` fejlécben megy; a fájl a kukába kerül, nem végleg törlődik. Más fájlját senki
  nem törölheti, rossz nyugtára 404 jön.
- **„Új” jelölés:** vendégfeltöltés után a fájl a tulajdonosnál „Új” jelvényt kap, amíg meg nem nyitja.
- **Statisztika:** megnyitások, látogatók (eszköz szerint), letöltések, feltöltések a megosztó
  ablak „Statisztika” gombján. Az események 365 napig maradnak meg; a megnyitások 30 percen, a többi
  esemény 10 percen belül összevonódik.
- **QR-kód** a link mellett, telefonnal beolvasható.
- **Telefonos mentés:** a vendég több fájlt kijelölhet, és egy mozdulattal a Fotókba mentheti
  (Web Share API); asztali gépen egymás után töltődnek le.

A vendég a megosztás jelszavával (ha van) jut be, saját munkamenet nélkül; a nyilvános végpontok a
`/api/v1/public/shares/:shareToken` alatt vannak, ezekre nem vonatkozik a munkamenet és a CSRF-süti.
Egyszerre legfeljebb 24 befejezetlen vendégfeltöltés lehet linkenként; törölt (kukába tett) célmappába
nem lehet feltölteni. Megosztott fájlra (nem mappára) a feltöltés nem kapcsolható be.

### Asztali feltöltő

A `vizitor-drop` repóban lévő asztali app (vizitor drop, macOS, Windows) a MI-csatlakozó OAuth-szerverét
használja, ezért `MCP_ENABLED=true` és `MCP_PUBLIC_URL` kell hozzá. Csak `files:upload`
jogot kér: a jóváhagyó oldalon („Asztali feltöltő engedélyezése”) nincs jogosultság-választás
és védett mappa, a token csak a `/api/v1/desktop/` végpontokat éri el. A fájlok a Saját meghajtó
gyökerébe kerülnek „Új” jelöléssel. Az eszközlistában „Asztali feltöltő” néven látszik, onnan
megszüntethető. Migráció nem kell hozzá. Részletek, telepítés és hibakeresés: `docs/DESKTOP.md`.

## File slugs

Every file receives a permanent, URL-safe slug (e.g. `balaton-2024-7k3m9x`) that powers the canonical frontend URL `https://barnus.vizitor.hu/f/<slug>`. Slugs are generated server-side, are unique, never expose internal IDs, and are immutable. `backend:migrate` also backfills slugs for pre-existing files (idempotent).

## Backups

Back up the SQLite database and `FILE_STORAGE_ROOT` (including `objects/` and `thumbs/`) together, since rows reference both originals and derived thumbnails.

## Maintenance

```bash
npm run backend:reconcile          # report drift (missing originals, orphan thumbs, stale temps, stuck jobs)
npm run backend:reconcile -- --repair  # apply safe repairs (remove orphan thumbs, clear dangling keys, requeue media)
```

Reconciliation never permanently deletes user originals. It reports issues and, with `--repair`, only removes orphaned derived thumbnails, clears dangling thumbnail keys, and requeues unfinished media for processing on the next startup.

## Operational safety

Operational variables (in `backend/.env`):

- `LOG_LEVEL` — pino structured-log level (default `info`); share tokens are redacted from logs
- `SHUTDOWN_GRACE_PERIOD_MS` — graceful-drain budget before forced exit (default `15000`)
- `MIN_FREE_DISK_BYTES` — disk reserve; new upload sessions are rejected before hitting `ENOSPC` (default 1 GiB)
- `BACKUP_ROOT` / `BACKUP_RETENTION_DAYS` — backup location and retention (default `./backups`, 7 days)

Commands: `backend:migrate`, `backend:status`, `backend:backup`, `backend:restore`, `backend:reconcile`.

See `docs/OPERATIONS.md` for the full Ubuntu runbook (service user, systemd, nginx, health checks, deployment, rollback) and `docs/BACKUP_RESTORE.md` for backup/restore procedures. A systemd unit example is at `docs/file-sharer.service.example`.

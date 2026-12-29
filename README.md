# vizitor tárhely (file-sharer)

Production quick reference (service name, port 7878, paths, update command): see the top of `docs/OPERATIONS.md`.

The Next.js frontend is deployed to Vercel and calls the independent Fastify API on the Ubuntu VPS over HTTPS. Large uploads stream directly from the browser to the API; they are never proxied through Vercel. Configure `.env.local` from `.env.example`, backend environment from `backend/.env.example`, then run `npm run dev` and `npm run backend:dev` separately.

Run `npm run backend:seed` only in development. The API supports listing, metadata, secure range-based delivery, resumable/chunked uploads (with pause/resume/recovery + bulk queue controls), folder creation, soft delete, restore, permanent delete, and async media processing (image thumbnails via Sharp, video posters/metadata via FFmpeg/ffprobe).

The app is private and password-gated: one deployment password (bcrypt `ACCESS_PASSWORD_HASH`) unlocks an HttpOnly session cookie, and every private API route enforces it. Every file also gets a permanent shareable URL (`https://barnus.vizitor.hu/f/<slug>`). See `docs/DEPLOYMENT.md` for the exact production setup.

With `NEXT_PUBLIC_APP_MODE=drive` the same frontend becomes the vizitor tárhely (tarhely.vizitor.hu): nested folders, any file type, share links, and the barnus space as a protected folder. See the "Tárhely" section of `docs/DEPLOYMENT.md`.

AI connector: with `MCP_ENABLED=true` the API also serves an MCP server at `/mcp` (OAuth 2.1) that ChatGPT, Claude and Gemini can use to browse, read and organise the drive and, with `BLOG_CMS_URL` and `BLOG_CMS_API_KEY`, to manage the vizitor.hu blog. See `docs/MCP.md`.

Desktop uploader: the vizitor drop app (repository `vizitor-drop`, macOS and Windows) drops files into the drive root through an upload-only OAuth connection. See `docs/DESKTOP.md`.

Search: the drive finds files by name and by content (PDF, Word, text), accents optional, with the matching passage highlighted.

Two-step sign-in: the owner login asks for a passkey (Touch ID / Face ID / Windows Hello) or a 6-digit e-mail code. See "Two-step sign-in" in `docs/OPERATIONS.md`.

Scripts: `npm run typecheck`, `npm run lint`, `npm run test` (frontend + backend suites), `npm run build`, `npm run backend:build`, and the operational CLIs `backend:migrate`, `backend:status`, `backend:backup`, `backend:restore`, `backend:reconcile`.

See `docs/ARCHITECTURE.md` for the API and lifecycle; `docs/DEPLOYMENT.md` for Ubuntu/FFmpeg setup; `docs/OPERATIONS.md` for the production runbook (service user, systemd, health checks, logs, deployment, rollback); `docs/BACKUP_RESTORE.md` for backup/restore; `docs/file-sharer.service.example` for the systemd unit; and `docs/nginx.conf.example` for the reverse proxy. A CI workflow lives at `.github/workflows/ci.yml`.

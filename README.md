# WebTunes

A self-hosted, web-based music app. Each user has a personal library stored in S3,
playable in the browser, organized into playlists, and automatically shared with
friends. Search covers title, artist, album, and lyrics.

Production target: https://webtunes.matteob.dev

## Stack

- Next.js (App Router, TypeScript); `src/lib/base-path.ts` can put the app under a subpath
- PostgreSQL via Drizzle ORM (full-text search with a generated tsvector + GIN index)
- Auth.js (NextAuth v5) credentials login with database sessions
- S3-compatible object storage (MinIO in dev, Cloudflare R2 in prod), presigned URLs for streaming
- Lyrics from embedded ID3/Vorbis tags, falling back to the free LRCLIB API
- zustand for player state, Tailwind for styling

## Run it in Docker

`docker-compose.yml` runs the app and Postgres. The app image includes ffmpeg,
fpcalc and yt-dlp. You need an S3-compatible bucket that both the server and
your browser can reach, such as Cloudflare R2.

1. Create the settings file, then set `AUTH_SECRET`, `AUTH_URL` and the `S3_*`
   values in it. Compose fills in `DATABASE_URL` itself.

   ```bash
   cp .env.example .env.local
   ```

2. Set a database password:

   ```bash
   echo "POSTGRES_PASSWORD=$(openssl rand -hex 24)" > .env
   ```

3. Create the tables, then start the app on http://localhost:3000:

   ```bash
   docker compose run --rm --build app npx drizzle-kit migrate
   docker compose up -d
   ```

To update a running copy, run any new migrations as in step 3, then:

```bash
git pull
docker compose up -d --build
```

The app is limited to 2 GB of RAM and Postgres to 512 MB. The daily jobs (database
backup, purges, yt-dlp update) run inside the app container from the systemd
timers in [`deploy/`](deploy/README.md).

## Local development

Requires Node.js 22 or newer.

```bash
cp .env.example .env.local  # then set AUTH_SECRET (openssl rand -base64 32)
docker compose up -d postgres minio minio-init  # :5432, :9000 (console :9001)
npm install
npx drizzle-kit migrate
npm run dev                 # http://localhost:3000
```


## Demo accounts

`node scripts/seed-demo.mjs` seeds two pre-friended demo accounts, each with
10 royalty-free tracks (music by Kevin MacLeod, incompetech.com, CC BY 4.0;
album names are demo groupings). The seed also adds artwork and thumbnails,
loudness data, album-clustered Play Similar embeddings, a rolling year of
qualified listening telemetry, friend-listen counts, playable Suggested Import
cards, active share links, sample radio exclusions, and
public/private/collaborative playlists. Each account has one private track so
the sharing/privacy features can be demonstrated.

| Name  | Email           | Password |
|-------|-----------------|----------|
| Demo1 | demo1@demo.demo | Demo1    |
| Demo2 | demo2@demo.demo | Demo2    |

The published showcase accounts cannot upload or import music, run importer
searches, create invites, or delete themselves. Their Library add-music
controls show `Demo accounts are read-only.` instead.

The script is idempotent (safe to re-run): it refreshes the relative upload and
telemetry dates so the Discover and Stats views remain useful on long-lived
installations. It needs the database and S3 bucket from the local development setup
plus internet access to download audio not already present, and reads
`.env.local` for credentials. The passwords are deliberately short for demos -
seeding writes the hash directly, bypassing the 8-character registration
minimum.

## Commands

| Command | What |
|---|---|
| `npm run dev` | dev server |
| `npm run build && npm start` | production build / serve |
| `npx eslint src/` | lint |
| `npx drizzle-kit generate` | create migration from schema changes |
| `npx drizzle-kit migrate` | apply migrations |

## Architecture notes

- **API routes** under `src/app/api/` are plain JSON (REST-ish) so a future
  mobile client can reuse them. Session cookie doubles as a bearer-able token
  (database sessions).
- **Streaming**: the browser gets a presigned S3 GET URL (1 h expiry) per track
  and streams directly from S3/MinIO; Range requests make seeking work. The app
  server never proxies audio bytes.
- **Downloads**: `GET /api/tracks/:id/download` redirects to a presigned URL
  that saves an own or friend's track as `Artist - Title.ext`. The MCP tool
  `get_download_link` returns the same link.
- **Uploads** go through `POST /api/tracks` (multipart) so the server can parse
  tags with `music-metadata` before pushing to S3; lyrics fall back to LRCLIB.
- **Suggested Imports** batch-map Top-100 (or recent-library) artist/title tags
  to MusicBrainz IDs through ListenBrainz, discover a balanced candidate set,
  and keep 20 private, playable imports staged per user. Slow AcoustID audio
  fingerprinting is only a bounded fallback for missing tags or mapping misses.
  Accept promotes a track into the library; reject deletes its objects and
  starts a 90-day cooldown. Suggested and manual downloads share one
  advisory-locked yt-dlp lane, with manual imports prioritized.
- **Sharing**: an accepted friendship grants mutual read access to whole
  libraries (`lib/friends.ts: canAccessTrack` is the single access check used by
  track, stream, playlist-add, and search routes).
- **basePath**: single source of truth in `src/lib/base-path.ts` (imported by
  `next.config.ts` and the client fetch wrapper `lib/api.ts`).
- **MCP**: `/api/mcp` is a Model Context Protocol server, so assistants such
  as Claude can search, build playlists, read stats, import and triage
  suggestions for a signed-in user. It authenticates with a built-in OAuth 2.1
  server (`src/lib/oauth/`). Connect by adding the URL
  `https://webtunes.matteob.dev/api/mcp` as a custom connector (Claude) or
  with `claude mcp add --transport http webtunes <url>` (Claude Code), then log
  in and approve. Every change made through MCP is recorded and can be undone
  for 30 days, from the `undo_action` tool or from Settings, which also lists
  and disconnects connected apps.
- **Auth gotcha**: credentials provider + database sessions requires the
  `jwt.encode` override in `lib/auth.ts`; do not set `session.strategy`
  explicitly (see comment there).

## Environment

See `.env.example`. Dev values work out of the box with docker-compose.
Production values (real S3 bucket, prod `AUTH_URL`) belong in `.env.production`,
which is gitignored on purpose: it holds credentials.

Suggested Imports requires `LISTENBRAINZ_TOKEN`; the refill worker resolves only
the user's current seed set in batches, so there is no full-library identity
backfill to run. `scripts/recognize-missing-metadata.mjs` remains a targeted
backfill for tracks actually missing artist, album, or art.

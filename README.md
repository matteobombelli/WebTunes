# WebTunes

A self-hosted music streaming app with direct Cloudflare R2 streaming and offline playback. It uses 512-dimensional [CLAP](https://arxiv.org/abs/2211.06687) audio embeddings to recommend tracks and playlists from your own library.

I built it on my own and use it as my daily music player. It's one full-stack Next.js app in TypeScript, with PostgreSQL for data and S3-compatible storage for audio files.

[Open the app](https://webtunes.matteob.dev) · [How it works](https://matteob.dev/blog/webtunes)

![A playlist in WebTunes](docs/playlist.webp)

To look around, log in with a demo account. The two are already friends, and they can't upload, import, or invite.

| Email | Password |
|---|---|
| demo1@demo.demo | Demo1 |
| demo2@demo.demo | Demo2 |

## Features

- **Streaming:** audio goes straight from storage to the browser with presigned URLs, so it never passes through the app server.
- **Offline playback:** an installable PWA. Downloaded tracks and playlists play without a connection.
- **Imports:** upload files, or paste a YouTube, Spotify, or Apple Music link. Playlists can have up to 500 tracks. Duplicates are skipped, and metadata, lyrics, and covers are filled in automatically.
- **Recommendations:** similar tracks, a recommended feed, and suggested imports of music you don't have yet.
- **Search:** title, artist, album, and lyrics.
- **Sharing:** friends can browse each other's libraries and edit shared playlists. Tracks can be private. Share links last 7 days and don't need an account.
- **MCP server:** 29 tools that let AI assistants like Claude search, build playlists, and import music. Every change can be undone for 30 days.

## Tech stack

| Area | Technology |
|---|---|
| Frontend | Next.js 16 (App Router), React 19, TypeScript, Tailwind CSS, Zustand, service worker |
| Backend | Node.js, REST API, Auth.js, OAuth 2.1, Model Context Protocol (MCP), Zod |
| Database | PostgreSQL 16, pgvector, Drizzle ORM, SQL migrations |
| Storage | Cloudflare R2 or any S3-compatible bucket, AWS SDK, MinIO for development |
| Machine learning | CLAP embeddings with Transformers.js and ONNX Runtime, spherical k-means clustering |
| Audio | ffmpeg, yt-dlp, Chromaprint |
| Deployment | Docker, Docker Compose, systemd timers |

## How it works

- **Vector search:** embeddings are stored in PostgreSQL with pgvector and an HNSW index, so there's no separate vector database.
- **Recommended feed:** your most played tracks are grouped with spherical k-means, and recommendations are picked from each cluster. Averaging them into one vector would mix different tastes together.
- **Text search:** a generated `tsvector` column with a GIN index, weighted by title and artist, then album, then lyrics.
- **Uploads:** files go through the server so it can read their tags. Lyrics fall back to [LRCLIB](https://lrclib.net). Opus is remuxed to MP4, because iOS Safari can't play Opus in Ogg.
- **Imports:** yt-dlp downloads run one at a time, because parallel ones get rate limited by YouTube.
- **Suggested imports:** tags are matched to MusicBrainz through ListenBrainz, and 20 playable suggestions are kept ready per user.
- **Access:** accepting a friend request shares both libraries, except private tracks. One function, `canAccessTrack`, holds that rule for every route.
- **MCP:** `/api/mcp` has its own OAuth 2.1 server, with separate read and write scopes. It can't delete tracks or playlists, because that can't be undone.

## Run it in Docker

You need an S3-compatible bucket that both the server and your browser can reach, such as Cloudflare R2. The app image includes ffmpeg, fpcalc, and yt-dlp.

1. Create the settings file, then set `AUTH_SECRET`, `AUTH_URL`, and the `S3_*` values in it. Compose sets `DATABASE_URL` itself.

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

To update, pull, run any new migrations as in step 3, then start it again:

```bash
git pull
docker compose up -d --build
```

The app is limited to 2 GB of RAM and PostgreSQL to 512 MB. Backups and other daily jobs run from the systemd timers in [`deploy/`](deploy/README.md).

## Local development

Requires Node.js 22 or newer. Docker runs PostgreSQL and MinIO, and the values in `.env.example` match them.

```bash
cp .env.example .env.local  # then set AUTH_SECRET (openssl rand -base64 32)
docker compose up -d postgres minio minio-init
npm install
npx drizzle-kit migrate
npm run dev                 # http://localhost:3000
```

| Command | What it does |
|---|---|
| `npm run build && npm start` | Production build |
| `npx tsc --noEmit` | Type check |
| `npx eslint src/` | Lint |
| `npx drizzle-kit generate` | Create a migration from schema changes |
| `npx drizzle-kit migrate` | Apply migrations |

Optional keys in `.env.local` turn on more: `LISTENBRAINZ_TOKEN` for suggested imports, `ACOUSTID_API_KEY` to recognize untagged tracks, and `RESEND_API_KEY` to send email.

## Layout

| Path | What it holds |
|---|---|
| `src/app` | Pages, and the JSON API under `src/app/api` |
| `src/lib` | Server logic: access rules, search, recommendations, imports, OAuth, and MCP |
| `src/components`, `src/stores` | UI and player state |
| `src/db`, `drizzle` | Database schema and migrations |
| `public/sw.js` | Service worker for offline playback |
| `scripts`, `deploy` | Maintenance scripts and systemd units |

## Connect an AI assistant

Add `https://webtunes.matteob.dev/api/mcp` as a custom connector in Claude, or run this for Claude Code, then log in and approve:

```bash
claude mcp add --transport http webtunes https://webtunes.matteob.dev/api/mcp
```

Settings lists connected apps and their changes, and can disconnect them.

## Licence

[MIT](LICENSE).

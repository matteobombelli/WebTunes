// WebTunes service worker.
//
// Served at {BASE_PATH}/sw.js, so its natural scope covers the whole app.
// BASE_PATH must match src/lib/base-path.ts (this file is static and cannot
// import it).
//
// Caches:
//   wt-shell-vN - app shell (static assets + the downloads page HTML). Versioned;
//                 stale versions are deleted on activate. Bump N only when the
//                 cached data format or keys change (a read-strategy change
//                 doesn't warrant wiping the primed offline shell).
//   wt-audio    - downloaded track audio, keyed by the stable stream URL
//                 (/api/tracks/:id/stream). Written by the download manager
//                 (src/lib/offline/), read here. NEVER deleted on activate:
//                 it holds user downloads that must outlive SW updates.
//   wt-art      - downloaded track cover art, keyed by the stable art URL
//                 (/api/tracks/:id/art). Same lifecycle as wt-audio.
//   wt-art-runtime - recently viewed cover art, populated here on a miss so
//                 repeat renders skip the presigned-redirect round trip.
//                 Ephemeral and safe to drop (bounded by pruneRuntimeArt);
//                 purged on account switch by src/lib/offline/downloads.ts.
//   wt-prefetch - the next few upcoming tracks' audio, pre-cached (keyed by the
//                 stable stream URL) while the current track plays so consecutive
//                 background auto-advances are served from here instead of a live
//                 fetch - iOS throttles network for a backgrounded PWA, which
//                 otherwise leaves a streamed next track silently stuck. Holds
//                 only the next few tracks (pruned client-side); ephemeral and
//                 safe to drop. Written by src/lib/offline/prefetch.ts, read here.

const BASE_PATH = ""; // keep in sync with src/lib/base-path.ts
const SHELL_CACHE = "wt-shell-v2";
const AUDIO_CACHE = "wt-audio";
const ART_CACHE = "wt-art";
const ART_RUNTIME_CACHE = "wt-art-runtime";
const PREFETCH_CACHE = "wt-prefetch";
const OFFLINE_FALLBACK = `${BASE_PATH}/downloads`;
// Never bounce unauthenticated flows or token-bearing links to the downloads
// page: a logged-out user must be able to reach the login form on a slow link,
// and a redirect would drop the reset/verify/invite/share token from the URL.
const NO_FALLBACK = new RegExp(
  `^${BASE_PATH}/(login|register|forgot-password|reset-password|verify-email|demo|share)(/|$)`
);

const STREAM_PATH = new RegExp(`^${BASE_PATH}/api/tracks/[^/]+/stream$`);
// Track art and explicit playlist covers share the runtime cache; only track
// art can also be a download (wt-art).
const ART_PATH = new RegExp(
  `^${BASE_PATH}/api/(tracks/[^/]+/art|playlists/[^/]+/cover)$`
);
const CANONICAL_AUDIO_TYPE = {
  "audio/mpeg": "audio/mpeg",
  "audio/mp3": "audio/mpeg",
  "audio/x-mpeg": "audio/mpeg",
  "audio/mp4": "audio/mp4",
  "audio/m4a": "audio/mp4",
  "audio/x-m4a": "audio/mp4",
  "audio/aac": "audio/aac",
  "audio/x-aac": "audio/aac",
  "audio/flac": "audio/flac",
  "audio/x-flac": "audio/flac",
  "audio/ogg": "audio/ogg",
  "application/ogg": "audio/ogg",
  "audio/opus": "audio/ogg",
  "audio/wav": "audio/wav",
  "audio/wave": "audio/wav",
  "audio/x-wav": "audio/wav",
  "audio/vnd.wave": "audio/wav",
  "audio/webm": "audio/webm",
};

self.addEventListener("install", () => {
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((n) => n.startsWith("wt-shell-") && n !== SHELL_CACHE)
          .map((n) => caches.delete(n))
      );
      // Earlier versions also cached every other page visited; those copies
      // are never served now and may hold a previous account's data.
      const shell = await caches.open(SHELL_CACHE);
      for (const req of await shell.keys()) {
        const { pathname } = new URL(req.url);
        if (
          pathname !== OFFLINE_FALLBACK &&
          !pathname.startsWith(`${BASE_PATH}/_next/`)
        ) {
          await shell.delete(req);
        }
      }
      await self.clients.claim();
    })()
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  if (STREAM_PATH.test(url.pathname)) {
    event.respondWith(serveStream(request));
  } else if (ART_PATH.test(url.pathname)) {
    event.respondWith(serveArt(event));
  } else if (url.pathname.startsWith(`${BASE_PATH}/_next/static/`)) {
    event.respondWith(cacheFirst(request));
  } else if (request.mode === "navigate") {
    event.respondWith(serveNavigation(event));
  }
});

/**
 * Downloaded or pre-cached audio. Cache hit → serve the blob ourselves, honoring Range:
 * iOS <audio> sends Range requests and silently refuses to play plain 200
 * responses from a SW, so 206 slicing is mandatory. Cache miss → network
 * (the route 302s to a presigned S3 URL, which the media request follows).
 */
let lastStream = null;

async function serveStream(request) {
  // Match on the URL, not the request: Cache API matching is confused by Range
  // headers on the request. Check user downloads (wt-audio) first, then the
  // pre-cached next track (wt-prefetch); a miss falls through to the network
  // (the route 302s to a presigned S3 URL, which the media request follows).
  const cached =
    (await caches.match(request.url, { cacheName: AUDIO_CACHE })) ||
    (await caches.match(request.url, { cacheName: PREFETCH_CACHE }));
  if (!cached) return fetch(request);

  // iOS issues many Range requests per track; reuse the last body rather than
  // re-materializing the whole file for each one. Safe because a track's
  // cached audio is never rewritten in place (the lookups above still run, so
  // a deleted download stops being served).
  if (lastStream?.url !== request.url) {
    lastStream = { url: request.url, blob: await cached.blob() };
  }
  const { blob } = lastStream;
  const type = safeAudioType(cached.headers.get("Content-Type"));
  const range = parseRange(request.headers.get("Range"), blob.size);

  if (range === null) {
    return new Response(blob, {
      status: 200,
      headers: {
        "Content-Type": type,
        "Content-Length": String(blob.size),
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  if (range === "invalid") {
    return new Response(null, {
      status: 416,
      headers: {
        "Content-Range": `bytes */${blob.size}`,
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  const { start, end } = range;
  return new Response(blob.slice(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": type,
      "Content-Length": String(end - start + 1),
      "Content-Range": `bytes ${start}-${end}/${blob.size}`,
      "Accept-Ranges": "bytes",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/** Never replay a legacy/browser-supplied active Content-Type from Cache Storage. */
function safeAudioType(value) {
  const normalized = value?.split(";", 1)[0].trim().toLowerCase();
  return (normalized && CANONICAL_AUDIO_TYPE[normalized]) ||
    "application/octet-stream";
}

// How long a runtime-cached image is served without revalidating.
const ART_RUNTIME_TTL_MS = 60 * 60 * 1000;

/**
 * Cover art. Downloads (wt-art) win; otherwise the runtime cache answers, and a
 * miss fetches and stores the image so later renders skip the app hop and the
 * presigned-redirect hop entirely. No Range dance - <img> requests don't need 206.
 *
 * Downloads only cache the full-art URL (no query), so a `?v=thumb` request
 * misses the exact-URL match; fall back to the cached full art (stripping the
 * query) so downloaded rows still show art offline.
 */
async function serveArt(event) {
  const { request } = event;
  const cache = await caches.open(ART_CACHE);
  let cached = await cache.match(request.url);
  if (!cached) {
    const u = new URL(request.url);
    if (u.search) {
      u.search = "";
      cached = await cache.match(u.toString());
    }
  }
  if (cached) return cached;

  const runtime = await caches.open(ART_RUNTIME_CACHE);
  const hit = await runtime.match(request.url);
  if (hit) {
    const cachedAt = Number(hit.headers.get("x-wt-cached-at"));
    if (!(Date.now() - cachedAt < ART_RUNTIME_TTL_MS)) {
      event.waitUntil(refreshArtOnce(runtime, request.url).catch(() => {}));
    }
    return hit;
  }
  return refreshArtOnce(runtime, request.url).catch(() => fetch(request));
}

// Concurrent misses for the same image (e.g. one cover in several rows) share
// one fetch; each caller gets its own clone of the body.
const inflightArt = new Map();

function refreshArtOnce(cache, url) {
  let pending = inflightArt.get(url);
  if (!pending) {
    pending = refreshArt(cache, url).finally(() => inflightArt.delete(url));
    inflightArt.set(url, pending);
  }
  return pending.then((res) => res.clone());
}

async function refreshArt(cache, url) {
  // A CORS fetch (the 302 to S3 is followed cross-origin, which the bucket
  // allows for this origin) is storable as-is; the opaque response a no-cors
  // <img> fetch produces would be padded against Chrome's cache quota instead.
  const res = await fetch(url, { mode: "cors", credentials: "same-origin" });
  if (!res.ok) throw new Error(`art fetch failed (${res.status})`);
  // Re-wrapping also drops the `redirected` flag, which a SW may not return.
  const stored = new Response(await res.blob(), {
    headers: {
      "Content-Type": res.headers.get("Content-Type") || "application/octet-stream",
      "x-wt-cached-at": String(Date.now()),
    },
  });
  await cache.put(url, stored.clone());
  // Also prunes on the first put of each worker lifetime: the counter resets
  // whenever the browser stops an idle worker, so short sessions never hit 50.
  if (runtimeArtPuts++ % 50 === 0) await pruneRuntimeArt(cache);
  return stored;
}

let runtimeArtPuts = 0;

/** Bounds the ephemeral cache, dropping oldest first (keys() is insertion order). */
async function pruneRuntimeArt(cache) {
  const keys = await cache.keys();
  if (keys.length <= 800) return;
  await Promise.all(keys.slice(0, keys.length - 600).map((k) => cache.delete(k)));
}

/** null → no/unusable Range header (serve full); "invalid" → 416. */
function parseRange(header, size) {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (!m[1] && !m[2])) return null;
  let start;
  let end;
  if (!m[1]) {
    // Suffix range: last N bytes.
    start = Math.max(0, size - Number(m[2]));
    end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

/** Hashed immutable build assets: cache-first. */
async function cacheFirst(request) {
  const cached = await caches.match(request, { cacheName: SHELL_CACHE });
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) {
    const cache = await caches.open(SHELL_CACHE);
    cache.put(request, response.clone());
  }
  return response;
}

// Grace period before a slow navigation gives up on the network and falls back
// to the downloads page.
const NAV_TIMEOUT_MS = 1000;

/**
 * Page navigations. The downloads page is the offline entry point: it renders
 * entirely from IndexedDB, so its cached copy is served immediately and
 * revalidated in the background. It is the one route that must open on any
 * connection, and the only page this cache keeps.
 *
 * Every other page is live or not at all: a fast network wins; after the grace
 * period (or a hard network error) we redirect to the downloads page rather
 * than serve a stale copy whose links, actions and streams would all hang on
 * the same bad connection. Only when downloads isn't cached do we keep waiting
 * on the slow network - a late page beats an instant 503. A response whose
 * headers win the race but whose streamed body stalls is caught by the splash
 * watchdog in src/app/layout.tsx.
 *
 * After a deploy the stale cached downloads HTML still boots: wt-shell-v2 keeps
 * the previous build's hashed chunks, and the build-id mismatch turns the first
 * soft navigation into a hard one (primeOfflineFallback re-primes once per
 * session). A cached shell can carry another account's identity, which is why
 * ServiceWorkerRegistrar confirms the session against /api/account and purges
 * (wt-shell-v2 included) plus reloads on a mismatch.
 */
async function serveNavigation(event) {
  const { request } = event;
  const url = new URL(request.url);
  const cache = await caches.open(SHELL_CACHE);

  if (url.pathname === OFFLINE_FALLBACK) {
    // Don't cache redirect results (e.g. unauthenticated → /login) under the
    // downloads URL, or the offline entry point would serve the wrong page.
    const network = fetch(request).then((response) => {
      if (response.ok && !response.redirected) {
        cache.put(request, response.clone());
      }
      return response;
    });
    const shell = await cache.match(request);
    if (shell) {
      event.waitUntil(network.catch(() => null));
      return shell;
    }
    return network.catch(offlineResponse);
  }

  const network = fetch(request);
  let timer;
  const grace = new Promise((resolve) => {
    timer = setTimeout(() => resolve("timeout"), NAV_TIMEOUT_MS);
  });
  const winner = await Promise.race([network.catch(() => "offline"), grace]);
  clearTimeout(timer);

  if (winner instanceof Response) return winner; // network answered in time

  // Slow or dead. Never serve the downloads HTML under another path (the Next
  // router would hydrate a tree whose URL doesn't match it); redirect so it
  // runs at its own URL.
  if (!NO_FALLBACK.test(url.pathname) && (await cache.match(OFFLINE_FALLBACK))) {
    return Response.redirect(
      new URL(OFFLINE_FALLBACK, self.location.origin).href,
      302
    );
  }
  return network.catch(offlineResponse);
}

function offlineResponse() {
  return new Response("Offline - open the Downloads page while online once to enable offline mode.", {
    status: 503,
    headers: { "Content-Type": "text/plain" },
  });
}

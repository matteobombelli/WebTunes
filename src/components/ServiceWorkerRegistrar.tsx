"use client";

import { useEffect } from "react";
import { api } from "@/lib/api";
import { BASE_PATH } from "@/lib/base-path";
import { log } from "@/lib/log";
import { SHELL_CACHE } from "@/lib/offline/downloads";
import { useDownloadsStore } from "@/stores/downloads";
import { useExclusionsStore } from "@/stores/exclusions";

// Tracks which account last used this browser profile, so we can purge offline
// state (caches + IndexedDB are keyed only by track id, with no access check)
// when a DIFFERENT user signs in on a shared device.
const LAST_USER_KEY = "wt-last-user";
// The account this JS heap last rendered. Sign-out/sign-in are soft
// navigations, so module-level stores (player queue, exclusions, uploads,
// imports) would otherwise carry the previous account's state into the next.
let heapUserId: string | null = null;

export default function ServiceWorkerRegistrar({ userId }: { userId: string }) {
  useEffect(() => {
    if (heapUserId && heapUserId !== userId) {
      location.reload(); // the fresh load runs the persistent purge below
      return;
    }
    heapUserId = userId;
    void (async () => {
      // Account-switch guard: if a different user signed in on this profile,
      // hard-purge the previous user's downloads BEFORE hydrating the store, so
      // they can't be listed or played. Same user (or first ever) → keep them,
      // so a solo user's downloads survive their own logout/login (no UX change).
      let lastUser: string | null = null;
      try {
        lastUser = localStorage.getItem(LAST_USER_KEY);
      } catch {
        // localStorage unavailable (private mode); can't track - skip the purge.
      }
      if (lastUser && lastUser !== userId) {
        // Remove account-bound snapshots synchronously, before sibling effects
        // (notably PlayerBar's cold-session hydration) get a chance to read
        // the previous account's queue. The hard cache/IDB purge follows.
        try {
          localStorage.removeItem("wt-player-session");
          sessionStorage.removeItem("wt-offline-primed");
        } catch {
          // Storage may be unavailable; the cache/IDB purge still runs.
        }
        await useDownloadsStore.getState().purgeForAccountSwitch();
      }
      try {
        localStorage.setItem(LAST_USER_KEY, userId);
      } catch {
        // ignore
      }
      // The SW may have served another account's cached shell, whose userId
      // would pass the guard above. Confirm against the session in parallel
      // (a switch always needs the network, so offline is trustworthy) and
      // start over from a purged, uncached state on a mismatch.
      if (navigator.onLine) {
        void api<{ id: string }>("/account").then(
          async ({ id }) => {
            if (id === userId) return;
            await useDownloadsStore.getState().purgeForAccountSwitch();
            location.reload();
          },
          () => {}
        );
      }
      // Hydrate the downloads store (and kick playlist auto-sync when online).
      void useDownloadsStore.getState().init();
      // Load the Play Similar exclusion list so kebab labels are correct.
      void useExclusionsStore.getState().init();
    })();

    // Without persistence the browser may evict Cache Storage and IndexedDB -
    // the offline downloads page and downloaded audio - under storage pressure.
    // Checking first avoids re-asking a browser that already decided.
    void navigator.storage
      ?.persisted()
      .then((persisted) => persisted || navigator.storage.persist())
      .catch(() => {});

    if (!("serviceWorker" in navigator)) return;
    navigator.serviceWorker
      .register(`${BASE_PATH}/sw.js`, {
        scope: `${BASE_PATH}/`,
        updateViaCache: "none",
      })
      .then(() => schedulePrime())
      .catch((err) => {
        // The SW is progressive enhancement; the app works without it.
        log.warn(
          "sw",
          "registration failed",
          err instanceof Error ? err.message : String(err)
        );
      });
  }, [userId]);
  return null;
}

// Priming fetches the downloads page and all its chunks; on a slow link that
// would compete with the page the user actually opened, so wait for idle.
function schedulePrime() {
  const idle = () => {
    // Race the idle callback against a timer: a hidden document may never get
    // an idle period, and priming must still happen eventually.
    let done = false;
    const run = () => {
      if (done) return;
      done = true;
      void primeOfflineFallback();
    };
    window.requestIdleCallback?.(run, { timeout: 10_000 });
    setTimeout(run, 10_000);
  };
  if (document.readyState === "complete") idle();
  else window.addEventListener("load", idle, { once: true });
}

// Cache the downloads page (the offline entry point) so it renders offline
// even if the user never visited it. The HTML alone is not enough: the page
// renders client-side from IndexedDB, so without its script/style chunks
// hydration fails offline and the page stays blank - prime those too.
// Re-primed once per session so it stays fresh across deploys.
async function primeOfflineFallback() {
  const url = `${BASE_PATH}/downloads`;
  try {
    if (sessionStorage.getItem("wt-offline-primed")) return;
    const res = await fetch(url);
    // A redirect means we're unauthenticated and got the login page -
    // caching that under /downloads would break the offline fallback.
    if (!res.ok || res.redirected) return;
    const html = await res.text();
    const cache = await caches.open(SHELL_CACHE);
    await cache.put(
      url,
      new Response(html, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      })
    );
    const assets = new Set<string>();
    for (const [, asset] of html.matchAll(/(?:src|href)="([^"]*\/_next\/[^"]+)"/g)) {
      assets.add(asset.replace(/&amp;/g, "&"));
    }
    await Promise.all(
      [...assets].map(async (asset) => {
        if (await cache.match(asset)) return;
        const assetRes = await fetch(asset);
        if (assetRes.ok) await cache.put(asset, assetRes);
      })
    );
    sessionStorage.setItem("wt-offline-primed", "1");
  } catch {
    // Offline or storage unavailable; the SW's navigation caching will pick
    // the page up on a later online visit.
  }
}

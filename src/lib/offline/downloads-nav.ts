import type { MouseEvent } from "react";
import { BASE_PATH } from "@/lib/base-path";

const DOWNLOADS = `${BASE_PATH}/downloads`;
const STALL_MS = 2000;

/**
 * onClick for Downloads nav links. A prefetched tab opens instantly, but an
 * unprefetched one waits on an RSC request that can hang on a bad connection.
 * If the soft navigation hasn't landed in time, hard-navigate so the service
 * worker serves its cached copy. That reload stops playback, so it only fires
 * when the cached copy exists and the page is still where the tap happened.
 */
export function fallBackToCachedDownloads(e: MouseEvent<HTMLAnchorElement>) {
  if (e.defaultPrevented || e.button !== 0) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const from = location.pathname;
  if (from === DOWNLOADS || !navigator.serviceWorker?.controller) return;
  setTimeout(() => {
    if (location.pathname !== from) return;
    void caches.match(DOWNLOADS).then((cached) => {
      // A hard navigation is the point: only it reaches the service worker.
      // eslint-disable-next-line @next/next/no-location-assign-relative-destination
      if (cached && location.pathname === from) location.assign(DOWNLOADS);
    });
  }, STALL_MS);
}

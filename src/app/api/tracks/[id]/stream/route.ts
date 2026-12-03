import { NextRequest } from "next/server";
import {
  presignedRedirect,
  resolveTrackMedia,
  trackMediaError,
} from "@/lib/track-media";

// Stable per-track stream URL: the player (and the service worker's offline
// cache) key on this URL, while the redirect target rotates per request.
export async function GET(
  _req: NextRequest,
  { params }: RouteContext<"/api/tracks/[id]/stream">
) {
  const { id } = await params;
  const media = await resolveTrackMedia(id, "audio");
  if (!media.ok) return trackMediaError(media.error);

  return presignedRedirect(media.key);
}

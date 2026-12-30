import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { tracks } from "@/db/schema";
import { requireUser, unauthorized } from "@/lib/auth-helpers";
import { isDemoAccount } from "@/lib/demo-accounts";
import { canAccessTrack } from "@/lib/friends";
import {
  getPresignedDownloadUrl,
  getPresignedGetUrl,
  PRESIGN_REUSE_SEC,
} from "@/lib/s3";
import { loadAccessibleTrack } from "@/lib/tracks";
import { isUuid } from "@/lib/validate";

type MediaKind = "audio" | "art";
type MediaError = "unauthorized" | "not_found" | "forbidden";
type MediaResult =
  | { ok: true; key: string; thumbnailKey: string | null }
  | { ok: false; error: MediaError };

/** Resolve authenticated track media, including private Suggested Import previews. */
export async function resolveTrackMedia(
  id: string,
  kind: MediaKind
): Promise<MediaResult> {
  if (!isUuid(id)) return { ok: false, error: "not_found" };

  const [user, [track]] = await Promise.all([
    requireUser(),
    db
      .select({
        ownerId: tracks.ownerId,
        isPrivate: tracks.isPrivate,
        suggestedImportId: tracks.suggestedImportId,
        s3Key: tracks.s3Key,
        artS3Key: tracks.artS3Key,
        artThumbS3Key: tracks.artThumbS3Key,
      })
      .from(tracks)
      .where(eq(tracks.id, id)),
  ]);

  if (!user) return { ok: false, error: "unauthorized" };
  if (!track) return { ok: false, error: "not_found" };

  // Demo credentials are public, so a demo preview would be a public stream of
  // a commercial song. The cards and their art still show.
  const canPreview =
    track.suggestedImportId !== null &&
    track.ownerId === user.id &&
    !(kind === "audio" && isDemoAccount(user.email));
  if (!canPreview && !(await canAccessTrack(user.id, track))) {
    return { ok: false, error: "forbidden" };
  }

  const key = kind === "audio" ? track.s3Key : track.artS3Key;
  if (!key) return { ok: false, error: "not_found" };
  return {
    ok: true,
    key,
    thumbnailKey: kind === "art" ? track.artThumbS3Key : null,
  };
}

export function trackMediaError(error: MediaError) {
  if (error === "unauthorized") return unauthorized();
  if (error === "forbidden") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  return NextResponse.json({ error: "Track not found" }, { status: 404 });
}

/**
 * 302 to a presigned URL for a stored object: the app never proxies media. The
 * redirect is cached for the presign reuse window, so a repeat request skips
 * both the app hop and a re-signed URL. `private` keeps it out of shared
 * caches; the stable route URL is shared by every account in a browser
 * profile, so an account switch can reuse an already-fetched redirect for at
 * most that window.
 */
export async function presignedRedirect(key: string) {
  const { url } = await getPresignedGetUrl(key);
  const res = NextResponse.redirect(url, 302);
  res.headers.set("Cache-Control", `private, max-age=${PRESIGN_REUSE_SEC}`);
  return res;
}

/**
 * Presigned link that saves a track as "Artist - Title.ext". Suggested Import
 * previews are not library tracks yet, so unlike streaming they are refused.
 */
export async function getTrackDownload(userId: string, trackId: string) {
  const result = await loadAccessibleTrack(userId, trackId);
  if (result.status !== "ok") return result;
  const { track } = result;

  const name = track.artist ? `${track.artist} - ${track.title}` : track.title;
  // Remuxed Opus is stored as .mp4, which desktops open as a video.
  const ext = track.s3Key.split(".").pop()!.replace(/^mp4$/, "m4a");
  // Characters that Windows or macOS refuse in a filename.
  const filename = `${name.replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, "_")}.${ext}`;
  const { url, expiresAt } = await getPresignedDownloadUrl(track.s3Key, filename);
  return { status: "ok" as const, track, filename, url, expiresAt };
}

import { NextRequest, NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/auth-helpers";
import { getTrackDownload, trackMediaError } from "@/lib/track-media";

// Saves an own or friend's track as a file. Like /stream, a 302 to a presigned
// S3 URL, but one that names the file, so it is never cached: a rename must
// show up in the next download.
export async function GET(
  _req: NextRequest,
  { params }: RouteContext<"/api/tracks/[id]/download">
) {
  const user = await requireUser();
  if (!user) return unauthorized();

  const { id } = await params;
  const download = await getTrackDownload(user.id, id);
  if (download.status !== "ok") return trackMediaError(download.status);

  const res = NextResponse.redirect(download.url, 302);
  res.headers.set("Cache-Control", "private, no-store");
  return res;
}

import { NextRequest, NextResponse } from "next/server";
import { resolveShareToken } from "@/lib/shares";
import { presignedRedirect } from "@/lib/track-media";

// Public, UNAUTHENTICATED audio stream behind a share token. Mirrors
// /api/tracks/[id]/stream (302 to a rotating presigned S3 URL - the server never
// proxies audio), but the token is the authorization: no requireUser /
// canAccessTrack, and an expired/unknown token just resolves to null → 404. The
// token is base64url, never a uuid, so we do NOT run isUuid on it.
export async function GET(
  _req: NextRequest,
  { params }: RouteContext<"/api/share/[token]/stream">
) {
  const { token } = await params;
  const track = await resolveShareToken(token);
  if (!track) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return presignedRedirect(track.s3Key);
}

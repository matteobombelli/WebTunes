import { NextRequest, NextResponse } from "next/server";
import { resolveShareToken } from "@/lib/shares";
import { presignedRedirect } from "@/lib/track-media";

// Public, UNAUTHENTICATED cover art behind a share token (full art, not the
// 64px thumb - this also backs the Open Graph image). 404 when the token is
// unknown/expired or the track has no art. See the stream route for the token
// reasoning.
export async function GET(
  _req: NextRequest,
  { params }: RouteContext<"/api/share/[token]/art">
) {
  const { token } = await params;
  const track = await resolveShareToken(token);
  if (!track || !track.artS3Key) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  return presignedRedirect(track.artS3Key);
}

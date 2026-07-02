import { NextRequest, NextResponse } from "next/server";
import { requireUser, unauthorized } from "@/lib/auth-helpers";
import { AUDIO_EXTENSIONS, ingestTrack, MAX_FILE_BYTES } from "@/lib/ingest";
import {
  listAccessibleTracks,
  listFriendsTracks,
  listOwnTracks,
  toTrackDTO,
} from "@/lib/tracks";
import { getUserSettings } from "@/lib/users";

export async function GET(req: NextRequest) {
  const user = await requireUser();
  if (!user) return unauthorized();

  // scope=all adds friends' non-private tracks to the viewer's own; scope=friends
  // returns only friends' (own excluded) so that view doesn't over-fetch.
  const scope = req.nextUrl.searchParams.get("scope");
  if (scope === "all" || scope === "friends") {
    const { hideFriendDuplicates } = await getUserSettings(user.id);
    return NextResponse.json(
      scope === "friends"
        ? await listFriendsTracks(user.id, hideFriendDuplicates)
        : await listAccessibleTracks(user.id, hideFriendDuplicates)
    );
  }
  return NextResponse.json(await listOwnTracks(user.id));
}

export async function POST(req: NextRequest) {
  const user = await requireUser();
  if (!user) return unauthorized();

  const form = await req.formData();
  const file = form.get("file");
  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Missing file" }, { status: 400 });
  }

  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const isAudio =
    file.type.startsWith("audio/") || AUDIO_EXTENSIONS.has(ext);
  if (!isAudio) {
    return NextResponse.json(
      { error: `Unsupported file type: ${file.type || ext}` },
      { status: 400 }
    );
  }
  if (file.size > MAX_FILE_BYTES) {
    return NextResponse.json(
      { error: "File exceeds the 100 MB limit" },
      { status: 400 }
    );
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const result = await ingestTrack({
    userId: user.id,
    buffer,
    filename: file.name,
    mimeType: file.type,
  });
  if (result.status === "duplicate") {
    return NextResponse.json({ error: result.message }, { status: 409 });
  }
  return NextResponse.json(toTrackDTO(result.track), { status: 201 });
}

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { demoReadOnly, requireUser, unauthorized } from "@/lib/auth-helpers";
import {
  createPlaylist,
  listAccessiblePlaylists,
  listPlaylistsWithCount,
  toPlaylistDTO,
} from "@/lib/playlists";

export async function GET(req: NextRequest) {
  const user = await requireUser();
  if (!user) return unauthorized();

  // scope=all additionally includes friends' non-private playlists.
  if (req.nextUrl.searchParams.get("scope") === "all") {
    return NextResponse.json(await listAccessiblePlaylists(user.id));
  }
  return NextResponse.json(await listPlaylistsWithCount(user.id));
}

const createSchema = z.object({ name: z.string().trim().min(1).max(100) });

export async function POST(req: NextRequest) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const denied = demoReadOnly(user);
  if (denied) return denied;

  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Playlist name is required" }, { status: 400 });
  }

  const playlist = await createPlaylist(user.id, parsed.data.name);
  return NextResponse.json(await toPlaylistDTO(playlist, 0, null, "owner"), {
    status: 201,
  });
}

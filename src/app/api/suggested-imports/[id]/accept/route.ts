import { NextResponse } from "next/server";
import { demoReadOnly, requireUser, unauthorized } from "@/lib/auth-helpers";
import {
  acceptSuggestedImport,
  wakeSuggestedImportWorker,
} from "@/lib/suggested-imports";
import { isUuid } from "@/lib/validate";

export async function POST(
  _request: Request,
  { params }: RouteContext<"/api/suggested-imports/[id]/accept">
) {
  const user = await requireUser();
  if (!user) return unauthorized();
  const denied = demoReadOnly(user);
  if (denied) return denied;

  const { id } = await params;
  if (!isUuid(id)) {
    return NextResponse.json({ error: "Suggestion not found" }, { status: 404 });
  }
  const result = await acceptSuggestedImport(user.id, id);
  if (result.status === "not_found") {
    return NextResponse.json({ error: "Suggestion not found" }, { status: 404 });
  }
  if (result.status === "conflict") {
    return NextResponse.json(
      { error: "Suggestion is no longer ready" },
      { status: 409 }
    );
  }
  wakeSuggestedImportWorker();
  return NextResponse.json(result.track);
}

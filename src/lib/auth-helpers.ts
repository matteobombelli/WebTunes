import { redirect } from "next/navigation";
import { NextResponse } from "next/server";
import { cache } from "react";
import { auth } from "@/lib/auth";
import { DEMO_READ_ONLY_MESSAGE, isDemoAccount } from "@/lib/demo-accounts";

type SessionUser = { id: string; email: string; name: string | null };

// Auth.js doesn't React-cache auth(), and with database sessions each call is
// a session+user DB round-trip - the (app) layout and every page both call
// requireUser on the same request. cache() collapses them to one.
const cachedAuth = cache(() => auth());

/** Returns the signed-in user for API routes, or null (caller returns 401). */
export async function requireUser(): Promise<SessionUser | null> {
  const session = await cachedAuth();
  if (!session?.user?.id) return null;
  return {
    id: session.user.id,
    email: session.user.email ?? "",
    name: session.user.name ?? null,
  };
}

/** Returns the signed-in user for pages, redirecting to /login when absent. */
export async function requirePageUser(): Promise<SessionUser> {
  const user = await requireUser();
  if (!user) redirect("/login");
  return user;
}

export function unauthorized() {
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

/**
 * The 403 every demo-guarded route returns, or null when the user may proceed.
 * Demo credentials are public, so anything that changes the shared library,
 * playlists, friends or account is refused server-side (see
 * lib/demo-accounts.ts).
 */
export function demoReadOnly(user: SessionUser) {
  if (!isDemoAccount(user.email)) return null;
  return NextResponse.json({ error: DEMO_READ_ONLY_MESSAGE }, { status: 403 });
}

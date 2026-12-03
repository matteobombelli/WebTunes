"use client";

import { use, useActionState, useState } from "react";
import Link from "next/link";
import { api } from "@/lib/api";
import { loginAction, type AuthFormState } from "../actions";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";

const initialState: AuthFormState = { error: null };

function ResendVerification({ email }: { email: string }) {
  const [status, setStatus] = useState<"idle" | "sending" | "sent" | "failed">(
    "idle"
  );

  const resend = async () => {
    setStatus("sending");
    try {
      await api("/auth/verify/resend", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      setStatus("sent");
    } catch {
      // Don't claim a link is on its way when the request failed
      // (rate-limited, offline) - let the user retry.
      setStatus("failed");
    }
  };

  return (
    <div className="rounded-md border border-amber-700/50 bg-amber-950/30 p-3 text-sm text-amber-200">
      <p>Please verify your email before signing in.</p>
      {status === "failed" && (
        <p className="mt-1 text-red-400">
          Couldn’t send the link - try again in a moment.
        </p>
      )}
      {status === "sent" ? (
        <p className="mt-1 text-amber-300/80">
          If that account needs verifying, a new link is on its way.
        </p>
      ) : (
        <button
          type="button"
          onClick={resend}
          disabled={status === "sending"}
          className="mt-1 font-semibold hover:text-accent-bright disabled:opacity-50"
        >
          {status === "sending" ? "Sending…" : "Resend verification email"}
        </button>
      )}
    </div>
  );
}

export default function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[] }>;
}) {
  const { next } = use(searchParams);
  const [state, formAction, pending] = useActionState(
    loginAction,
    initialState
  );

  return (
    <form action={formAction} className="flex flex-col gap-4">
      <h2 className="font-display text-lg font-semibold">Sign in</h2>
      {typeof next === "string" && (
        <input type="hidden" name="next" value={next} />
      )}
      <Input
        name="email"
        type="email"
        required
        placeholder="Email"
        autoComplete="email"
        defaultValue={state.email}
      />
      <Input
        name="password"
        type="password"
        required
        placeholder="Password"
        autoComplete="current-password"
      />
      {state.error && <p className="text-sm text-red-400">{state.error}</p>}
      {state.unverifiedEmail && (
        <ResendVerification email={state.unverifiedEmail} />
      )}
      <Button type="submit" disabled={pending}>
        {pending ? "Signing in…" : "Sign in"}
      </Button>
      <p className="text-center text-sm text-fg-muted">
        No account? Registration is currently invite-only
      </p>
      <p className="-mt-2 text-center text-sm">
        <Link
          href="/forgot-password"
          className="text-fg-muted hover:text-accent-bright"
        >
          Forgot password?
        </Link>
      </p>
    </form>
  );
}

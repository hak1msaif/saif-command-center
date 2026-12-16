"use client";
import { useActionState } from "react";
import { type LoginState, signIn } from "./actions";

export function LoginForm({ next }: { next?: string | null }) {
  const [state, action, pending] = useActionState<LoginState, FormData>(signIn, {});
  return (
    <form action={action} className="space-y-4">
      {next && <input type="hidden" name="next" value={next} />}
      <label className="block">
        <span className="text-sm text-muted">Email</span>
        <input name="email" type="email" autoComplete="username" required defaultValue={state.email}
          className="mt-1 w-full rounded-md border border-line bg-sidebar px-3 py-2 text-sm outline-none focus:border-accent" />
      </label>
      <label className="block">
        <span className="text-sm text-muted">Password</span>
        <input name="password" type="password" autoComplete="current-password" required
          className="mt-1 w-full rounded-md border border-line bg-sidebar px-3 py-2 text-sm outline-none focus:border-accent" />
      </label>
      {state.error && <p role="alert" className="text-sm text-warn">{state.error}</p>}
      <button disabled={pending} className="w-full rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover disabled:opacity-60">
        {pending ? "Signing in…" : "Sign in"}
      </button>
    </form>
  );
}

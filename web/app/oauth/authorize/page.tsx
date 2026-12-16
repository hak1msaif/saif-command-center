import { redirect } from "next/navigation";
import { db } from "../../../lib/db";
import { baseUrl } from "../../../lib/oauth";
import { currentUser } from "../../../lib/session";
import { AuthorizePageError, OAuthError, redirectWith, SCOPE_TEXT, validateAuthorize } from "../../../../src/mcp/oauth";
import { decide } from "./actions";

export const dynamic = "force-dynamic";
export const metadata = { title: "Connect an AI chat · SAIF Media OS", robots: { index: false } };

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <main className="grid min-h-screen place-items-center px-4">
      <div className="w-full max-w-md rounded-2xl border border-line bg-card p-8 shadow-2xl">
        <div className="mb-6 flex items-center gap-3">
          <div className="flex size-10 items-center justify-center rounded-xl bg-accent text-base font-bold text-white">S</div>
          <div><h1 className="text-base font-semibold">SAIF Media OS</h1><p className="text-xs text-muted">Connect an AI chat</p></div>
        </div>
        {children}
      </div>
    </main>
  );
}

export default async function AuthorizePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const raw = await searchParams;
  const q = new URLSearchParams(Object.entries(raw).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])));
  const user = await currentUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(`/oauth/authorize?${q.toString()}`)}`);
  if (user.role !== "owner") {
    return <Shell><p className="text-sm">Only the owner can connect AI chats to the Command Center.</p></Shell>;
  }
  let req;
  try {
    req = await validateAuthorize(db(), baseUrl(), q);
  } catch (e) {
    if (e instanceof AuthorizePageError) return <Shell><p role="alert" className="text-sm text-warn">{e.message}</p></Shell>;
    if (e instanceof OAuthError) redirect(redirectWith(q.get("redirect_uri")!, { error: e.error, error_description: e.message, state: q.get("state"), iss: baseUrl() }));
    throw e;
  }
  const host = new URL(req.redirectUri).host;
  const loopback = /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host);
  return (
    <Shell>
      <h2 className="text-lg font-semibold">Connect {req.app}?</h2>
      <p className="mt-1 text-sm text-muted">
        <span className="text-ink">{req.clientName}</span> wants to use your Command Center. After you decide, you go back to <span className="font-medium text-ink">{host}</span>.
      </p>
      {loopback && (
        <p className="mt-3 rounded-md border border-warn/40 bg-warn/10 p-2 text-xs text-warn">
          This returns to a program on a computer ({host}). Approve only if you just started this from Claude Code yourself.
        </p>
      )}
      <form action={decide} className="mt-5 space-y-4">
        <input type="hidden" name="q" value={q.toString()} />
        <fieldset className="space-y-2 text-sm">
          <legend className="mb-1 text-xs uppercase tracking-wide text-muted">It will be able to</legend>
          <label className="flex items-start gap-2">
            <input type="checkbox" name="scope" value="saif:read" checked readOnly disabled className="mt-1" />
            <span>{SCOPE_TEXT["saif:read"]}</span>
          </label>
          {req.scopes.includes("saif:propose") && (
            <label className="flex items-start gap-2">
              <input type="checkbox" name="scope" value="saif:propose" defaultChecked className="mt-1" />
              <span>{SCOPE_TEXT["saif:propose"]}</span>
            </label>
          )}
        </fieldset>
        <p className="text-xs text-muted">
          It can&apos;t publish, approve, change settings, or see passwords, keys or platform sign-ins. Every call is logged. You can disconnect it at any time in Settings.
        </p>
        <div className="flex gap-2">
          <button name="answer" value="approve" className="flex-1 rounded-md bg-accent px-3 py-2 text-sm font-medium text-white hover:bg-accent-hover">Approve</button>
          <button name="answer" value="deny" className="flex-1 rounded-md border border-line px-3 py-2 text-sm hover:bg-white/5">Deny</button>
        </div>
      </form>
    </Shell>
  );
}

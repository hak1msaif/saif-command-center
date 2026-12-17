import { cookies } from "next/headers";
import { signOut } from "../login/actions";
import { requireUser } from "../../lib/session";
import { db } from "../../lib/db";
import { CTX_COOKIE } from "../../lib/context";
import { AppShell } from "../../components/shell/AppShell";
import { jobStatuses, jobHealth, type JobHealth } from "../../lib/data/integrations";

const WORST: JobHealth[] = ["success", "skipped", "partial", "stale", "failed"];

export const dynamic = "force-dynamic";

const RANK: Record<string, number> = { viewer: 0, analyst: 1, editor: 2, admin: 3, owner: 4 };

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser("viewer");
  const jar = await cookies();
  let saved: { range?: string; platform?: string; compare?: string; from?: string; to?: string } = {};
  try { saved = JSON.parse(jar.get(CTX_COOKIE)?.value ?? "{}"); } catch { saved = {}; }
  const [{ rows: [sync] }, { rows: [dq] }, jobs] = await Promise.all([
    db().query("SELECT max(last_sync_at) AS t FROM platform_integrations"),
    db().query("SELECT count(*)::int AS n FROM data_quality_issues WHERE resolved_at IS NULL"),
    jobStatuses(),
  ]);
  const canAlerts = (RANK[user.role] ?? 0) >= RANK.admin!;
  const alertsUnread = canAlerts ? (await db().query("SELECT count(*)::int AS n FROM notifications WHERE read_at IS NULL")).rows[0].n as number : null;
  // Worst health across collection jobs, so the top bar never shows "synced" while a job is failing, partial or stale.
  const health = jobs.length ? jobs.map((j) => jobHealth(j)).reduce((w, h) => (WORST.indexOf(h) > WORST.indexOf(w) ? h : w), "success" as JobHealth) : null;
  const staging = process.env.APP_ENV === "staging";
  return (
    <>
      {staging && (
        <div role="note" className="pointer-events-none fixed left-1/2 top-0 z-[60] -translate-x-1/2 rounded-b-md bg-warn px-3 py-0.5 text-[11px] font-semibold uppercase tracking-wide text-black">
          Staging copy · changes here never reach the live app
        </div>
      )}
      <AppShell
        user={{ displayName: user.displayName, role: user.role }} roleRank={RANK[user.role] ?? 0}
        initialCollapsed={jar.get("saif_nav")?.value === "c"} lastSync={sync.t ? new Date(sync.t).toISOString() : null}
        ctx={{ range: saved.range ?? "30d", platform: saved.platform ?? null, compare: saved.compare !== "0", from: saved.from, to: saved.to }}
        signOut={signOut} dqOpen={dq.n} syncHealth={health} alertsUnread={alertsUnread}
      >
        {children}
      </AppShell>
    </>
  );
}

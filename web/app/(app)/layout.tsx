import { Suspense } from "react";
import { cookies } from "next/headers";
import { signOut } from "../login/actions";
import { requireUser } from "../../lib/session";
import { db } from "../../lib/db";
import { CTX_COOKIE } from "../../lib/context";
import { AppShell } from "../../components/shell/AppShell";

export const dynamic = "force-dynamic";

const RANK: Record<string, number> = { viewer: 0, analyst: 1, editor: 2, admin: 3, owner: 4 };

export default async function AppLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUser("viewer");
  const jar = await cookies();
  let saved: { range?: string; platform?: string; compare?: string; from?: string; to?: string } = {};
  try { saved = JSON.parse(jar.get(CTX_COOKIE)?.value ?? "{}"); } catch { saved = {}; }
  const [{ rows: [sync] }, { rows: [dq] }] = await Promise.all([
    db().query("SELECT max(last_sync_at) AS t FROM platform_integrations"),
    db().query("SELECT count(*)::int AS n FROM data_quality_issues WHERE resolved_at IS NULL"),
  ]);
  return (
    <Suspense>
      <AppShell
        user={{ displayName: user.displayName, role: user.role }} roleRank={RANK[user.role] ?? 0}
        initialCollapsed={jar.get("saif_nav")?.value === "c"} lastSync={sync.t ? new Date(sync.t).toISOString() : null}
        ctx={{ range: saved.range ?? "30d", platform: saved.platform ?? null, compare: saved.compare !== "0", from: saved.from, to: saved.to }}
        signOut={signOut} dqOpen={dq.n}
      >
        {children}
      </AppShell>
    </Suspense>
  );
}

import Link from "next/link";
import { Bell } from "lucide-react";
import { db } from "../../../lib/db";
import { requireUser } from "../../../lib/session";
import { ago, fmtDate } from "../../../lib/format";
import { Badge, Card, CardHeader, EmptyState, Notice, PageHeader, buttonCls } from "../../../components/ui";
import { PushToggle } from "../../../components/PushToggle";
import { ALERT_KINDS, getPrefs, vapidKeys } from "../../../../src/notify/center";
import { markAllReadAction, removeDeviceAction, savePrefsAction } from "./actions";

export const metadata = { title: "Alerts" };

const TONE = { info: "info", warn: "warn", urgent: "bad" } as const;
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourLabel = (h: number) => new Date(Date.UTC(2026, 0, 1, h)).toLocaleTimeString("en-US", { hour: "numeric", timeZone: "UTC" });

export default async function AlertsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await requireUser("admin");
  const sp = await searchParams;
  const isOwner = user.role === "owner";
  const [rows, devices, prefs, keys] = await Promise.all([
    db().query(`SELECT id, kind, severity, delivery, title, body, link, created_at, read_at, pushed_at, push_result
                  FROM notifications ORDER BY (read_at IS NULL) DESC, created_at DESC LIMIT 100`).then((r) => r.rows),
    db().query(`SELECT s.id, s.label, s.created_at, s.last_ok_at, s.last_error, s.failures, u.display_name
                  FROM push_subscriptions s JOIN app_users u ON u.id = s.user_id ORDER BY s.created_at`).then((r) => r.rows),
    getPrefs(db()), vapidKeys(db()),
  ]);
  const unread = rows.filter((r) => !r.read_at).length;

  return (
    <div className="space-y-4">
      <PageHeader title="Alerts" subtitle="Failed or silent syncs, AI spend near its cap, breakouts, failed posts, expiring credits and what's waiting for you. Urgent ones reach your phone at once; the rest after quiet hours or in the morning digest."
        actions={unread > 0 ? <form action={markAllReadAction}><button className={buttonCls("secondary")}>Mark all {unread} read</button></form> : null} />
      {sp.saved && <Notice tone="good">Alert settings saved.</Notice>}

      <div className="grid gap-4 lg:grid-cols-[1fr_380px]">
        <Card>
          <CardHeader title="Recent alerts" subtitle={`${unread} unread`} />
          {rows.length === 0 ? (
            <EmptyState icon={<Bell className="size-5" />} title="No alerts yet" compact>The worker checks every 5 minutes.</EmptyState>
          ) : (
            <ul className="divide-y divide-line">
              {rows.map((r) => (
                <li key={r.id} className={r.read_at ? "py-2.5 opacity-70" : "py-2.5"}>
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone={TONE[r.severity as keyof typeof TONE]}>{r.severity}</Badge>
                    {r.link ? <Link href={r.link} className="text-sm font-medium text-ink hover:underline">{r.title}</Link> : <span className="text-sm font-medium text-ink">{r.title}</span>}
                  </div>
                  {r.body && <p className="mt-0.5 whitespace-pre-line text-xs text-muted">{r.body}</p>}
                  <p className="mt-0.5 text-2xs text-faint">
                    {ago(r.created_at)} · {r.delivery === "immediate" ? (r.pushed_at ? `phone: ${r.push_result}` : "phone: waiting for quiet hours to end") : r.delivery === "digest" ? "in the daily digest" : "muted (not pushed)"}
                  </p>
                </li>
              ))}
            </ul>
          )}
        </Card>

        <div className="order-first space-y-4 lg:order-none">
          <Card>
            <div id="devices" />
            <CardHeader title="Phone alerts" subtitle="Free web push to this app. No SMS service." />
            <PushToggle publicKey={keys.publicKey} />
            <div className="mt-3 border-t border-line pt-3">
              <p className="mb-1 text-2xs uppercase tracking-wide text-faint">Devices with alerts on</p>
              {devices.length === 0 ? <p className="text-xs text-muted">None yet.</p> : (
                <ul className="space-y-1.5">
                  {devices.map((d) => (
                    <li key={d.id} className="flex items-center justify-between gap-2 text-xs">
                      <span className="min-w-0">
                        <span className="text-ink">{d.label ?? "Device"}</span> <span className="text-faint">· {d.display_name} · added {fmtDate(d.created_at)}</span>
                        {d.last_error ? <span className="block text-2xs text-bad">Last error: {d.last_error}</span> : d.last_ok_at ? <span className="block text-2xs text-faint">Last alert delivered {ago(d.last_ok_at)}</span> : null}
                      </span>
                      {isOwner && <form action={removeDeviceAction}><input type="hidden" name="id" value={d.id} /><button className="text-2xs text-muted hover:text-ink hover:underline">Remove</button></form>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </Card>

          <Card>
            <div id="settings" />
            <CardHeader title="What to send" subtitle="New York time." />
            <form action={savePrefsAction} className="space-y-3 text-sm">
              <fieldset disabled={!isOwner} className="space-y-1.5">
                {Object.entries(ALERT_KINDS).map(([k, v]) => (
                  <label key={k} className="flex items-center gap-2 text-xs">
                    <input type="checkbox" name={`on_${k}`} value="1" defaultChecked={!prefs.muted.includes(k)} />
                    <span className="text-ink">{v.label}</span>
                    <span className="text-faint">{v.delivery === "digest" ? "digest" : "right away"}</span>
                  </label>
                ))}
              </fieldset>
              <fieldset disabled={!isOwner} className="grid grid-cols-3 gap-2 text-xs">
                <label className="space-y-1"><span className="text-muted">Quiet from</span><input type="time" name="quietStart" defaultValue={prefs.quietStart} className="w-full rounded-md border border-line bg-transparent px-2 py-1" /></label>
                <label className="space-y-1"><span className="text-muted">Until</span><input type="time" name="quietEnd" defaultValue={prefs.quietEnd} className="w-full rounded-md border border-line bg-transparent px-2 py-1" /></label>
                <label className="space-y-1"><span className="text-muted">Digest at</span>
                  <select name="digestHour" defaultValue={prefs.digestHour} className="w-full rounded-md border border-line bg-transparent px-2 py-1">
                    {HOURS.map((h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                  </select></label>
              </fieldset>
              <p className="text-2xs text-faint">Urgent alerts (a failed post, a provider at its cap, a credit expiring within 2 days) ignore quiet hours.</p>
              {isOwner && <button className={buttonCls("primary")}>Save</button>}
            </form>
          </Card>
        </div>
      </div>
    </div>
  );
}

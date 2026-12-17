import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { getCtx } from "../../../lib/context";
import { publishingByDay } from "../../../lib/data/content";
import { TZ, fmtInt, fmtNum, ymdLocal } from "../../../lib/format";
import { ButtonLink, Card, PageHeader } from "../../../components/ui";
import { PlatformIcon } from "../../../components/platform";

export const metadata = { title: "Content Calendar" };
type SP = Promise<Record<string, string | string[] | undefined>>;

export default async function CalendarPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const ctx = await getCtx(sp);
  const today = ymdLocal(new Date());
  const m = typeof sp.month === "string" && /^\d{4}-\d{2}$/.test(sp.month) ? sp.month : today.slice(0, 7);
  const [y, mo] = m.split("-").map(Number);
  const first = new Date(Date.UTC(y, mo - 1, 1));
  const daysIn = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  const lead = (first.getUTCDay() + 6) % 7;
  // Query a little wider than the month; grouping happens in the display time zone.
  const rows = await publishingByDay({ start: new Date(first.getTime() - 2 * 86_400_000), end: new Date(Date.UTC(y, mo, 2)), platform: ctx.platform });
  const byDay = new Map<string, typeof rows>();
  for (const r of rows) byDay.set(r.day, [...(byDay.get(r.day) ?? []), r]);
  const prevM = new Date(Date.UTC(y, mo - 2, 1)).toISOString().slice(0, 7);
  const nextM = new Date(Date.UTC(y, mo, 1)).toISOString().slice(0, 7);
  const monthLabel = new Intl.DateTimeFormat("en-US", { month: "long", year: "numeric", timeZone: "UTC" }).format(first);
  const monthRows = rows.filter((r) => r.day.startsWith(m));
  const totals = { posts: monthRows.reduce((s, r) => s + r.regular + r.trial + r.unclassified, 0), trial: monthRows.reduce((s, r) => s + r.trial, 0), active: new Set(monthRows.map((r) => r.day)).size };
  const plat = ctx.platform ? `&platform=${ctx.platform}` : "";
  return (
    <div className="space-y-4">
      <PageHeader title="Content Calendar" subtitle={`Published content by day (${TZ.replace("_", " ")}). Scheduling arrives with Publishing.`}
        actions={<div className="flex items-center gap-1">
          <ButtonLink href={`/calendar?month=${prevM}${plat}`} variant="secondary" title="Previous month"><ChevronLeft className="size-3.5" /></ButtonLink>
          <span className="w-36 text-center text-sm font-semibold">{monthLabel}</span>
          <ButtonLink href={`/calendar?month=${nextM}${plat}`} variant="secondary" title="Next month"><ChevronRight className="size-3.5" /></ButtonLink>
          <ButtonLink href={`/calendar${ctx.platform ? `?platform=${ctx.platform}` : ""}`} variant="ghost">Today</ButtonLink>
        </div>} />
      <div className="flex flex-wrap gap-4 text-xs text-muted">
        <span><b className="num text-ink">{fmtInt(totals.posts)}</b> posts</span>
        <span><b className="num text-ink">{fmtInt(totals.trial)}</b> Trial Reels</span>
        <span><b className="num text-ink">{totals.active}</b> of {daysIn} days with a post</span>
      </div>
      <Card pad={false} className="overflow-hidden">
        <div className="grid grid-cols-7 border-b border-line bg-sidebar text-center text-2xs font-medium uppercase tracking-wide text-faint">
          {["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].map((d) => <div key={d} className="py-2">{d}</div>)}
        </div>
        <div className="grid grid-cols-7">
          {Array.from({ length: lead }, (_, i) => <div key={`l${i}`} className="min-h-20 border-b border-r border-line bg-black/20 sm:min-h-28" />)}
          {Array.from({ length: daysIn }, (_, i) => {
            const day = `${m}-${String(i + 1).padStart(2, "0")}`;
            const items = byDay.get(day) ?? [];
            const n = items.reduce((s, r) => s + r.regular + r.trial + r.unclassified, 0);
            const views = items.reduce((s, r) => s + (r.views ?? 0), 0);
            const isToday = day === today;
            const inner = (
              <>
                <span className={`num text-xs ${isToday ? "flex size-5 items-center justify-center rounded-full bg-accent font-semibold text-white" : "text-muted"}`}>{i + 1}</span>
                {n > 0 && (
                  <div className="mt-1 space-y-0.5">
                    {items.map((r) => (
                      <div key={r.platform} className="flex items-center gap-1 text-2xs">
                        <PlatformIcon platform={r.platform} className="size-3" />
                        <span className="num">{r.regular + r.trial + r.unclassified}</span>
                        {r.trial > 0 && <span className="hidden text-red-300 md:inline">({r.trial} trial)</span>}
                      </div>
                    ))}
                    {views > 0 && <p className="num hidden text-2xs text-faint sm:block">{fmtNum(views)} views</p>}
                  </div>
                )}
              </>
            );
            return n > 0 ? (
              <Link key={day} href={`/content?range=custom&from=${day}&to=${day}${plat}`} className="min-h-20 border-b border-r border-line p-1.5 hover:bg-white/[0.03] sm:min-h-28 sm:p-2" aria-label={`${day}: ${n} posts`}>{inner}</Link>
            ) : <div key={day} className="min-h-20 border-b border-r border-line p-1.5 sm:min-h-28 sm:p-2">{inner}</div>;
          })}
        </div>
      </Card>
    </div>
  );
}

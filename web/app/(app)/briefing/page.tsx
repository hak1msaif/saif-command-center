import Link from "next/link";
import { AlertTriangle, CheckCircle2 } from "lucide-react";
import { db } from "../../../lib/db";
import { followDays, ownedAccounts } from "../../../lib/data/accounts";
import { contentLibrary } from "../../../lib/data/content";
import { accountConnections, CONN_LABEL, CONN_TONE } from "../../../lib/data/integrations";
import { PLATFORM_LABEL, ago, fmtDate, fmtInt, fmtNum, fmtSigned } from "../../../lib/format";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, PageHeader } from "../../../components/ui";
import { VideoTile } from "../../../components/video";
import { PlatformIcon } from "../../../components/platform";
import { CycleCard } from "../../../components/cycle";
import { latestCycle } from "../../../lib/data/cycle";
import { currentUser } from "../../../lib/session";

export const metadata = { title: "Daily Briefing" };

const FLASH: Record<string, string> = { started: "Today's cycle started. Grok's research comes first; refresh this page to follow each step.", stopped: "Today's cycle stopped. Tasks already queued keep their own status in the AI War Room.", saved: "Schedule saved." };

export default async function Briefing({ searchParams }: { searchParams: Promise<{ cycle?: string; error?: string }> }) {
  const sp = await searchParams;
  const [user, cycleData] = await Promise.all([currentUser(), latestCycle()]);
  const flash = sp.error ? { tone: "bad" as const, text: sp.error } : sp.cycle && FLASH[sp.cycle] ? { tone: "good" as const, text: FLASH[sp.cycle]! } : null;
  const since = new Date(Date.now() - 24 * 3_600_000);
  const [accounts, conns, fresh, gainers, dq] = await Promise.all([
    ownedAccounts(), accountConnections(),
    contentLibrary({ start: since, end: new Date(), sort: "published", limit: 12 }),
    // Views gained over the last 24 h: latest observation minus the newest one at least ~20 h older (no estimation).
    db().query(
      `WITH latest AS (
         SELECT DISTINCT ON (o.publication_id) o.publication_id, o.value::float8 AS v, o.observed_at FROM metric_observations o
         WHERE o.publication_id IS NOT NULL AND o.metric_name IN ('views','data_viewCount') AND o.interval_start IS NULL AND o.quality <> 'rejected' AND o.observed_at > now() - interval '6 hours'
         ORDER BY o.publication_id, o.observed_at DESC),
       base AS (
         SELECT DISTINCT ON (o.publication_id) o.publication_id, o.value::float8 AS v, o.observed_at FROM metric_observations o JOIN latest l ON l.publication_id = o.publication_id
         WHERE o.metric_name IN ('views','data_viewCount') AND o.interval_start IS NULL AND o.quality <> 'rejected' AND o.observed_at <= l.observed_at - interval '20 hours' AND o.observed_at > l.observed_at - interval '30 hours'
         ORDER BY o.publication_id, o.observed_at DESC)
       SELECT p.id, p.platform::text AS platform, left(p.caption, 200) AS caption, p.title, p.thumbnail_url AS "thumbnailUrl", p.permalink, p.published_at AS "publishedAt",
              p.is_trial_reel AS "isTrialReel", l.v - b.v AS gain, (extract(epoch FROM l.observed_at - b.observed_at) / 3600)::float8 AS hours
       FROM latest l JOIN base b ON b.publication_id = l.publication_id JOIN publications p ON p.id = l.publication_id
       ORDER BY gain DESC LIMIT 8`,
    ),
    db().query("SELECT kind, severity::text, count(*)::int AS n FROM data_quality_issues WHERE resolved_at IS NULL GROUP BY 1, 2 ORDER BY 3 DESC"),
  ]);
  const ig = accounts.find((a) => a.platform === "instagram");
  const days = ig ? (await followDays(ig.id)).filter((d) => !d.suspect) : [];
  const lastDay = days.at(-1);
  const issues = conns.filter((c) => c.state !== "synced");
  const today = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: process.env.DISPLAY_TIMEZONE || "America/New_York" }).format(new Date());
  return (
    <div className="space-y-4">
      <PageHeader title="Daily Briefing" subtitle={`${today} · what changed in the last 24 hours`} />
      <CycleCard today={cycleData.today} settings={cycleData.settings} cycle={cycleData.cycle} isOwner={user?.role === "owner"} flash={flash} />
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {accounts.map((a) => (
          <Card key={a.id}>
            <p className="flex items-center gap-1.5 text-xs text-muted"><PlatformIcon platform={a.platform} className="size-3.5" />{PLATFORM_LABEL[a.platform]} {a.platform === "youtube" ? "subscribers" : "followers"}</p>
            <p className="num mt-1 text-2xl font-semibold">{a.followers ? fmtInt(a.followers.value) : "—"}</p>
            <p className="text-2xs text-faint">{a.followers ? `observed ${ago(a.followers.observedAt)}` : "not observed yet"}</p>
          </Card>
        ))}
        <Card>
          <p className="text-xs text-muted">Instagram, latest reported day</p>
          <p className="num mt-1 text-2xl font-semibold">{lastDay ? (lastDay.net !== null ? fmtSigned(lastDay.net) : `+${fmtInt(lastDay.follows)}`) : "—"}</p>
          <p className="text-2xs text-faint">{lastDay ? `${lastDay.day}: ${fmtInt(lastDay.follows)} follows${lastDay.unfollows !== null ? `, ${fmtInt(lastDay.unfollows)} unfollows` : ""}` : "No daily data"}</p>
        </Card>
      </div>
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <Card>
          <CardHeader title="Published in last 24 h" />
          {fresh.items.length ? fresh.items.map((v) => <VideoTile key={v.id} v={v} stat={fmtNum(v.values.views)} statLabel="views" sub={v.viewsQuality === "provisional" ? "provisional" : undefined} />)
            : <EmptyState compact title="Nothing published in the last 24 hours" />}
        </Card>
        <Card>
          <CardHeader title="Biggest gains, last ~24 hours" subtitle="Latest views minus the observation ~24 h earlier" />
          {gainers.rows.length ? gainers.rows.map((g) => <VideoTile key={g.id} v={g} stat={`+${fmtNum(g.gain)}`} statLabel="views" sub={`over ${g.hours.toFixed(0)} h`} />)
            : <EmptyState compact title="Not enough observations yet">Needs two view observations about 24 hours apart. The live sync builds this up after its first day.</EmptyState>}
        </Card>
        <div className="space-y-4">
          <Card>
            <CardHeader title="Data health" action={<ButtonLink href="/integrations" variant="ghost">Integrations</ButtonLink>} />
            {issues.length === 0 ? <p className="flex items-center gap-2 text-xs text-good"><CheckCircle2 className="size-4" /> All connections synchronized.</p> : (
              <ul className="space-y-2">{issues.map((c) => (
                <li key={c.accountId} className="text-xs">
                  <p className="flex flex-wrap items-center gap-x-2 gap-y-1"><PlatformIcon platform={c.platform} className="size-3.5" /> {PLATFORM_LABEL[c.platform]} <Badge tone={CONN_TONE[c.state]} dot>{CONN_LABEL[c.state]}</Badge></p>
                  <p className="mt-0.5 line-clamp-2 text-faint">{c.reason}</p>
                </li>
              ))}</ul>
            )}
          </Card>
          <Card>
            <CardHeader title="Open data quality issues" action={<ButtonLink href="/data-quality" variant="ghost">Review</ButtonLink>} />
            {dq.rows.length ? (
              <ul className="space-y-1 text-xs">{dq.rows.map((r) => (
                <li key={`${r.kind}-${r.severity}`} className="flex items-center justify-between gap-2"><span className="flex items-center gap-1.5"><AlertTriangle className={`size-3.5 ${r.severity === "critical" || r.severity === "warning" ? "text-warn" : "text-faint"}`} />{r.kind.replaceAll("_", " ")}</span><span className="num">{r.n}</span></li>
              ))}</ul>
            ) : <p className="flex items-center gap-2 text-xs text-good"><CheckCircle2 className="size-4" /> None open.</p>}
          </Card>
          <p className="text-2xs text-faint">Briefing generated {fmtDate(new Date(), true)} from stored observations. <Link href="/" className="underline">Executive Overview</Link></p>
        </div>
      </div>
    </div>
  );
}

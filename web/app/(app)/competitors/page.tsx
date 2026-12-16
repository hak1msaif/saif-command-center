import { ExternalLink, Radar, RefreshCw, ScrollText, UserPlus } from "lucide-react";
import { requireUser } from "../../../lib/session";
import { competitorPosts, competitorReports, competitors, competitorSyncRequested } from "../../../lib/data/competitors";
import { PLATFORM_LABEL, ago, fmtAge, fmtDate, fmtInt, fmtNum } from "../../../lib/format";
import { Badge, Card, CardHeader, EmptyState, Notice, PageHeader, buttonCls, cx } from "../../../components/ui";
import { PlatformIcon } from "../../../components/platform";
import { addCompetitorAction, requestCompetitorReport, syncCompetitorsAction, toggleCompetitorAction } from "./actions";

export const metadata = { title: "Competitors" };
type SP = Promise<Record<string, string | undefined>>;

const change = (now: number | null, then: number | null) => {
  if (now === null || then === null) return <span className="text-faint">—</span>;
  const d = now - then;
  return <span className={d > 0 ? "text-good" : d < 0 ? "text-bad" : "text-muted"}>{d > 0 ? "+" : ""}{fmtNum(d)}</span>;
};
const profileUrl = (platform: string, handle: string) =>
  platform === "instagram" ? `https://www.instagram.com/${handle}/` : /^UC[\w-]{22}$/.test(handle) ? `https://www.youtube.com/channel/${handle}` : `https://www.youtube.com/@${handle}`;

export default async function CompetitorsPage({ searchParams }: { searchParams: SP }) {
  const [user, sp, rows, posts, reports, requested] = await Promise.all([requireUser("viewer"), searchParams, competitors(), competitorPosts(30, 25), competitorReports(3), competitorSyncRequested()]);
  const owner = user.role === "owner";
  const admin = owner || user.role === "admin";
  const active = rows.filter((r) => r.isActive);
  const lastSync = rows.reduce<Date | null>((m, r) => (r.lastSyncAt && (!m || r.lastSyncAt > m) ? r.lastSyncAt : m), null);
  const input = "h-8 rounded-lg border border-line bg-sidebar px-2 text-xs outline-none focus:border-accent";

  return (
    <div className="space-y-4">
      <PageHeader title="Competitors"
        subtitle={rows.length ? `${active.length} account${active.length === 1 ? "" : "s"} tracked${lastSync ? ` · last read ${ago(lastSync)}` : " · waiting for the first read"}` : "Track the public numbers of accounts you choose"}
        actions={admin && rows.length ? <form action={syncCompetitorsAction}><button className={buttonCls("secondary")}><RefreshCw className="size-3.5" /> Read now</button></form> : undefined} />
      {sp.error && <Notice tone="warn">{sp.error}</Notice>}
      {sp.added && <Notice tone="good">Added {sp.added}. Its numbers appear after the worker&apos;s next read, usually within a few minutes.</Notice>}
      {sp.requested && <Notice tone="good">Read requested{requested ? ` ${ago(requested)}` : ""}. The worker picks it up within about a minute.</Notice>}
      {sp.report && <Notice tone="good">Asked the Chief Intelligence Officer for report {sp.report}. It appears below when it&apos;s done.</Notice>}

      <Card>
        <CardHeader title="Where these numbers come from"
          info="Only official APIs: Instagram Business Discovery (public numbers of other Business and Creator accounts, read with your own Instagram connection) and the YouTube Data API. Read once a day. TikTok has no approved API for other people's accounts." />
        <p className="text-xs leading-relaxed text-muted">
          Instagram: followers, post count and each recent post&apos;s likes, comments and views, for public Business and Creator accounts (personal and age-gated accounts return nothing).
          YouTube: subscribers, video count and recent uploads with views, likes and comments. Numbers a platform hides stay blank, never zero. TikTok competitors can&apos;t be read automatically.
        </p>
      </Card>

      {owner && (
        <Card>
          <CardHeader title={<span className="flex items-center gap-2"><UserPlus className="size-4" /> Track an account</span>} subtitle="Only accounts you add here are read. Paste a handle or a profile link." />
          <form action={addCompetitorAction} className="grid grid-cols-1 gap-2 md:grid-cols-12">
            <input name="name" maxLength={120} placeholder="Name (person or brand)" aria-label="Name" className={`${input} md:col-span-3`} />
            <select name="platform" required defaultValue="instagram" aria-label="Platform" className={`${input} md:col-span-2`}>
              <option value="instagram">Instagram</option><option value="youtube">YouTube</option>
            </select>
            <input name="handle" required maxLength={200} placeholder="@handle or link" aria-label="Handle" className={`${input} md:col-span-3`} />
            <input name="notes" maxLength={1000} placeholder="Why track them (optional)" aria-label="Notes" className={`${input} md:col-span-3`} />
            <button className={`${buttonCls("primary")} md:col-span-1`}>Add</button>
          </form>
        </Card>
      )}

      <Card pad={false}>
        <div className="p-4 pb-3"><h2 className="flex items-center gap-1.5 text-sm font-semibold"><Radar className="size-4 text-accent" /> Tracked accounts</h2>
          <p className="mt-0.5 text-xs text-muted">Growth compares the latest read with the one closest to 7 and 30 days earlier; blank until that history exists. Post medians cover posts from the last 30 days, at their latest count.</p></div>
        {rows.length === 0 ? (
          <div className="border-t border-line p-4"><EmptyState icon={<Radar className="size-5" />} title="No competitors yet">{owner ? "Add the first account above." : "The owner chooses which accounts to track."}</EmptyState></div>
        ) : (
          <div className="overflow-x-auto border-t border-line scroll-area">
            <table className="data-table min-w-[900px]">
              <thead><tr><th>Account</th><th className="r">Followers</th><th className="r">7 days</th><th className="r">30 days</th><th className="r">Posts, 30 d</th><th className="r">Median views</th><th className="r">Median likes</th><th>Last read</th>{owner && <th><span className="sr-only">Actions</span></th>}</tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className={r.isActive ? "" : "opacity-60"}>
                    <td>
                      <div className="flex items-center gap-2">
                        <PlatformIcon platform={r.platform} className="size-3.5" />
                        <div className="min-w-0">
                          <p className="text-xs font-medium">{r.competitor}{!r.isActive && <Badge className="ml-1.5">paused</Badge>}</p>
                          <a href={profileUrl(r.platform, r.handle)} target="_blank" rel="noopener noreferrer nofollow" className="text-2xs text-faint hover:text-ink">@{r.handle}{r.displayName && r.displayName !== r.competitor ? ` · ${r.displayName}` : ""}</a>
                        </div>
                      </div>
                    </td>
                    <td className="r">{fmtNum(r.followers)}</td>
                    <td className="r">{change(r.followers, r.followers7dAgo)}</td>
                    <td className="r">{change(r.followers, r.followers30dAgo)}</td>
                    <td className="r">{r.lastSyncAt ? fmtInt(r.posts30d) : "—"}</td>
                    <td className="r">{!r.lastSyncAt ? "—" : r.postsWithViews ? fmtNum(r.medianViews30d) : <span className="text-faint" title="The platform didn't report views for these posts">n/a</span>}</td>
                    <td className="r">{fmtNum(r.medianLikes30d)}</td>
                    <td className="text-xs">
                      {r.lastSyncAt ? <span className="text-muted">{ago(r.lastSyncAt)}</span> : <span className="text-faint">not yet</span>}
                      {r.lastError && <p className="max-w-[260px] text-2xs text-warn" title={r.lastError}>{r.lastError.slice(0, 120)}</p>}
                    </td>
                    {owner && (
                      <td>
                        <form action={toggleCompetitorAction}><input type="hidden" name="id" value={r.id} /><input type="hidden" name="on" value={r.isActive ? "0" : "1"} />
                          <button className="text-2xs text-muted hover:text-ink">{r.isActive ? "Pause" : "Resume"}</button></form>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card pad={false}>
        <div className="p-4 pb-3"><h2 className="text-sm font-semibold">Their best posts, last 30 days</h2>
          <p className="mt-0.5 text-xs text-muted">Ranked by views where the platform gives them, then likes. Age is how old the post was when last read. Captions are the competitors&apos; own text.</p></div>
        {posts.length === 0 ? <p className="border-t border-line p-4 text-sm text-muted">No competitor posts stored yet.</p> : (
          <div className="overflow-x-auto border-t border-line scroll-area">
            <table className="data-table min-w-[820px]">
              <thead><tr><th>Post</th><th>Published</th><th className="r">Age at read</th><th className="r">Views</th><th className="r">Likes</th><th className="r">Comments</th><th><span className="sr-only">Link</span></th></tr></thead>
              <tbody>
                {posts.map((p) => (
                  <tr key={p.id}>
                    <td><p className="flex items-center gap-1 text-2xs text-faint"><PlatformIcon platform={p.platform} className="size-3" /> {p.competitor} · {p.kind ?? "post"}</p>
                      <p className="line-clamp-1 max-w-[380px] text-xs">{(p.caption || "(no caption)").replace(/\s+/g, " ")}</p></td>
                    <td className="text-xs text-muted">{fmtDate(p.publishedAt)}</td>
                    <td className="r text-muted">{fmtAge(p.ageH)}</td>
                    <td className="r">{fmtNum(p.views)}</td><td className="r">{fmtNum(p.likes)}</td><td className="r">{fmtNum(p.comments)}</td>
                    <td>{p.permalink && <a href={p.permalink} target="_blank" rel="noopener noreferrer nofollow" className="text-faint hover:text-ink" aria-label={`Open on ${PLATFORM_LABEL[p.platform]}`}><ExternalLink className="size-3.5" /></a>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card>
        <div id="reports" />
        <CardHeader title={<span className="flex items-center gap-2"><ScrollText className="size-4" /> Reports from the Chief Intelligence Officer</span>}
          subtitle="Grok reads only the competitor data stored here and your own 30-day numbers. Each finding cites the posts it rests on. Reports run only when you ask." />
        {admin && (
          <form action={requestCompetitorReport} className="mb-3 flex flex-wrap gap-2">
            <input name="focus" maxLength={1000} placeholder="Focus (optional), e.g. 'hooks that work for car content'" aria-label="Report focus" className={`${input} min-w-[260px] flex-1`} />
            <button className={buttonCls("primary")} disabled={!rows.some((r) => r.lastSyncAt)}>Ask for a report</button>
          </form>
        )}
        {reports.length === 0 ? <p className="text-sm text-muted">No reports yet.</p> : (
          <div className="space-y-4">
            {reports.map((t) => (
              <article key={t.code} className="rounded-lg border border-line p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-xs"><span className="font-mono text-faint">{t.code}</span> · {t.title}</p>
                  <Badge tone={t.status === "completed" ? "good" : t.status === "failed" || t.status === "blocked" ? "warn" : "info"}>{t.status.replace("_", " ")}</Badge>
                </div>
                <p className="text-2xs text-faint">Asked {fmtDate(t.createdAt, true)}{t.capturedAt ? ` · data as of ${fmtDate(new Date(t.capturedAt), true)}` : ""}</p>
                {t.note && t.status !== "completed" && <p className="mt-1 text-xs text-muted">{t.note}</p>}
                {t.error && t.status !== "completed" && <p className="mt-1 text-xs text-warn">{t.error.slice(0, 300)}</p>}
                {t.report && (
                  <div className="mt-2 space-y-2 text-xs leading-relaxed">
                    <p className="whitespace-pre-line">{t.report.summary}</p>
                    {t.report.findings.length > 0 && (
                      <div><p className="font-medium">Findings</p>
                        <ul className="mt-1 space-y-1.5">
                          {t.report.findings.map((f, i) => (
                            <li key={i}><Badge tone={f.confidence === "high" ? "good" : f.confidence === "medium" ? "info" : "neutral"}>{f.confidence}</Badge> {f.observation}
                              {f.evidence.length > 0 && <span className="block text-2xs text-faint">{f.evidence.map((e, j) => (
                                <span key={j}>{j ? " · " : ""}{/^https:\/\/(www\.)?(instagram\.com|youtube\.com)\//.test(e.link) ? <a href={e.link} target="_blank" rel="noopener noreferrer nofollow" className="underline">{e.competitor}</a> : e.competitor}: {e.numbers}{e.observed_at ? ` (${e.observed_at.slice(0, 10)})` : ""}</span>
                              ))}</span>}
                            </li>
                          ))}
                        </ul></div>
                    )}
                    {t.report.hypotheses.length > 0 && <div><p className="font-medium">Hypotheses (not proven)</p><ul className="mt-1 list-disc pl-4">{t.report.hypotheses.map((h, i) => <li key={i}>{h}</li>)}</ul></div>}
                    {t.report.experiments.length > 0 && <div><p className="font-medium">Experiments to try</p><ul className="mt-1 list-disc pl-4">{t.report.experiments.map((x, i) => <li key={i}>{x.idea} <span className="text-faint">· measure {x.metric} · {x.how_to_test}</span></li>)}</ul></div>}
                    {t.report.caveats && <p className={cx("text-2xs text-faint")}>Caveats: {t.report.caveats}</p>}
                  </div>
                )}
              </article>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

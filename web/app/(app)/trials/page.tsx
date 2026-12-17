import Link from "next/link";
import { ExternalLink, FlaskConical, LayoutGrid, Rocket, Tags, Target } from "lucide-react";
import { getCtx, ctxQuery } from "../../../lib/context";
import { AGE_BUCKETS, breakoutRadar, experimentEvidence, experiments, productionProgress, recommend, trialClassification, trialRows, unclassifiedReels } from "../../../lib/data/trials";
import { BreakoutList, TargetsPanel } from "../../../components/analytics-depth";
import { ExperimentDecision, ReelClassifier } from "../../../components/experiments";
import { currentUser } from "../../../lib/session";
import { fmtAge, fmtDate, fmtDuration, fmtInt, fmtNum, fmtPct } from "../../../lib/format";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, Notice, PageHeader, Segmented, buttonCls } from "../../../components/ui";
import { KpiCard } from "../../../components/kpi";
import { Thumb } from "../../../components/thumb";
import { Chart } from "../../../components/charts/Chart";
import { createExperiment } from "./actions";

export const metadata = { title: "Trial Reel Laboratory" };
type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor(s.length / 2)] : null; };
const ERR: Record<string, string> = { invalid: "Choose at least one Trial Reel, a working title and a tested variable.", already_grouped: "One of those Trial Reels already belongs to an experiment.", original_not_found: "The original post ID wasn't found (it must be a regular, non-trial post)." };

export default async function TrialsPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const ctx = await getCtx(sp);
  const [cls, rows, exps, user, progress, radar, unclassified] = await Promise.all([
    trialClassification(), trialRows({ start: ctx.start, end: ctx.end }), experiments(), currentUser(), productionProgress(), breakoutRadar(72), unclassifiedReels(60),
  ]);
  const evidence = new Map(await Promise.all(exps.filter((e) => ["running", "analysing"].includes(e.status)).map(async (e) => [e.id, await experimentEvidence(e.id)] as const)));
  const canEdit = user && (user.role === "owner" || user.role === "admin");
  const isOwner = user?.role === "owner";
  const sort = one(sp.sort) ?? "index";
  const bucket = one(sp.bucket) ?? "all";
  const limit = Math.min(500, Number(one(sp.n)) || 50);
  const per1k = (x: number | null, v: number | null) => (x !== null && v ? (x / v) * 1000 : null);
  let board = rows.filter((r) => bucket === "all" || r.bucket === bucket);
  const key: Record<string, (r: (typeof rows)[number]) => number | null> = {
    index: (r) => r.index, views: (r) => r.views, shares: (r) => per1k(r.shares, r.views), saves: (r) => per1k(r.saves, r.views),
    watch: (r) => r.avgWatchMs, published: (r) => new Date(r.publishedAt).getTime(),
  };
  const f = key[sort] ?? key.index;
  board = [...board].sort((a, b) => (f(b) ?? -Infinity) - (f(a) ?? -Infinity));
  const withViews = rows.filter((r) => r.views !== null);
  const q = ctxQuery(ctx);
  const href = (patch: Record<string, string | undefined>) => `/trials${ctxQuery(ctx, { sort: sort === "index" ? undefined : sort, bucket: bucket === "all" ? undefined : bucket, ...patch })}`;
  const byMonth = new Map<string, { n: number; views: number[] }>();
  for (const r of rows) {
    const k = new Date(r.publishedAt).toISOString().slice(0, 7);
    const m = byMonth.get(k) ?? { n: 0, views: [] };
    m.n++; if (r.views !== null) m.views.push(r.views);
    byMonth.set(k, m);
  }
  const months = [...byMonth.entries()].sort();

  return (
    <div className="space-y-4">
      <PageHeader title="Trial Reel Laboratory" subtitle={`${fmtInt(rows.length)} Trial Reels published ${ctx.label.toLowerCase()}`}
        actions={<ButtonLink href={`/content${ctxQuery(ctx, { kind: "trial", view: "grid" })}`}><LayoutGrid className="size-3.5" /> Thumbnail gallery</ButtonLink>} />

      {one(sp.decided) && <Notice tone="good">{one(sp.decided)}</Notice>}
      {one(sp.error) && !ERR[one(sp.error)!] && <Notice tone="warn">{one(sp.error)}</Notice>}

      <Card>
        <CardHeader title="How Reels are classified" info="Instagram's API has no Trial Reel field (checked Dec 17 2026). A Reel only counts as an original or a Trial Reel when you classified it, or when the Command Center published it itself."
          action={<ButtonLink href="/trials/classify">Review and classify</ButtonLink>} />
        <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-5">
          {[["Original", cls.original], ["Trial Reel", cls.trial], ["Graduated Trial", cls.graduated], ["Unclassified", cls.unclassified], ["Locked", cls.locked]].map(([k, v]) => (
            <div key={String(k)} className="rounded-lg border border-line p-2.5"><p className="text-faint">{k}</p><p className="num mt-0.5 text-lg font-semibold">{fmtInt(Number(v))}</p></div>
          ))}
        </div>
        <ul className="mt-3 space-y-0.5 text-xs leading-relaxed text-muted">
          <li>{fmtInt(cls.reels)} Instagram Reels in total. Unclassified Reels are left out of every Trial vs original benchmark, target count and peer comparison.</li>
          <li>{fmtInt(cls.legacy_trial_labels)} Reels carried the Dec 15 label &ldquo;hidden from the profile grid = Trial Reel&rdquo;. That rule was withdrawn on Dec 17; their old label is kept for the record and shown on the review screen.</li>
          <li>Evidence from Instagram: {fmtInt(cls.shared_to_feed)} Reels are also shared to the Feed, {fmtInt(cls.not_shared_to_feed)} are not, {fmtInt(cls.shared_unknown)} not reported yet. That is not a Trial Reel flag.</li>
          {cls.flagged > 0 && <li className="text-warn">{fmtInt(cls.flagged)} Trial Reels are now shared to the Feed: they may have been shared with everyone. <a className="underline" href="/trials/classify?cls=flagged">Review them</a>.</li>}
          {cls.trial + cls.graduated > 0 && <li>Classified Trial Reels span {fmtDate(cls.firstTrial)} → {fmtDate(cls.lastTrial)}.</li>}
        </ul>
      </Card>

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-2 xl:grid-cols-6">
        <KpiCard label="Trial Reels" value={fmtInt(rows.length)} compare={false} source={ctx.label} />
        <KpiCard label="Median views" value={fmtNum(median(withViews.map((r) => r.views as number)))} compare={false} source="Latest lifetime views; Trial Reels reach non-followers only until graduated" />
        <KpiCard label="Shares per 1K views" value={median(withViews.filter((r) => r.shares !== null).map((r) => per1k(r.shares, r.views) as number))?.toFixed(2) ?? "—"} compare={false} source="Median across Trial Reels" />
        <KpiCard label="Saves per 1K views" value={median(withViews.filter((r) => r.saves !== null).map((r) => per1k(r.saves, r.views) as number))?.toFixed(2) ?? "—"} compare={false} source="Median across Trial Reels" />
        <KpiCard label="Avg watch time" value={fmtDuration((median(rows.filter((r) => r.avgWatchMs !== null).map((r) => r.avgWatchMs as number)) ?? NaN) / 1000)} compare={false} source="Retention indicator, median" />
        <KpiCard label="Follower conversion" value="n/a" unavailable compare={false} source="Instagram doesn't report follows per Reel; use account-level follows in Growth Intelligence" />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <Card className="xl:col-span-5">
          <CardHeader title="Trial Reels per month" subtitle="Count published, with median views" />
          <Chart x="category" legend height={240} label="Trial Reels per month" series={[
            { name: "Trial Reels", type: "bar", data: months.map(([m, v]) => [m, v.n]), color: "#dc2626" },
            { name: "Median views", data: months.map(([m, v]) => [m, median(v.views)]), right: true, color: "#fafafa", symbols: true },
          ]} />
        </Card>
        <Card className="xl:col-span-7">
          <div id="targets" />
          <CardHeader title={<span className="flex items-center gap-2"><Target className="size-4" /> Output against targets</span>}
            subtitle={`${exps.length} experiment${exps.length === 1 ? "" : "s"} · ${exps.reduce((n, e) => n + e.variations.length, 0)} Trial Reels grouped into them`} />
          <TargetsPanel p={progress} />
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-12">
        <Card className="xl:col-span-7">
          <div id="breakouts" />
          <CardHeader title={<span className="flex items-center gap-2"><Rocket className="size-4" /> Breakout radar</span>} subtitle="Every post from the last 72 hours against similar posts at the same age" />
          <BreakoutList rows={radar} limit={15} />
        </Card>
        <Card className="xl:col-span-5">
          <div id="classify" />
          <CardHeader title={<span className="flex items-center gap-2"><Tags className="size-4" /> Newest unclassified Reels ({fmtInt(unclassified.total)})</span>}
            subtitle="Instagram's API doesn't say whether a Reel is a Trial Reel. Classify the newest ones here, or use the full review screen for bulk work, corrections and locking."
            action={<ButtonLink href="/trials/classify">Full review screen</ButtonLink>} />
          {isOwner ? <ReelClassifier total={unclassified.total} rows={unclassified.rows} back="/trials#classify" />
            : <p className="mt-2 text-sm text-muted">{unclassified.total ? "The owner classifies new Reels." : "Every Reel is classified."}</p>}
        </Card>
      </div>

      <Card pad={false}>
        <div className="flex flex-wrap items-center justify-between gap-2 p-4 pb-3">
          <div>
            <h2 className="flex items-center gap-1.5 text-sm font-semibold"><FlaskConical className="size-4 text-accent" /> Performance leaderboard</h2>
            <p className="mt-0.5 text-xs text-muted">Index = views ÷ median views of Trial Reels last observed at a similar age. 1.00× is typical; this keeps older reels from winning on age alone.</p>
          </div>
          <div className="flex min-w-0 max-w-full flex-wrap gap-2">
            <Segmented label="Age at observation" active={bucket} items={[{ key: "all", label: "All ages", href: href({ bucket: undefined }) }, ...AGE_BUCKETS.map((b) => ({ key: b.key, label: b.label, href: href({ bucket: b.key }) }))]} />
            <Segmented label="Sort" active={sort} items={[["index", "Index"], ["views", "Views"], ["shares", "Shares/1K"], ["saves", "Saves/1K"], ["watch", "Watch time"], ["published", "Newest"]].map(([k, l]) => ({ key: k, label: l, href: href({ sort: k === "index" ? undefined : k }) }))} />
          </div>
        </div>
        <form action={createExperiment}>
          <div className="max-h-[640px] overflow-auto border-t border-line scroll-area">
            <table className="data-table min-w-[980px]">
              <thead><tr>
                {canEdit && <th className="w-8"><span className="sr-only">Select</span></th>}
                <th className="w-10">#</th><th>Trial Reel</th><th className="r">Age at obs.</th><th className="r">Views</th><th className="r">Index</th><th className="r">Reach</th>
                <th className="r">Shares/1K</th><th className="r">Saves/1K</th><th className="r">Avg watch</th><th className="r">Skip</th><th><span className="sr-only">Link</span></th>
              </tr></thead>
              <tbody>
                {board.slice(0, limit).map((r, n) => (
                  <tr key={r.id}>
                    {canEdit && <td><input type="checkbox" name="pid" value={r.id} disabled={!!r.experiment} className="accent-[#dc2626]" aria-label="Select for an experiment" /></td>}
                    <td className="num text-faint">{n + 1}</td>
                    <td>
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Link href={`/content/${r.id}`} className="w-8 shrink-0"><Thumb id={r.id} src={r.thumbnailUrl} platform="instagram" /></Link>
                        <div className="min-w-0">
                          <p className="text-2xs text-faint">{fmtDate(r.publishedAt)}{r.experiment && <> · <Badge tone="info">{r.experiment}</Badge></>}</p>
                          <Link href={`/content/${r.id}`} className="line-clamp-1 max-w-[340px] text-xs hover:underline">{(r.caption || "(no caption)").replace(/\s+/g, " ")}</Link>
                        </div>
                      </div>
                    </td>
                    <td className="r text-muted">{fmtAge(r.obsAgeH)}</td>
                    <td className="r">{fmtNum(r.views)}</td>
                    <td className={`r font-semibold ${r.index === null ? "" : r.index >= 1.5 ? "text-good" : r.index < 0.67 ? "text-bad" : ""}`}>{r.index === null ? "—" : `${r.index.toFixed(2)}×`}</td>
                    <td className="r">{fmtNum(r.reach)}</td>
                    <td className="r">{per1k(r.shares, r.views)?.toFixed(2) ?? "—"}</td>
                    <td className="r">{per1k(r.saves, r.views)?.toFixed(2) ?? "—"}</td>
                    <td className="r">{r.avgWatchMs === null ? "—" : fmtDuration(r.avgWatchMs / 1000)}</td>
                    <td className="r">{fmtPct(r.skipRate, 0)}</td>
                    <td>{r.permalink && <a href={r.permalink} target="_blank" rel="noopener noreferrer nofollow" className="text-faint hover:text-ink" aria-label="Open on Instagram"><ExternalLink className="size-3.5" /></a>}</td>
                  </tr>
                ))}
                {!board.length && <tr><td colSpan={12} className="py-10 text-center text-muted">No Trial Reels in this period.</td></tr>}
              </tbody>
            </table>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line p-3 text-xs text-muted">
            <span>Showing {fmtInt(Math.min(limit, board.length))} of {fmtInt(board.length)}</span>
            {board.length > limit && <Link href={href({ n: String(Math.min(500, limit + 100)) })} scroll={false} className="hover:text-ink">Show 100 more</Link>}
          </div>
          {canEdit && (
            <div id="experiments" className="grid grid-cols-1 gap-2 border-t border-line p-4 md:grid-cols-12">
              <p className="text-xs font-medium md:col-span-12">Group selected Trial Reels into an experiment</p>
              <input name="title" required maxLength={140} placeholder="Working title (e.g. 'First car story')" className="h-8 rounded-lg border border-line bg-sidebar px-2 text-xs md:col-span-3" aria-label="Working title" />
              <select name="variable" required className="h-8 rounded-lg border border-line bg-sidebar px-2 text-xs md:col-span-2" aria-label="Tested variable" defaultValue="">
                <option value="" disabled>Tested variable…</option>
                {["hook", "first_frame", "caption", "duration", "edit", "audio", "thumbnail", "other"].map((v) => <option key={v} value={v}>{v.replace("_", " ")}</option>)}
              </select>
              <input name="hypothesis" maxLength={1000} placeholder="Hypothesis (e.g. 'A question hook lifts 3-second hold')" className="h-8 rounded-lg border border-line bg-sidebar px-2 text-xs md:col-span-4" aria-label="Hypothesis" />
              <input name="original" placeholder="Original post ID or link (optional)" className="h-8 rounded-lg border border-line bg-sidebar px-2 text-xs md:col-span-2" aria-label="Original post" />
              <button className={`${buttonCls("primary")} md:col-span-1`}>Create</button>
            </div>
          )}
        </form>
      </Card>

      <section id="experiments-list" className="space-y-3">
        <h2 className="text-sm font-semibold">Experiments</h2>
        {one(sp.created) && <Notice tone="good">Created {one(sp.created)}. Variants keep collecting data; a winner is only suggested once the evidence rule is met.</Notice>}
        {one(sp.error) && ERR[one(sp.error)!] && <Notice tone="warn">{ERR[one(sp.error)!]}</Notice>}
        {exps.length === 0 ? (
          <EmptyState icon={<FlaskConical className="size-5" />} title="No experiments yet">
            Historical Trial Reels stay ungrouped until their original can be identified reliably. For new content, select the three variants (and optionally the original) in the leaderboard and create an experiment with its hypothesis and tested variable.
          </EmptyState>
        ) : exps.map((e) => {
          const rec = recommend(e);
          return (
            <Card key={e.id}>
              <CardHeader title={<>{e.code} · {e.title}</>} subtitle={<>Tested variable: <b className="text-ink">{e.variable.replace("_", " ")}</b>{e.hypothesis ? <> · Hypothesis: {e.hypothesis}</> : null}</>} action={<Badge tone={e.status === "decided" ? "good" : "info"}>{e.status}</Badge>} />
              <div className="overflow-x-auto scroll-area">
                <table className="data-table min-w-[640px]">
                  <thead><tr><th>Variant</th><th className="r">Age at obs.</th><th className="r">Views</th><th className="r">Shares/1K</th><th className="r">Saves/1K</th><th>Status</th></tr></thead>
                  <tbody>
                    {e.original && <tr><td><Link href={`/content/${e.original.id}`} className="hover:underline">Original</Link> <span className="text-faint">{(e.original.caption ?? "").slice(0, 50)}</span></td><td className="r">—</td><td className="r">{fmtNum(e.original.views)}</td><td className="r">—</td><td className="r">—</td><td><Badge>original</Badge></td></tr>}
                    {e.variations.map((v) => (
                      <tr key={v.code} className={rec.winner === v.code ? "[&>td]:bg-good/5" : ""}>
                        <td>{v.publicationId ? <Link href={`/content/${v.publicationId}`} className="hover:underline">{v.code}</Link> : v.code} <span className="text-faint">{(v.caption ?? "").slice(0, 50)}</span></td>
                        <td className="r">{fmtAge(v.obsAgeH)}</td><td className="r">{fmtNum(v.views)}</td>
                        <td className="r">{per1k(v.shares, v.views)?.toFixed(2) ?? "—"}</td><td className="r">{per1k(v.saves, v.views)?.toFixed(2) ?? "—"}</td>
                        <td><Badge tone={rec.winner === v.code ? "good" : "neutral"}>{rec.winner === v.code ? "leading" : v.status}</Badge></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <div className="mt-3"><Notice tone={rec.tone}>{rec.verdict}</Notice></div>
              {isOwner && evidence.get(e.id) && <ExperimentDecision ev={evidence.get(e.id)!} back="/trials#experiments-list" />}
            </Card>
          );
        })}
      </section>
      <p className="text-2xs text-faint">Links keep your filters: <Link href={`/content${q}`} className="underline">Content Library</Link>.</p>
    </div>
  );
}

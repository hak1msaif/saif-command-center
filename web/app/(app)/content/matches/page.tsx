import { db } from "../../../../lib/db";
import { currentUser } from "../../../../lib/session";
import { listCandidates, matchingSummary, type CandidateFilter } from "../../../../../src/matching/candidates";
import { Badge, ButtonLink, Card, CardHeader, EmptyState, Notice, PageHeader, Segmented, buttonCls } from "../../../../components/ui";
import { Thumb } from "../../../../components/thumb";
import { PlatformIcon } from "../../../../components/platform";
import { fmtDate, fmtDuration, fmtInt } from "../../../../lib/format";
import { confirmHighAction, decideMatchAction, unlinkMatchAction } from "./actions";

export const metadata = { title: "Match posts across platforms" };
type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const pick = <T extends string>(v: string | undefined, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? (v as T) : d);
const PLATFORM: Record<string, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };

interface Side { id: string; platform: string; kind: string; publishedAt: string; caption: string | null; permalink: string | null; durationMs: number | null; reelClass: string | null; master: string | null; hasThumb: boolean }
interface Signals { caption: number | null; hoursApart: number; durationDiffS: number | null; thumbDistance: number | null; independent: string[] }

export default async function MatchesPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const user = await currentUser();
  const isOwner = user?.role === "owner";
  const f: CandidateFilter = {
    status: pick(one(sp.status), ["pending", "confirmed", "rejected"] as const, "pending"),
    confidence: pick(one(sp.confidence), ["all", "high", "medium", "low"] as const, "all"),
    relation: pick(one(sp.relation), ["all", "cross_post", "variant"] as const, "all"),
    page: Math.max(1, Number(one(sp.page)) || 1), perPage: 30,
  };
  const [sum, list] = await Promise.all([matchingSummary(db()), listCandidates(db(), f)]);
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const cur: Record<string, string | undefined> = { status: f.status === "pending" ? undefined : f.status, confidence: f.confidence === "all" ? undefined : f.confidence,
      relation: f.relation === "all" ? undefined : f.relation, page: undefined, ...patch };
    for (const [k, v] of Object.entries(cur)) if (v) p.set(k, v);
    const s = p.toString();
    return `/content/matches${s ? `?${s}` : ""}`;
  };
  const back = qs({ page: f.page && f.page > 1 ? String(f.page) : undefined });
  const pages = Math.max(1, Math.ceil(list.total / list.perPage));
  const t = sum.totals, c = sum.candidates;

  const side = (s: Side) => (
    <div className="flex min-w-0 gap-3">
      <div className="w-20 shrink-0"><Thumb id={s.hasThumb ? s.id : null} src={null} platform={s.platform} ratio="9/16" /></div>
      <div className="min-w-0 space-y-1 text-xs">
        <div className="flex flex-wrap items-center gap-1.5">
          <PlatformIcon platform={s.platform} className="size-3.5" />
          <span className="font-medium">{PLATFORM[s.platform] ?? s.platform}</span>
          {s.reelClass && s.reelClass !== "unclassified" && <Badge>{s.reelClass.replace("_", " ")}</Badge>}
          {s.master && <Badge tone="accent">{s.master}</Badge>}
        </div>
        <p className="text-faint">{fmtDate(s.publishedAt, true)}{s.durationMs ? ` · ${fmtDuration(s.durationMs / 1000)}` : " · length unknown"}</p>
        <p className="line-clamp-3 text-muted">{s.caption ?? "No caption"}</p>
        <div className="flex flex-wrap gap-2">
          {s.permalink && <a href={s.permalink} target="_blank" rel="noreferrer noopener" className="text-accent hover:underline">Open post</a>}
          {isOwner && s.master && f.status === "confirmed" && (
            <form action={unlinkMatchAction}><input type="hidden" name="pid" value={s.id} /><input type="hidden" name="back" value={back} />
              <button className="text-muted hover:text-ink hover:underline">Unlink</button></form>
          )}
        </div>
      </div>
    </div>
  );
  const sig = (s: Signals) => (
    <ul className="flex flex-wrap gap-x-3 gap-y-1 text-2xs text-muted">
      <li>Caption {s.caption == null ? "too short to compare" : `${Math.round(s.caption * 100)}% alike`}</li>
      <li>{s.hoursApart} h apart</li>
      <li>Length {s.durationDiffS == null ? "unknown" : s.durationDiffS === 0 ? "identical" : `${s.durationDiffS} s apart`}</li>
      <li>Thumbnail {s.thumbDistance == null ? "not fingerprinted" : s.thumbDistance <= 8 ? "same frame" : s.thumbDistance <= 14 ? "similar" : "different"}</li>
    </ul>
  );

  return (
    <div className="space-y-4">
      <PageHeader title="Match posts across platforms" crumbs={[{ href: "/content", label: "Content Library" }]}
        subtitle="One video posted to Instagram, TikTok and YouTube is one creative. Suggested pairs come from the caption, timing, length and a thumbnail fingerprint; nothing is linked until you confirm it. Every post keeps its own numbers."
        actions={<ButtonLink href="/content">Back to the library</ButtonLink>} />
      {one(sp.decided) && <Notice tone="good">{one(sp.decided)}</Notice>}
      {one(sp.error) && <Notice tone="warn">{one(sp.error)}</Notice>}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-6">
        {([["Video uploads", t.uploads, "Every video post on every platform"], ["Unique creatives (at most)", t.unique_upper_bound, "Linked posts count once; unlinked posts count as their own until reviewed"],
          ["Linked creatives", t.linked_masters, "Master creatives with at least one post"], ["On 2+ platforms", t.cross_platform_masters, null],
          ["To review", c.pending, `${c.pending_high} high, ${c.pending_medium} medium, ${c.pending_low} low confidence`], ["Confirmed", c.confirmed, `${c.rejected} rejected`]] as Array<[string, number, string | null]>).map(([k, v, sub]) => (
          <div key={k} className="rounded-lg border border-line p-2.5" title={sub ?? undefined}>
            <p className="text-2xs text-faint">{k}</p><p className="num text-lg font-semibold">{fmtInt(v)}</p>{sub && <p className="text-2xs text-faint">{sub}</p>}
          </div>
        ))}
      </div>

      <Card>
        <CardHeader title="Signals collected" subtitle="Fingerprints and Instagram lengths are read by the worker every hour from data we already store (free). Audio fingerprints aren't used yet." />
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="text-left text-2xs uppercase tracking-wide text-faint"><tr><th className="py-1">Platform</th><th>Video posts</th><th>Linked</th><th>Thumbnail fingerprint</th><th>Length known</th></tr></thead>
            <tbody className="divide-y divide-line">
              {sum.platforms.map((p) => (
                <tr key={p.platform}><td className="py-1.5">{PLATFORM[p.platform] ?? p.platform}</td><td className="num">{fmtInt(p.uploads)}</td><td className="num">{fmtInt(p.linked)}</td><td className="num">{fmtInt(p.fingerprinted)}</td><td className="num">{fmtInt(p.with_duration)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-2">
        <Segmented label="Status" active={f.status!} items={[{ key: "pending", label: "To review", href: qs({ status: undefined }) }, { key: "confirmed", label: "Confirmed", href: qs({ status: "confirmed" }) }, { key: "rejected", label: "Rejected", href: qs({ status: "rejected" }) }]} />
        <Segmented label="Confidence" active={f.confidence!} items={(["all", "high", "medium", "low"] as const).map((k) => ({ key: k, label: k === "all" ? "Any confidence" : k[0]!.toUpperCase() + k.slice(1), href: qs({ confidence: k === "all" ? undefined : k }) }))} />
        <Segmented label="Kind" active={f.relation!} items={[{ key: "all", label: "Both", href: qs({ relation: undefined }) }, { key: "cross_post", label: "Across platforms", href: qs({ relation: "cross_post" }) }, { key: "variant", label: "Same platform (variants)", href: qs({ relation: "variant" }) }]} />
        {isOwner && c.pending_high_cross > 0 && (
          <form action={confirmHighAction} className="ml-auto flex items-center gap-2">
            <input type="hidden" name="back" value={back} />
            <span className="text-xs text-muted">Caption, timing and thumbnail or length all agree</span>
            <button className={buttonCls("primary")}>Link all {fmtInt(c.pending_high_cross)} high-confidence cross-posts</button>
          </form>
        )}
      </div>

      {list.rows.length === 0 ? (
        <EmptyState title={f.status === "pending" ? "Nothing to review" : "No matches here"} compact>
          {f.status === "pending" ? "The worker suggests pairs every hour as fingerprints and lengths come in." : "Change the filters above."}
        </EmptyState>
      ) : (
        <ul className="space-y-2">
          {list.rows.map((r) => (
            <li key={r.id}>
              <Card>
                <div className="mb-2 flex flex-wrap items-center gap-2">
                  <Badge tone={r.confidence === "high" ? "good" : r.confidence === "medium" ? "warn" : "neutral"}>{r.confidence} confidence</Badge>
                  <span className="num text-xs text-muted">score {r.score.toFixed(2)}</span>
                  <span className="text-xs text-faint">{r.relation === "variant" ? "Same platform: variant or re-upload" : "Across platforms"}</span>
                  {r.status !== "pending" && <Badge>{r.status}</Badge>}
                </div>
                <div className="grid gap-3 md:grid-cols-2">{side(r.a as Side)}{side(r.b as Side)}</div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  {sig(r.signals as Signals)}
                  {isOwner && r.status === "pending" && (
                    <div className="flex gap-2">
                      <form action={decideMatchAction}><input type="hidden" name="id" value={r.id} /><input type="hidden" name="decision" value="reject" /><input type="hidden" name="back" value={back} />
                        <button className={buttonCls("secondary")}>Not the same video</button></form>
                      <form action={decideMatchAction}><input type="hidden" name="id" value={r.id} /><input type="hidden" name="decision" value="confirm" /><input type="hidden" name="back" value={back} />
                        <button className={buttonCls("primary")}>Same video, link them</button></form>
                    </div>
                  )}
                </div>
              </Card>
            </li>
          ))}
        </ul>
      )}
      {pages > 1 && (
        <div className="flex items-center justify-between text-xs text-muted">
          <span>Page {f.page} of {pages} · {fmtInt(list.total)} pairs</span>
          <div className="flex gap-2">
            {f.page! > 1 && <ButtonLink href={qs({ page: String(f.page! - 1) })}>Previous</ButtonLink>}
            {f.page! < pages && <ButtonLink href={qs({ page: String(f.page! + 1) })}>Next</ButtonLink>}
          </div>
        </div>
      )}
    </div>
  );
}

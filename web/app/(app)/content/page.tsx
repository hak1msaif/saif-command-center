import Link from "next/link";
import { type Platform, contentRows } from "../../../lib/queries";
import { PLATFORM_LABEL, fmtDate } from "../../../lib/format";
import { Metric } from "../../../lib/ui";

const PAGE = 50;
const PLATFORMS: Platform[] = ["instagram", "tiktok", "youtube"];

export default async function ContentPage({ searchParams }: { searchParams: Promise<{ platform?: string; trial?: string; page?: string }> }) {
  const sp = await searchParams;
  const platform = PLATFORMS.includes(sp.platform as Platform) ? (sp.platform as Platform) : undefined;
  const trialOnly = sp.trial === "1";
  const page = Math.max(1, Number.parseInt(sp.page ?? "1", 10) || 1);
  const { rows, total } = await contentRows({ platform, trialOnly, limit: PAGE, offset: (page - 1) * PAGE });
  const qs = (o: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const merged = { platform, trial: trialOnly ? "1" : undefined, ...o };
    for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
    return `?${p}`;
  };
  const pill = (active: boolean) => `rounded-full border px-3 py-1 text-sm ${active ? "border-oxblood-bright bg-oxblood/40" : "border-line text-muted hover:text-ink"}`;

  return (
    <div className="space-y-4">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold">Content</h1>
          <p className="text-sm text-muted">{total.toLocaleString("en-US")} posts. Latest observed value per metric; — means the platform doesn&apos;t provide it or it hasn&apos;t been observed.</p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Link href={qs({ platform: undefined, page: undefined })} className={pill(!platform)}>All</Link>
          {PLATFORMS.map((p) => <Link key={p} href={qs({ platform: p, page: undefined })} className={pill(platform === p)}>{PLATFORM_LABEL[p]}</Link>)}
          <Link href={qs({ trial: trialOnly ? undefined : "1", page: undefined })} className={pill(trialOnly)}>Trial Reels</Link>
        </div>
      </header>
      <div className="overflow-x-auto rounded-xl border border-line">
        <table className="w-full text-sm">
          <thead className="bg-charcoal text-left text-muted">
            <tr>
              <th className="px-3 py-2 font-normal">Published</th><th className="px-3 py-2 font-normal"><span className="sr-only">Thumbnail</span></th><th className="px-3 py-2 font-normal">Post</th>
              {["Views", "Reach", "Likes", "Comments", "Shares", "Saves"].map((h) => <th key={h} className="px-3 py-2 text-right font-normal">{h}</th>)}
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="border-t border-line hover:bg-panel">
                <td className="whitespace-nowrap px-3 py-2 text-muted">{fmtDate(r.publishedAt)}</td>
                <td className="w-12 px-3 py-2">
                  {r.thumbnailUrl
                    // eslint-disable-next-line @next/next/no-img-element
                    ? <img src={r.thumbnailUrl} alt="" loading="lazy" referrerPolicy="no-referrer" className="h-16 w-9 rounded object-cover bg-charcoal" />
                    : <div className="h-16 w-9 rounded bg-charcoal" title="Thumbnail not fetched yet" />}
                </td>
                <td className="max-w-md px-3 py-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs text-muted">{PLATFORM_LABEL[r.platform]} · {r.mediaKind}</span>
                    {r.isTrialReel && <span className="rounded bg-oxblood/50 px-1.5 text-[10px] uppercase tracking-wide">Trial</span>}
                  </div>
                  {/* Captions are untrusted external text: rendered as plain text only. */}
                  {r.permalink ? (
                    <a href={r.permalink} target="_blank" rel="noopener noreferrer nofollow" className="line-clamp-1 hover:underline">{r.title || r.caption || "(no caption)"}</a>
                  ) : <span className="line-clamp-1">{r.title || r.caption || "(no caption)"}</span>}
                </td>
                {(["views", "reach", "likes", "comments", "shares", "saves"] as const).map((k) => <td key={k} className="px-3 py-2 text-right"><Metric v={r.metrics[k]} /></td>)}
              </tr>
            ))}
            {rows.length === 0 && <tr><td colSpan={9} className="px-3 py-8 text-center text-muted">No posts match.</td></tr>}
          </tbody>
        </table>
      </div>
      <div className="flex justify-between text-sm text-muted">
        <span>Page {page} of {Math.max(1, Math.ceil(total / PAGE))}</span>
        <span className="space-x-4">
          {page > 1 && <Link href={qs({ page: String(page - 1) })} className="hover:text-ink">← Newer</Link>}
          {page * PAGE < total && <Link href={qs({ page: String(page + 1) })} className="hover:text-ink">Older →</Link>}
        </span>
      </div>
    </div>
  );
}

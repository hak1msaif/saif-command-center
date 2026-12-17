import { db } from "../../../../lib/db";
import { currentUser } from "../../../../lib/session";
import { classificationRows, classificationSummary, type ClassFilter, type ReelClass } from "../../../../../src/trials/classification";
import { ButtonLink, Card, Notice, PageHeader, buttonCls } from "../../../../components/ui";
import { fmtInt } from "../../../../lib/format";
import { ReelClassifyGrid, type ClassifyRow } from "../../../../components/reel-classify";

export const metadata = { title: "Classify Instagram Reels" };
type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const pick = <T extends string>(v: string | undefined, allowed: readonly T[], d: T): T => (allowed.includes(v as T) ? (v as T) : d);

const CLASSES = ["all", "unclassified", "original", "trial", "graduated_trial", "flagged"] as const;
const CLASS_LABEL: Record<(typeof CLASSES)[number], string> = {
  all: "All Reels", unclassified: "Unclassified", original: "Original", trial: "Trial Reel", graduated_trial: "Graduated Trial", flagged: "Trials now in the Feed",
};

export default async function ClassifyPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const user = await currentUser();
  const f: ClassFilter = {
    cls: pick(one(sp.cls), CLASSES, "unclassified") as ClassFilter["cls"],
    source: pick(one(sp.source), ["all", "none", "owner", "publish_job"] as const, "all"),
    locked: pick(one(sp.locked), ["all", "yes", "no"] as const, "all"),
    shared: pick(one(sp.shared), ["all", "yes", "no"] as const, "all"),
    month: /^\d{4}-\d{2}$/.test(one(sp.month) ?? "") ? one(sp.month) : undefined,
    q: (one(sp.q) ?? "").slice(0, 100) || undefined,
    sort: pick(one(sp.sort), ["new", "old", "views"] as const, "new"),
    page: Math.max(1, Number(one(sp.page)) || 1), perPage: 120,
  };
  const [sum, list] = await Promise.all([classificationSummary(db()), classificationRows(db(), f)]);
  const isOwner = user?.role === "owner";
  const pages = Math.max(1, Math.ceil(list.total / list.perPage));
  const qs = (patch: Record<string, string | undefined>) => {
    const p = new URLSearchParams();
    const cur: Record<string, string | undefined> = { cls: f.cls, source: f.source === "all" ? undefined : f.source, locked: f.locked === "all" ? undefined : f.locked,
      shared: f.shared === "all" ? undefined : f.shared, month: f.month, q: f.q, sort: f.sort === "new" ? undefined : f.sort, page: undefined, ...patch };
    for (const [k, v] of Object.entries(cur)) if (v) p.set(k, v);
    return `/trials/classify?${p.toString()}`;
  };
  const back = qs({ page: f.page && f.page > 1 ? String(f.page) : undefined });
  const rows: ClassifyRow[] = list.rows.map((r) => ({
    id: r.id, caption: r.caption, permalink: r.permalink, thumbnailUrl: r.thumbnailUrl, publishedAt: new Date(r.publishedAt).toISOString(),
    cls: r.cls as ReelClass, source: r.source, locked: r.locked, note: r.note, sharedToFeed: r.sharedToFeed, legacyTrial: r.legacyTrial,
    views: r.views === null ? null : Number(r.views), masterCode: r.masterCode,
  }));
  const ctl = "h-8 rounded-md border border-line bg-card px-2 text-xs";
  return (
    <div className="space-y-4">
      <PageHeader title="Classify Instagram Reels" crumbs={[{ href: "/trials", label: "Trial Lab" }]}
        subtitle="Instagram's API can't tell a Trial Reel from an original, so you decide. Unclassified Reels stay out of every Trial vs original number."
        actions={<ButtonLink href="/trials">Back to Trial Lab</ButtonLink>} />
      {one(sp.decided) && <Notice tone="good">{one(sp.decided)}</Notice>}
      {one(sp.error) && <Notice tone="warn">{one(sp.error)}</Notice>}

      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
        {([["Unclassified", sum.unclassified, "unclassified"], ["Original", sum.original, "original"], ["Trial Reel", sum.trial, "trial"], ["Graduated Trial", sum.graduated, "graduated_trial"],
          ["Locked", sum.locked, null], ["Shared to Feed", sum.shared_to_feed, null], ["Trials now in Feed", sum.flagged, "flagged"]] as Array<[string, number, string | null]>).map(([k, v, c]) => {
          const inner = <><p className="text-2xs text-faint">{k}</p><p className="num text-lg font-semibold">{fmtInt(v)}</p></>;
          return c ? <a key={k} href={qs({ cls: c })} className={`rounded-lg border p-2.5 hover:border-line-2 ${f.cls === c ? "border-accent" : "border-line"}`}>{inner}</a>
            : <div key={k} className="rounded-lg border border-line p-2.5">{inner}</div>;
        })}
      </div>

      <Card>
        <form method="get" action="/trials/classify" className="flex flex-wrap items-end gap-2 text-xs">
          <label className="flex flex-col gap-1"><span className="text-faint">Class</span>
            <select name="cls" defaultValue={f.cls} className={ctl}>{CLASSES.map((c) => <option key={c} value={c}>{CLASS_LABEL[c]}</option>)}</select></label>
          <label className="flex flex-col gap-1"><span className="text-faint">Set by</span>
            <select name="source" defaultValue={f.source} className={ctl}><option value="all">Anyone</option><option value="none">Nobody yet</option><option value="owner">You</option><option value="publish_job">Command Center publishing</option></select></label>
          <label className="flex flex-col gap-1"><span className="text-faint">Locked</span>
            <select name="locked" defaultValue={f.locked} className={ctl}><option value="all">Either</option><option value="yes">Locked</option><option value="no">Not locked</option></select></label>
          <label className="flex flex-col gap-1"><span className="text-faint">Shared to Feed</span>
            <select name="shared" defaultValue={f.shared} className={ctl}><option value="all">Either</option><option value="yes">Yes</option><option value="no">No</option></select></label>
          <label className="flex flex-col gap-1"><span className="text-faint">Month</span>
            <input type="month" name="month" defaultValue={f.month} className={ctl} /></label>
          <label className="flex flex-col gap-1"><span className="text-faint">Caption contains</span>
            <input name="q" defaultValue={f.q} className={`${ctl} w-48`} /></label>
          <label className="flex flex-col gap-1"><span className="text-faint">Sort</span>
            <select name="sort" defaultValue={f.sort} className={ctl}><option value="new">Newest</option><option value="old">Oldest</option><option value="views">Most views</option></select></label>
          <button className={buttonCls("secondary")}>Apply</button>
          <a href="/trials/classify?cls=all" className="text-faint underline">Clear</a>
        </form>
      </Card>

      {!isOwner && <Notice tone="info">Only the owner can classify Reels. You can browse them here.</Notice>}
      <ReelClassifyGrid rows={rows} total={list.total} canEdit={isOwner} back={back} />

      {pages > 1 && (
        <div className="flex items-center justify-center gap-3 text-xs">
          {list.page > 1 && <a className="underline" href={qs({ page: String(list.page - 1) })}>Previous</a>}
          <span className="text-faint">Page {list.page} of {pages} · {fmtInt(list.total)} Reels</span>
          {list.page < pages && <a className="underline" href={qs({ page: String(list.page + 1) })}>Next</a>}
        </div>
      )}
    </div>
  );
}

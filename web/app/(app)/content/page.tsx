import Link from "next/link";
import { getCtx, ctxQuery, PLATFORMS, type Platform } from "../../../lib/context";
import { SORTS, type SortKey, contentLibrary, pillars } from "../../../lib/data/content";
import { PLATFORM_LABEL } from "../../../lib/format";
import { ButtonLink, PageHeader } from "../../../components/ui";
import { LibraryClient, type LibItem } from "./LibraryClient";

export const metadata = { title: "Content Library" };

type SP = Promise<Record<string, string | string[] | undefined>>;
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function ContentPage({ searchParams }: { searchParams: SP }) {
  const sp = await searchParams;
  const ctx = await getCtx(sp);
  const view = (["grid", "table", "list"] as const).find((v) => v === one(sp.view)) ?? "grid";
  const kind = (["all", "regular", "trial", "unclassified"] as const).find((v) => v === one(sp.kind)) ?? "all";
  const sort = (SORTS.map((s) => s.key) as string[]).includes(one(sp.sort) ?? "") ? (one(sp.sort) as SortKey) : "published";
  const dir = one(sp.dir) === "asc" ? "asc" : "desc";
  const q = (one(sp.q) ?? "").slice(0, 100);
  const pillar = one(sp.pillar) && /^[0-9a-f-]{36}$/.test(one(sp.pillar)!) ? one(sp.pillar)! : null;
  const minViews = Number.parseInt(one(sp.min) ?? "", 10) || null;
  const pageSize = view === "grid" ? 48 : 100;
  const page = Math.max(1, Number.parseInt(one(sp.page) ?? "1", 10) || 1);
  const [{ items, total }, pillarList] = await Promise.all([
    contentLibrary({ platform: ctx.platform, kind, q, start: ctx.start, end: ctx.end, pillar, minViews, sort, dir, limit: pageSize, offset: (page - 1) * pageSize }),
    pillars(),
  ]);
  const lib: LibItem[] = items.map((i) => ({
    ...i, publishedAt: i.publishedAt ? new Date(i.publishedAt).toISOString() : null, viewsObservedAt: i.viewsObservedAt ? new Date(i.viewsObservedAt).toISOString() : null,
    thumbnailExpiresAt: null,
  }));
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const base = { view, kind: kind === "all" ? undefined : kind, sort: sort === "published" ? undefined : sort, dir: dir === "desc" ? undefined : dir, q: q || undefined, pillar: pillar ?? undefined, min: minViews ? String(minViews) : undefined };
  const href = (extra: Record<string, string | undefined>) => `/content${ctxQuery(ctx, { ...base, ...extra })}`;
  const exportHref = `/content/export${ctxQuery(ctx, { ...base, view: undefined })}`;
  return (
    <div>
      <PageHeader title="Content Library" actions={<ButtonLink href="/content/matches">Match across platforms</ButtonLink>}
        subtitle={<>{total.toLocaleString("en-US")} {total === 1 ? "publication" : "publications"} · published {ctx.label.toLowerCase()}{ctx.platform ? ` · ${PLATFORM_LABEL[ctx.platform]}` : ""}
          {ctx.range !== "lifetime" && <> · <Link className="text-muted underline decoration-line-2 underline-offset-2 hover:text-ink" href={`/content${ctxQuery({ ...ctx, range: "lifetime", from: undefined, to: undefined }, base)}`}>show all time</Link></>}</>} />
      <LibraryClient
        items={lib} total={total} page={page} pages={pages} view={view} kind={kind} sort={sort} dir={dir} q={q} pillar={pillar} minViews={minViews}
        pillars={pillarList} sorts={SORTS} platform={ctx.platform} platforms={PLATFORMS as Platform[]}
        prevHref={page > 1 ? href({ page: String(page - 1) }) : null} nextHref={page < pages ? href({ page: String(page + 1) }) : null} exportHref={exportHref}
        offset={(page - 1) * pageSize}
      />
    </div>
  );
}

import { currentUser } from "../../../../lib/session";
import { getCtx } from "../../../../lib/context";
import { SORTS, type SortKey, contentLibrary } from "../../../../lib/data/content";
import { METRICS } from "../../../../lib/data/metrics";

export const dynamic = "force-dynamic";

/** CSV of the Content Library with the same filters as the page (or the selected ids). Captions are quoted; formula-leading cells are neutralised. */
export async function GET(req: Request) {
  if (!(await currentUser())) return new Response("Unauthorized", { status: 401 });
  const url = new URL(req.url);
  const sp = Object.fromEntries(url.searchParams);
  const ctx = await getCtx(sp);
  const ids = (sp.ids ?? "").split(",").filter((x) => /^[0-9a-f-]{36}$/.test(x)).slice(0, 500);
  const sort = (SORTS.map((s) => s.key) as string[]).includes(sp.sort ?? "") ? (sp.sort as SortKey) : "published";
  const kind = sp.kind === "trial" || sp.kind === "regular" ? sp.kind : "all";
  const rows: string[][] = [];
  const header = ["id", "platform", "handle", "published_at", "media_kind", "trial_reel", "caption", "permalink", ...METRICS.map((m) => m.key), "engagement_rate_pct", "views_quality", "views_source", "views_observed_at"];
  rows.push(header);
  for (let offset = 0; ; offset += 500) {
    const { items } = await contentLibrary({
      platform: ctx.platform, kind, q: sp.q, start: ids.length ? null : ctx.start, end: ids.length ? null : ctx.end, ids: ids.length ? ids : undefined,
      pillar: sp.pillar && /^[0-9a-f-]{36}$/.test(sp.pillar) ? sp.pillar : null, minViews: Number(sp.min) || null, sort, dir: sp.dir === "asc" ? "asc" : "desc", limit: 500, offset,
    });
    for (const i of items) {
      rows.push([i.id, i.platform, i.handle, i.publishedAt ? new Date(i.publishedAt).toISOString() : "", i.mediaKind, String(i.isTrialReel), (i.title || i.caption || "").replace(/\s+/g, " "),
        i.permalink ?? "", ...METRICS.map((m) => (i.values[m.key] ?? "").toString()), i.engagementRate?.toFixed(2) ?? "", i.viewsQuality ?? "", i.viewsSource ?? "",
        i.viewsObservedAt ? new Date(i.viewsObservedAt).toISOString() : ""]);
    }
    if (items.length < 500 || offset > 20_000) break;
  }
  const esc = (v: string) => { const s = /^[=+\-@\t\r]/.test(v) && !/^-?\d+(\.\d+)?$/.test(v) ? `'${v}` : v; return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  const body = rows.map((r) => r.map(esc).join(",")).join("\r\n");
  return new Response(`﻿${body}`, {
    headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="saif-content-${new Date().toISOString().slice(0, 10)}.csv"`, "Cache-Control": "no-store" },
  });
}

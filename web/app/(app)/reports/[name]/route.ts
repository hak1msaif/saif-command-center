import { currentUser } from "../../../../lib/session";
import { db } from "../../../../lib/db";
import { followDays, ownedAccounts } from "../../../../lib/data/accounts";
import { trialRows } from "../../../../lib/data/trials";

export const dynamic = "force-dynamic";

const esc = (v: unknown) => {
  const s0 = v === null || v === undefined ? "" : v instanceof Date ? v.toISOString() : typeof v === "object" ? JSON.stringify(v) : String(v);
  const s = /^[=+\-@\t\r]/.test(s0) && !/^-?\d+(\.\d+)?$/.test(s0) ? `'${s0}` : s0;
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const csv = (rows: unknown[][], name: string) => new Response(`﻿${rows.map((r) => r.map(esc).join(",")).join("\r\n")}`, {
  headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="saif-${name}-${new Date().toISOString().slice(0, 10)}.csv"`, "Cache-Control": "no-store" },
});

export async function GET(_req: Request, ctx: { params: Promise<{ name: string }> }) {
  if (!(await currentUser())) return new Response("Unauthorized", { status: 401 });
  const { name } = await ctx.params;
  if (name === "follower-growth") {
    const ig = (await ownedAccounts("instagram"))[0];
    const days = ig ? await followDays(ig.id) : [];
    return csv([["date_utc", "follows", "unfollows", "net", "suspect", "source"], ...days.map((d) => [d.day, d.follows, d.unfollows, d.net, d.suspect, d.source])], name);
  }
  if (name === "trial-reels") {
    const rows = await trialRows({ start: null, end: new Date() });
    return csv([["id", "published_at", "caption", "permalink", "views", "reach", "shares", "saves", "avg_watch_ms", "skip_rate_pct", "age_at_observation_h", "age_bucket", "index_vs_same_age_median", "experiment"],
      ...rows.map((r) => [r.id, r.publishedAt, (r.caption ?? "").replace(/\s+/g, " "), r.permalink, r.views, r.reach, r.shares, r.saves, r.avgWatchMs, r.skipRate, r.obsAgeH?.toFixed(1), r.bucket, r.index?.toFixed(3), r.experiment])], name);
  }
  if (name === "data-quality") {
    const rows = (await db().query(
      `SELECT d.id, d.kind, d.severity, d.detected_at, d.resolved_at, d.resolution, d.publication_id, d.observation_id, d.detail FROM data_quality_issues d ORDER BY d.detected_at DESC`,
    )).rows;
    return csv([["id", "kind", "severity", "detected_at", "resolved_at", "resolution", "publication_id", "observation_id", "detail"], ...rows.map((r) => Object.values(r))], name);
  }
  if (name === "observations") {
    const rows = (await db().query(
      `SELECT o.id, o.platform, o.publication_id, o.metric_name, o.kind, o.value, o.breakdown, o.observed_at, o.interval_start, o.interval_end, o.source, o.quality, o.supersedes_id
       FROM metric_observations o ORDER BY o.observed_at DESC LIMIT 200000`,
    )).rows;
    return csv([["id", "platform", "publication_id", "metric", "kind", "value", "breakdown", "observed_at", "interval_start", "interval_end", "source", "quality", "supersedes_id"], ...rows.map((r) => Object.values(r))], name);
  }
  return new Response("Unknown report", { status: 404 });
}

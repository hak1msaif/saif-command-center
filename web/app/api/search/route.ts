import { NextResponse } from "next/server";
import { currentUser } from "../../../lib/session";
import { db } from "../../../lib/db";
import { NAV } from "../../../components/shell/nav";
import { PLATFORM_LABEL, fmtDate } from "../../../lib/format";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  if (!(await currentUser())) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 100);
  if (!q) return NextResponse.json({ hits: [] });
  const lower = q.toLowerCase();
  const pages = NAV.flatMap((g) => g.items).filter((i) => !i.soon && i.label.toLowerCase().includes(lower)).slice(0, 4)
    .map((i) => ({ kind: "page", href: i.href, label: i.label, sub: "Page" }));
  const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
  const posts = (await db().query(
    `SELECT p.id, p.platform::text AS platform, coalesce(nullif(p.title,''), left(p.caption, 120), '(no caption)') AS label, p.published_at, p.is_trial_reel
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
     WHERE a.is_owned AND (p.caption ILIKE $1 OR p.title ILIKE $1 OR p.platform_media_id = $2)
     ORDER BY p.published_at DESC NULLS LAST LIMIT 8`,
    [like, q],
  )).rows.map((r) => ({
    kind: "post", href: `/content/${r.id}`, label: r.label.replace(/\s+/g, " "), platform: r.platform,
    sub: `${PLATFORM_LABEL[r.platform]}${r.is_trial_reel ? " · Trial Reel" : ""} · ${fmtDate(r.published_at)}`,
  }));
  return NextResponse.json({ hits: [...pages, ...posts] });
}

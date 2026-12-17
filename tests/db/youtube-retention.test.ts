import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { YouTubeClient } from "../../src/connectors/youtube.ts";
import { dueSnapshots, retentionCurves, summarizeCurve, syncRetention } from "../../src/connectors/youtubeRetention.ts";
import { videoPerformance } from "../../src/mcp/analytics.ts";
import { noSleep, recordingFetch } from "../fakes/http.ts";
import { freshDb } from "./helpers.ts";

let db: pg.Client;
const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
const DAY = 86_400_000;
const now = new Date(Date.now() - 60_000);
const fastRetry = { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1 };

// A falling curve: 100 points, 1.0 at the start down to 0.4 at the end, with a cliff at 10%.
const curveRows = (vid: string) => Array.from({ length: 100 }, (_, i) => {
  const r = (i + 1) / 100;
  const watch = r <= 0.09 ? 1 - r : 0.8 - (r - 0.1) * (0.4 / 0.9);
  return [Number(r.toFixed(2)), Number(watch.toFixed(4)), vid === "old" ? 0.62 : 0.4];
});

beforeAll(async () => {
  db = await freshDb();
  const a = (await q("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('youtube','UC1','@me') RETURNING id"))[0].id;
  for (const [vid, ageDays] of [["old", 120], ["mid", 15], ["new", 4], ["quiet", 60]] as const) {
    await q(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, title, duration_ms, published_at)
             VALUES ($1,'youtube',$2,'video',$3,60000,$4)`, [a, vid, `Video ${vid}`, new Date(now.getTime() - ageDays * DAY)]);
  }
});
afterAll(async () => { await db?.end(); });

function client() {
  const f = recordingFetch((req) => {
    const vid = req.url.searchParams.get("filters")!.replace("video==", "");
    expect(req.url.searchParams.get("dimensions")).toBe("elapsedVideoTimeRatio");
    expect(req.url.searchParams.get("metrics")).toBe("audienceWatchRatio,relativeRetentionPerformance");
    return { body: {
      columnHeaders: [{ name: "elapsedVideoTimeRatio" }, { name: "audienceWatchRatio" }, { name: "relativeRetentionPerformance" }],
      ...(vid === "quiet" ? {} : { rows: curveRows(vid) }),
    } };
  });
  return { c: new YouTubeClient("tok", { fetchImpl: f.impl, retry: fastRetry, sleeper: noSleep }), calls: f.calls };
}

describe("YouTube retention curves", () => {
  it("plans only windows that are past the 72 h processing delay", () => {
    const pub = (id: string, ageDays: number, done: Record<string, string | null> = {}) => ({ id, platform_media_id: id, published_at: new Date(now.getTime() - ageDays * DAY), done });
    const due = dueSnapshots([pub("a", 4), pub("b", 12), pub("c", 40), pub("d", 40, { d7: "x", d28: "x", lifetime: new Date(now.getTime() - 5 * DAY).toISOString() })], now);
    const keys = due.map((d) => `${d.publicationId}:${d.window}`);
    expect(keys).not.toContain("a:d7");                      // 4 days old: launch week not final yet
    expect(keys).toEqual(expect.arrayContaining(["b:d7", "b:lifetime", "c:d7", "c:d28", "c:lifetime"]));
    expect(keys).not.toContain("b:d28");
    expect(keys.filter((k) => k.startsWith("d:"))).toEqual([]); // all done, lifetime refreshed 5 days ago
    expect(due[0]!.window).toBe("d7");
    const c7 = due.find((d) => d.publicationId === "c" && d.window === "d7")!;
    expect(c7.endDay > c7.startDay).toBe(true);
  });

  it("stores ~100 points per window once, records videos YouTube has no curve for, and doesn't ask again", async () => {
    const { c, calls } = client();
    const s = await syncRetention(db, c, { now });
    // old: d7, d28, lifetime · mid: d7, lifetime · quiet: d7, d28, lifetime (empty) · new: nothing yet
    expect(s.due).toBe(8);
    expect(s.fetched).toBe(5);
    expect(s.empty).toBe(3);
    expect(s.failures).toEqual([]);
    expect(s.observations).toBe(5 * 100 * 2);
    expect(calls.length).toBe(8);
    const empty = await q("SELECT count(*)::int AS n FROM audit_log WHERE action='youtube_retention_empty'");
    expect(empty[0].n).toBe(3);

    const again = client();
    const s2 = await syncRetention(db, again.c, { now: new Date(now.getTime() + 6 * 3_600_000) });
    expect(s2.due).toBe(0);
    expect(again.calls.length).toBe(0);
  });

  it("reads the latest curve per window and summarizes it", async () => {
    const ids: Record<string, string> = Object.fromEntries((await q("SELECT id, platform_media_id FROM publications")).map((r: any) => [r.platform_media_id, r.id]));
    const curves = await retentionCurves(db, Object.values(ids));
    expect(curves.get(ids.old!)!.map((c) => c.window).sort()).toEqual(["d28", "d7", "lifetime"]);
    expect(curves.has(ids.quiet!)).toBe(false);
    const life = curves.get(ids.old!)!.find((c) => c.window === "lifetime")!;
    expect(life.points.length).toBe(100);
    const sum = summarizeCurve(life.points, 60);
    expect(sum.atEnd).toBeCloseTo(40, 0);
    expect(sum.relative).toBe(0.62);
    expect(sum.steepestDrop!.atSeconds).toBe(6);              // the cliff at 10% of a 60 s video
    expect(sum.after3s).toBeCloseTo(95, 0);
    expect(summarizeCurve(life.points, 1061).after3s).toBeNull();   // nearest point is 10.6 s in

    const perf = await videoPerformance(db, "old");
    expect(perf.retention).toMatchObject({ windows: expect.arrayContaining([expect.objectContaining({ window: "lifetime" })]) });
    const w = (perf.retention as any).windows.find((x: any) => x.window === "lifetime");
    expect(w.points.length).toBeLessThanOrEqual(21);
    expect((await videoPerformance(db, "new")).retention).toMatchObject({ note: expect.stringContaining("No retention curve") });
  });

  it("asks for the lifetime curve again after 30 days, never the final windows", () => {
    const pub = { id: "x", platform_media_id: "x", published_at: new Date(now.getTime() - 200 * DAY), done: { d7: "a", d28: "a", lifetime: new Date(now.getTime() - 31 * DAY).toISOString() } };
    expect(dueSnapshots([pub], now).map((d) => d.window)).toEqual(["lifetime"]);
    expect(dueSnapshots([{ ...pub, done: { ...pub.done, lifetime: new Date(now.getTime() - 29 * DAY).toISOString() } }], now)).toEqual([]);
  });
});

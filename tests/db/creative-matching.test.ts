import pg from "pg";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { captionSimilarity, hamming, imageDhash, probeDurationMs, scorePair } from "../../src/matching/signals.ts";
import { confirmHighConfidence, decideCandidate, generateCandidates, listCandidates, matchingSummary, unlinkPublication } from "../../src/matching/candidates.ts";
import { runMatching } from "../../src/matching/job.ts";
import { InstagramClient } from "../../src/connectors/instagram.ts";
import { syncInstagram } from "../../src/connectors/instagramSync.ts";
import { fakeFetch, path } from "../fakes/graph.ts";
import { expectDbError, freshDb, TEST_DB } from "./helpers.ts";


let db: pg.Client;
let ig: string, tt: string, yt: string;
let owner: { id: string; role: string }, admin: { id: string; role: string };
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const t0 = new Date("2026-11-01T15:00:00Z");
const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);
let n = 0;
const pub = async (acct: string, platform: string, kind: string, o: { caption?: string; h?: number; dur?: number | null; hash?: string | null } = {}) =>
  (await one(`INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, caption, published_at, duration_ms, thumb_dhash)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [acct, platform, `m${n++}`, kind, o.caption ?? null, at(o.h ?? 0), o.dur ?? null, o.hash ?? null])).id as string;

/** A small test picture made by ffmpeg (free, local). */
const picture = (filter: string, size = "320x568") =>
  spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", `${filter}=size=${size}`, "-frames:v", "1", "-f", "image2", "-c:v", "mjpeg", "pipe:1"]).stdout as Buffer;

beforeAll(async () => {
  db = await freshDb();
  const acct = async (p: string, id: string) => (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ($1,$2,'hak1msaif') RETURNING id", [p, id])).id as string;
  ig = await acct("instagram", "17841"); tt = await acct("tiktok", "tt1"); yt = await acct("youtube", "yt1");
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Hakim','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@example.com','Ops','admin') RETURNING id")).id, role: "admin" };
});
afterAll(async () => { await db?.end(); });

describe("matching signals", () => {
  it("captions alone never make a high-confidence match; picture or length must agree", () => {
    const cap = "How I closed my first client with zero followers and no ads";
    const base = { platformA: "instagram", platformB: "tiktok", publishedA: at(0), publishedB: at(2), captionA: cap, captionB: `${cap} #sales` };
    expect(captionSimilarity(cap, `${cap} #sales @x`)).toBe(1);
    expect(captionSimilarity("hi", cap)).toBeNull();
    const captionOnly = scorePair({ ...base, durA: null, durB: null, hashA: null, hashB: null });
    expect(captionOnly.confidence).toBe("low");
    expect(captionOnly.signals.independent).toEqual([]);
    expect(captionOnly.score).toBeLessThanOrEqual(0.55);
    const full = scorePair({ ...base, durA: 31_400, durB: 31_000, hashA: "f0f0f0f0f0f0f0f0", hashB: "f0f0f0f0f0f0f0f1" });
    expect(full.confidence).toBe("high");
    expect(full.signals.independent).toEqual(["duration", "thumbnail"]);
    // Same caption, but a 40 s vs 12 s video: capped, not a match.
    const clash = scorePair({ ...base, durA: 40_000, durB: 12_000, hashA: null, hashB: null });
    expect(clash.score).toBeLessThanOrEqual(0.45);
    // Same platform with a new opening frame (a Trial Reel variant): stays for review, never "high".
    const variant = scorePair({ ...base, relation: "variant", platformB: "instagram", durA: 31_000, durB: 31_200, hashA: "0000000000000000", hashB: "ffffffffffffffff" });
    expect(variant.score).toBeGreaterThan(0.6);
    expect(variant.confidence).toBe("medium");
  });

  it("fingerprints the same frame alike across sizes/crops and different frames apart; ffprobe only reads Instagram hosts", async () => {
    const a = await imageDhash(picture("testsrc2"));
    const a2 = await imageDhash(picture("testsrc2", "640x1136"));
    const b = await imageDhash(picture("mandelbrot"));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(hamming(a, a2)).toBeLessThanOrEqual(8);
    expect(hamming(a, b)).toBeGreaterThan(14);
    expect(await probeDurationMs("https://evil.example.com/x.mp4")).toBeNull();
    expect(await probeDurationMs("http://scontent.cdninstagram.com/x.mp4")).toBeNull();
    expect(await probeDurationMs("file:///etc/passwd")).toBeNull();
  });
});

describe("candidates and owner review", () => {
  const cap = "Three things I wish I knew before starting my agency in college";
  let a: string, b: string, c: string, d: string, far: string;
  it("proposes cross-posts and variants within 7 days, never from timing alone, and links nothing by itself", async () => {
    a = await pub(ig, "instagram", "reel", { caption: cap, h: 0, dur: 30_200, hash: "aaaaaaaaaaaaaaaa" });
    b = await pub(tt, "tiktok", "video", { caption: `${cap} #agency`, h: 3, dur: 30_000, hash: "aaaaaaaaaaaaaaab" });
    c = await pub(yt, "youtube", "short", { caption: cap, h: 20, dur: 30_000, hash: null });
    d = await pub(ig, "instagram", "reel", { caption: "totally different topic about gym routines and diet", h: 1, dur: 30_100, hash: "5555555555555555" });
    far = await pub(tt, "tiktok", "video", { caption: cap, h: 24 * 9, dur: 30_000, hash: "aaaaaaaaaaaaaaaa" });
    await pub(ig, "instagram", "carousel", { caption: cap, h: 1 });  // not a video: never compared
    const r = await generateCandidates(db);
    expect(r.publications).toBe(5);
    const list = await listCandidates(db, { status: "all" });
    const pairs = list.rows.map((x) => [x.a.id, x.b.id].sort().join("|"));
    expect(pairs).toContain([a, b].sort().join("|"));
    expect(pairs).toContain([a, c].sort().join("|"));
    expect(pairs.some((p) => p.includes(far))).toBe(false);       // 9 days later
    const ab = list.rows.find((x) => [x.a.id, x.b.id].sort().join("|") === [a, b].sort().join("|"))!;
    expect(ab).toMatchObject({ relation: "cross_post", confidence: "high", status: "pending" });
    expect((await one("SELECT count(*)::int AS n FROM publications WHERE master_content_id IS NOT NULL")).n).toBe(0);
    const s = await matchingSummary(db);
    expect(s.totals).toMatchObject({ uploads: 5, unique_upper_bound: 5, linked_masters: 0 });
  });

  it("owner confirms (new historical master; each post keeps its own row), rejects, and unlinks; admin can't", async () => {
    const list = await listCandidates(db, { status: "pending" });
    const ab = list.rows.find((x) => [x.a.id, x.b.id].sort().join("|") === [a, b].sort().join("|"))!;
    const ac = list.rows.find((x) => [x.a.id, x.b.id].sort().join("|") === [a, c].sort().join("|"))!;
    await expectDbError(decideCandidate(db, admin, ab.id, "confirm"), /Only the owner/);
    const r = await decideCandidate(db, owner, ab.id, "confirm");
    expect(r.master).toMatch(/^SAIF-\d{6}$/);
    const m = await one("SELECT id, origin, lifecycle_state, working_title FROM master_contents WHERE master_code = $1", [r.master]);
    expect(m).toMatchObject({ origin: "historical_match", lifecycle_state: null });
    expect(m.working_title).toMatch(/^Published: three things/);
    const linked = (await db.query("SELECT id, platform::text AS p, match_method FROM publications WHERE master_content_id = $1 ORDER BY platform", [m.id])).rows;
    expect(linked.map((x) => [x.p, x.match_method])).toEqual([["instagram", "manual"], ["tiktok", "manual"]]);
    await expectDbError(decideCandidate(db, owner, ab.id, "reject"), /already confirmed/);
    // a-c joins the same master
    expect((await decideCandidate(db, owner, ac.id, "confirm")).master).toBe(r.master);
    const s = await matchingSummary(db);
    expect(s.totals).toMatchObject({ uploads: 5, unique_upper_bound: 3, linked_masters: 1, cross_platform_masters: 1 });
    expect(Number((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'creative_match_confirmed'")).n)).toBe(2);
    // a rejected pair is never proposed again
    const other = (await listCandidates(db, { status: "pending" })).rows[0];
    if (other) {
      await decideCandidate(db, owner, other.id, "reject");
      await generateCandidates(db);
      expect((await one("SELECT status FROM creative_match_candidates WHERE id = $1", [other.id])).status).toBe("rejected");
    }
    // unlink c: master stays (a, b); unlink b: only a left -> historical master removed
    await expectDbError(unlinkPublication(db, admin, c), /Only the owner/);
    expect(await unlinkPublication(db, owner, c)).toMatchObject({ master: r.master, masterRemoved: false });
    expect(await unlinkPublication(db, owner, b)).toMatchObject({ masterRemoved: true });
    expect(await one("SELECT count(*)::int AS n FROM master_contents WHERE origin = 'historical_match'")).toEqual({ n: 0 });
    expect((await one("SELECT status FROM creative_match_candidates WHERE id = $1", [ab.id])).status).toBe("pending");
  });

  it("ignores template captions (the same call to action on many posts)", async () => {
    const cta = "Follow me to learn how to make 20k a month with high ticket sales";
    const ids = [];
    for (let i = 0; i < 7; i++) ids.push(await pub(ig, "instagram", "reel", { caption: cta, h: 500 + i }));
    const r = await generateCandidates(db);
    expect(r.templateCaptions).toBeGreaterThanOrEqual(1);
    const hit = await one("SELECT count(*)::int AS n FROM creative_match_candidates WHERE pub_a = ANY($1::uuid[]) OR pub_b = ANY($1::uuid[])", [ids]);
    expect(hit.n).toBe(0);
  });

  it("never suggests caption-only pairs; owner links all high-confidence cross-posts at once, variants stay one by one", async () => {
    const t = "my honest morning routine as a founder who wakes up at five";
    const x1 = await pub(ig, "instagram", "reel", { caption: t, h: 700, dur: 41_000, hash: "f0f0f0f0f0f0f0f0" });
    const x2 = await pub(tt, "tiktok", "video", { caption: t, h: 700.1, dur: 41_000, hash: "f0f0f0f0f0f0f0f1" });
    const v1 = await pub(ig, "instagram", "reel", { caption: t, h: 701, dur: 41_000, hash: "f0f0f0f0f0f0f0f0" });
    const lone1 = await pub(ig, "instagram", "reel", { caption: "why most sales reps quit in the first ninety days", h: 800 });
    const lone2 = await pub(tt, "tiktok", "video", { caption: "why most sales reps quit in the first ninety days", h: 800.2 });
    await generateCandidates(db);
    const captionOnly = await one("SELECT count(*)::int AS n FROM creative_match_candidates WHERE pub_a = ANY($1::uuid[]) OR pub_b = ANY($1::uuid[])", [[lone1, lone2]]);
    expect(captionOnly.n).toBe(0);
    const pool = new pg.Pool({ connectionString: TEST_DB, max: 2 });
    await expectDbError(confirmHighConfidence(pool, admin), /Only the owner/);
    const highBefore = await one("SELECT count(*)::int AS n FROM creative_match_candidates WHERE status='pending' AND confidence='high' AND relation='cross_post'");
    expect(highBefore.n).toBeGreaterThanOrEqual(1);
    const r = await confirmHighConfidence(pool, owner);
    await pool.end();
    expect(r.confirmed).toBeGreaterThanOrEqual(1);
    const linked = await one("SELECT count(DISTINCT master_content_id)::int AS m, count(*)::int AS n FROM publications WHERE id = ANY($1::uuid[]) AND master_content_id IS NOT NULL", [[x1, x2]]);
    expect(linked).toEqual({ m: 1, n: 2 });
    // the bulk action confirms cross-posts only; no same-platform variant pair is confirmed by it
    expect((await one("SELECT count(*)::int AS n FROM creative_match_candidates WHERE relation = 'variant' AND status = 'confirmed' AND (pub_a = $1 OR pub_b = $1)", [v1])).n).toBe(0);
    expect((await one("SELECT count(*)::int AS n FROM creative_match_candidates WHERE status='pending' AND confidence='high' AND relation='cross_post'")).n).toBe(0);
  });

  it("refuses to merge two different masters and never unlinks production links", async () => {
    const m1 = (await one("INSERT INTO master_contents (working_title) VALUES ('Prod one') RETURNING id")).id;
    const m2 = (await one("INSERT INTO master_contents (working_title) VALUES ('Prod two') RETURNING id")).id;
    const x = await pub(ig, "instagram", "reel", { caption: "a caption long enough to compare here", h: 100, dur: 20_000, hash: "1111111111111111" });
    const y = await pub(tt, "tiktok", "video", { caption: "a caption long enough to compare here", h: 101, dur: 20_000, hash: "1111111111111111" });
    await db.query("UPDATE publications SET master_content_id = $2, match_method = 'publish_job' WHERE id = $1", [x, m1]);
    await db.query("UPDATE publications SET master_content_id = $2, match_method = 'publish_job' WHERE id = $1", [y, m2]);
    const [pa, pb] = x < y ? [x, y] : [y, x];
    const cand = (await one(`INSERT INTO creative_match_candidates (pub_a, pub_b, relation, score, confidence, signals) VALUES ($1,$2,'cross_post',0.9,'high','{}') RETURNING id`, [pa, pb])).id;
    await expectDbError(decideCandidate(db, owner, String(cand), "confirm"), /two different master creatives/);
    await expectDbError(unlinkPublication(db, owner, x), /Only links made by match review/);
  });
});

describe("matching job and sync", () => {
  it("fingerprints cached thumbnails, skips non-Instagram video hosts, and the sync stores the Reel file URL server-side", async () => {
    const p = await pub(ig, "instagram", "reel", { caption: "thumb test caption words here", h: 300 });
    await db.query("INSERT INTO thumbnail_cache (publication_id, bytes, fetched_at) VALUES ($1, $2, now())", [p, picture("testsrc2")]);
    await db.query("UPDATE publications SET video_url = 'https://evil.example.com/v.mp4', video_url_seen_at = now() WHERE id = $1", [p]);
    const r = await runMatching(db);
    expect(r.ffmpeg).toBe(true);
    expect(r.fingerprinted).toBeGreaterThanOrEqual(1);
    expect(await one("SELECT thumb_dhash ~ '^[0-9a-f]{16}$' AS ok, duration_ms, duration_source FROM publications WHERE id = $1", [p]))
      .toEqual({ ok: true, duration_ms: null, duration_source: "probe_failed" });

    const now = new Date();
    const f = fakeFetch([
      { match: path("/debug_token"), respond: () => ({ body: { data: { is_valid: true, expires_at: 0, type: "SYSTEM_USER", scopes: ["instagram_basic"] } } }) },
      { match: path("/17841/media"), respond: () => ({ body: { data: [
        { id: "vid-1", media_type: "VIDEO", media_product_type: "REELS", caption: "x", timestamp: now.toISOString().replace("Z", "+0000"), media_url: "https://scontent.cdninstagram.com/v/abc.mp4", thumbnail_url: "https://scontent.cdninstagram.com/t.jpg" },
      ] } }) },
      { match: path(/\/vid-1\/insights$/), respond: (u) => ({ body: { data: u.searchParams.get("metric")!.split(",").map((m) => ({ name: m, period: "lifetime", values: [{ value: 1 }] })) } }) },
      { match: path("/17841/insights"), respond: () => ({ body: { data: [] } }) },
      { match: path("/17841"), respond: () => ({ body: { id: "17841", username: "hak1msaif", followers_count: 10 } }) },
    ]);
    const client = new InstagramClient({ token: "EAAfake", igUserId: "17841", appId: "app", appSecret: "sec", fetchImpl: f.impl, sleeper: async () => {} });
    await syncInstagram(db, client, { mediaLimit: 5, insightsLimit: 1, now });
    expect(await one("SELECT video_url, video_url_seen_at IS NOT NULL AS seen, thumbnail_url FROM publications WHERE platform_media_id = 'vid-1'"))
      .toEqual({ video_url: "https://scontent.cdninstagram.com/v/abc.mp4", seen: true, thumbnail_url: "https://scontent.cdninstagram.com/t.jpg" });
  });

  it("migration 0021 rolls back cleanly (historical masters removed, production masters kept) and re-applies", async () => {
    const down = await readFile(new URL("../../db/rollback/0021_creative_matching.down.sql", import.meta.url), "utf8");
    const up = await readFile(new URL("../../db/migrations/0021_creative_matching.sql", import.meta.url), "utf8");
    const before = (await one("SELECT count(*)::int AS n FROM master_contents WHERE origin = 'production'")).n;
    await db.query(down);
    expect((await one("SELECT to_regclass('public.creative_match_candidates') AS t")).t).toBeNull();
    expect((await one("SELECT count(*)::int AS n FROM master_contents")).n).toBe(before);
    await db.query("BEGIN"); await db.query(up); await db.query("INSERT INTO schema_migrations (version) VALUES ('0021_creative_matching')"); await db.query("COMMIT");
  });
});

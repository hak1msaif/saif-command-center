import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEFAULT_TARGETS, getTargets, parseTargets, productionProgress, saveTargets } from "../../src/metrics/targets.ts";
import { breakoutRadar, classify } from "../../src/metrics/breakouts.ts";
import { classifyReels, decideExperiment, experimentEvidence, unclassifiedReels } from "../../src/trials/decisions.ts";
import { breakouts, productionTargets } from "../../src/mcp/analytics.ts";
import { expectDbError, freshDb } from "./helpers.ts";

// Directive milestone D (analytics depth): production targets, breakout radar, deciding experiments, classifying new Reels.

let db: pg.Client;
let ig: string, tt: string, yt: string;
let owner: { id: string; role: string }, admin: { id: string; role: string };
const NOW = new Date(Date.now() - 120_000);
const H = 3_600_000;
const at = (hoursAgo: number) => new Date(NOW.getTime() - hoursAgo * H);
let key = 0, media = 0;
const one = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows[0];
const nyDay = (d: Date) => new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

async function pub(acct: string, platform: string, hoursAgo: number, o: { trial?: boolean; grid?: boolean | null; kind?: string; durationS?: number } = {}) {
  const grid = o.grid === undefined ? (platform === "instagram" ? !o.trial : null) : o.grid;
  return (await one(
    `INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, caption, published_at, is_trial_reel, profile_grid_visible, duration_ms,
                               reel_class, reel_class_source)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::reel_class, CASE WHEN $10 = 'unclassified' THEN 'none' ELSE 'owner' END) RETURNING id`,
    [acct, platform, `m${media++}`, o.kind ?? (platform === "instagram" ? "reel" : "video"), `post ${media}`, at(hoursAgo), !!o.trial, grid,
      o.durationS === undefined ? null : o.durationS * 1000, grid === null ? "unclassified" : o.trial ? "trial" : "original"])).id as string;
}
async function views(acct: string, platform: string, p: string, value: number, hoursAgo: number) {
  await db.query(
    `INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, kind, value, observed_at, source, dedupe_key)
     VALUES ($1, $2, $3, $4, 'cumulative', $5, $6, $7, $8)`,
    [platform, acct, p, platform === "youtube" ? "data_viewCount" : "views", value, at(hoursAgo),
      platform === "instagram" ? "instagram_api" : platform === "tiktok" ? "tiktok_display_api" : "youtube_data_api", `k${key++}`]);
}

beforeAll(async () => {
  db = await freshDb();
  ig = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','1784','hak1msaif') RETURNING id")).id;
  tt = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('tiktok','tt1','hak1m') RETURNING id")).id;
  yt = (await one("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('youtube','UC1','hak1msaif') RETURNING id")).id;
  owner = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('o@example.com','Hakim','owner') RETURNING id")).id, role: "owner" };
  admin = { id: (await one("INSERT INTO app_users (email, display_name, role) VALUES ('a@example.com','Ops','admin') RETURNING id")).id, role: "admin" };
});
afterAll(async () => { await db.end(); });

describe("production targets", () => {
  it("validates input and keeps defaults until the owner saves", async () => {
    expect(parseTargets({ originalsPerDayMin: "4", originalsPerDayMax: "6", variantsPerOriginal: "3", youtubeLongPerWeek: "1" })).toEqual({ ok: true, targets: DEFAULT_TARGETS });
    expect(parseTargets({ originalsPerDayMin: 6, originalsPerDayMax: 4, variantsPerOriginal: 3, youtubeLongPerWeek: 1 }).ok).toBe(false);
    expect(parseTargets({ originalsPerDayMin: 4, originalsPerDayMax: 6, variantsPerOriginal: 2.5, youtubeLongPerWeek: 1 }).ok).toBe(false);
    expect(await getTargets(db)).toMatchObject({ targets: DEFAULT_TARGETS, saved: false });
    await expectDbError(saveTargets(db, admin, DEFAULT_TARGETS), /Only the owner/);
    await saveTargets(db, owner, { originalsPerDayMin: 5, originalsPerDayMax: 5, variantsPerOriginal: 2, youtubeLongPerWeek: 2 });
    expect(await getTargets(db)).toMatchObject({ targets: { originalsPerDayMin: 5, variantsPerOriginal: 2 }, saved: true });
    expect((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'settings_updated' AND subject_id = 'production_targets'")).n).toBe(1);
  });

  it("counts published posts per New York day, keeping unclassified Reels apart", async () => {
    const posts: Array<[string, string, number, Parameters<typeof pub>[3]]> = [
      ["ig", "instagram", 0.5, {}], ["ig", "instagram", 0.6, { trial: true }], ["ig", "instagram", 0.7, { trial: true }],
      ["ig", "instagram", 0.8, { grid: null }], ["ig", "instagram", 0.9, { kind: "carousel" }],
      ["tt", "tiktok", 0.5, {}], ["yt", "youtube", 0.5, { durationS: 50 }], ["yt", "youtube", 30, { durationS: 900 }], ["yt", "youtube", 0.5, {}],
    ];
    const acct = { ig, tt, yt } as Record<string, string>;
    for (const [a, pl, h, o] of posts) await pub(acct[a]!, pl, h, o);
    const p = await productionProgress(db, NOW);
    expect(p.days).toHaveLength(7);
    expect(p.today).toBe(nyDay(NOW));
    const total = (k: keyof (typeof p.days)[number]) => p.days.reduce((s, d) => s + Number(d[k]), 0);
    expect(total("igOriginals")).toBe(1); // carousel isn't a short-form original
    expect(total("igTrials")).toBe(2);
    expect(total("igUnclassified")).toBe(1);
    expect(total("tiktok")).toBe(1);
    expect(total("youtubeShort")).toBe(1); // unknown duration is counted as neither
    expect(total("youtubeLong")).toBe(1);
    expect(p.week.youtubeLong).toBe(1);
    const todayRow = p.days.find((d) => d.day === nyDay(at(0.5)))!;
    expect(todayRow.tiktok).toBe(1);
    const mcp = await productionTargets(db);
    expect(mcp.targets.set_by_owner).toBe(true);
    expect(mcp.days).toHaveLength(7);
  });
});

describe("breakout radar", () => {
  it("classifies against the evidence thresholds", () => {
    expect(classify({ views: 9000, ageH: 10, peers: 6, peerMedian: 2000 })).toMatchObject({ status: "breakout" });
    expect(classify({ views: 900, ageH: 10, peers: 6, peerMedian: 200 })).toMatchObject({ status: "above" }); // 4.5x but under 1,000 views
    expect(classify({ views: 900, ageH: 10, peers: 4, peerMedian: 200 })).toMatchObject({ status: "not_enough_history", ratio: null });
    expect(classify({ views: 50, ageH: 0.5, peers: 9, peerMedian: 20 })).toMatchObject({ status: "too_early" });
    expect(classify({ views: null, ageH: null, peers: 9, peerMedian: 20 })).toMatchObject({ status: "no_views" });
  });

  it("compares recent posts with similar posts at the same age, Trial Reels with Trial Reels", async () => {
    // Six older Trial Reels with real counts at ~10 h old (and a much bigger later count that must not be used).
    for (let i = 0; i < 6; i++) {
      const p = await pub(ig, "instagram", 200 + i * 24, { trial: true });
      await views(ig, "instagram", p, 1000 + i * 100, 200 + i * 24 - 10); // at 10 h old
      await views(ig, "instagram", p, 50_000, 100); // much later
    }
    // Two older regular Reels: too few peers for a regular Reel.
    for (let i = 0; i < 2; i++) {
      const p = await pub(ig, "instagram", 300 + i * 24, {});
      await views(ig, "instagram", p, 4000, 300 + i * 24 - 10);
    }
    const hot = await pub(ig, "instagram", 10.5, { trial: true });
    await views(ig, "instagram", hot, 4000, 0.5); // 10 h old, 4000 vs median ~1250
    const regular = await pub(ig, "instagram", 10.5, {});
    await views(ig, "instagram", regular, 4000, 0.5);
    const unclassified = await pub(ig, "instagram", 10.5, { grid: null });
    await views(ig, "instagram", unclassified, 4000, 0.5);
    const radar = await breakoutRadar(db, { now: NOW, windowH: 72 });
    const r = (id: string) => radar.find((x) => x.id === id)!;
    expect(r(hot)).toMatchObject({ status: "breakout", peers: 6, group: "Trial Reels" });
    expect(r(hot).peerMedian).toBe(1250);
    expect(r(regular)).toMatchObject({ status: "not_enough_history", peers: 2, group: "original Reels" });
    // Unclassified Reels compare with every Reel: 6 trials + 2 regular (+ the classified recent ones are newer, so excluded).
    expect(r(unclassified)).toMatchObject({ peers: 8, group: "all Reels (not classified yet)" });
    const mcp = await breakouts(db, { hours: 72 });
    expect(mcp.posts.find((x) => x.id === hot)).toMatchObject({ status: "breakout", peers: 6, peer_median_views: 1250 });
  });
});

describe("Reel classification", () => {
  it("only the owner classifies, only unclassified Reels change, and it is audited", async () => {
    const before = await unclassifiedReels(db);
    expect(before.total).toBeGreaterThanOrEqual(2);
    const ids = before.rows.map((r) => r.id);
    await expectDbError(classifyReels(db, admin, ids, "trial"), /Only the owner/);
    const classified = await one("SELECT id FROM publications WHERE is_trial_reel LIMIT 1");
    expect(await classifyReels(db, owner, [...ids.slice(0, 1), classified.id], "trial")).toBe(1);
    expect(await one("SELECT is_trial_reel, reel_class::text AS cls, reel_class_source AS src FROM publications WHERE id = $1", [ids[0]])).toEqual({ is_trial_reel: true, cls: "trial", src: "owner" });
    await expectDbError(classifyReels(db, owner, [ids[0]!], "regular"), /already classified/);
    expect(await classifyReels(db, owner, ids.slice(1), "regular")).toBe(ids.length - 1);
    expect((await unclassifiedReels(db)).total).toBe(0);
    expect((await one("SELECT count(*)::int AS n FROM audit_log WHERE action = 'reels_classified'")).n).toBe(2);
  });
});

describe("experiment decisions", () => {
  let exp: string, mc: string;
  const variants: string[] = [];
  beforeAll(async () => {
    mc = (await one("INSERT INTO master_contents (working_title, created_by) VALUES ('First car story', $1) RETURNING id", [owner.id])).id;
    exp = (await one("INSERT INTO trial_experiments (experiment_code, master_content_id, tested_variable, status) VALUES ('EXP-2026-0001', $1, 'hook', 'running') RETURNING id", [mc])).id;
    for (const [i, v] of [3000, 1000, 1100].entries()) {
      const p = await pub(ig, "instagram", 40, { trial: true });
      variants.push(p);
      await views(ig, "instagram", p, v, 10); // 30 h old
      await db.query("INSERT INTO trial_variations (experiment_id, variation_code, publication_id, performance_status) VALUES ($1, $2, $3, 'collecting')", [exp, `V${i + 1}`, p]);
    }
  });

  it("refuses to decide too early", async () => {
    const early = (await one("INSERT INTO trial_experiments (experiment_code, master_content_id, tested_variable, status) VALUES ('EXP-2026-0002', $1, 'hook', 'running') RETURNING id", [mc])).id;
    for (const c of ["V1", "V2"]) {
      const p = await pub(ig, "instagram", 5, { trial: true });
      await views(ig, "instagram", p, 500, 1);
      await db.query("INSERT INTO trial_variations (experiment_id, variation_code, publication_id) VALUES ($1, $2, $3)", [early, c, p]);
    }
    const ev = (await experimentEvidence(db, { id: early }))!;
    expect(ev.ready).toBe(false);
    await expectDbError(decideExperiment(db, owner, early, "V1", ev.sha), /Too early/);
  });

  it("binds the decision to the numbers shown and records it without opening the trial gate", async () => {
    const ev = (await experimentEvidence(db, { id: exp }))!;
    expect(ev).toMatchObject({ ready: true, suggested: "V1" });
    await expectDbError(decideExperiment(db, admin, exp, "V1", ev.sha), /Only the owner/);
    await expectDbError(decideExperiment(db, owner, exp, "V9", ev.sha), /Pick one/);
    await views(ig, "instagram", variants[1]!, 1200, 9); // a newer sync arrives
    await expectDbError(decideExperiment(db, owner, exp, "V1", ev.sha), /New numbers arrived/);
    const fresh = (await experimentEvidence(db, { id: exp }))!;
    const note = await decideExperiment(db, owner, exp, "V1", fresh.sha, "Question hook");
    expect(note).toMatch(/V1 is the winner/);
    expect(await one("SELECT status, owner_approval_id IS NOT NULL AS approved FROM trial_experiments WHERE id = $1", [exp])).toEqual({ status: "decided", approved: true });
    const st = (await db.query("SELECT variation_code, performance_status FROM trial_variations WHERE experiment_id = $1 ORDER BY 1", [exp])).rows;
    expect(st.map((r) => r.performance_status)).toEqual(["winner", "neutral", "neutral"]);
    const ap = await one("SELECT subject_type, subject_hash, master_content_id, comment FROM approvals WHERE subject_id = $1", [exp]);
    expect(ap).toMatchObject({ subject_type: "trial_experiment", subject_hash: fresh.sha, master_content_id: null });
    expect(ap.comment).toMatch(/Winner: V1[\s\S]*Note: Question hook/);
    expect((await one("SELECT content_gate_passed($1, 'trial_experiment') AS ok", [mc])).ok).toBe(false);
    await expectDbError(decideExperiment(db, owner, exp, "V2", fresh.sha), /already decided/);
    expect((await one("SELECT detail FROM audit_log WHERE action = 'trial_experiment_decided'")).detail).toMatchObject({ winner: "V1", agreed: true });
  });
});

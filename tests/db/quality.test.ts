import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { detectDataQuality } from "../../src/quality/detect.ts";
import { freshDb } from "./helpers.ts";

let db: pg.Client;
const q = async (sql: string, p: unknown[] = []) => (await db.query(sql, p)).rows;
let acct: string;
let pub: string;

async function obs(value: number, at: string, key: string) {
  await db.query(
    "INSERT INTO metric_observations (platform, social_account_id, publication_id, metric_name, kind, value, observed_at, source, quality, dedupe_key) VALUES ('instagram',$1,$2,'views','cumulative',$3,$4,'instagram_api','ok',$5)",
    [acct, pub, value, at, key],
  );
}

beforeAll(async () => {
  db = await freshDb();
  acct = (await q("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','1','h') RETURNING id"))[0].id;
  pub = (await q("INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, published_at) VALUES ($1,'instagram','m1','reel',now()) RETURNING id", [acct]))[0].id;
  await obs(100, "2026-12-14T10:00:00Z", "a");
  await obs(120, "2026-12-14T11:00:00Z", "b");
  await obs(115, "2026-12-14T12:00:00Z", "c");
});
afterAll(async () => { await db?.end(); });

describe("detectDataQuality", () => {
  it("flags a counter decrease once, without touching observations", async () => {
    const now = new Date("2026-12-15T00:00:00Z");
    const s1 = await detectDataQuality(db, now);
    expect(s1.counterDecreased).toBe(1);
    const issue = (await q("SELECT detail FROM data_quality_issues WHERE kind='counter_decreased'"))[0].detail;
    expect(issue).toMatchObject({ metric: "views", previous: 120, current: 115 });
    expect((await detectDataQuality(db, now)).counterDecreased).toBe(0);
    expect((await q("SELECT count(*)::int AS n FROM metric_observations"))[0].n).toBe(3);
  });

  it("raises and auto-resolves stale / never-synced integrations and tracks missing thumbnails", async () => {
    const i = (await q("INSERT INTO platform_integrations (social_account_id, provider, status, last_sync_at) VALUES ($1,'instagram_facebook_login','active','2026-12-14T00:00:00Z') RETURNING id", [acct]))[0].id;
    const now = new Date("2026-12-15T00:00:00Z");
    const s = await detectDataQuality(db, now);
    expect(s.stale).toBe(1);
    expect(s.missingThumbnails).toBe(1);
    await db.query("UPDATE platform_integrations SET last_sync_at=$2 WHERE id=$1", [i, now]);
    await db.query("UPDATE publications SET thumbnail_url='https://x/y.jpg'");
    const s2 = await detectDataQuality(db, now);
    expect(s2.autoResolved).toBe(2);
    expect((await q("SELECT count(*)::int AS n FROM data_quality_issues WHERE resolved_at IS NULL AND kind IN ('stale','missing_thumbnail')"))[0].n).toBe(0);
  });
});

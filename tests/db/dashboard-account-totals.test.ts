import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TEST_DB, freshDb } from "./helpers.ts";

// The dashboard reads one value per account metric, split and day even when the same day was stored more than once:
// by the Buzzfy import and the live API, under both names Meta uses for the follower split, and by repeated syncs.
// Every stored row stays in the table; only the read de-duplicates.

let db: pg.Client;
let acct: string;
type Row = { value: number; source: string; start: Date; breakdown: Record<string, string>; metric: string; t: number };
// web/ is a separate Next.js package with its own compiler settings, so it is loaded by a computed path (kept out of this typecheck).
let web: {
  accountIntervals: (id: string, metrics?: string[]) => Promise<Row[]>;
  followDays: (id: string) => Promise<Array<Record<string, unknown>>>;
  accountDaily: (id: string, metrics: string[], start: Date | null) => Promise<Row[]>;
  accountPeriod: (id: string, metric: string, bd: Record<string, string>, start: Date | null, end: Date) => Promise<{ value: number | null; complete: boolean }>;
};
const webLib = (path: string) => import(new URL(`../../web/lib/${path}`, import.meta.url).href);

const D1 = "2026-12-10T00:00:00Z", D2 = "2026-12-11T00:00:00Z", D3 = "2026-12-12T00:00:00Z";
const t = (iso: string) => Date.parse(iso);

async function obs(metric: string, value: number, breakdown: object, source: string, day: string, hoursAgo: number) {
  await db.query(
    `INSERT INTO metric_observations (platform, social_account_id, metric_name, kind, value, breakdown, observed_at, interval_start, interval_end, source, quality, dedupe_key)
     VALUES ('instagram', $1, $2, 'interval', $3, $4, now() - make_interval(hours => $5), $6, $6::timestamptz + interval '1 day', $7, 'final', md5(random()::text))`,
    [acct, metric, value, JSON.stringify(breakdown), hoursAgo, day, source],
  );
}

beforeAll(async () => {
  db = await freshDb();
  process.env.DATABASE_URL = TEST_DB;
  const accounts = await webLib("data/accounts.ts");
  const overview = await webLib("data/overview.ts");
  web = { accountIntervals: accounts.accountIntervals, followDays: accounts.followDays, accountDaily: overview.accountDaily, accountPeriod: overview.accountPeriod };
  acct = (await db.query("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','17841400000000000','test') RETURNING id")).rows[0].id;

  // Day 1: Buzzfy (follow_type, twice) and live API (follower_type). Live must win, and only once.
  await obs("account_reach", 100, { follow_type: "NON_FOLLOWER" }, "buzzfy", D1, 3);
  await obs("account_reach", 111, { follower_type: "NON_FOLLOWER" }, "instagram_api", D1, 2);
  await obs("account_reach", 105, { follow_type: "NON_FOLLOWER" }, "buzzfy", D1, 0);
  // Day 2: live API wrote twice (provisional then settled) under follow_type. Latest live row wins.
  await obs("account_reach", 200, { follow_type: "NON_FOLLOWER" }, "instagram_api", D2, 5);
  await obs("account_reach", 210, { follow_type: "NON_FOLLOWER" }, "instagram_api", D2, 1);
  // Day 3: only Buzzfy has it. Buzzfy is used.
  await obs("account_reach", 300, { follow_type: "NON_FOLLOWER" }, "buzzfy", D3, 1);

  await obs("account_views", 500, {}, "instagram_api", D1, 3);
  await obs("account_views", 520, {}, "buzzfy", D1, 0);

  await obs("account_follows_and_unfollows", 40, { follow_type: "FOLLOWER" }, "buzzfy", D1, 0);
  await obs("account_follows_and_unfollows", 42, { follow_type: "FOLLOWER" }, "instagram_api", D1, 5);
  await obs("account_follows_and_unfollows", 9, { follow_type: "NON_FOLLOWER" }, "buzzfy", D1, 0);
});
afterAll(async () => { await db?.end(); const { db: pool } = await webLib("db.ts"); await pool().end(); });

describe("dashboard account totals", () => {
  it("returns one reach row per day and split, preferring the live API", async () => {
    const rows = (await web.accountIntervals(acct, ["account_reach"])).filter((r) => r.breakdown.follower_type === "NON_FOLLOWER");
    const byDay = rows.map((r) => [new Date(r.start).toISOString().slice(0, 10), r.value, r.source]).sort();
    expect(byDay).toEqual([["2026-12-10", 111, "instagram_api"], ["2026-12-11", 210, "instagram_api"], ["2026-12-12", 300, "buzzfy"]]);
    expect(rows.every((r) => !("follow_type" in r.breakdown))).toBe(true);
  });

  it("sums a period without counting any day twice", async () => {
    const p = await web.accountPeriod(acct, "account_reach", { follower_type: "NON_FOLLOWER" }, new Date(D1), new Date(t(D3) + 86_400_000));
    expect(p.value).toBe(111 + 210 + 300);
    expect(p.complete).toBe(true);
  });

  it("prefers live daily follows and totals over the import, without summing sources", async () => {
    const d = (await web.followDays(acct))[0];
    expect(d).toMatchObject({ day: "2026-12-10", follows: 42, unfollows: 9, net: 33 });
    const views = await web.accountDaily(acct, ["account_views"], new Date(D1));
    expect(views).toEqual([expect.objectContaining({ metric: "account_views", t: t(D1), value: 500 })]);
  });

  it("keeps every stored row from both sources", async () => {
    const n = (await db.query("SELECT source::text, count(*)::int AS n FROM metric_observations GROUP BY 1 ORDER BY 1")).rows;
    expect(n).toEqual([{ source: "buzzfy", n: 6 }, { source: "instagram_api", n: 5 }]);
  });
});

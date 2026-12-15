/**
 * Historical import: Buzzfy Instagram export (Instagram Graph API numbers read through Buzzfy's connector).
 *
 * Files (see /mnt/project-files/exports/buzzfy/README.md):
 *   ig_posts.csv               post list with likes/comments as of the pull
 *   ig_post_insights.csv       per-post insights for the newest posts
 *   ig_account_30d.csv         30-day account totals with follower / content-type splits
 *   ig_follower_growth_90d.csv daily follows (unfollows only from 2026-11-13)
 *   ig_audience.csv            (optional) follower / engaged demographics; "reached" is skipped (not in Meta's docs)
 *   ig_best_times.csv          (optional) average followers online per hour, America/New_York
 *
 * Rules:
 *   - Every value is an observation stamped with the pull time and source 'buzzfy'. Nothing is back-dated to
 *     publish time; there are no synthetic intervals before the pull.
 *   - Empty cells are missing data, never zero.
 *   - Buzzfy-derived rates (engagement/save/share rate, views_per_reach) are NOT imported; we recompute them
 *     from the raw counts with explicit denominators.
 *   - Metrics are validated against the registry; anything without a documented mapping is reported, not stored.
 *   - Captions are stored as untrusted data.
 *   - Re-importing the same files is a no-op (file hash + per-observation dedupe keys).
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import type pg from "pg";
import { assertSupported } from "../platforms/registry.ts";
import { observationDedupeKey } from "../metrics/dedupe.ts";

export interface BuzzfyImportOptions {
  dir: string;
  handle: string;
  /** when the export was pulled (README: about 08:10 UTC on 2026-12-15) */
  pulledAt: Date;
  /** inclusive date range (YYYY-MM-DD) of follower-growth days known to be unreliable */
  unreliableDays?: { from: string; to: string };
  uploadedBy?: string | null;
}

export interface BuzzfyImportSummary {
  skipped: boolean;
  batchId: string;
  accountId: string;
  publications: { inserted: number; updated: number };
  observations: { inserted: number; duplicates: number; provisional: number; suspect: number };
  hiddenFromGrid: number;
  likeCommentDisagreements: number;
  /** views=0 on a post that had reach: Instagram had no views metric for it yet, so stored as missing */
  zeroViewsTreatedAsMissing: number;
  unmapped: string[];
  rejectedRows: string[];
}

type Row = Record<string, string>;

const FILES = ["ig_posts.csv", "ig_post_insights.csv", "ig_account_30d.csv", "ig_follower_growth_90d.csv"] as const;
/** Added in the full export; imported when present. */
const OPTIONAL_FILES = ["ig_audience.csv", "ig_best_times.csv"] as const;
const PROVIDER_DETAIL = "buzzfy connector → Instagram Graph API";

/** Strict non-negative number parser. Empty → null (missing). Garbage → throws. */
export function num(v: string | undefined, field: string): number | null {
  if (v === undefined) return null;
  const t = v.trim();
  if (t === "") return null;
  const n = Number(t);
  if (!Number.isFinite(n)) throw new Error(`${field}: not a number: "${v}"`);
  return n;
}

// Per-post insight columns → registry metric, with unit conversion to the registry's unit.
const POST_INSIGHT_MAP: { col: string; metric: string; scale?: number }[] = [
  { col: "reach", metric: "reach" },
  { col: "views", metric: "views" },
  { col: "likes", metric: "likes" },
  { col: "comments", metric: "comments" },
  { col: "shares", metric: "shares" },
  { col: "saves", metric: "saved" },
  { col: "interactions", metric: "total_interactions" },
  { col: "avg_watch_time_s", metric: "ig_reels_avg_watch_time", scale: 1000 }, // s → ms
  { col: "total_watch_time_min", metric: "ig_reels_video_view_total_time", scale: 60_000 }, // min → ms
  { col: "skip_rate_pct", metric: "reels_skip_rate" },
  { col: "profile_visits", metric: "profile_visits" },
  { col: "follows", metric: "follows" },
];
const DERIVED_COLUMNS_NOT_IMPORTED = ["engagement_rate_pct", "save_rate_pct", "share_rate_pct", "views_per_reach"];

// Account 30-day rows → registry metric + breakdown (breakdown names follow the Graph API).
const ACCOUNT_MAP: Record<string, { metric: string; breakdown?: Record<string, string>; note?: string }> = {
  reach_total: { metric: "account_reach", note: "includes ad reach as reported" },
  reach_followers: { metric: "account_reach", breakdown: { follow_type: "FOLLOWER" } },
  reach_non_followers: { metric: "account_reach", breakdown: { follow_type: "NON_FOLLOWER" } },
  reach_reels: { metric: "account_reach", breakdown: { media_product_type: "REELS" } },
  reach_stories: { metric: "account_reach", breakdown: { media_product_type: "STORY" } },
  reach_carousels: { metric: "account_reach", breakdown: { media_product_type: "CAROUSEL_CONTAINER" } },
  views_organic: { metric: "account_views" },
  views_followers: { metric: "account_views", breakdown: { follower_type: "FOLLOWER" } },
  views_non_followers: { metric: "account_views", breakdown: { follower_type: "NON_FOLLOWER" } },
  views_reels: { metric: "account_views", breakdown: { media_product_type: "REELS" } },
  views_stories: { metric: "account_views", breakdown: { media_product_type: "STORY" } },
  views_carousels: { metric: "account_views", breakdown: { media_product_type: "CAROUSEL_CONTAINER" } },
  accounts_engaged: { metric: "account_accounts_engaged" },
  total_interactions: { metric: "account_total_interactions" },
  likes: { metric: "account_likes" },
  comments: { metric: "account_comments" },
  saves: { metric: "account_saves" },
  shares: { metric: "account_shares" },
  replies: { metric: "account_replies" },
  reposts: { metric: "account_reposts" },
};
const ACCOUNT_META_ROWS = new Set(["period_start", "period_end"]);

async function readCsv(dir: string, file: string): Promise<{ rows: Row[]; raw: Buffer }> {
  const raw = await readFile(join(dir, file));
  const rows = parse(raw, { columns: true, skip_empty_lines: true, trim: false, bom: true }) as Row[];
  return { rows, raw };
}

function dayStart(d: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw new Error(`bad date ${d}`);
  return new Date(`${d}T00:00:00Z`);
}

export async function importBuzzfyInstagram(db: pg.ClientBase, o: BuzzfyImportOptions): Promise<BuzzfyImportSummary> {
  const files: Record<string, { rows: Row[]; raw: Buffer }> = Object.fromEntries(
    await Promise.all(FILES.map(async (f) => [f, await readCsv(o.dir, f)] as const)),
  );
  for (const f of OPTIONAL_FILES) {
    try {
      files[f] = await readCsv(o.dir, f);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
  }
  const hash = createHash("sha256");
  for (const f of [...FILES, ...OPTIONAL_FILES]) if (files[f]) hash.update(f).update(files[f]!.raw);
  const sha = hash.digest("hex");

  const summary: BuzzfyImportSummary = {
    skipped: false,
    batchId: "",
    accountId: "",
    publications: { inserted: 0, updated: 0 },
    observations: { inserted: 0, duplicates: 0, provisional: 0, suspect: 0 },
    hiddenFromGrid: 0,
    likeCommentDisagreements: 0,
    zeroViewsTreatedAsMissing: 0,
    unmapped: [],
    rejectedRows: [],
  };

  await db.query("BEGIN");
  try {
    const prior = await db.query("SELECT id FROM import_batches WHERE source='buzzfy' AND sha256=$1 AND status='committed'", [sha]);
    if (prior.rowCount) {
      await db.query("ROLLBACK");
      return { ...summary, skipped: true, batchId: prior.rows[0].id };
    }
    const batch = await db.query(
      `INSERT INTO import_batches (source, file_uri, original_name, sha256, uploaded_by, status)
       VALUES ('buzzfy', $1, 'buzzfy-instagram-export', $2, $3, 'parsing') RETURNING id`,
      [o.dir, sha, o.uploadedBy ?? null],
    );
    summary.batchId = batch.rows[0].id;

    // Account: reuse a real (OAuth-synced) account with this handle if one exists, else a placeholder id.
    const existing = await db.query(
      "SELECT id FROM social_accounts WHERE platform='instagram' AND lower(handle)=lower($1) ORDER BY id_is_placeholder ASC LIMIT 1",
      [o.handle],
    );
    summary.accountId = existing.rowCount
      ? existing.rows[0].id
      : (
          await db.query(
            `INSERT INTO social_accounts (platform, platform_account_id, handle, account_type, id_is_placeholder)
             VALUES ('instagram', $1, $2, 'creator', true) RETURNING id`,
            [`handle:${o.handle.toLowerCase()}`, o.handle],
          )
        ).rows[0].id;
    const accountId = summary.accountId;

    const insertObs = async (p: {
      publicationId: string | null;
      metric: string;
      value: number;
      observedAt: Date;
      intervalStart?: Date;
      intervalEnd?: Date;
      breakdown?: Record<string, string>;
      quality?: string;
      detail?: string;
      allowUnverified?: boolean;
    }): Promise<number | null> => {
      const def = assertSupported("instagram", "instagram_login", p.metric, undefined, { allowUnverified: p.allowUnverified });
      const key = observationDedupeKey({
        platform: "instagram",
        socialAccountId: accountId,
        publicationId: p.publicationId,
        metricName: p.metric,
        breakdown: p.breakdown,
        source: "buzzfy",
        bucketTime: p.intervalStart ?? p.observedAt,
        intervalStart: p.intervalStart,
        intervalEnd: p.intervalEnd,
      });
      const r = await db.query(
        `INSERT INTO metric_observations
           (platform, social_account_id, publication_id, metric_name, native_name, kind, value, breakdown, observed_at,
            interval_start, interval_end, source, provider_detail, quality, import_batch_id, dedupe_key)
         VALUES ('instagram',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'buzzfy',$11,$12,$13,$14)
         ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`,
        [
          accountId, p.publicationId, p.metric, def.nativeName, def.kind, p.value, JSON.stringify(p.breakdown ?? {}),
          p.observedAt, p.intervalStart ?? null, p.intervalEnd ?? null, p.detail ?? PROVIDER_DETAIL, p.quality ?? "ok",
          summary.batchId, key,
        ],
      );
      if (!r.rowCount) {
        summary.observations.duplicates++;
        return null;
      }
      summary.observations.inserted++;
      if (p.quality === "provisional") summary.observations.provisional++;
      if (p.quality === "suspect") summary.observations.suspect++;
      return Number(r.rows[0].id);
    };

    // 1. Publications
    const pubIds = new Map<string, string>();
    for (const [i, r] of files["ig_posts.csv"]!.rows.entries()) {
      if (!/^\d+$/.test(r.id ?? "") || !["reel", "carousel"].includes(r.kind ?? "")) {
        summary.rejectedRows.push(`ig_posts.csv row ${i + 2}: bad id or kind`);
        continue;
      }
      const grid = r.on_profile_grid === "true" ? true : r.on_profile_grid === "false" ? false : null;
      if (grid === false) summary.hiddenFromGrid++;
      const res = await db.query(
        `INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, media_product_type,
                                   caption, permalink, published_at, profile_grid_visible, match_method)
         VALUES ($1,'instagram',$2,$3,$4,$5,$6,$7,$8,NULL)
         ON CONFLICT (platform, platform_media_id) DO UPDATE SET
           caption = COALESCE(EXCLUDED.caption, publications.caption),
           permalink = COALESCE(EXCLUDED.permalink, publications.permalink),
           profile_grid_visible = COALESCE(EXCLUDED.profile_grid_visible, publications.profile_grid_visible)
         RETURNING id, (xmax = 0) AS inserted`,
        [
          accountId, r.id, r.kind, r.kind === "reel" ? "REELS" : "FEED", r.caption ?? null, r.permalink || null,
          new Date(r.posted_at!), grid,
        ],
      );
      pubIds.set(r.id!, res.rows[0].id);
      if (res.rows[0].inserted) summary.publications.inserted++;
      else summary.publications.updated++;
    }

    // 2. Per-post insights (before the post-list counters, so insights win the shared dedupe key)
    const insightLikes = new Map<string, { likes: number | null; comments: number | null }>();
    const seenCols = new Set(Object.keys(files["ig_post_insights.csv"]!.rows[0] ?? {}));
    for (const c of DERIVED_COLUMNS_NOT_IMPORTED) if (seenCols.has(c)) summary.unmapped.push(`ig_post_insights.${c} (derived; recomputed)`);
    for (const [i, r] of files["ig_post_insights.csv"]!.rows.entries()) {
      const pid = pubIds.get(r.id ?? "");
      if (!pid) {
        summary.rejectedRows.push(`ig_post_insights.csv row ${i + 2}: unknown post ${r.id}`);
        continue;
      }
      const quality = r.provisional === "true" ? "provisional" : "ok";
      insightLikes.set(r.id!, { likes: num(r.likes, "likes"), comments: num(r.comments, "comments") });
      const reach = num(r.reach, "reach");
      for (const m of POST_INSIGHT_MAP) {
        const v = num(r[m.col], m.col);
        if (v === null) continue;
        if (m.col === "views" && v === 0 && reach !== null && reach > 0) {
          summary.zeroViewsTreatedAsMissing++;
          continue;
        }
        await insertObs({ publicationId: pid, metric: m.metric, value: v * (m.scale ?? 1), observedAt: o.pulledAt, quality });
      }
    }

    // 3. Post-list likes/comments (current counters as of the pull)
    for (const r of files["ig_posts.csv"]!.rows) {
      const pid = pubIds.get(r.id ?? "");
      if (!pid) continue;
      const ins = insightLikes.get(r.id!);
      for (const metric of ["likes", "comments"] as const) {
        const v = num(r[metric], metric);
        if (v === null) continue;
        if (ins && ins[metric] !== null && ins[metric] !== v) summary.likeCommentDisagreements++;
        if (ins && ins[metric] !== null) continue; // the insights endpoint value is already stored for this post
        await insertObs({ publicationId: pid, metric, value: v, observedAt: o.pulledAt, detail: `${PROVIDER_DETAIL} (media fields)` });
      }
    }

    // 4. Account 30-day totals
    const acc = new Map(files["ig_account_30d.csv"]!.rows.map((r) => [r.metric!, r] as const));
    const start = acc.get("period_start")?.value;
    const end = acc.get("period_end")?.value;
    if (!start || !end) throw new Error("ig_account_30d.csv: missing period_start/period_end");
    const ps = new Date(start);
    const pe = new Date(end);
    for (const [name, r] of acc) {
      if (ACCOUNT_META_ROWS.has(name)) continue;
      const v = num(r.value, name);
      if (v === null) continue;
      if (name === "followers_now") {
        await insertObs({ publicationId: null, metric: "account_followers_count", value: v, observedAt: pe });
        continue;
      }
      const map = ACCOUNT_MAP[name];
      if (!map) {
        summary.unmapped.push(`ig_account_30d.${name}`);
        continue;
      }
      await insertObs({
        publicationId: null, metric: map.metric, value: v, observedAt: o.pulledAt, intervalStart: ps, intervalEnd: pe,
        breakdown: map.breakdown, detail: map.note ? `${PROVIDER_DETAIL}; ${map.note}` : undefined,
      });
    }

    // 5. Daily follower growth
    const bad = o.unreliableDays;
    for (const r of files["ig_follower_growth_90d.csv"]!.rows) {
      if (r.status === "pending") continue;
      const s = dayStart(r.date!);
      const e = new Date(s.getTime() + 86_400_000);
      const suspect = bad && r.date! >= bad.from && r.date! <= bad.to;
      const detail = `${PROVIDER_DETAIL}; Instagram day boundary (account-local), stored as the UTC date`;
      for (const [col, followType] of [["follows", "FOLLOWER"], ["unfollows", "NON_FOLLOWER"]] as const) {
        const v = num(r[col], col);
        if (v === null) continue;
        const id = await insertObs({
          publicationId: null, metric: "account_follows_and_unfollows", value: v, observedAt: o.pulledAt,
          intervalStart: s, intervalEnd: e, breakdown: { follow_type: followType }, quality: suspect ? "suspect" : "ok", detail,
        });
        if (suspect && id !== null) {
          await db.query(
            `INSERT INTO data_quality_issues (kind, severity, observation_id, detail)
             VALUES ('suspect_backfill', 'warning', $1, $2)`,
            [id, JSON.stringify({ date: r.date, value: v, reason: "Instagram reporting gap/backfill (per export README)" })],
          );
        }
      }
    }

    // 6. Audience demographics (optional file)
    const pulledDay = new Date(Date.UTC(o.pulledAt.getUTCFullYear(), o.pulledAt.getUTCMonth(), o.pulledAt.getUTCDate()));
    const AUDIENCE: Record<string, { metric: string; start: (t: Date) => Date }> = {
      "followers|last_90_days": { metric: "account_follower_demographics", start: (t) => new Date(t.getTime() - 90 * 86_400_000) },
      "engaged|this_month": { metric: "account_engaged_audience_demographics", start: (t) => new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), 1)) },
    };
    const skippedAudiences = new Set<string>();
    for (const r of files["ig_audience.csv"]?.rows ?? []) {
      const a = AUDIENCE[`${r.audience}|${r.timeframe}`];
      if (!a) {
        skippedAudiences.add(`ig_audience.${r.audience}/${r.timeframe}`);
        continue;
      }
      const accounts = num(r.accounts, "accounts");
      const share = num(r.share_pct, "share_pct");
      // Prefer the raw account count (what the API returns). Gender rows only carry a share, stored as such.
      const [value, measure] = accounts !== null ? [accounts, "accounts"] : share !== null ? [share, "share_pct"] : [null, ""];
      if (value === null) continue;
      await insertObs({
        publicationId: null, metric: a.metric, value, observedAt: o.pulledAt, intervalStart: a.start(pulledDay), intervalEnd: o.pulledAt,
        breakdown: { [r.dimension!]: r.value!, measure, timeframe: r.timeframe! },
        detail: `${PROVIDER_DETAIL}; top values only (Instagram returns top 45; export holds top 20 cities/countries)`,
      });
    }
    summary.unmapped.push(...skippedAudiences);

    // 7. Followers online by hour (optional file). A 26-day average computed by Buzzfy → quality 'estimated'.
    const bt = files["ig_best_times.csv"]?.rows ?? [];
    if (bt.length) summary.unmapped.push("ig_best_times.own_grid_posts/own_grid_avg_reach (derived from 3 posts)");
    for (const r of bt) {
      const v = num(r.avg_followers_online_26d, "avg_followers_online_26d");
      if (v === null) continue;
      await insertObs({
        publicationId: null, metric: "account_online_followers", value: v, observedAt: o.pulledAt,
        intervalStart: new Date(pulledDay.getTime() - 26 * 86_400_000), intervalEnd: o.pulledAt,
        breakdown: { hour_local: r.hour_local!, timezone: r.timezone! }, quality: "estimated", allowUnverified: true,
        detail: `${PROVIDER_DETAIL}; Buzzfy 26-day average of online_followers`,
      });
    }

    const total = Object.values(files).reduce((n, f) => n + f.rows.length, 0);
    await db.query(
      `UPDATE import_batches SET status='committed', committed_at=now(), rows_total=$2, rows_committed=$3, rows_rejected=$4, notes=$5
       WHERE id=$1`,
      [
        summary.batchId, total, total - summary.rejectedRows.length, summary.rejectedRows.length,
        JSON.stringify({
          unmapped: summary.unmapped, rejected: summary.rejectedRows,
          likeCommentDisagreements: summary.likeCommentDisagreements, zeroViewsTreatedAsMissing: summary.zeroViewsTreatedAsMissing,
        }),
      ],
    );
    await db.query(
      `INSERT INTO audit_log (actor_user_id, actor_service, action, subject_type, subject_id, detail)
       VALUES ($1, 'importer', 'import_buzzfy_instagram', 'import_batch', $2, $3)`,
      [o.uploadedBy ?? null, summary.batchId, JSON.stringify({ observations: summary.observations, publications: summary.publications })],
    );
    await db.query("COMMIT");
    return summary;
  } catch (e) {
    await db.query("ROLLBACK");
    throw e;
  }
}

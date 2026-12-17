/**
 * Before/after reconciliation report for the Instagram Reel reclassification (migration 0020, correction directive).
 *
 *   npx tsx scripts/reclassification-report.ts            Markdown report on stdout
 *
 * "Before" is computed with the same code as "after", inside a transaction that temporarily puts back the labels the
 * system used before Dec 17 (legacy_is_trial_reel, plus the grid flag for originals) and is then ROLLED BACK, so nothing
 * is changed. Locked (owner-confirmed) Reels are left as they are in both views. Publications and observations are
 * never deleted or modified.
 */
import pg from "pg";
import { breakoutRadar } from "../src/metrics/breakouts.ts";
import { productionProgress } from "../src/metrics/targets.ts";
import { platformOverview, trialReelResults } from "../src/mcp/analytics.ts";
import { classificationSummary } from "../src/trials/classification.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

async function measure(c: pg.PoolClient) {
  const counts = (await c.query(
    `SELECT p.platform::text AS platform, count(*)::int AS posts,
            count(*) FILTER (WHERE p.is_trial_reel)::int AS trial,
            count(*) FILTER (WHERE p.platform <> 'instagram' OR p.media_kind <> 'reel' OR p.reel_class = 'original')::int AS original,
            count(*) FILTER (WHERE p.reel_class = 'unclassified')::int AS unclassified,
            count(DISTINCT p.master_content_id)::int AS creatives
     FROM publications p JOIN social_accounts a ON a.id = p.social_account_id WHERE a.is_owned AND p.deleted_on_platform_at IS NULL GROUP BY 1 ORDER BY 1`)).rows;
  const medians = (await c.query(
    `WITH v AS (
       SELECT p.reel_class::text AS cls, p.is_trial_reel,
              (SELECT o.value::float8 FROM metric_observations o WHERE o.publication_id = p.id AND o.metric_name = 'views' AND o.interval_start IS NULL
                 AND o.breakdown = '{}'::jsonb AND o.quality <> 'rejected' ORDER BY o.observed_at DESC, o.id DESC LIMIT 1) AS views
       FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
       WHERE a.is_owned AND p.platform = 'instagram' AND p.media_kind = 'reel')
     SELECT CASE WHEN is_trial_reel THEN 'trial' ELSE cls END AS grp, count(*)::int AS reels, count(views)::int AS with_views,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY views)::float8 AS median_views, avg(views)::float8 AS mean_views
     FROM v GROUP BY 1 ORDER BY 1`)).rows;
  const trials = await trialReelResults(c, { sort: "best", limit: 10 });
  const radar = await breakoutRadar(c, { windowH: 168 });
  const progress = await productionProgress(c);
  const overview = await platformOverview(c, { platform: "instagram", days: 30 });
  const ig = overview.accounts[0] as any;
  const statusCount = (s: string) => radar.filter((r) => r.status === s).length;
  return {
    counts, medians,
    trialBuckets: trials.bucket_medians, trialSummary: trials.summary, topTrials: trials.trials.map((t) => t.id),
    radar: { posts: radar.length, breakout: statusCount("breakout"), above: statusCount("above"), typical: statusCount("typical"), below: statusCount("below"),
      notEnough: statusCount("not_enough_history"), igGroups: [...new Set(radar.filter((r) => r.platform === "instagram").map((r) => r.group))] },
    targets: progress.days.map((d) => ({ day: d.day, original: d.igOriginals, trial: d.igTrials, unclassified: d.igUnclassified,
      metMin: d.igOriginals >= progress.targets.originalsPerDayMin })),
    window30: ig?.posts_published_in_window ?? null,
  };
}

const c = await pool.connect();
let before: Awaited<ReturnType<typeof measure>>, after: Awaited<ReturnType<typeof measure>>;
try {
  after = await measure(c);
  await c.query("BEGIN");
  await c.query(
    `UPDATE publications SET reel_class = CASE
       WHEN legacy_is_trial_reel THEN 'trial'::reel_class
       WHEN profile_grid_visible IS TRUE THEN 'original'::reel_class
       WHEN profile_grid_visible IS FALSE THEN 'original'::reel_class
       ELSE 'unclassified'::reel_class END
     WHERE platform = 'instagram' AND media_kind = 'reel' AND NOT reel_class_locked AND legacy_is_trial_reel IS NOT NULL AND reel_class_source <> 'owner'`);
  before = await measure(c);
} finally {
  await c.query("ROLLBACK").catch(() => {});
  c.release();
}
const sum = await classificationSummary(pool);
await pool.end();

const L: string[] = [];
const fmt = (v: unknown) => (v === null || v === undefined ? "—" : typeof v === "number" ? (Number.isInteger(v) ? v.toLocaleString("en-US") : v.toFixed(1)) : String(v));
L.push(`# Instagram Reel reclassification: before / after`, "", `Generated ${new Date().toISOString()}. "Before" = labels used until Dec 17 2026 (recomputed and rolled back); "after" = current data.`, "");
L.push("## Classification now", "", "| Class | Reels |", "|---|---|");
for (const [k, v] of [["Original", sum.original], ["Trial Reel", sum.trial], ["Graduated Trial", sum.graduated], ["Unclassified", sum.unclassified], ["Locked", sum.locked],
  ["Set by owner", sum.by_owner], ["Set by Command Center publishing", sum.by_publish_job], ["Had the withdrawn Dec 15 trial label", sum.legacy_trial_labels],
  ["Shared to Feed (API)", sum.shared_to_feed], ["Not shared to Feed (API)", sum.not_shared_to_feed], ["Feed flag not reported yet", sum.shared_unknown]] as const) L.push(`| ${k} | ${fmt(v)} |`);
L.push("", "## Publications per platform (none deleted)", "", "| Platform | Posts | Trial before | Trial after | Original before | Original after | Unclassified before | Unclassified after | Linked creatives |", "|---|---|---|---|---|---|---|---|---|");
for (const a of after.counts) {
  const b = before.counts.find((x: any) => x.platform === a.platform) ?? {};
  L.push(`| ${a.platform} | ${fmt(a.posts)} | ${fmt(b.trial)} | ${fmt(a.trial)} | ${fmt(b.original)} | ${fmt(a.original)} | ${fmt(b.unclassified)} | ${fmt(a.unclassified)} | ${fmt(a.creatives)} |`);
}
L.push("", "## Instagram Reel baselines (latest lifetime views)", "", "| Group | Before: reels / median / mean | After: reels / median / mean |", "|---|---|---|");
for (const g of ["trial", "original", "unclassified"]) {
  const b = before.medians.find((x: any) => x.grp === g), a = after.medians.find((x: any) => x.grp === g);
  L.push(`| ${g} | ${fmt(b?.reels ?? 0)} / ${fmt(b?.median_views)} / ${fmt(b?.mean_views)} | ${fmt(a?.reels ?? 0)} / ${fmt(a?.median_views)} / ${fmt(a?.mean_views)} |`);
}
L.push("", "## Trial baseline by age bucket (median views)", "", "| Bucket | Before | After |", "|---|---|---|");
for (const k of Object.keys(before.trialBuckets)) L.push(`| ${k} | ${fmt((before.trialBuckets as any)[k])} | ${fmt((after.trialBuckets as any)[k])} |`);
L.push("", `Trial ranking (best 10 by index): before ${before.topTrials.length} Reels ranked, after ${after.topTrials.length}; ${after.topTrials.filter((x) => before.topTrials.includes(x)).length} in both.`);
L.push("", "## Breakout radar, last 7 days", "", "| | Before | After |", "|---|---|---|");
for (const k of ["posts", "breakout", "above", "typical", "below", "notEnough"] as const) L.push(`| ${k} | ${fmt(before.radar[k])} | ${fmt(after.radar[k])} |`);
L.push(`| Instagram peer groups | ${before.radar.igGroups.join(", ")} | ${after.radar.igGroups.join(", ")} |`);
L.push("", "## Target compliance, last 7 days (Instagram originals per day)", "", "| Day | Before: orig / trial / unclassified | After: orig / trial / unclassified |", "|---|---|---|");
for (const a of after.targets) {
  const b = before.targets.find((x) => x.day === a.day)!;
  L.push(`| ${a.day} | ${b.original} / ${b.trial} / ${b.unclassified}${b.metMin ? " ✓" : ""} | ${a.original} / ${a.trial} / ${a.unclassified}${a.metMin ? " ✓" : ""} |`);
}
L.push("", "## Instagram, posts published in the last 30 days", "", "| | Before | After |", "|---|---|---|");
for (const k of ["posts", "trial_reels", "original_posts", "unclassified_reels", "median_views"]) L.push(`| ${k} | ${fmt((before.window30 as any)?.[k])} | ${fmt((after.window30 as any)?.[k])} |`);
L.push("", "Unclassified Reels are excluded from every Trial vs original benchmark, ranking and target count above. Nothing was deleted; raw observations are unchanged.");
console.log(L.join("\n"));

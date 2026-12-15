/**
 * Reconcile production Instagram data against a Buzzfy export and the live API observations.
 *   DATABASE_URL=… npx tsx scripts/reconcile-instagram.ts <exportDir> <handle>
 * Prints JSON only (counts, mismatches, samples). Read-only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "csv-parse/sync";
import pg from "pg";

const [dir, handle] = process.argv.slice(2);
if (!dir || !handle || !process.env.DATABASE_URL) {
  console.error("usage: reconcile-instagram <exportDir> <handle>");
  process.exit(1);
}
type Row = Record<string, string>;
const posts: Row[] = parse(readFileSync(join(dir, "ig_posts.csv")), { columns: true, skip_empty_lines: true });
const insights: Row[] = parse(readFileSync(join(dir, "ig_post_insights.csv")), { columns: true, skip_empty_lines: true });

const db = new pg.Client({ connectionString: process.env.DATABASE_URL });
await db.connect();
try {
  const accts = (await db.query("SELECT id, platform_account_id, id_is_placeholder FROM social_accounts WHERE platform='instagram' AND lower(handle)=lower($1)", [handle])).rows;
  const ids = accts.map((a) => a.id);
  const pubs = (await db.query(
    "SELECT platform_media_id, published_at, is_trial_reel, profile_grid_visible, media_kind::text FROM publications WHERE social_account_id = ANY($1::uuid[])", [ids],
  )).rows;
  const byId = new Map(pubs.map((p) => [p.platform_media_id as string, p]));
  const missing = posts.filter((p) => !byId.has(p.id!)).map((p) => p.id);
  const dateMismatch = posts.filter((p) => {
    const d = byId.get(p.id!)?.published_at as Date | undefined;
    return d && Math.abs(d.getTime() - Date.parse(p.posted_at!)) > 1000;
  }).map((p) => p.id);
  const extra = pubs.filter((p) => !posts.some((x) => x.id === p.platform_media_id)).map((p) => p.platform_media_id);

  // Buzzfy views vs latest live-API views for the same posts (live should be >= export unless the provider corrected).
  const live = (await db.query(
    `SELECT DISTINCT ON (p.platform_media_id, o.metric_name) p.platform_media_id AS id, o.metric_name, o.value::float8 AS v, o.observed_at
     FROM metric_observations o JOIN publications p ON p.id=o.publication_id
     WHERE p.social_account_id = ANY($1::uuid[]) AND o.source='instagram_api' AND o.metric_name IN ('views','reach','likes')
     ORDER BY p.platform_media_id, o.metric_name, o.observed_at DESC`, [ids],
  )).rows;
  const exp = new Map(insights.map((r) => [r.id!, r]));
  const compared: Array<{ id: string; metric: string; export: number; live: number; deltaPct: number }> = [];
  for (const l of live) {
    const e = exp.get(l.id);
    const ev = e ? Number(e[l.metric_name]) : NaN;
    if (!e || !Number.isFinite(ev) || ev === 0) continue;
    compared.push({ id: l.id, metric: l.metric_name, export: ev, live: l.v, deltaPct: Math.round(((l.v - ev) / ev) * 1000) / 10 });
  }
  const decreases = compared.filter((c) => c.live < c.export);
  const obs = (await db.query(
    "SELECT source::text, quality::text, count(*)::int AS n FROM metric_observations WHERE social_account_id = ANY($1::uuid[]) GROUP BY 1,2 ORDER BY 1,2", [ids],
  )).rows;
  const dupKeys = (await db.query(
    `SELECT count(*)::int AS n FROM (SELECT publication_id, metric_name, source, observed_at, interval_start, breakdown FROM metric_observations
      WHERE social_account_id = ANY($1::uuid[]) GROUP BY 1,2,3,4,5,6 HAVING count(*) > 1) d`, [ids],
  )).rows[0].n;
  console.log(JSON.stringify({
    accounts: accts.map((a) => ({ igUserId: a.platform_account_id, placeholder: a.id_is_placeholder })),
    export: { posts: posts.length, insightsRows: insights.length },
    database: {
      publications: pubs.length, trialReels: pubs.filter((p) => p.is_trial_reel).length,
      hiddenFromGrid: pubs.filter((p) => p.profile_grid_visible === false).length,
      byKind: pubs.reduce<Record<string, number>>((m, p) => ((m[p.media_kind] = (m[p.media_kind] ?? 0) + 1), m), {}),
    },
    reconciliation: {
      exportPostsMissingInDb: missing.length, missingSample: missing.slice(0, 5),
      publishedAtMismatches: dateMismatch.length, mismatchSample: dateMismatch.slice(0, 5),
      dbPostsNotInExport: extra.length, extraSample: extra.slice(0, 5),
      duplicateObservationGroups: dupKeys,
    },
    exportVsLiveApi: {
      pairsCompared: compared.length,
      liveLowerThanExport: decreases.length,
      decreaseSample: decreases.slice(0, 5),
      sample: compared.slice(0, 8),
    },
    observations: obs,
  }, null, 2));
} finally {
  await db.end();
}

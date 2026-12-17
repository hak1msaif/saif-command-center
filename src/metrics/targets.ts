import type pg from "pg";

/**
 * Production targets (directive section 13): how many short-form originals Hakim aims to publish a day, how many Trial
 * Reel variants each original gets, and how many long-form YouTube videos a week. The owner sets them in Settings.
 * Progress is counted from what the platforms report as published, by New York calendar day. Nothing here schedules or
 * assigns work: the targets only measure.
 */
type Db = pg.Pool | pg.PoolClient | pg.Client;

export interface ProductionTargets { originalsPerDayMin: number; originalsPerDayMax: number; variantsPerOriginal: number; youtubeLongPerWeek: number }
export const DEFAULT_TARGETS: ProductionTargets = { originalsPerDayMin: 4, originalsPerDayMax: 6, variantsPerOriginal: 3, youtubeLongPerWeek: 1 };
export const TZ = "America/New_York";
/** YouTube's API has no Shorts flag. Shorts can run up to 3 minutes, so only longer videos count as long-form. */
export const LONG_FORM_MIN_MS = 180_000;

const int = (v: unknown, lo: number, hi: number): number | null => {
  const n = typeof v === "number" ? v : Number(String(v ?? "").trim());
  return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
};

/** Validates owner input (form or stored JSON). Returns an error message instead of guessing. */
export function parseTargets(v: Record<string, unknown>): { ok: true; targets: ProductionTargets } | { ok: false; error: string } {
  const min = int(v.originalsPerDayMin, 0, 50), max = int(v.originalsPerDayMax, 0, 50);
  const variants = int(v.variantsPerOriginal, 0, 10), yt = int(v.youtubeLongPerWeek, 0, 14);
  if (min === null || max === null) return { ok: false, error: "Originals per day must be whole numbers from 0 to 50." };
  if (max < min) return { ok: false, error: "The most originals per day can't be lower than the fewest." };
  if (variants === null) return { ok: false, error: "Variants per original must be a whole number from 0 to 10." };
  if (yt === null) return { ok: false, error: "Long-form YouTube videos per week must be a whole number from 0 to 14." };
  return { ok: true, targets: { originalsPerDayMin: min, originalsPerDayMax: max, variantsPerOriginal: variants, youtubeLongPerWeek: yt } };
}

/** saved = the owner approved these numbers (pressed Save/Approve in Settings); otherwise the defaults are only suggestions. */
export async function getTargets(db: Db): Promise<{ targets: ProductionTargets; saved: boolean; updatedAt: Date | null }> {
  const r = (await db.query("SELECT value, updated_at FROM app_settings WHERE key = 'production_targets'")).rows[0];
  if (!r) return { targets: DEFAULT_TARGETS, saved: false, updatedAt: null };
  const p = parseTargets(r.value ?? {});
  return { targets: p.ok ? p.targets : DEFAULT_TARGETS, saved: p.ok, updatedAt: r.updated_at };
}

export async function saveTargets(db: Db, user: { id: string; role: string }, t: ProductionTargets): Promise<void> {
  if (user.role !== "owner") throw Object.assign(new Error("Only the owner can change production targets"), { code: "P0001" });
  await db.query(
    `INSERT INTO app_settings (key, value, updated_at) VALUES ('production_targets', $1, now())
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`, [JSON.stringify(t)]);
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'settings_updated', 'app_settings', 'production_targets', $2)",
    [user.id, JSON.stringify(t)]);
}

export interface DayCount {
  day: string;
  /** Instagram Reels the owner classified (or the import showed) as regular, i.e. on the profile grid. */
  igOriginals: number;
  igTrials: number;
  /** Instagram Reels the live API returned that nobody has classified yet: they may be originals or Trial Reels. */
  igUnclassified: number;
  tiktok: number;
  youtubeShort: number;
  youtubeLong: number;
  /** Every video post on every platform that day (each upload counts). */
  uploads: number;
  /** Distinct creatives behind those uploads: posts linked to the same master count once; an unlinked post counts as its
   *  own creative, so this is an upper bound until cross-platform matches are reviewed. */
  uniqueCreatives: number;
}

export interface Progress {
  targets: ProductionTargets; saved: boolean; savedAt: Date | null; today: string; days: DayCount[];
  week: { from: string; youtubeLong: number };
  lastSync: Partial<Record<"instagram" | "tiktok" | "youtube", Date | null>>;
}

/** Counts per New York day for the last `days` days (today last), plus long-form YouTube for the 7 days ending today. */
export async function productionProgress(db: Db, now = new Date(), days = 7): Promise<Progress> {
  const { targets, saved, updatedAt } = await getTargets(db);
  const rows = (await db.query(
    `WITH d AS (
       SELECT generate_series(($1::timestamptz AT TIME ZONE '${TZ}')::date - ($2::int - 1), ($1::timestamptz AT TIME ZONE '${TZ}')::date, interval '1 day')::date AS day),
     p AS (
       SELECT p.platform::text AS platform, p.media_kind::text AS kind, p.reel_class::text AS cls, p.duration_ms,
              COALESCE(p.master_content_id::text, p.id::text) AS creative,
              (p.published_at AT TIME ZONE '${TZ}')::date AS day
       FROM publications p JOIN social_accounts a ON a.id = p.social_account_id
       WHERE a.is_owned AND p.deleted_on_platform_at IS NULL AND p.published_at IS NOT NULL
         AND p.published_at >= $1::timestamptz - make_interval(days => $2::int + 1) AND p.published_at <= $1::timestamptz)
     SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
       count(p.*) FILTER (WHERE p.platform = 'instagram' AND p.kind = 'reel' AND p.cls = 'original')::int AS "igOriginals",
       count(p.*) FILTER (WHERE p.platform = 'instagram' AND p.kind = 'reel' AND p.cls IN ('trial', 'graduated_trial'))::int AS "igTrials",
       count(p.*) FILTER (WHERE p.platform = 'instagram' AND p.kind = 'reel' AND p.cls = 'unclassified')::int AS "igUnclassified",
       count(p.*) FILTER (WHERE p.platform = 'tiktok')::int AS tiktok,
       count(p.*) FILTER (WHERE p.platform = 'youtube' AND p.kind <> 'live' AND p.duration_ms <= ${LONG_FORM_MIN_MS})::int AS "youtubeShort",
       count(p.*) FILTER (WHERE p.platform = 'youtube' AND p.kind <> 'live' AND p.duration_ms > ${LONG_FORM_MIN_MS})::int AS "youtubeLong",
       count(p.*) FILTER (WHERE p.kind IN ('reel', 'video', 'short', 'long_form'))::int AS uploads,
       count(DISTINCT p.creative) FILTER (WHERE p.kind IN ('reel', 'video', 'short', 'long_form'))::int AS "uniqueCreatives"
     FROM d LEFT JOIN p ON p.day = d.day GROUP BY d.day ORDER BY d.day`, [now, days])).rows as DayCount[];
  const last7 = rows.slice(-7);
  const sync = (await db.query(
    `SELECT a.platform::text AS platform, max(i.last_sync_at) AS at FROM platform_integrations i JOIN social_accounts a ON a.id = i.social_account_id
     WHERE a.is_owned GROUP BY a.platform`)).rows;
  return {
    targets, saved, savedAt: saved ? updatedAt : null, today: rows[rows.length - 1]!.day, days: rows,
    week: { from: last7[0]!.day, youtubeLong: last7.reduce((s, r) => s + r.youtubeLong, 0) },
    lastSync: Object.fromEntries(sync.map((r) => [r.platform, r.at])),
  };
}

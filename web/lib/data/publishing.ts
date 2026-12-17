import "server-only";
import { db } from "../db";
import { approvedFinalEdit, optionProblems, setting, type Platform } from "../../../src/publishing/queue";
import { postingAccess } from "../../../src/publishing/deps";
import { TikTokPublisher, type CreatorInfo } from "../../../src/publishing/platforms";
import { freshAccessToken } from "../../../src/connectors/tokens";
import { refreshTikTokToken } from "../../../src/connectors/tiktok";
import { loadKey } from "../../../src/security/crypto";
import { tiktokConfig } from "../oauth";

export interface PostRow {
  id: string; code: string; title: string | null; platform: Platform; handle: string; accountId: string;
  status: string; caption: string; options: Record<string, unknown>; scheduledFor: Date; hash: string;
  holdReason: string | null; lastError: string | null; attempts: number; permalink: string | null; publishedAt: Date | null;
  approvedAt: Date | null; approvedBy: string | null; createdAt: Date; assetVersion: number; assetSha: string | null; assetId: string;
  problems: string[];
}

const POST_SQL = `
  SELECT j.id, mc.master_code AS code, mc.working_title AS title, a.platform::text AS platform, a.handle, a.id AS "accountId",
         j.status::text AS status, j.caption, j.platform_options AS options, j.scheduled_for AS "scheduledFor", j.job_hash AS hash,
         j.hold_reason AS "holdReason", j.last_error AS "lastError", j.attempts, j.permalink, j.published_at AS "publishedAt",
         j.approved_at AS "approvedAt", u.display_name AS "approvedBy", j.created_at AS "createdAt",
         ca.version AS "assetVersion", ca.sha256 AS "assetSha", ca.id AS "assetId"
    FROM publish_jobs j
    JOIN master_contents mc ON mc.id = j.master_content_id
    JOIN social_accounts a ON a.id = j.social_account_id
    JOIN creative_assets ca ON ca.id = j.asset_id
    LEFT JOIN approvals ap ON ap.id = j.approval_id
    LEFT JOIN app_users u ON u.id = ap.approver_id`;

const withProblems = (r: Omit<PostRow, "problems">): PostRow => ({ ...r, problems: r.status === "awaiting_approval" ? optionProblems(r.platform, r.caption, r.options ?? {}) : [] });

export async function posts(filter: { code?: string; limit?: number } = {}): Promise<PostRow[]> {
  const rows = (await db().query(
    `${POST_SQL} WHERE ($1::text IS NULL OR mc.master_code = $1)
      ORDER BY CASE j.status WHEN 'manual_required' THEN 0 WHEN 'failed' THEN 1 WHEN 'awaiting_approval' THEN 2 WHEN 'uploading' THEN 3 WHEN 'processing' THEN 3
                             WHEN 'approved' THEN 4 WHEN 'queued' THEN 4 WHEN 'published' THEN 5 ELSE 6 END,
               CASE WHEN j.status = 'published' THEN -extract(epoch FROM j.published_at) ELSE extract(epoch FROM j.scheduled_for) END
      LIMIT $2`, [filter.code ?? null, filter.limit ?? 200])).rows;
  return rows.map(withProblems);
}

export async function post(id: string): Promise<PostRow | null> {
  if (!/^[0-9a-f-]{36}$/.test(id)) return null;
  const r = (await db().query(`${POST_SQL} WHERE j.id = $1`, [id])).rows[0];
  return r ? withProblems(r) : null;
}

export async function publishingSettings() {
  const [paused, youtube] = await Promise.all([setting(db(), "publishing_paused"), setting(db(), "youtube_uploads_enabled")]);
  return { paused, youtube };
}

export interface AccountOption { id: string; platform: Platform; handle: string; canPost: boolean; why: string | null }

/** Your own accounts, and whether each can post right now (connection + posting permission). */
export async function postingAccounts(): Promise<AccountOption[]> {
  const accts = (await db().query(
    "SELECT id, platform::text AS platform, handle FROM social_accounts WHERE is_owned AND is_active ORDER BY platform, handle")).rows as Array<{ id: string; platform: Platform; handle: string }>;
  const hasIgToken = !!process.env.INSTAGRAM_ACCESS_TOKEN;
  const out: AccountOption[] = [];
  for (const a of accts) {
    if (a.platform === "instagram") { out.push({ ...a, canPost: hasIgToken, why: hasIgToken ? null : "No Instagram token on the server" }); continue; }
    const row = await postingAccess(db(), a.id, a.platform);
    const why = !row ? "Not connected" : row.status === "expired" ? "Sign-in expired; reconnect" : !row.can_post ? "Posting permission not granted yet" : null;
    out.push({ ...a, canPost: !why, why });
  }
  return out;
}

export interface FinalEditView {
  versions: Array<{ id: string; version: number; sha256: string | null; bytes: number; createdAt: Date; fileName: string | null; verify: string | null }>;
  approved: { assetId: string; version: number; sha256: string } | null;
}

export async function finalEdits(mcId: string): Promise<FinalEditView> {
  const versions = (await db().query(
    `SELECT a.id, a.version, a.sha256, a.bytes::bigint AS bytes, a.created_at AS "createdAt", u.file_name AS "fileName", u.verify_status AS verify
       FROM creative_assets a LEFT JOIN media_uploads u ON u.asset_id = a.id
      WHERE a.master_content_id = $1 AND a.kind = 'final_master' ORDER BY a.version DESC LIMIT 10`, [mcId])).rows
    .map((r) => ({ ...r, bytes: Number(r.bytes ?? 0) }));
  const fe = await approvedFinalEdit(db(), mcId);
  return { versions, approved: fe ? { assetId: fe.assetId, version: fe.version, sha256: fe.sha256 } : null };
}

export async function postCounts() {
  return (await db().query(
    `SELECT count(*) FILTER (WHERE status = 'awaiting_approval')::int AS waiting,
            count(*) FILTER (WHERE status IN ('approved','queued'))::int AS scheduled,
            count(*) FILTER (WHERE status IN ('uploading','processing'))::int AS posting,
            count(*) FILTER (WHERE status IN ('failed','manual_required'))::int AS attention,
            count(*) FILTER (WHERE status = 'published' AND published_at > now() - interval '7 days')::int AS week
       FROM publish_jobs`)).rows[0] as { waiting: number; scheduled: number; posting: number; attention: number; week: number };
}

/** TikTok's answer about the creator (nickname, privacy choices, disabled interactions), asked fresh for the posting panel. */
export async function tiktokCreator(accountId: string): Promise<{ info: CreatorInfo } | { error: string }> {
  const row = await postingAccess(db(), accountId, "tiktok");
  if (!row) return { error: "TikTok isn't connected" };
  if (!row.can_post) return { error: "TikTok posting permission isn't granted yet (Integrations, Allow posting)" };
  const cfg = tiktokConfig();
  if (!cfg || !process.env.TOKEN_ENCRYPTION_KEY) return { error: "TikTok isn't configured on this server" };
  try {
    const c = await db().connect();
    try {
      const t = await freshAccessToken(c, row.id, loadKey(process.env.TOKEN_ENCRYPTION_KEY), process.env.TOKEN_ENCRYPTION_KEY_ID || "k1", (rt) => refreshTikTokToken(cfg, rt));
      return { info: await new TikTokPublisher({ token: t.accessToken }).creatorInfo() };
    } finally { c.release(); }
  } catch (e) {
    return { error: (e as Error).message.slice(0, 300) };
  }
}

export async function composeContext(code: string) {
  const mc = (await db().query("SELECT id, master_code AS code, working_title AS title, lifecycle_state::text AS state FROM master_contents WHERE master_code = $1", [code])).rows[0] as
    { id: string; code: string; title: string | null; state: string | null } | undefined;
  if (!mc) return null;
  const fe = await approvedFinalEdit(db(), mc.id);
  return { ...mc, finalEdit: fe ? { assetId: fe.assetId, version: fe.version, sha256: fe.sha256, inStorage: fe.storageUri.startsWith("s3://") } : null };
}

/**
 * Finish an OAuth sign-in: exchange the code, identify the account, store tokens encrypted.
 * Shared by the local CLI (scripts/connect.ts) and the hosted dashboard routes (web/app/api/auth/...).
 */
import type pg from "pg";
import { ensureIntegration, saveTokens } from "./oauth.ts";
import { type TikTokAuthConfig, TikTokClient, exchangeTikTokCode } from "./tiktok.ts";
import { type GoogleAuthConfig, YouTubeClient, exchangeGoogleCode } from "./youtube.ts";

export interface ConnectResult { platform: "tiktok" | "youtube"; accountId: string; label: string; scopes: string[]; refreshExpiresAt: Date | null | undefined }

export async function completeTikTokSignIn(db: pg.ClientBase, cfg: TikTokAuthConfig, code: string, verifier: string, key: Buffer, keyId: string): Promise<ConnectResult> {
  const tokens = await exchangeTikTokCode(cfg, code, verifier);
  const u = await new TikTokClient(tokens.accessToken, { fetchImpl: cfg.fetchImpl }).user();
  const handle = typeof u.username === "string" && u.username ? u.username : u.open_id;
  const accountId: string = (await db.query(
    `INSERT INTO social_accounts (platform, platform_account_id, handle, display_name, account_type) VALUES ('tiktok',$1,$2,$3,'personal')
     ON CONFLICT (platform, platform_account_id) DO UPDATE SET handle=EXCLUDED.handle RETURNING id`,
    [u.open_id, handle, typeof u.display_name === "string" ? u.display_name : null],
  )).rows[0].id;
  const id = await ensureIntegration(db, accountId, "tiktok_display", "v2");
  await saveTokens(db, id, tokens, key, keyId);
  await db.query("INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('oauth:tiktok','connect','social_account',$1,$2)", [accountId, JSON.stringify({ scopes: tokens.scopes })]);
  return { platform: "tiktok", accountId, label: `@${handle}`, scopes: tokens.scopes, refreshExpiresAt: tokens.refreshExpiresAt };
}

export async function completeGoogleSignIn(db: pg.ClientBase, cfg: GoogleAuthConfig, code: string, verifier: string, key: Buffer, keyId: string): Promise<ConnectResult> {
  const tokens = await exchangeGoogleCode(cfg, code, verifier);
  if (!tokens.refreshToken) throw new Error("Google returned no refresh token. Remove the app at myaccount.google.com/permissions and sign in again.");
  const ch = await new YouTubeClient(tokens.accessToken, { fetchImpl: cfg.fetchImpl }).myChannel();
  const accountId: string = (await db.query(
    `INSERT INTO social_accounts (platform, platform_account_id, handle, display_name, account_type) VALUES ('youtube',$1,$2,$3,'creator')
     ON CONFLICT (platform, platform_account_id) DO UPDATE SET handle=EXCLUDED.handle, display_name=EXCLUDED.display_name RETURNING id`,
    [ch.id, ch.customUrl ?? ch.id, ch.title],
  )).rows[0].id;
  for (const provider of ["youtube_data", "youtube_analytics"]) {
    const id = await ensureIntegration(db, accountId, provider, provider === "youtube_data" ? "v3" : "v2");
    await saveTokens(db, id, tokens, key, keyId);
  }
  await db.query("INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('oauth:google','connect','social_account',$1,$2)", [accountId, JSON.stringify({ scopes: tokens.scopes })]);
  return { platform: "youtube", accountId, label: ch.title, scopes: tokens.scopes, refreshExpiresAt: tokens.refreshExpiresAt };
}

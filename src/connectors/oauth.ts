/**
 * OAuth helpers shared by TikTok (Login Kit, desktop PKCE) and Google (YouTube) plus encrypted token storage.
 */
import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";
import { decryptSecret, encryptSecret } from "../security/crypto.js";

export interface TokenSet {
  accessToken: string;
  refreshToken?: string;
  accessExpiresAt: Date;
  refreshExpiresAt?: Date | null;
  scopes: string[];
  /** platform user id (TikTok open_id, YouTube channel id) */
  subject?: string;
}

const VERIFIER_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";

export function makeCodeVerifier(length = 64): string {
  if (length < 43 || length > 128) throw new Error("PKCE verifier must be 43-128 chars");
  const bytes = randomBytes(length);
  return Array.from(bytes, (b) => VERIFIER_CHARS[b % VERIFIER_CHARS.length]).join("");
}

/** TikTok desktop Login Kit documents a HEX-encoded SHA-256 challenge. */
export function tiktokCodeChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("hex");
}

/** RFC 7636 S256 challenge (base64url), used for Google. */
export function rfc7636Challenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

export function makeState(): string {
  return randomBytes(24).toString("base64url");
}

/** True when the token should be refreshed now (expired or within `skewMs` of expiry). */
export function needsRefresh(t: Pick<TokenSet, "accessExpiresAt">, now = new Date(), skewMs = 5 * 60_000): boolean {
  return t.accessExpiresAt.getTime() - skewMs <= now.getTime();
}

const aad = (integrationId: string, field: string) => `platform_integrations:${integrationId}:${field}`;

/** Store tokens encrypted (AES-256-GCM, bound to the integration row). */
export async function saveTokens(db: pg.ClientBase, integrationId: string, t: TokenSet, key: Buffer, keyId: string): Promise<void> {
  await db.query(
    `UPDATE platform_integrations SET access_token_enc=$2, refresh_token_enc=$3, token_key_id=$4, access_expires_at=$5,
       refresh_expires_at=$6, last_refreshed_at=now(), status='active', consecutive_failures=0, last_error=NULL WHERE id=$1`,
    [
      integrationId, encryptSecret(t.accessToken, key, aad(integrationId, "access")),
      t.refreshToken ? encryptSecret(t.refreshToken, key, aad(integrationId, "refresh")) : null,
      keyId, t.accessExpiresAt, t.refreshExpiresAt ?? null,
    ],
  );
  await db.query("DELETE FROM integration_permissions WHERE integration_id=$1", [integrationId]);
  for (const s of t.scopes) {
    await db.query("INSERT INTO integration_permissions (integration_id, scope, granted) VALUES ($1,$2,true)", [integrationId, s]);
  }
}

export async function loadTokens(db: pg.ClientBase, integrationId: string, key: Buffer): Promise<TokenSet | null> {
  const r = await db.query(
    `SELECT access_token_enc, refresh_token_enc, access_expires_at, refresh_expires_at,
            COALESCE((SELECT array_agg(scope) FROM integration_permissions WHERE integration_id=$1 AND granted), '{}') AS scopes
     FROM platform_integrations WHERE id=$1`,
    [integrationId],
  );
  const row = r.rows[0];
  if (!row?.access_token_enc) return null;
  return {
    accessToken: decryptSecret(row.access_token_enc, key, aad(integrationId, "access")),
    refreshToken: row.refresh_token_enc ? decryptSecret(row.refresh_token_enc, key, aad(integrationId, "refresh")) : undefined,
    accessExpiresAt: row.access_expires_at,
    refreshExpiresAt: row.refresh_expires_at,
    scopes: row.scopes,
  };
}

/** Find or create the integration row for an account + provider; returns its id. */
export async function ensureIntegration(db: pg.ClientBase, socialAccountId: string, provider: string, apiVersion: string): Promise<string> {
  const r = await db.query(
    `INSERT INTO platform_integrations (social_account_id, provider, status, api_version) VALUES ($1,$2,'pending_review',$3)
     ON CONFLICT (social_account_id, provider) DO UPDATE SET api_version=EXCLUDED.api_version RETURNING id`,
    [socialAccountId, provider, apiVersion],
  );
  return r.rows[0].id;
}

/** Mark an integration as needing the owner to sign in again, and raise a deduplicated alert. */
export async function markReauthRequired(db: pg.ClientBase, integrationId: string, reason: string): Promise<void> {
  await db.query("UPDATE platform_integrations SET status='expired', last_error=$2, consecutive_failures=consecutive_failures+1 WHERE id=$1", [integrationId, reason]);
  const key = `reauth:${integrationId}`;
  const recent = await db.query("SELECT 1 FROM alerts WHERE dedupe_key=$1 AND fired_at > now() - interval '12 hours' AND acknowledged_at IS NULL", [key]);
  if (!recent.rowCount) {
    await db.query(
      "INSERT INTO alerts (severity, title, body, subject_type, subject_id, dedupe_key) VALUES ('critical',$1,$2,'platform_integration',$3,$4)",
      ["Sign-in expired: reconnect the account", JSON.stringify({ reason }), integrationId, key],
    );
  }
}

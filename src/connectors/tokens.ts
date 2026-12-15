/** Returns a usable access token for an integration, refreshing (and re-persisting) it when near expiry. */
import type pg from "pg";
import { ApiError } from "./http.ts";
import { type TokenSet, loadTokens, markReauthRequired, needsRefresh, saveTokens } from "./oauth.ts";

export async function freshAccessToken(
  db: pg.ClientBase,
  integrationId: string,
  key: Buffer,
  keyId: string,
  refresh: (refreshToken: string) => Promise<TokenSet>,
  now = new Date(),
): Promise<TokenSet> {
  const current = await loadTokens(db, integrationId, key);
  if (!current) throw new Error("Not connected yet: run the sign-in command for this platform first");
  if (!needsRefresh(current, now)) return current;
  if (!current.refreshToken || (current.refreshExpiresAt && current.refreshExpiresAt <= now)) {
    await markReauthRequired(db, integrationId, "refresh token missing or expired");
    throw new Error("Sign-in expired: run the sign-in command again");
  }
  try {
    const next = await refresh(current.refreshToken);
    // Google omits refresh_token on refresh; TikTok may rotate it. Keep whichever is current.
    const merged: TokenSet = {
      ...next,
      refreshToken: next.refreshToken ?? current.refreshToken,
      refreshExpiresAt: next.refreshExpiresAt ?? current.refreshExpiresAt,
      scopes: next.scopes.length ? next.scopes : current.scopes,
    };
    await saveTokens(db, integrationId, merged, key, keyId);
    return merged;
  } catch (e) {
    if (e instanceof ApiError && e.kind === "auth") {
      await markReauthRequired(db, integrationId, `${e.code ?? "auth"}: refresh rejected`);
      throw new Error("Sign-in expired or revoked: run the sign-in command again");
    }
    throw e;
  }
}

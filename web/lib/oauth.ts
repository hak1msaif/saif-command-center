import "server-only";
import { tiktokAuthorizeUrl } from "../../src/connectors/tiktok";
import { googleAuthorizeUrl } from "../../src/connectors/youtube";

export type Provider = "tiktok" | "google";
export const PROVIDERS: Provider[] = ["tiktok", "google"];
export const FLOW_COOKIE = "saif_oauth";

export function baseUrl(): string {
  return (process.env.PUBLIC_BASE_URL || "https://app.closingsaif.com").replace(/\/$/, "");
}

/** Hosted redirect URIs. These must be registered exactly in the TikTok and Google developer consoles. */
export function redirectUri(p: Provider): string {
  return `${baseUrl()}/api/auth/${p}/callback`;
}

export function tiktokConfig() {
  const clientKey = process.env.TIKTOK_CLIENT_KEY, clientSecret = process.env.TIKTOK_CLIENT_SECRET;
  if (!clientKey || !clientSecret) return null;
  return { clientKey, clientSecret, redirectUri: redirectUri("tiktok") };
}

export function googleConfig() {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID, clientSecret = process.env.GOOGLE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret, redirectUri: redirectUri("google") };
}

/** `publish` adds the posting permission (TikTok video.publish, YouTube upload). */
export function authorizeUrl(p: Provider, verifier: string, publish = false): { url: string; state: string } | null {
  if (p === "tiktok") { const c = tiktokConfig(); return c ? tiktokAuthorizeUrl(c, verifier, undefined, publish) : null; }
  const c = googleConfig();
  return c ? googleAuthorizeUrl(c, verifier, undefined, publish) : null;
}

/** Wires the publishing queue to real platforms and the bucket (used by the worker). */
import type pg from "pg";
import { freshAccessToken } from "../connectors/tokens.ts";
import { TIKTOK_PUBLISH_SCOPE, type TikTokAuthConfig, refreshTikTokToken } from "../connectors/tiktok.ts";
import { GOOGLE_UPLOAD_SCOPE, type GoogleAuthConfig, refreshGoogleToken } from "../connectors/youtube.ts";
import { type StorageClient, keyFromUri, presign } from "../storage/s3.ts";
import { InstagramPublisher, TikTokPublisher, YouTubePublisher } from "./platforms.ts";
import type { Platform, PublishDeps } from "./queue.ts";

export interface PlatformConfig {
  s3: StorageClient;
  instagram: { token: string; igUserId: string; appSecret?: string } | null;
  tokenKey: () => Buffer;
  tokenKeyId: string;
  tiktok: TikTokAuthConfig;
  google: GoogleAuthConfig;
}

const NAME: Record<Platform, string> = { instagram: "Instagram", tiktok: "TikTok", youtube: "YouTube" };

/** The connected integration for an account, and whether its sign-in includes the posting permission. */
export async function postingAccess(db: pg.Pool | pg.ClientBase, accountId: string, platform: "tiktok" | "youtube") {
  const provider = platform === "tiktok" ? "tiktok_display" : "youtube_data";
  const scope = platform === "tiktok" ? TIKTOK_PUBLISH_SCOPE : GOOGLE_UPLOAD_SCOPE;
  return (await db.query(
    `SELECT i.id, i.status::text AS status,
            EXISTS (SELECT 1 FROM integration_permissions p WHERE p.integration_id = i.id AND p.scope = $3 AND p.granted) AS can_post
       FROM platform_integrations i WHERE i.social_account_id = $1 AND i.provider = $2 AND i.access_token_enc IS NOT NULL`,
    [accountId, provider, scope])).rows[0] as { id: string; status: string; can_post: boolean } | undefined;
}

export function platformDeps(cfg: PlatformConfig): PublishDeps {
  return {
    async publisherFor(db, platform, account) {
      if (platform === "instagram") {
        if (!cfg.instagram) return { hold: "Instagram isn't connected (no access token on the server)" };
        return { publisher: new InstagramPublisher(cfg.instagram) };
      }
      const row = await postingAccess(db, account.id, platform);
      if (!row) return { hold: `${NAME[platform]} isn't connected; connect it on Integrations` };
      if (row.status === "expired") return { hold: `${NAME[platform]} sign-in expired; reconnect it on Integrations` };
      if (!row.can_post) return { hold: `${NAME[platform]} posting permission isn't granted yet; press "Allow posting" on Integrations` };
      const refresh = platform === "tiktok" ? (rt: string) => refreshTikTokToken(cfg.tiktok, rt) : (rt: string) => refreshGoogleToken(cfg.google, rt);
      const t = await freshAccessToken(db, row.id, cfg.tokenKey(), cfg.tokenKeyId, refresh);
      return { publisher: platform === "tiktok" ? new TikTokPublisher({ token: t.accessToken, handle: account.handle }) : new YouTubePublisher({ token: t.accessToken }) };
    },
    video(asset) {
      const key = keyFromUri(cfg.s3.cfg, asset.storage_uri);
      if (!key || !asset.bytes) return null;
      return {
        size: asset.bytes, mime: asset.mime_type,
        url: (expiresIn) => presign(cfg.s3.cfg, { method: "GET", key, raw: true, expiresIn }),
        range: (start, end) => cfg.s3.getRange(key, start, end, true),
        stream: async () => {
          const res = await cfg.s3.get(key, true);
          if (!res?.body) throw new Error("File not in the bucket");
          return res.body;
        },
      };
    },
  };
}

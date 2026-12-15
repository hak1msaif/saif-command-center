import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cacheThumbnails } from "../../src/media/thumbnails.ts";
import { freshDb } from "./helpers.ts";

let db: pg.Client;
beforeAll(async () => {
  db = await freshDb();
  const a = (await db.query("INSERT INTO social_accounts (platform, platform_account_id, handle) VALUES ('instagram','1','h') RETURNING id")).rows[0].id;
  for (const [id, url, days] of [["ok", "https://cdn.example/ok.jpg", 1], ["html", "https://cdn.example/page", 2], ["gone", "https://cdn.example/404.jpg", 3], ["none", null, 4]] as const) {
    await db.query("INSERT INTO publications (social_account_id, platform, platform_media_id, media_kind, thumbnail_url, published_at) VALUES ($1,'instagram',$2,'reel',$3, now() - make_interval(days => $4))", [a, id, url, days]);
  }
});
afterAll(async () => { await db?.end(); });

const fake = async (u: string) => {
  if (u.endsWith("ok.jpg")) return new Response(new Uint8Array([0xff, 0xd8, 0xff, 1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
  if (u.endsWith("page")) return new Response("<html>", { headers: { "content-type": "text/html" } });
  return new Response("nope", { status: 404 });
};

describe("cacheThumbnails", () => {
  it("stores images, refuses non-images, records failures, and doesn't refetch", async () => {
    const now = new Date();
    const s = await cacheThumbnails(db, { fetchImpl: fake, now });
    expect(s).toMatchObject({ candidates: 3, stored: 1 });
    expect(s.thumbnailFailures.join(" ")).toMatch(/content-type text\/html/);
    expect(s.thumbnailFailures.join(" ")).toMatch(/HTTP 404/);
    const row = (await db.query("SELECT c.byte_size, c.content_type FROM thumbnail_cache c JOIN publications p ON p.id=c.publication_id WHERE p.platform_media_id='ok'")).rows[0];
    expect(row).toEqual({ byte_size: 6, content_type: "image/jpeg" });
    expect((await cacheThumbnails(db, { fetchImpl: fake, now })).candidates).toBe(0);
    expect((await cacheThumbnails(db, { fetchImpl: fake, now: new Date(now.getTime() + 2 * 86_400_000) })).candidates).toBe(2);
  });
});

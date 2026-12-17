import { describe, expect, it } from "vitest";
import { InstagramPublisher, TikTokPublisher, YouTubePublisher, type VideoSource, tiktokChunks } from "../../src/publishing/platforms.ts";

type Call = { url: string; method: string; headers: Record<string, string>; body: string | Uint8Array | null };

function fake(handler: (c: Call) => Response | Promise<Response> | "network") {
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL, init: RequestInit = {}) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers as Record<string, string>) ?? {})) headers[k.toLowerCase()] = v;
    const body = init.body == null ? null : typeof init.body === "string" ? init.body : init.body instanceof Uint8Array ? init.body : "[stream]";
    const c = { url: String(input), method: init.method ?? "GET", headers, body };
    calls.push(c);
    const r = await handler(c);
    if (r === "network") throw new Error("socket hang up");
    return r;
  }) as typeof fetch;
  return { calls, fetchImpl };
}

const json = (b: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json", ...headers } });

const video = (size = 1000): VideoSource => ({
  size, mime: "video/mp4", url: (s) => `https://bucket.test/v.mp4?exp=${s}`,
  range: async (a, b) => new Uint8Array(b - a + 1).fill(1),
  stream: async () => new ReadableStream({ start(c) { c.enqueue(new Uint8Array(size)); c.close(); } }),
});

describe("Instagram", () => {
  it("creates a Reels container from a link, then publishes once it's ready", async () => {
    const f = fake((c) => {
      if (c.url.endsWith("/1784/media") && c.method === "POST") return json({ id: "cont1" });
      if (c.url.includes("/cont1?") ) return json({ status_code: "FINISHED" });
      if (c.url.endsWith("/1784/media_publish")) return json({ id: "media9" });
      if (c.url.includes("/media9?")) return json({ permalink: "https://www.instagram.com/reel/abc/", timestamp: "2026-12-17T15:00:00+0000" });
      return json({ error: { message: "unexpected" } }, 400);
    });
    const p = new InstagramPublisher({ token: "EAAtoken", igUserId: "1784", appSecret: "sec", fetchImpl: f.fetchImpl });
    const s = await p.start({ caption: "Hello #saif", options: { shareToFeed: true, trial: "MANUAL" }, containerId: null }, video());
    expect(s).toEqual({ kind: "processing", containerId: "cont1", note: "Instagram is downloading the video" });
    const form = new URLSearchParams(f.calls[0]!.body as string);
    expect(Object.fromEntries(form)).toMatchObject({ media_type: "REELS", caption: "Hello #saif", share_to_feed: "true", trial_params: '{"graduation_strategy":"MANUAL"}' });
    expect(form.get("video_url")).toBe("https://bucket.test/v.mp4?exp=21600");
    expect(form.get("appsecret_proof")).toMatch(/^[0-9a-f]{64}$/);
    const r = await p.poll({ caption: "", options: {}, containerId: "cont1" });
    expect(r).toMatchObject({ kind: "published", mediaId: "media9", permalink: "https://www.instagram.com/reel/abc/" });
    expect(f.calls.filter((c) => c.url.endsWith("media_publish"))).toHaveLength(1);
  });

  it("never repeats a publish whose answer was lost", async () => {
    const f = fake((c) => (c.url.includes("media_publish") ? "network" : json({ status_code: "FINISHED" })));
    const p = new InstagramPublisher({ token: "EAAtoken", igUserId: "1784", fetchImpl: f.fetchImpl });
    const r = await p.poll({ caption: "", options: {}, containerId: "cont1" });
    expect(r.kind).toBe("uncertain");
    expect(f.calls.filter((c) => c.url.includes("media_publish"))).toHaveLength(1);
  });

  it("tells rate limits (try later) apart from a refused video", async () => {
    const limited = fake(() => json({ error: { code: 4, message: "Application request limit reached" } }, 400));
    expect((await new InstagramPublisher({ token: "EAA", igUserId: "1", fetchImpl: limited.fetchImpl }).start({ caption: "", options: {}, containerId: null }, video())).kind).toBe("retry");
    const bad = fake(() => json({ error: { code: 100, message: "Invalid parameter", error_user_msg: "The video is too long" } }, 400));
    const r = await new InstagramPublisher({ token: "EAA", igUserId: "1", fetchImpl: bad.fetchImpl }).start({ caption: "", options: {}, containerId: null }, video());
    expect(r).toEqual({ kind: "failed", error: "Instagram refused the video: The video is too long" });
    const err = fake(() => json({ status_code: "ERROR", status: "Error: unsupported codec" }));
    expect((await new InstagramPublisher({ token: "EAA", igUserId: "1", fetchImpl: err.fetchImpl }).poll({ caption: "", options: {}, containerId: "c" })).kind).toBe("failed");
  });
});

describe("TikTok", () => {
  it("splits files by TikTok's chunk rules", () => {
    const MB = 1024 * 1024;
    expect(tiktokChunks(3 * MB)).toEqual({ chunkSize: 3 * MB, count: 1 });
    expect(tiktokChunks(64 * MB)).toEqual({ chunkSize: 64 * MB, count: 1 });
    expect(tiktokChunks(100 * MB)).toEqual({ chunkSize: 32 * MB, count: 3 }); // last chunk 36 MB
  });

  const creator = { data: { creator_nickname: "Hakim", creator_username: "hak1m", privacy_level_options: ["PUBLIC_TO_EVERYONE", "SELF_ONLY"], comment_disabled: false, duet_disabled: true, stitch_disabled: false, max_video_post_duration_sec: 600 }, error: { code: "ok" } };

  it("checks the creator, posts with the chosen settings, uploads chunks with ranges, then reads the status", async () => {
    const size = 100 * 1024 * 1024;
    const f = fake((c) => {
      if (c.url.endsWith("/creator_info/query/")) return json(creator);
      if (c.url.endsWith("/video/init/")) return json({ data: { publish_id: "pub1", upload_url: "https://upload.tiktok.test/u1" }, error: { code: "ok" } });
      if (c.url.startsWith("https://upload.tiktok.test")) return new Response(null, { status: 206 });
      if (c.url.endsWith("/status/fetch/")) return json({ data: { status: "PUBLISH_COMPLETE", publicaly_available_post_id: [7412] }, error: { code: "ok" } });
      return json({}, 500);
    });
    const p = new TikTokPublisher({ token: "act", handle: "hak1m", fetchImpl: f.fetchImpl });
    const opts = { privacy: "PUBLIC_TO_EVERYONE", allowComment: true, allowDuet: true, allowStitch: false, commercial: true, yourBrand: true, musicConsent: true };
    const s = await p.start({ caption: "Caption", options: opts, containerId: null }, video(size));
    expect(s).toMatchObject({ kind: "processing", containerId: "pub1" });
    const init = JSON.parse(f.calls[1]!.body as string);
    // Duet is off because the creator disabled it, whatever was chosen.
    expect(init.post_info).toMatchObject({ title: "Caption", privacy_level: "PUBLIC_TO_EVERYONE", disable_comment: false, disable_duet: true, disable_stitch: true, brand_organic_toggle: true, brand_content_toggle: false });
    expect(init.source_info).toEqual({ source: "FILE_UPLOAD", video_size: size, chunk_size: 32 * 1024 * 1024, total_chunk_count: 3 });
    const puts = f.calls.filter((c) => c.method === "PUT");
    expect(puts.map((c) => c.headers["content-range"])).toEqual([
      `bytes 0-33554431/${size}`, `bytes 33554432-67108863/${size}`, `bytes 67108864-${size - 1}/${size}`,
    ]);
    const r = await p.poll({ caption: "", options: {}, containerId: "pub1" });
    expect(r).toEqual({ kind: "published", mediaId: "7412", permalink: "https://www.tiktok.com/@hak1m/video/7412" });
  });

  it("refuses a privacy level TikTok doesn't offer the account any more", async () => {
    const f = fake(() => json(creator));
    const r = await new TikTokPublisher({ token: "t", fetchImpl: f.fetchImpl }).start({ caption: "", options: { privacy: "FOLLOWER_OF_CREATOR", musicConsent: true }, containerId: null }, video());
    expect(r.kind).toBe("failed");
    expect(f.calls).toHaveLength(1);
  });

  it("reports TikTok's failure reason", async () => {
    const f = fake(() => json({ data: { status: "FAILED", fail_reason: "duration_check_failed" }, error: { code: "ok" } }));
    expect(await new TikTokPublisher({ token: "t", fetchImpl: f.fetchImpl }).poll({ caption: "", options: {}, containerId: "p" }))
      .toEqual({ kind: "failed", error: "TikTok couldn't post the video: duration_check_failed" });
  });
});

describe("YouTube", () => {
  it("opens a resumable upload with the metadata and sends the file", async () => {
    const f = fake((c) => {
      if (c.method === "POST") return new Response("", { status: 200, headers: { location: "https://upload.youtube.test/s1" } });
      return json({ id: "vid123" });
    });
    const r = await new YouTubePublisher({ token: "ya29", fetchImpl: f.fetchImpl }).start(
      { caption: "Description", options: { title: "Title", privacy: "public", madeForKids: false }, containerId: null }, video(5000));
    expect(r).toEqual({ kind: "published", mediaId: "vid123", permalink: "https://youtu.be/vid123" });
    const meta = JSON.parse(f.calls[0]!.body as string);
    expect(meta).toEqual({ snippet: { title: "Title", description: "Description", categoryId: "22" }, status: { privacyStatus: "public", selfDeclaredMadeForKids: false } });
    expect(f.calls[0]!.headers["x-upload-content-length"]).toBe("5000");
    expect(f.calls[1]).toMatchObject({ method: "PUT", url: "https://upload.youtube.test/s1" });
  });

  it("treats a cut-off upload as 'check first', never a blind retry", async () => {
    const f = fake((c) => (c.method === "POST" ? new Response("", { status: 200, headers: { location: "https://upload.youtube.test/s1" } }) : "network"));
    const r = await new YouTubePublisher({ token: "t", fetchImpl: f.fetchImpl }).start({ caption: "", options: { title: "T" }, containerId: null }, video());
    expect(r.kind).toBe("uncertain");
  });
});

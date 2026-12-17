/**
 * The platform side of publishing: Instagram Reels (Content Publishing API), TikTok Direct Post (Content Posting API)
 * and YouTube uploads (Data API resumable upload).
 *
 * Every call here is made once, never retried inside: the queue decides what happens next from the result, because
 * a blind retry of a publish call could post the same video twice. Each result says whether anything may have gone out:
 *   processing → the platform is still working on it; poll again later
 *   published  → it's live (or, on an unaudited TikTok app, visible to the account only)
 *   retry      → nothing went out; safe to try again later
 *   failed     → nothing went out, and trying again won't help without a change
 *   uncertain  → a publish call was sent but its answer was lost: a person checks the platform before anything else happens
 */
import { createHmac } from "node:crypto";
import type { FetchLike } from "../connectors/http.ts";
import { GRAPH_VERSION } from "../connectors/instagram.ts";
import { redact } from "../security/crypto.ts";

export type StepResult =
  | { kind: "processing"; containerId: string; note?: string }
  | { kind: "published"; mediaId: string; permalink: string | null; publishedAt?: Date }
  | { kind: "retry"; error: string }
  | { kind: "failed"; error: string }
  | { kind: "uncertain"; error: string };

/** The finished edit in the bucket, as the publisher needs it. */
export interface VideoSource {
  size: number;
  mime: string;
  /** A presigned GET link the platform can download from. */
  url: (expiresInSeconds: number) => string;
  /** Bytes [start, end], inclusive. */
  range: (start: number, end: number) => Promise<Uint8Array>;
  /** The whole file as a stream. */
  stream: () => Promise<ReadableStream<Uint8Array>>;
}

export interface JobInput {
  caption: string;
  options: Record<string, unknown>;
  containerId: string | null;
}

const TIMEOUT_MS = 60_000;

async function call(fetchImpl: FetchLike, url: string, init: RequestInit & { duplex?: string }, timeoutMs = TIMEOUT_MS):
  Promise<{ ok: true; status: number; body: unknown; headers: Headers } | { ok: false; network: true; error: string }> {
  try {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
    const text = await res.text();
    let body: unknown = text;
    try { body = text ? JSON.parse(text) : {}; } catch { /* keep text */ }
    return { ok: true, status: res.status, body, headers: res.headers };
  } catch (e) {
    return { ok: false, network: true, error: redact((e as Error).message) };
  }
}

const short = (v: unknown) => redact(typeof v === "string" ? v : JSON.stringify(v)).slice(0, 400);

// ---------------------------------------------------------------------------------------------------------- Instagram

export interface IgOptions { shareToFeed?: boolean; trial?: "MANUAL" | "SS_PERFORMANCE" | null }

/** Graph error codes that mean "try later" (rate limits, temporary issues). Nothing was posted when these come back. */
const IG_TRANSIENT = new Set([1, 2, 4, 17, 32, 341, 613, 9007]);

export class InstagramPublisher {
  private readonly base: string;
  constructor(private readonly o: { token: string; igUserId: string; appSecret?: string; fetchImpl?: FetchLike; version?: string }) {
    const facebook = !o.token.startsWith("IG");
    this.base = `${facebook ? "https://graph.facebook.com" : "https://graph.instagram.com"}/${o.version ?? GRAPH_VERSION}`;
  }

  private params(extra: Record<string, string>): URLSearchParams {
    const p = new URLSearchParams(extra);
    p.set("access_token", this.o.token);
    if (this.o.appSecret && !this.o.token.startsWith("IG")) p.set("appsecret_proof", createHmac("sha256", this.o.appSecret).update(this.o.token).digest("hex"));
    return p;
  }

  private igError(r: { status: number; body: unknown }): { code: number | null; message: string } {
    const e = (r.body as { error?: { code?: number; message?: string; error_user_msg?: string } })?.error;
    return { code: e?.code ?? null, message: short(e?.error_user_msg ?? e?.message ?? r.body) };
  }

  private async get(path: string, fields: string) {
    return call(this.o.fetchImpl ?? fetch, `${this.base}/${path}?${this.params({ fields })}`, { method: "GET" });
  }

  private async post(path: string, form: Record<string, string>) {
    return call(this.o.fetchImpl ?? fetch, `${this.base}/${path}`, {
      method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: this.params(form).toString(),
    });
  }

  /** Step 1: a Reels container that Instagram fills by downloading the video from a short-lived link. Nothing is posted yet. */
  async start(job: JobInput, video: VideoSource): Promise<StepResult> {
    const o = job.options as IgOptions;
    const form: Record<string, string> = {
      media_type: "REELS", video_url: video.url(6 * 3600), caption: job.caption, share_to_feed: o.shareToFeed === false ? "false" : "true",
    };
    if (o.trial) form.trial_params = JSON.stringify({ graduation_strategy: o.trial });
    const r = await this.post(`${this.o.igUserId}/media`, form);
    if (!r.ok) return { kind: "retry", error: `Instagram didn't answer: ${r.error}` };
    const id = (r.body as { id?: string })?.id;
    if (r.status < 300 && id) return { kind: "processing", containerId: id, note: "Instagram is downloading the video" };
    const e = this.igError(r);
    return r.status >= 500 || (e.code !== null && IG_TRANSIENT.has(e.code))
      ? { kind: "retry", error: `Instagram: ${e.message}` } : { kind: "failed", error: `Instagram refused the video: ${e.message}` };
  }

  /** Step 2: once the container is ready, publish it. The publish call is the one moment a post can go out. */
  async poll(job: JobInput): Promise<StepResult> {
    if (!job.containerId) return { kind: "retry", error: "No container yet" };
    const s = await this.get(job.containerId, "status_code,status");
    if (!s.ok) return { kind: "processing", containerId: job.containerId, note: "Couldn't check the container; will check again" };
    const code = (s.body as { status_code?: string })?.status_code;
    if (s.status >= 400 || !code) return { kind: "processing", containerId: job.containerId, note: `Status check failed: ${this.igError(s).message}` };
    if (code === "IN_PROGRESS") return { kind: "processing", containerId: job.containerId, note: "Instagram is processing the video" };
    if (code === "EXPIRED") return { kind: "retry", error: "Instagram's upload expired before it was published; a new one will be made" };
    if (code === "ERROR") return { kind: "failed", error: `Instagram couldn't process the video: ${short((s.body as { status?: string }).status ?? "unknown error")}` };
    if (code === "PUBLISHED") return { kind: "uncertain", error: "Instagram says this upload is already published; check the profile and record the post" };
    if (code !== "FINISHED") return { kind: "processing", containerId: job.containerId, note: `Instagram status ${code}` };

    const p = await this.post(`${this.o.igUserId}/media_publish`, { creation_id: job.containerId });
    if (!p.ok) return { kind: "uncertain", error: `The publish request was sent but no answer came back (${p.error}). Check Instagram before trying again.` };
    const mediaId = (p.body as { id?: string })?.id;
    if (!mediaId) {
      if (p.status >= 500) return { kind: "uncertain", error: `Instagram answered ${p.status} to the publish request. Check Instagram before trying again.` };
      const e = this.igError(p);
      return e.code !== null && IG_TRANSIENT.has(e.code) ? { kind: "retry", error: `Instagram: ${e.message}` } : { kind: "failed", error: `Instagram refused to publish: ${e.message}` };
    }
    const info = await this.get(mediaId, "permalink,timestamp");
    const b = (info.ok ? info.body : {}) as { permalink?: string; timestamp?: string };
    return { kind: "published", mediaId, permalink: b.permalink ?? null, publishedAt: b.timestamp ? new Date(b.timestamp) : new Date() };
  }
}

// ---------------------------------------------------------------------------------------------------------- TikTok

const TT_API = "https://open.tiktokapis.com";
export const TT_PRIVACY = ["PUBLIC_TO_EVERYONE", "MUTUAL_FOLLOW_FRIENDS", "FOLLOWER_OF_CREATOR", "SELF_ONLY"] as const;
export type TtPrivacy = (typeof TT_PRIVACY)[number];

export interface TtOptions {
  privacy?: TtPrivacy | null;
  allowComment?: boolean;
  allowDuet?: boolean;
  allowStitch?: boolean;
  commercial?: boolean;
  yourBrand?: boolean;
  brandedContent?: boolean;
  musicConsent?: boolean;
  aigc?: boolean;
}

export interface CreatorInfo {
  nickname: string;
  username: string;
  avatarUrl: string | null;
  privacyOptions: string[];
  commentDisabled: boolean;
  duetDisabled: boolean;
  stitchDisabled: boolean;
  maxDurationSec: number | null;
}

/** Chunks for FILE_UPLOAD: one piece up to 64 MB, else 32 MB pieces with the remainder added to the last (TikTok's rules). */
export function tiktokChunks(size: number): { chunkSize: number; count: number } {
  const MB = 1024 * 1024;
  if (size <= 64 * MB) return { chunkSize: size, count: 1 };
  const chunkSize = 32 * MB;
  return { chunkSize, count: Math.floor(size / chunkSize) };
}

const ttCode = (b: unknown) => (b as { error?: { code?: string; message?: string } })?.error;

export class TikTokPublisher {
  constructor(private readonly o: { token: string; handle?: string; fetchImpl?: FetchLike }) {}

  private post(path: string, body: unknown) {
    return call(this.o.fetchImpl ?? fetch, `${TT_API}${path}`, {
      method: "POST", headers: { authorization: `Bearer ${this.o.token}`, "content-type": "application/json; charset=UTF-8" }, body: JSON.stringify(body),
    });
  }

  /** Who the post will go to and what they may choose. Shown on the posting panel and checked again right before posting. */
  async creatorInfo(): Promise<CreatorInfo> {
    const r = await this.post("/v2/post/publish/creator_info/query/", {});
    if (!r.ok) throw new Error(`TikTok didn't answer: ${r.error}`);
    const err = ttCode(r.body);
    if (r.status >= 400 || (err?.code && err.code !== "ok")) throw new Error(`TikTok: ${err?.code ?? r.status} ${short(err?.message ?? "")}`.trim());
    const d = (r.body as { data?: Record<string, unknown> }).data ?? {};
    return {
      nickname: String(d.creator_nickname ?? ""), username: String(d.creator_username ?? ""),
      avatarUrl: typeof d.creator_avatar_url === "string" ? d.creator_avatar_url : null,
      privacyOptions: Array.isArray(d.privacy_level_options) ? d.privacy_level_options.map(String) : [],
      commentDisabled: d.comment_disabled === true, duetDisabled: d.duet_disabled === true, stitchDisabled: d.stitch_disabled === true,
      maxDurationSec: typeof d.max_video_post_duration_sec === "number" ? d.max_video_post_duration_sec : null,
    };
  }

  /** Init a Direct Post, then send the file in chunks. The post only exists once the last chunk arrives, so failures here are safe to retry. */
  async start(job: JobInput, video: VideoSource): Promise<StepResult> {
    const o = job.options as TtOptions;
    let creator: CreatorInfo;
    try { creator = await this.creatorInfo(); } catch (e) { return { kind: "retry", error: (e as Error).message }; }
    if (!o.privacy || !creator.privacyOptions.includes(o.privacy)) {
      return { kind: "failed", error: `The chosen privacy level isn't one TikTok offers this account now (${creator.privacyOptions.join(", ") || "none"}); edit and approve again` };
    }
    if (o.commercial && o.brandedContent && o.privacy === "SELF_ONLY") return { kind: "failed", error: "Branded content can't be posted as private (TikTok rule)" };
    const { chunkSize, count } = tiktokChunks(video.size);
    const init = await this.post("/v2/post/publish/video/init/", {
      post_info: {
        title: job.caption.slice(0, 2200), privacy_level: o.privacy,
        disable_comment: !o.allowComment || creator.commentDisabled, disable_duet: !o.allowDuet || creator.duetDisabled,
        disable_stitch: !o.allowStitch || creator.stitchDisabled,
        brand_content_toggle: !!(o.commercial && o.brandedContent), brand_organic_toggle: !!(o.commercial && o.yourBrand),
        ...(o.aigc ? { is_aigc: true } : {}),
      },
      source_info: { source: "FILE_UPLOAD", video_size: video.size, chunk_size: chunkSize, total_chunk_count: count },
    });
    if (!init.ok) return { kind: "retry", error: `TikTok didn't answer: ${init.error}` };
    const err = ttCode(init.body);
    const data = (init.body as { data?: { publish_id?: string; upload_url?: string } }).data;
    if (init.status >= 400 || (err?.code && err.code !== "ok") || !data?.publish_id || !data.upload_url) {
      const code = err?.code ?? String(init.status);
      const transient = init.status >= 500 || code === "rate_limit_exceeded" || code === "internal_error";
      return { kind: transient ? "retry" : "failed", error: `TikTok: ${code} ${short(err?.message ?? "")}`.trim() };
    }
    for (let i = 0; i < count; i++) {
      const start = i * chunkSize;
      const end = i === count - 1 ? video.size - 1 : start + chunkSize - 1;
      let bytes: Uint8Array;
      try { bytes = await video.range(start, end); } catch (e) { return { kind: "retry", error: `Couldn't read the video from storage: ${(e as Error).message}` }; }
      const put = await call(this.o.fetchImpl ?? fetch, data.upload_url, {
        method: "PUT", body: bytes as unknown as BodyInit,
        headers: { "content-type": video.mime, "content-length": String(bytes.length), "content-range": `bytes ${start}-${end}/${video.size}` },
      }, 10 * 60_000);
      if (!put.ok) return { kind: "retry", error: `Upload to TikTok stopped at part ${i + 1} of ${count}: ${put.error}` };
      if (put.status >= 400) return { kind: "retry", error: `TikTok refused part ${i + 1} of ${count} (${put.status})` };
    }
    return { kind: "processing", containerId: data.publish_id, note: "TikTok is processing the video" };
  }

  async poll(job: JobInput): Promise<StepResult> {
    if (!job.containerId) return { kind: "retry", error: "No TikTok publish id yet" };
    const r = await this.post("/v2/post/publish/status/fetch/", { publish_id: job.containerId });
    if (!r.ok || r.status >= 500) return { kind: "processing", containerId: job.containerId, note: "Couldn't check TikTok; will check again" };
    const d = (r.body as { data?: { status?: string; fail_reason?: string; publicaly_available_post_id?: Array<string | number> } }).data;
    switch (d?.status) {
      case "PUBLISH_COMPLETE": {
        const id = d.publicaly_available_post_id?.[0];
        return {
          kind: "published", mediaId: id ? String(id) : `publish:${job.containerId}`,
          permalink: id && this.o.handle ? `https://www.tiktok.com/@${this.o.handle}/video/${id}` : null,
        };
      }
      case "FAILED": return { kind: "failed", error: `TikTok couldn't post the video: ${d.fail_reason ?? "no reason given"}` };
      case "SEND_TO_USER_INBOX": return { kind: "uncertain", error: "TikTok sent the video to the app's inbox instead of posting it; finish it in the TikTok app" };
      default: return { kind: "processing", containerId: job.containerId, note: `TikTok: ${d?.status ?? "processing"}` };
    }
  }
}

// ---------------------------------------------------------------------------------------------------------- YouTube

export interface YtOptions { title?: string; privacy?: "public" | "unlisted" | "private"; madeForKids?: boolean; syntheticMedia?: boolean }

export class YouTubePublisher {
  constructor(private readonly o: { token: string; fetchImpl?: FetchLike }) {}

  /** Resumable upload in one go: the video exists on YouTube once the last byte arrives, and the answer carries its id. */
  async start(job: JobInput, video: VideoSource): Promise<StepResult> {
    const o = job.options as YtOptions;
    const meta = {
      snippet: { title: String(o.title ?? "").slice(0, 100), description: job.caption.slice(0, 5000), categoryId: "22" },
      status: { privacyStatus: o.privacy ?? "private", selfDeclaredMadeForKids: o.madeForKids === true, ...(o.syntheticMedia ? { containsSyntheticMedia: true } : {}) },
    };
    const f = this.o.fetchImpl ?? fetch;
    const init = await call(f, "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status", {
      method: "POST", body: JSON.stringify(meta),
      headers: {
        authorization: `Bearer ${this.o.token}`, "content-type": "application/json; charset=UTF-8",
        "x-upload-content-length": String(video.size), "x-upload-content-type": video.mime,
      },
    });
    if (!init.ok) return { kind: "retry", error: `YouTube didn't answer: ${init.error}` };
    const location = init.headers.get("location");
    if (init.status >= 400 || !location) {
      const e = (init.body as { error?: { message?: string; errors?: Array<{ reason?: string }> } })?.error;
      const reason = e?.errors?.[0]?.reason ?? String(init.status);
      const transient = init.status >= 500 || reason === "rateLimitExceeded" || reason === "backendError";
      return { kind: transient ? "retry" : "failed", error: `YouTube: ${reason} ${short(e?.message ?? "")}`.trim() };
    }
    let body: ReadableStream<Uint8Array>;
    try { body = await video.stream(); } catch (e) { return { kind: "retry", error: `Couldn't read the video from storage: ${(e as Error).message}` }; }
    const put = await call(f, location, {
      method: "PUT", body: body as unknown as BodyInit, duplex: "half",
      headers: { authorization: `Bearer ${this.o.token}`, "content-type": video.mime, "content-length": String(video.size) },
    }, 6 * 3600_000);
    if (!put.ok) return { kind: "uncertain", error: `The upload to YouTube was cut off (${put.error}). Check YouTube Studio before trying again.` };
    const id = (put.body as { id?: string })?.id;
    if (put.status < 300 && id) return { kind: "published", mediaId: id, permalink: `https://youtu.be/${id}` };
    if (put.status >= 500) return { kind: "uncertain", error: `YouTube answered ${put.status} after the upload. Check YouTube Studio before trying again.` };
    return { kind: "failed", error: `YouTube refused the upload (${put.status}): ${short(put.body)}` };
  }

  async poll(): Promise<StepResult> {
    return { kind: "retry", error: "YouTube uploads finish in one step" };
  }
}

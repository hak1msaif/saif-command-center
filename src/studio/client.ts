import { signedHeaders } from "./signing.ts";

/** Minimal signed HTTP client for SAIF Studio (contract v1.0). Every call has a hard timeout so the worker can't stall. */
export interface StudioConfig { baseUrl: string; secret: string; timeoutMs?: number; fetchImpl?: typeof fetch }

export interface StudioResponse { status: number; body: unknown }

export class StudioClient {
  constructor(private cfg: StudioConfig) {
    if (!/^https?:\/\//.test(cfg.baseUrl)) throw new Error("STUDIO_BASE_URL must be an http(s) URL");
    if (!cfg.secret || cfg.secret.length < 16) throw new Error("STUDIO_OUTBOUND_SECRET must be at least 16 characters");
  }

  private async call(method: "GET" | "POST", path: string, body?: unknown, idempotencyKey?: string): Promise<StudioResponse> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const headers: Record<string, string> = signedHeaders(this.cfg.secret, raw);
    if (idempotencyKey) headers["Idempotency-Key"] = idempotencyKey;
    const res = await (this.cfg.fetchImpl ?? fetch)(this.cfg.baseUrl.replace(/\/$/, "") + path, {
      method, headers, body: method === "POST" ? raw : undefined, signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 15_000),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try { parsed = text ? JSON.parse(text) : null; } catch { /* keep text */ }
    return { status: res.status, body: parsed };
  }

  /** A queued outbox call: POST with its stored body and idempotency key. */
  post(path: string, body: unknown, idempotencyKey: string) { return this.call("POST", path, body, idempotencyKey); }
  getJob(jobId: string) { return this.call("GET", `/v1/jobs/${encodeURIComponent(jobId)}`); }
  downloadLink(renderId: string) { return this.call("GET", `/v1/renders/${encodeURIComponent(renderId)}/download`); }
}

export function studioFromEnv(env: NodeJS.ProcessEnv = process.env, fetchImpl?: typeof fetch): StudioClient | null {
  if (!env.STUDIO_BASE_URL || !env.STUDIO_OUTBOUND_SECRET) return null;
  return new StudioClient({ baseUrl: env.STUDIO_BASE_URL, secret: env.STUDIO_OUTBOUND_SECRET, fetchImpl });
}

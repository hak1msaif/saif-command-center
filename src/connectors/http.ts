/**
 * Small HTTP layer shared by connectors: JSON fetch with retry/backoff, timeouts and secret-safe errors.
 * `fetchImpl` is injectable so connectors are tested against recorded/fake responses without network.
 */
import { redact } from "../security/crypto.js";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface RetryPolicy {
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
}

export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 4, baseDelayMs: 1_000, maxDelayMs: 30_000 };

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: number | string | undefined,
    readonly kind: "auth" | "rate_limit" | "permission" | "invalid_param" | "transient" | "other",
    readonly body?: unknown,
  ) {
    super(message);
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Remove query-string secrets from a URL before it appears in an error or a log. */
export function safeUrl(url: string): string {
  const u = new URL(url);
  for (const k of ["access_token", "client_secret", "appsecret_proof", "input_token", "fb_exchange_token", "refresh_token", "code"]) {
    if (u.searchParams.has(k)) u.searchParams.set(k, "[REDACTED]");
  }
  return u.toString();
}

export async function fetchJson<T>(
  fetchImpl: FetchLike,
  url: string,
  init: RequestInit,
  classify: (status: number, body: unknown) => ApiError | null,
  retry: RetryPolicy = DEFAULT_RETRY,
  onResponse?: (res: Response) => void,
  sleeper: (ms: number) => Promise<void> = sleep,
): Promise<T> {
  let last: ApiError | undefined;
  for (let attempt = 1; attempt <= retry.maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch (e) {
      last = new ApiError(`network error on ${safeUrl(url)}: ${(e as Error).message}`, 0, undefined, "transient");
      await sleeper(Math.min(retry.maxDelayMs, retry.baseDelayMs * 2 ** (attempt - 1)));
      continue;
    }
    onResponse?.(res);
    const text = await res.text();
    let body: unknown = text;
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      /* keep raw text */
    }
    const err = classify(res.status, body);
    if (!err) return body as T;
    last = err;
    if (err.kind !== "transient" && err.kind !== "rate_limit") throw err;
    const retryAfter = Number(res.headers.get("retry-after"));
    const delay = Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : retry.baseDelayMs * 2 ** (attempt - 1);
    if (attempt < retry.maxAttempts) await sleeper(Math.min(retry.maxDelayMs, delay));
  }
  throw last ?? new ApiError(`request failed: ${safeUrl(url)}`, 0, undefined, "other");
}

export function describe(err: unknown): string {
  if (err instanceof ApiError) return `${err.kind} (${err.status}/${err.code ?? "-"}): ${redact(err.message)}`;
  return redact(String((err as Error)?.message ?? err));
}

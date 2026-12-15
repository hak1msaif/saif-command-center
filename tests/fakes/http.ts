/** Fake fetch that records method, URL, headers and body for assertions. */
export interface Recorded { url: URL; method: string; headers: Record<string, string>; body: string | undefined }
export type Handler = (req: Recorded, n: number) => { status?: number; body: unknown; headers?: Record<string, string> } | undefined;

export function recordingFetch(handler: Handler) {
  const calls: Recorded[] = [];
  const impl = async (u: string, init?: RequestInit) => {
    const req: Recorded = {
      url: new URL(u), method: init?.method ?? "GET", headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: init?.body === undefined || init?.body === null ? undefined : String(init.body),
    };
    calls.push(req);
    const r = handler(req, calls.length) ?? { status: 404, body: { error: { code: "not_found", message: `no route ${req.url.pathname}` } } };
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  };
  return { impl, calls };
}

export const noSleep = async () => {};

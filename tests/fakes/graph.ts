/** Minimal fake Graph API: routes by path, records requests (with secrets) for assertions. */
export interface FakeRoute {
  match: (url: URL) => boolean;
  respond: (url: URL, n: number) => { status?: number; body: unknown; headers?: Record<string, string> };
}

export function fakeFetch(routes: FakeRoute[]) {
  const calls: URL[] = [];
  const counts = new Map<FakeRoute, number>();
  const impl = async (u: string) => {
    const url = new URL(u);
    calls.push(url);
    const route = routes.find((r) => r.match(url));
    if (!route) return new Response(JSON.stringify({ error: { message: `no route ${url.pathname}`, code: 100 } }), { status: 400 });
    const n = (counts.get(route) ?? 0) + 1;
    counts.set(route, n);
    const r = route.respond(url, n);
    return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: r.headers });
  };
  return { impl, calls };
}

export const path = (p: string | RegExp) => (u: URL) => (typeof p === "string" ? u.pathname.endsWith(p) : p.test(u.pathname));

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import pg from "pg";

/**
 * Minimal production web process. It serves a health check (used by Caddy, Docker and the
 * deploy workflow) and a placeholder home page until the Next.js dashboard replaces it.
 * The Instagram OAuth callback path is reserved so the redirect URI registered with Meta
 * already resolves; the token exchange is wired up with the Instagram connector.
 */
export function createApp(pool: pg.Pool | null) {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      if (url.pathname === "/healthz") {
        let db = "not_configured";
        if (pool) {
          await pool.query("SELECT 1");
          db = "ok";
        }
        return send(res, 200, "application/json", JSON.stringify({ status: "ok", db, version: process.env.APP_VERSION ?? "dev" }));
      }
      if (url.pathname === "/api/auth/instagram/callback") {
        return send(res, 503, "text/plain; charset=utf-8", "Instagram connection is not switched on yet.");
      }
      if (url.pathname === "/") {
        return send(res, 200, "text/html; charset=utf-8", PLACEHOLDER);
      }
      return send(res, 404, "text/plain; charset=utf-8", "Not found");
    } catch (err) {
      console.error(`request ${url.pathname} failed: ${(err as Error).message}`);
      return send(res, 503, "application/json", JSON.stringify({ status: "error" }));
    }
  });
}

function send(res: ServerResponse, status: number, type: string, body: string) {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(body);
}

const PLACEHOLDER = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>SAIF Command Center</title><meta name="robots" content="noindex">
<style>body{font-family:system-ui,sans-serif;background:#0b0b0c;color:#eee;display:grid;place-items:center;min-height:100vh;margin:0}main{text-align:center}p{color:#999}</style>
</head><body><main><h1>SAIF Command Center</h1><p>Server is live. The dashboard is on its way.</p></main></body></html>`;

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const port = Number(process.env.PORT ?? 3000);
  const pool = process.env.DATABASE_URL ? new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 5 }) : null;
  const server = createApp(pool);
  server.listen(port, () => console.log(`listening on :${port}`));
  const stop = () => server.close(() => void (pool ? pool.end() : undefined));
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

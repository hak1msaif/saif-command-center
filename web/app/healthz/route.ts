import { db } from "../../lib/db";

export const dynamic = "force-dynamic";

/** Health check for Caddy, Docker and the deploy workflow. Reveals nothing beyond up/down. */
export async function GET() {
  let dbStatus = "not_configured";
  if (process.env.DATABASE_URL) {
    try {
      await db().query("SELECT 1");
      dbStatus = "ok";
    } catch {
      return Response.json({ status: "error", db: "unreachable" }, { status: 503, headers: { "cache-control": "no-store" } });
    }
  }
  return Response.json({ status: "ok", db: dbStatus, version: process.env.APP_VERSION ?? "dev" }, { headers: { "cache-control": "no-store" } });
}

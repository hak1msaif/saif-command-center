import { type NextRequest, NextResponse } from "next/server";

const COOKIE = "saif_session";

/** Fast gate: no session cookie → login page. Real validation and role checks happen server-side (lib/session.ts). */
export function proxy(req: NextRequest) {
  if (!req.cookies.get(COOKIE)?.value) {
    const url = req.nextUrl.clone();
    // The AI-chat consent page brings the owner back after signing in.
    const next = req.nextUrl.pathname === "/oauth/authorize" ? `${req.nextUrl.pathname}${req.nextUrl.search}` : null;
    url.pathname = "/login";
    url.search = next ? `?next=${encodeURIComponent(next)}` : "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!login|about|privacy|terms|healthz|api/auth|api/studio/events|api/mcp|api/oauth|\\.well-known|_next/static|_next/image|favicon.ico|sw\\.js|manifest\\.webmanifest|icons/|tiktok[A-Za-z0-9]+\\.txt).*)"],
};

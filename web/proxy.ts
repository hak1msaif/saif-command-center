import { type NextRequest, NextResponse } from "next/server";

const COOKIE = "saif_session";

/** Fast gate: no session cookie → login page. Real validation and role checks happen server-side (lib/session.ts). */
export function proxy(req: NextRequest) {
  if (!req.cookies.get(COOKIE)?.value) {
    const url = req.nextUrl.clone();
    url.pathname = "/login";
    url.search = "";
    return NextResponse.redirect(url);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!login|healthz|api/auth|api/studio/events|_next/static|_next/image|favicon.ico).*)"],
};

import "server-only";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, type Role, type SessionUser, hasRole, sessionUser } from "../../src/auth/auth";
import { db } from "./db";

export async function currentUser(): Promise<SessionUser | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  return sessionUser(db(), token);
}

/** Server-side RBAC gate for pages and actions: redirects to login, or to / when the role is too low. */
export async function requireUser(min: Role = "viewer"): Promise<SessionUser> {
  const u = await currentUser();
  if (!u) redirect("/login");
  if (!hasRole(u.role, min)) redirect("/?denied=1");
  return u;
}

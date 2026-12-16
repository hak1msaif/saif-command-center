"use server";
import { cookies, headers } from "next/headers";
import { redirect } from "next/navigation";
import { SESSION_COOKIE, login, logout } from "../../../src/auth/auth";
import { db } from "../../lib/db";
import { safeNext } from "../../lib/safe-next";

export interface LoginState { error?: string; email?: string }

export async function signIn(_prev: LoginState, form: FormData): Promise<LoginState> {
  const email = String(form.get("email") ?? "").slice(0, 200);
  const password = String(form.get("password") ?? "").slice(0, 500);
  if (!email || !password) return { error: "Enter your email and password.", email };
  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || null;
  const r = await login(db(), email, password, { ip: ip && /^[0-9a-f.:]+$/i.test(ip) ? ip : null, userAgent: h.get("user-agent") });
  if (!r.ok) return { error: r.reason === "locked" ? "Too many attempts. Try again in 15 minutes." : "Email or password is incorrect.", email };
  (await cookies()).set(SESSION_COOKIE, r.token, {
    httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", expires: r.expiresAt,
  });
  redirect(safeNext(form.get("next")) ?? "/founder");
}

export async function signOut(): Promise<void> {
  const jar = await cookies();
  await logout(db(), jar.get(SESSION_COOKIE)?.value);
  jar.delete(SESSION_COOKIE);
  redirect("/login");
}

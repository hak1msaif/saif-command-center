/**
 * Dashboard authentication core (no framework imports, shared by the web app and CLI):
 * scrypt password hashes, opaque session tokens (only SHA-256 stored), lockout after repeated failures,
 * and role ranking for RBAC. Self-contained on purpose: the web app imports this file directly.
 */
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import type pg from "pg";

export type Role = "owner" | "admin" | "editor" | "analyst" | "viewer";
const RANK: Record<Role, number> = { viewer: 1, analyst: 2, editor: 3, admin: 4, owner: 5 };
export const hasRole = (role: Role, min: Role) => RANK[role] >= RANK[min];

export const SESSION_COOKIE = "saif_session";
export const SESSION_TTL_MS = 12 * 3_600_000;
export const LOCKOUT = { failures: 8, windowMin: 15 };
export const MIN_PASSWORD_LENGTH = 12;

const SCRYPT = { N: 2 ** 15, r: 8, p: 1, keylen: 64, maxmem: 128 * 2 ** 20 };

function scrypt(password: string, salt: Buffer, o = SCRYPT): Promise<Buffer> {
  return new Promise((res, rej) =>
    scryptCb(password.normalize("NFKC"), salt, o.keylen, { N: o.N, r: o.r, p: o.p, maxmem: o.maxmem }, (e, k) => (e ? rej(e) : res(k))),
  );
}

export async function hashPassword(password: string): Promise<string> {
  if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  const salt = randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$${SCRYPT.N}$${SCRYPT.r}$${SCRYPT.p}$${salt.toString("base64")}$${key.toString("base64")}`;
}

export async function verifyPassword(password: string, stored: string | null | undefined): Promise<boolean> {
  const parts = stored?.split("$");
  if (!parts || parts.length !== 6 || parts[0] !== "scrypt") {
    // Burn comparable time so unknown users aren't distinguishable by timing.
    await scrypt(password, randomBytes(16));
    return false;
  }
  const [, n, r, p, salt, hash] = parts as [string, string, string, string, string, string];
  const expected = Buffer.from(hash, "base64");
  const got = await scrypt(password, Buffer.from(salt, "base64"), { ...SCRYPT, N: Number(n), r: Number(r), p: Number(p), keylen: expected.length });
  return got.length === expected.length && timingSafeEqual(got, expected);
}

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

type Db = pg.ClientBase | pg.Pool;

export interface SessionUser { id: string; email: string; displayName: string; role: Role; sessionId: string }

export type LoginResult = { ok: true; token: string; expiresAt: Date; user: SessionUser } | { ok: false; reason: "invalid" | "locked" };

export async function login(db: Db, email: string, password: string, meta: { ip?: string | null; userAgent?: string | null } = {}, now = new Date()): Promise<LoginResult> {
  const e = email.trim().toLowerCase();
  const recent = await db.query(
    "SELECT count(*)::int AS n FROM login_attempts WHERE email=$1 AND NOT succeeded AND at > $2::timestamptz - make_interval(mins => $3)",
    [e, now, LOCKOUT.windowMin],
  );
  if (recent.rows[0].n >= LOCKOUT.failures) return { ok: false, reason: "locked" };
  const u = (await db.query("SELECT id, email::text, display_name, role::text, password_hash FROM app_users WHERE email=$1 AND is_active", [e])).rows[0];
  const ok = await verifyPassword(password, u?.password_hash);
  await db.query("INSERT INTO login_attempts (email, ip, succeeded, at) VALUES ($1,$2,$3,$4)", [e, meta.ip ?? null, ok, now]);
  if (!ok || !u) return { ok: false, reason: "invalid" };
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
  const s = await db.query(
    "INSERT INTO app_sessions (token_hash, user_id, expires_at, ip, user_agent, created_at, last_seen_at) VALUES ($1,$2,$3,$4,$5,$6,$6) RETURNING id",
    [sha256(token), u.id, expiresAt, meta.ip ?? null, meta.userAgent?.slice(0, 300) ?? null, now],
  );
  await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1,'login','app_user',$2,$3)", [u.id, u.id, JSON.stringify({ ip: meta.ip ?? null })]);
  return { ok: true, token, expiresAt, user: { id: u.id, email: u.email, displayName: u.display_name, role: u.role, sessionId: s.rows[0].id } };
}

export async function sessionUser(db: Db, token: string | undefined, now = new Date()): Promise<SessionUser | null> {
  if (!token || token.length > 100) return null;
  const r = await db.query(
    `UPDATE app_sessions s SET last_seen_at=$2 FROM app_users u
     WHERE s.token_hash=$1 AND s.user_id=u.id AND s.revoked_at IS NULL AND s.expires_at > $2 AND u.is_active
     RETURNING s.id AS session_id, u.id, u.email::text AS email, u.display_name, u.role::text AS role`,
    [sha256(token), now],
  );
  const row = r.rows[0];
  return row ? { id: row.id, email: row.email, displayName: row.display_name, role: row.role, sessionId: row.session_id } : null;
}

export async function logout(db: Db, token: string | undefined): Promise<void> {
  if (token) await db.query("UPDATE app_sessions SET revoked_at=now() WHERE token_hash=$1 AND revoked_at IS NULL", [sha256(token)]);
}

/** Create the single owner account, or reset its password (revoking all of its sessions). */
export async function upsertOwner(db: pg.ClientBase, email: string, displayName: string, password: string): Promise<string> {
  const hash = await hashPassword(password);
  const e = email.trim().toLowerCase();
  const existing = (await db.query("SELECT id, email::text AS email FROM app_users WHERE role='owner'")).rows[0];
  if (existing && existing.email !== e) throw new Error("An owner account already exists with a different email");
  const r = await db.query(
    `INSERT INTO app_users (email, display_name, role, password_hash, password_changed_at) VALUES ($1,$2,'owner',$3,now())
     ON CONFLICT (email) DO UPDATE SET password_hash=EXCLUDED.password_hash, password_changed_at=now(), display_name=EXCLUDED.display_name
     RETURNING id`,
    [e, displayName, hash],
  );
  await db.query("UPDATE app_sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [r.rows[0].id]);
  await db.query("INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('cli:owner','set_owner_password','app_user',$1,'{}')", [r.rows[0].id]);
  return r.rows[0].id;
}

import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { LOCKOUT, hasRole, hashPassword, login, logout, sessionUser, upsertOwner, verifyPassword } from "../../src/auth/auth.ts";
import { expectDbError, freshDb } from "./helpers.ts";

let db: pg.Client;
const PW = "correct horse battery staple";

beforeAll(async () => { db = await freshDb(); });
afterAll(async () => { await db?.end(); });

describe("passwords", () => {
  it("hashes with scrypt and verifies", async () => {
    const h = await hashPassword(PW);
    expect(h).toMatch(/^scrypt\$32768\$8\$1\$/);
    expect(await verifyPassword(PW, h)).toBe(true);
    expect(await verifyPassword("wrong password!!", h)).toBe(false);
    expect(await verifyPassword(PW, null)).toBe(false);
    await expect(hashPassword("short")).rejects.toThrow(/at least/);
  });
  it("ranks roles", () => {
    expect(hasRole("owner", "admin")).toBe(true);
    expect(hasRole("editor", "admin")).toBe(false);
  });
});

describe("owner + sessions", () => {
  it("allows a single owner", async () => {
    await upsertOwner(db, "Owner@Example.com", "Owner", PW);
    await expect(upsertOwner(db, "other@example.com", "X", PW)).rejects.toThrow(/already exists/);
    await expectDbError(db.query("INSERT INTO app_users (email, display_name, role) VALUES ('b@example.com','B','owner')"), /app_users_single_owner/);
  });

  it("logs in, resolves the session, and logs out", async () => {
    const r = await login(db, "owner@example.com", PW, { ip: "203.0.113.5" });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    const stored = (await db.query("SELECT token_hash FROM app_sessions")).rows[0].token_hash;
    expect(stored).not.toBe(r.token);
    expect((await sessionUser(db, r.token))?.role).toBe("owner");
    expect(await sessionUser(db, r.token, new Date(Date.now() + 13 * 3_600_000))).toBeNull();
    await logout(db, r.token);
    expect(await sessionUser(db, r.token)).toBeNull();
  });

  it("password reset revokes existing sessions", async () => {
    const r = await login(db, "owner@example.com", PW);
    if (!r.ok) throw new Error("login failed");
    await upsertOwner(db, "owner@example.com", "Owner", `${PW} 2`);
    expect(await sessionUser(db, r.token)).toBeNull();
  });

  it("locks out after repeated failures, even with the right password", async () => {
    const t = new Date();
    for (let i = 0; i < LOCKOUT.failures; i++) expect((await login(db, "owner@example.com", "nope nope nope", {}, t)).ok).toBe(false);
    expect(await login(db, "owner@example.com", `${PW} 2`, {}, t)).toEqual({ ok: false, reason: "locked" });
    const later = new Date(t.getTime() + (LOCKOUT.windowMin + 1) * 60_000);
    expect((await login(db, "owner@example.com", `${PW} 2`, {}, later)).ok).toBe(true);
  });
});

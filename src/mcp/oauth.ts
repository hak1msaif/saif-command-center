import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type pg from "pg";

/**
 * The Command Center as its own OAuth 2.1 authorization server for MCP clients (Hakim's Claude and ChatGPT chats).
 * Public clients only, PKCE S256 required, tokens bound to the MCP endpoint (RFC 8707), refresh tokens rotate and a reused
 * one revokes the whole connection. Only the owner can approve a connection. Tokens are stored as SHA-256 hashes.
 */
type Db = pg.Pool | pg.PoolClient | pg.Client;

export const SCOPES = ["saif:read", "saif:propose"] as const;
export type Scope = (typeof SCOPES)[number];
export const SCOPE_TEXT: Record<Scope, string> = {
  "saif:read": "Read content, scripts, briefs, brand knowledge you approved for AI chats, War Room conversations, and analytics for your own accounts (views, audience, follower growth, Trial Reels)",
  "saif:propose": "Submit drafts (War Room messages, script drafts, creative assignments) that wait for your approval",
};
export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 86400;
const CODE_TTL_S = 120;
const MAX_CLIENTS = 500;

export class OAuthError extends Error {
  constructor(readonly error: string, message: string, readonly status = 400) { super(message); }
  body() { return { error: this.error, error_description: this.message }; }
}

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const b64url = (b: Buffer) => b.toString("base64url");
const secret = (prefix: string) => `${prefix}_${b64url(randomBytes(32))}`;

export function endpoints(base: string) {
  const issuer = base.replace(/\/$/, "");
  return {
    issuer,
    resource: `${issuer}/api/mcp`,
    resourceMetadata: `${issuer}/.well-known/oauth-protected-resource/api/mcp`,
    authorize: `${issuer}/oauth/authorize`,
    token: `${issuer}/api/oauth/token`,
    register: `${issuer}/api/oauth/register`,
  };
}

export function authServerMetadata(base: string) {
  const e = endpoints(base);
  return {
    issuer: e.issuer,
    authorization_endpoint: e.authorize,
    token_endpoint: e.token,
    registration_endpoint: e.register,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [...SCOPES],
    authorization_response_iss_parameter_supported: true,
    service_documentation: `${e.issuer}/settings`,
  };
}

export function protectedResourceMetadata(base: string) {
  const e = endpoints(base);
  return { resource: e.resource, authorization_servers: [e.issuer], scopes_supported: [...SCOPES], bearer_methods_supported: ["header"], resource_name: "SAIF Command Center" };
}

// ---------------------------------------------------------------- redirect URIs

const LOOPBACK = /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/callback$/;
const CHATGPT_CALLBACK = /^https:\/\/chatgpt\.com\/connector\/oauth\/[A-Za-z0-9_-]{1,128}$/;
const EXACT = new Set(["https://claude.ai/api/mcp/auth_callback", "https://chatgpt.com/connector_platform_oauth_redirect"]);

/** Only Claude (web, desktop, mobile), Claude Code's loopback redirect, and ChatGPT may connect. */
export function allowedRedirect(uri: string): boolean {
  return EXACT.has(uri) || CHATGPT_CALLBACK.test(uri) || LOOPBACK.test(uri);
}

/** Exact match, except loopback redirects match on any port (RFC 8252 7.3). */
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  if (!LOOPBACK.test(uri)) return false;
  const strip = (u: string) => u.replace(/:\d{1,5}\//, "/");
  return registered.some((r) => LOOPBACK.test(r) && strip(r) === strip(uri));
}

/** Who is asking, from the redirect host: shown on the consent screen and in Settings. */
export function clientApp(redirectUris: string[]): string {
  const u = redirectUris[0] ?? "";
  if (u.startsWith("https://claude.ai/")) return "Claude";
  if (u.startsWith("https://chatgpt.com/")) return "ChatGPT";
  if (LOOPBACK.test(u)) return "Claude Code (on a computer)";
  return "Unknown app";
}

// ---------------------------------------------------------------- registration (RFC 7591)

export async function registerClient(db: Db, body: unknown) {
  const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const uris = b.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 5 || !uris.every((u) => typeof u === "string")) {
    throw new OAuthError("invalid_redirect_uri", "redirect_uris must list 1 to 5 URIs");
  }
  const bad = (uris as string[]).filter((u) => !allowedRedirect(u));
  if (bad.length) throw new OAuthError("invalid_redirect_uri", "Only Claude and ChatGPT can connect to this Command Center");
  const auth = b.token_endpoint_auth_method ?? "none";
  if (auth !== "none") throw new OAuthError("invalid_client_metadata", "Only public clients (token_endpoint_auth_method none) are supported");
  const grants = (b.grant_types ?? ["authorization_code", "refresh_token"]) as unknown;
  if (!Array.isArray(grants) || grants.some((g) => g !== "authorization_code" && g !== "refresh_token")) {
    throw new OAuthError("invalid_client_metadata", "Only authorization_code and refresh_token grants are supported");
  }
  const types = (b.response_types ?? ["code"]) as unknown;
  if (!Array.isArray(types) || types.some((t) => t !== "code")) throw new OAuthError("invalid_client_metadata", "Only the code response type is supported");
  const name = (typeof b.client_name === "string" && b.client_name.trim() ? b.client_name.trim() : clientApp(uris as string[])).slice(0, 120);

  // Registrations nobody finished are dropped after a day, so the open endpoint can't fill the table.
  await db.query(
    `DELETE FROM mcp_clients c WHERE c.created_at < now() - interval '1 day'
       AND NOT EXISTS (SELECT 1 FROM mcp_grants g WHERE g.client_id = c.client_id)
       AND NOT EXISTS (SELECT 1 FROM mcp_auth_codes a WHERE a.client_id = c.client_id)`);
  const n = (await db.query("SELECT count(*)::int AS n FROM mcp_clients")).rows[0].n as number;
  if (n >= MAX_CLIENTS) throw new OAuthError("temporarily_unavailable", "Too many pending registrations; try again tomorrow", 503);

  const clientId = `saif_client_${b64url(randomBytes(18))}`;
  const row = (await db.query("INSERT INTO mcp_clients (client_id, client_name, redirect_uris) VALUES ($1, $2, $3) RETURNING created_at",
    [clientId, name, uris])).rows[0];
  await db.query("INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('mcp', 'mcp_client_registered', 'mcp_client', $1, $2)",
    [clientId, JSON.stringify({ client_name: name, app: clientApp(uris as string[]) })]);
  return {
    client_id: clientId, client_id_issued_at: Math.floor(new Date(row.created_at).getTime() / 1000), client_name: name,
    redirect_uris: uris, grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none",
  };
}

// ---------------------------------------------------------------- authorization request

export interface AuthorizeRequest {
  clientId: string; clientName: string; app: string; redirectUri: string; state: string | null;
  codeChallenge: string; scopes: Scope[]; resource: string;
}

/** Thrown before the redirect URI is trusted: show the error, never redirect. */
export class AuthorizePageError extends Error {}

const sameResource = (a: string, b: string) => {
  try {
    const x = new URL(a), y = new URL(b);
    const norm = (u: URL) => `${u.protocol.toLowerCase()}//${u.host.toLowerCase()}${u.pathname.replace(/\/$/, "")}`;
    return !x.hash && !x.search && norm(x) === norm(y);
  } catch { return false; }
};

export function parseScopes(raw: string | null | undefined): Scope[] {
  if (!raw) return [...SCOPES];
  const asked = raw.split(/\s+/).filter(Boolean);
  const out = SCOPES.filter((s) => asked.includes(s));
  return out.length ? out : ["saif:read"];
}

/**
 * Validates an authorization request. Problems with client_id or redirect_uri throw AuthorizePageError (shown on the
 * page). Problems after that throw OAuthError, which the caller sends back to the redirect URI.
 */
export async function validateAuthorize(db: Db, base: string, p: URLSearchParams): Promise<AuthorizeRequest> {
  const clientId = p.get("client_id") ?? "";
  const redirectUri = p.get("redirect_uri") ?? "";
  const client = clientId ? (await db.query("SELECT client_id, client_name, redirect_uris FROM mcp_clients WHERE client_id = $1", [clientId])).rows[0] : null;
  if (!client) throw new AuthorizePageError("This app isn't registered. Remove the connector in your AI app and add it again.");
  if (!redirectUri || !redirectMatches(client.redirect_uris, redirectUri)) throw new AuthorizePageError("The app sent a return address it didn't register.");
  const e = endpoints(base);
  if (p.get("response_type") !== "code") throw new OAuthError("unsupported_response_type", "Only response_type=code is supported");
  const challenge = p.get("code_challenge") ?? "";
  if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) throw new OAuthError("invalid_request", "PKCE with S256 is required");
  const resource = p.get("resource") ?? e.resource;
  if (!sameResource(resource, e.resource)) throw new OAuthError("invalid_target", "Tokens can only be issued for this Command Center's MCP endpoint");
  return {
    clientId, clientName: client.client_name, app: clientApp(client.redirect_uris), redirectUri, state: p.get("state"),
    codeChallenge: challenge, scopes: parseScopes(p.get("scope")), resource: e.resource,
  };
}

export function redirectWith(uri: string, params: Record<string, string | null | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v != null) u.searchParams.set(k, v);
  return u.toString();
}

/** The owner approved: issue a single-use code. */
export async function issueCode(db: Db, user: { id: string; role: string }, req: AuthorizeRequest, scopes: Scope[]): Promise<string> {
  if (user.role !== "owner") throw new OAuthError("access_denied", "Only the owner can connect AI chats");
  const granted = scopes.filter((s) => req.scopes.includes(s));
  if (!granted.includes("saif:read")) granted.unshift("saif:read");
  const code = secret("saif_code");
  await db.query(
    `INSERT INTO mcp_auth_codes (code_sha256, client_id, user_id, redirect_uri, code_challenge, scopes, resource, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
    [sha256(code), req.clientId, user.id, req.redirectUri, req.codeChallenge, granted, req.resource, CODE_TTL_S]);
  return code;
}

// ---------------------------------------------------------------- token endpoint

async function issueTokens(db: Db, grantId: string, scopes: string[]) {
  const access = secret("saif_at"), refresh = secret("saif_rt");
  await db.query(
    `INSERT INTO mcp_tokens (token_sha256, grant_id, kind, expires_at) VALUES
       ($1, $3, 'access', now() + make_interval(secs => $4)), ($2, $3, 'refresh', now() + make_interval(secs => $5))`,
    [sha256(access), sha256(refresh), grantId, ACCESS_TTL_S, REFRESH_TTL_S]);
  return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(" ") };
}

async function revokeGrantInternal(db: Db, grantId: string, reason: string) {
  const r = await db.query("UPDATE mcp_grants SET revoked_at = now(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL RETURNING client_id", [grantId, reason]);
  await db.query("DELETE FROM mcp_tokens WHERE grant_id = $1", [grantId]);
  if (r.rowCount) await db.query("INSERT INTO audit_log (actor_service, action, subject_type, subject_id, detail) VALUES ('mcp', 'mcp_connection_revoked', 'mcp_grant', $1, $2)",
    [grantId, JSON.stringify({ reason })]);
}

const pkceOk = (verifier: string, challenge: string) => {
  if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(b64url(createHash("sha256").update(verifier).digest())), b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** POST /api/oauth/token, form-encoded. Runs in one transaction (caller supplies a client). */
export async function tokenRequest(db: pg.PoolClient | pg.Client, base: string, form: URLSearchParams) {
  const grantType = form.get("grant_type");
  const clientId = form.get("client_id") ?? "";
  if (grantType === "authorization_code") {
    const code = form.get("code") ?? "";
    const row = (await db.query("SELECT * FROM mcp_auth_codes WHERE code_sha256 = $1 FOR UPDATE", [sha256(code)])).rows[0];
    if (!row) throw new OAuthError("invalid_grant", "Unknown authorization code");
    if (row.used_at) {
      if (row.grant_id) await revokeGrantInternal(db, row.grant_id, "authorization code used twice");
      throw new OAuthError("invalid_grant", "Authorization code already used");
    }
    if (new Date(row.expires_at) < new Date()) throw new OAuthError("invalid_grant", "Authorization code expired");
    if (row.client_id !== clientId) throw new OAuthError("invalid_grant", "Code was issued to another client");
    if (row.redirect_uri !== form.get("redirect_uri")) throw new OAuthError("invalid_grant", "redirect_uri doesn't match the authorization request");
    if (!pkceOk(form.get("code_verifier") ?? "", row.code_challenge)) throw new OAuthError("invalid_grant", "PKCE verification failed");
    const resource = form.get("resource");
    if (resource && !sameResource(resource, row.resource)) throw new OAuthError("invalid_target", "resource doesn't match the authorization request");
    const owner = (await db.query("SELECT role FROM app_users WHERE id = $1", [row.user_id])).rows[0];
    if (owner?.role !== "owner") throw new OAuthError("invalid_grant", "The approving user is no longer the owner");
    const grant = (await db.query("INSERT INTO mcp_grants (client_id, user_id, scopes, resource) VALUES ($1, $2, $3, $4) RETURNING id",
      [row.client_id, row.user_id, row.scopes, row.resource])).rows[0];
    await db.query("UPDATE mcp_auth_codes SET used_at = now(), grant_id = $2 WHERE code_sha256 = $1", [row.code_sha256, grant.id]);
    const client = (await db.query("SELECT client_name, redirect_uris FROM mcp_clients WHERE client_id = $1", [row.client_id])).rows[0];
    await db.query("INSERT INTO audit_log (actor_user_id, action, subject_type, subject_id, detail) VALUES ($1, 'mcp_connection_approved', 'mcp_grant', $2, $3)",
      [row.user_id, grant.id, JSON.stringify({ client_id: row.client_id, client_name: client.client_name, app: clientApp(client.redirect_uris), scopes: row.scopes })]);
    return issueTokens(db, grant.id, row.scopes);
  }
  if (grantType === "refresh_token") {
    const tok = (await db.query(
      `SELECT t.token_sha256, t.used_at, t.expires_at, g.id AS grant_id, g.client_id, g.scopes, g.revoked_at
       FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id WHERE t.token_sha256 = $1 AND t.kind = 'refresh' FOR UPDATE OF t`,
      [sha256(form.get("refresh_token") ?? "")])).rows[0];
    if (!tok || tok.revoked_at) throw new OAuthError("invalid_grant", "Refresh token is not valid; connect again");
    if (tok.client_id !== clientId) throw new OAuthError("invalid_grant", "Refresh token was issued to another client");
    if (tok.used_at) {
      await revokeGrantInternal(db, tok.grant_id, "refresh token reused");
      throw new OAuthError("invalid_grant", "Refresh token already used; the connection was revoked for safety");
    }
    if (new Date(tok.expires_at) < new Date()) throw new OAuthError("invalid_grant", "Refresh token expired; connect again");
    await db.query("UPDATE mcp_tokens SET used_at = now() WHERE token_sha256 = $1", [tok.token_sha256]);
    await db.query("DELETE FROM mcp_tokens WHERE grant_id = $1 AND kind = 'access' AND expires_at < now()", [tok.grant_id]);
    return issueTokens(db, tok.grant_id, tok.scopes);
  }
  throw new OAuthError("unsupported_grant_type", "Use authorization_code or refresh_token");
}

// ---------------------------------------------------------------- resource server

export interface McpPrincipal { grantId: string; clientId: string; clientName: string; app: string; userId: string; scopes: Scope[]; expiresAt: number }

/** Validates a bearer token for the MCP endpoint. Null means 401. */
export async function verifyAccessToken(db: Db, base: string, token: string): Promise<McpPrincipal | null> {
  if (!/^saif_at_[A-Za-z0-9_-]{43}$/.test(token)) return null;
  const r = (await db.query(
    `SELECT g.id, g.client_id, g.user_id, g.scopes, g.resource, g.last_used_at, t.expires_at, c.client_name, c.redirect_uris, u.role
     FROM mcp_tokens t JOIN mcp_grants g ON g.id = t.grant_id JOIN mcp_clients c ON c.client_id = g.client_id JOIN app_users u ON u.id = g.user_id
     WHERE t.token_sha256 = $1 AND t.kind = 'access' AND t.expires_at > now() AND g.revoked_at IS NULL`, [sha256(token)])).rows[0];
  if (!r || r.role !== "owner" || !sameResource(r.resource, endpoints(base).resource)) return null;
  if (!r.last_used_at || Date.now() - new Date(r.last_used_at).getTime() > 60_000) await db.query("UPDATE mcp_grants SET last_used_at = now() WHERE id = $1", [r.id]);
  return {
    grantId: r.id, clientId: r.client_id, clientName: r.client_name, app: clientApp(r.redirect_uris), userId: r.user_id,
    scopes: r.scopes, expiresAt: Math.floor(new Date(r.expires_at).getTime() / 1000),
  };
}

// ---------------------------------------------------------------- owner management

export async function listConnections(db: Db) {
  return (await db.query(
    `SELECT g.id, g.scopes, g.created_at AS "createdAt", g.last_used_at AS "lastUsedAt", c.client_name AS "clientName", c.redirect_uris AS "redirectUris",
            (SELECT count(*)::int FROM audit_log a WHERE a.action = 'mcp_tool_called' AND a.subject_id = g.id::text) AS calls
     FROM mcp_grants g JOIN mcp_clients c ON c.client_id = g.client_id WHERE g.revoked_at IS NULL ORDER BY g.created_at DESC`)).rows
    .map((r) => ({ ...r, app: clientApp(r.redirectUris) })) as Array<{ id: string; scopes: string[]; createdAt: Date; lastUsedAt: Date | null; clientName: string; app: string; calls: number }>;
}

export async function revokeConnection(db: Db, user: { id: string; role: string }, grantId: string) {
  if (user.role !== "owner") throw new OAuthError("access_denied", "Only the owner can disconnect AI chats");
  await revokeGrantInternal(db, grantId, "disconnected by the owner");
}

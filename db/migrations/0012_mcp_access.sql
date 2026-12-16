-- 0012: MCP access for Hakim's own AI chat apps (Claude, ChatGPT). OAuth 2.1 with PKCE; the Command Center is its own
-- authorization server. Only the owner can approve a connection. Tokens are stored as SHA-256 hashes, never in clear.
-- Chats can read; anything they write lands in mcp_proposals and does nothing until the owner approves it.
-- Additive only. Rollback: db/rollback/0012_mcp_access.down.sql.

CREATE TABLE mcp_clients (                      -- registered through RFC 7591 dynamic client registration
  client_id      text PRIMARY KEY,
  client_name    text NOT NULL CHECK (length(client_name) BETWEEN 1 AND 120),
  redirect_uris  text[] NOT NULL CHECK (cardinality(redirect_uris) BETWEEN 1 AND 5),
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE mcp_grants (                       -- one approved connection; revoking it kills all its tokens
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id     text NOT NULL REFERENCES mcp_clients(client_id),
  user_id       uuid NOT NULL REFERENCES app_users(id),
  scopes        text[] NOT NULL,
  resource      text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_used_at  timestamptz,
  revoked_at    timestamptz,
  revoked_reason text
);
CREATE INDEX mcp_grants_active_idx ON mcp_grants (created_at DESC) WHERE revoked_at IS NULL;

CREATE TABLE mcp_auth_codes (                   -- single use, 2 minutes
  code_sha256     text PRIMARY KEY,
  client_id       text NOT NULL REFERENCES mcp_clients(client_id),
  user_id         uuid NOT NULL REFERENCES app_users(id),
  redirect_uri    text NOT NULL,
  code_challenge  text NOT NULL,
  scopes          text[] NOT NULL,
  resource        text NOT NULL,
  expires_at      timestamptz NOT NULL,
  used_at         timestamptz,
  grant_id        uuid REFERENCES mcp_grants(id)   -- set on exchange; a replayed code revokes this grant
);

CREATE TABLE mcp_tokens (
  token_sha256  text PRIMARY KEY,
  grant_id      uuid NOT NULL REFERENCES mcp_grants(id),
  kind          text NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at    timestamptz NOT NULL,
  used_at       timestamptz,                    -- refresh tokens rotate: a second use revokes the whole grant
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mcp_tokens_grant_idx ON mcp_tokens (grant_id);

CREATE TABLE mcp_proposals (                    -- drafts from a chat, waiting for the owner
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id      uuid NOT NULL REFERENCES mcp_grants(id),
  kind          text NOT NULL CHECK (kind IN ('war_room_message', 'script_draft')),
  summary       text NOT NULL CHECK (length(summary) BETWEEN 1 AND 300),
  payload       jsonb NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
  decided_by    uuid REFERENCES app_users(id),
  decided_at    timestamptz,
  result_note   text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE INDEX mcp_proposals_pending_idx ON mcp_proposals (created_at) WHERE status = 'pending';

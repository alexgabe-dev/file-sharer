-- AI connector (MCP) access through OAuth 2.1. Forward-only, applied after 010.
-- A connection is an ordinary owner session (access_sessions) so it shows up among the signed-in
-- devices and revoking it there ends the connection; vault access uses that session's unlocks.

-- Dynamically registered clients (ChatGPT, Claude, Gemini, ...). Registration is open:
-- a client can do nothing until the owner approves it with the owner password.
CREATE TABLE oauth_clients (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL, -- JSON array
  created_at TEXT NOT NULL
);

-- One approved connection: who, with which permission, on which session.
CREATE TABLE oauth_grants (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES access_sessions(id) ON DELETE CASCADE,
  scope TEXT NOT NULL, -- 'read' | 'write'
  created_at TEXT NOT NULL
);
CREATE INDEX oauth_grants_session_idx ON oauth_grants(session_id);

-- Short-lived authorization codes (PKCE S256), single use.
CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

-- Access tokens (1 hour) and rotating refresh tokens, stored hashed.
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL, -- 'access' | 'refresh'
  expires_at TEXT NOT NULL,
  used_at TEXT
);
CREATE INDEX oauth_tokens_grant_idx ON oauth_tokens(grant_id);

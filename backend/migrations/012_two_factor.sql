-- Two-step owner sign-in (passkeys). Forward-only, applied after 011.
-- E-mail codes and pending sign-ins live in memory for minutes only; they are not stored.

-- The owner's passkeys (WebAuthn credentials): Touch ID / Windows Hello on a laptop,
-- Face ID on an iPhone, a security key, or a passkey synced through iCloud / Google.
CREATE TABLE webauthn_credentials (
  id TEXT PRIMARY KEY,            -- credential id, base64url
  public_key BLOB NOT NULL,       -- COSE public key
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,                -- JSON array, as the browser reported it
  name TEXT NOT NULL,
  device_type TEXT,               -- singleDevice | multiDevice (synced)
  backed_up INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

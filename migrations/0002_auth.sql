-- Migración 0002: magic links y sesiones (#2).
-- Solo se guarda el SHA-256 (hex) de tokens e ids de sesión; el valor en claro solo viaja en el email / cookie.

CREATE TABLE login_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL,
  used_at    INTEGER
);

CREATE INDEX login_tokens_user_id ON login_tokens (user_id, created_at);

CREATE TABLE sessions (
  id_hash    TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);

CREATE INDEX sessions_user_id ON sessions (user_id);

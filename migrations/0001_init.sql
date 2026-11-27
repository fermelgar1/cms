-- Migración 0001: usuarios, sitios y membresías (roles por sitio).
-- Fechas en segundos Unix (INTEGER). IDs como TEXT (UUID para users, slug para sites).

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT,
  created_at    INTEGER NOT NULL DEFAULT (unixepoch()),
  last_login_at INTEGER
);

-- Un sitio = un repo/rama con su contrato cms.config.json.
CREATE TABLE sites (
  id              TEXT PRIMARY KEY,                        -- slug, p. ej. 'portafolio' (= site.id del contrato)
  name            TEXT NOT NULL,
  repo            TEXT NOT NULL,                           -- 'owner/name'
  branch          TEXT NOT NULL DEFAULT 'main',
  config_path     TEXT NOT NULL DEFAULT 'cms.config.json',
  installation_id INTEGER,                                 -- GitHub App (#3); NULL hasta instalarla
  created_at      INTEGER NOT NULL DEFAULT (unixepoch()),
  UNIQUE (repo, branch)
);

CREATE TABLE memberships (
  user_id    TEXT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  site_id    TEXT NOT NULL REFERENCES sites (id) ON DELETE CASCADE,
  role       TEXT NOT NULL CHECK (role IN ('owner', 'editor')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  PRIMARY KEY (user_id, site_id)
);

CREATE INDEX memberships_site_id ON memberships (site_id);

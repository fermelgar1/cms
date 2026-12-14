-- Migración 0004: administradores de la plataforma (#6). Solo ellos registran sitios nuevos
-- (quien registra queda como owner del sitio). Alta: UPDATE users SET is_admin = 1 WHERE email = '…'.

ALTER TABLE users ADD COLUMN is_admin INTEGER NOT NULL DEFAULT 0;

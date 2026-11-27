// Tipos compartidos entre la API (Worker) y la Admin UI. Reflejan migrations/0001_init.sql y 0002_auth.sql.

export const ROLES = ["owner", "editor"] as const;
export type Role = (typeof ROLES)[number];

export interface User {
  id: string;
  email: string;
  name: string | null;
  created_at: number;
  last_login_at: number | null;
}

export interface Site {
  id: string;
  name: string;
  repo: string;
  branch: string;
  config_path: string;
  installation_id: number | null;
  created_at: number;
}

export interface Membership {
  user_id: string;
  site_id: string;
  role: Role;
  created_at: number;
}

// 0002_auth.sql — tokens e ids se guardan como SHA-256 hex, nunca en claro.
export interface LoginToken {
  token_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
  used_at: number | null;
}

export interface Session {
  id_hash: string;
  user_id: string;
  created_at: number;
  expires_at: number;
}

export type SessionUser = Pick<User, "id" | "email" | "name">;

export interface MeResponse {
  user: SessionUser;
}

export interface HealthResponse {
  ok: boolean;
  env: string;
  db: "ok" | "error";
}

// ---------- #3 Contenido vía GitHub App ----------

/** Contrato `cms.config.json` del repo del sitio (solo lo que usa el CMS). */
export interface CmsCollection {
  name: string;
  label: string;
  type: "singleton";
  path: string; // puede llevar {locale}
  schema?: string;
  i18n?: boolean;
  groups?: { field: string; label: string }[];
}

export interface CmsConfig {
  version: 1;
  site: { id: string; repo: string; branch: string };
  locales: string[];
  defaultLocale: string;
  collections: CmsCollection[];
}

export interface SiteConfigResponse {
  site: Pick<Site, "id" | "name" | "repo" | "branch"> & { role: Role };
  config: CmsConfig;
}

/** GET /api/sites/:id/content?path=… — `sha` se devuelve tal cual en el PUT para detectar conflictos. */
export interface ContentFile {
  path: string;
  sha: string;
  content: unknown;
}

export interface SaveContentRequest {
  path: string;
  content: unknown;
  sha: string | null; // null = archivo nuevo
  message?: string;
}

export interface SaveContentResponse {
  path: string;
  sha: string;
  commit: string;
}

/** 409 del PUT: el archivo cambió desde que se leyó; `current` es la versión de la rama (null si se borró). */
export interface ConflictResponse {
  error: "conflict";
  current: ContentFile | null;
}

// ---------- #4 Editor ----------

/** GET /api/sites — sitios de los que el usuario es miembro. */
export interface SitesResponse {
  sites: (Pick<Site, "id" | "name" | "repo" | "branch"> & { role: Role })[];
}

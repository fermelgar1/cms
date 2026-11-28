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
  media_bytes: number; // #17: uso de R2 contado contra MEDIA_QUOTA_BYTES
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
export interface CmsSingleton {
  name: string;
  label: string;
  type: "singleton";
  path: string; // puede llevar {locale}
  schema?: string;
  i18n?: boolean;
  groups?: { field: string; label: string }[];
}

/** #12: un archivo por entrada en `path/{slug}.{extension}`; el mismo slug en cada idioma es la misma entrada. */
export interface CmsFolder {
  name: string;
  label: string;
  type: "folder";
  path: string; // carpeta, puede llevar {locale}
  extension: "md";
  format: "frontmatter";
  schema?: string; // esquema del frontmatter
  slug: "{slug}";
  i18n?: boolean;
}

export type CmsCollection = CmsSingleton | CmsFolder;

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

// ---------- #5 Medios en R2 ----------

/** Tipos aceptados → extensión. Sin SVG: se serviría desde el mismo origen que la sesión. */
export const MEDIA_TYPES = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/avif": "avif",
} as const;
export type MediaType = keyof typeof MEDIA_TYPES;
export const MEDIA_MAX_BYTES = 5 * 1024 * 1024;
/** Tope de medios por sitio (#17): mantiene el bucket dentro del free tier de R2 (10 GB). */
export const MEDIA_QUOTA_BYTES = 1024 * 1024 * 1024;

/** Imagen en R2 (key `<siteId>/<sha256>.<ext>`). `url` es lo que se guarda en el JSON del sitio. */
export interface MediaItem {
  key: string;
  url: string;
  name: string;
  size: number;
  contentType: MediaType;
  uploaded: number; // ms epoch
}

/** GET /api/sites/:id/media?cursor=… — más recientes primero dentro de cada página. */
export interface MediaListResponse {
  items: MediaItem[];
  cursor: string | null;
  usedBytes: number;
  quotaBytes: number;
}

// ---------- #12 Colecciones tipo folder ----------

export const SLUG_PATTERN = "^[a-z0-9-]+$";

/** Contenido de un `.md` en GET/PUT /content: frontmatter YAML + cuerpo Markdown. */
export interface MarkdownContent {
  data: Record<string, unknown>;
  body: string;
}

export interface FolderEntryFile {
  path: string;
  sha: string;
  data: Record<string, unknown> | null; // null = frontmatter ilegible
}

/** Una entrada: sus archivos por idioma (clave "" si la colección no es i18n). */
export interface FolderEntry {
  slug: string;
  files: Record<string, FolderEntryFile>;
}

/** GET /api/sites/:id/collections/:name */
export interface CollectionEntriesResponse {
  entries: FolderEntry[];
}

/** DELETE /api/sites/:id/content — un commit por archivo; 409 `conflict` si el sha no coincide. */
export interface DeleteContentRequest {
  path: string;
  sha: string;
  message?: string;
}

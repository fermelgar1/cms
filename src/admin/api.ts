// Cliente de /api: JSON en ambos sentidos; los errores llegan como `{ error: "codigo" }`.

export class ApiError extends Error {
  status: number;
  data: { error: string } & Record<string, unknown>;
  constructor(status: number, data: { error: string } & Record<string, unknown>) {
    super(data.error);
    this.status = status;
    this.data = data;
  }
}

export async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: "invalid_response" }));
  if (!res.ok) throw new ApiError(res.status, data?.error ? data : { error: "error" });
  return data as T;
}

export const post = <T,>(path: string, body?: unknown) => api<T>("POST", path, body);
export const get = <T,>(path: string) => api<T>("GET", path);
export const patch = <T,>(path: string, body?: unknown) => api<T>("PATCH", path, body);
export const del = <T,>(path: string) => api<T>("DELETE", path);

/** Sube los bytes tal cual (Content-Type = tipo de la imagen); la API valida tipo, firma y tamaño. */
export async function uploadMedia<T>(siteId: string, file: File): Promise<T> {
  const res = await fetch(`/api/sites/${encodeURIComponent(siteId)}/media?name=${encodeURIComponent(file.name)}`, {
    method: "POST",
    headers: { "content-type": file.type },
    body: file,
  });
  const data = await res.json().catch(() => ({ error: "invalid_response" }));
  if (!res.ok) throw new ApiError(res.status, data?.error ? data : { error: "error" });
  return data as T;
}

const ERRORS: Record<string, string> = {
  invalid_email: "Email inválido.",
  rate_limited: "Demasiados intentos. Espera unos minutos.",
  invalid_token: "El enlace no es válido o ya expiró. Pide uno nuevo.",
  unauthorized: "Tu sesión expiró. Vuelve a entrar.",
  site_not_found: "Ese sitio no existe o no tienes acceso.",
  app_not_installed: "La GitHub App no está instalada en el repositorio del sitio.",
  file_not_found: "El archivo no existe en la rama del sitio.",
  invalid_config: "El cms.config.json del sitio no es válido.",
  invalid_json_in_repo: "Un archivo del repositorio no es JSON válido.",
  path_not_allowed: "Ese archivo no está declarado en cms.config.json.",
  unsupported_type: "Formato no admitido. Usa JPG, PNG, WebP, GIF o AVIF.",
  file_too_large: "La imagen supera el máximo de 5 MB.",
  empty_file: "El archivo está vacío.",
  quota_exceeded: "El sitio alcanzó su límite de almacenamiento de imágenes. Reutiliza una imagen existente.",
  github_error: "GitHub respondió con un error. Inténtalo de nuevo.",
  invalid_frontmatter: "El frontmatter (YAML) de un archivo del repositorio no es válido.",
  collection_not_found: "Esa colección no está declarada en cms.config.json.",
  not_a_folder: "Esa colección no es de tipo folder.",
  invalid_content: "El contenido enviado no tiene el formato esperado.",
  branch_moved: "La rama cambió mientras publicabas. Inténtalo de nuevo.",
  branch_not_found: "La rama del sitio no existe en el repositorio.",
  preview_not_configured: "El sitio no declara `preview` en cms.config.json.",
  invalid_request: "La petición no es válida.",
  forbidden: "No tienes permiso para hacer esto.",
  config_mismatch: "El cms.config.json del repositorio declara otro repo o rama en `site`.",
  site_exists: "Ese sitio (o ese repo y rama) ya está registrado.",
  already_member: "Esa persona ya es miembro del sitio.",
  member_not_found: "Esa persona ya no es miembro del sitio.",
  last_owner: "El sitio debe conservar al menos un propietario.",
};

export const errorMessage = (e: unknown) =>
  ERRORS[(e as Error)?.message] ?? "Algo salió mal. Inténtalo de nuevo.";

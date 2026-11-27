import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type {
  CmsConfig,
  ConflictResponse,
  ContentFile,
  Role,
  SaveContentRequest,
  SaveContentResponse,
  Site,
  SiteConfigResponse,
  SitesResponse,
} from "../shared/types";
import { requireAuth, type AuthEnv } from "./auth";
import { listMedia, uploadMedia } from "./media";
import { findInstallation, GitHubError, readFile, writeFile, type RepoRef } from "./github";

// Contenido de un sitio leído/commiteado en su repo vía la GitHub App. Solo se tocan los archivos
// que declara su cms.config.json; el editor debe ser miembro del sitio (owner o editor).

type SiteRow = Pick<Site, "id" | "name" | "repo" | "branch" | "config_path" | "installation_id"> & { role: Role };
type SitesEnv = { Bindings: AuthEnv["Bindings"]; Variables: AuthEnv["Variables"] & { site: SiteRow; ref: RepoRef } };

const MAX_MESSAGE = 200;

/** Carga el sitio si el usuario es miembro y resuelve (y guarda) la instalación de la app. */
const loadSite = createMiddleware<SitesEnv>(async (c, next) => {
  const site = await c.env.DB.prepare(
    `SELECT s.id, s.name, s.repo, s.branch, s.config_path, s.installation_id, m.role
     FROM sites s JOIN memberships m ON m.site_id = s.id WHERE s.id = ? AND m.user_id = ?`,
  )
    .bind(c.req.param("siteId"), c.var.user.id)
    .first<SiteRow>();
  if (!site) return c.json({ error: "site_not_found" }, 404);

  if (site.installation_id === null) {
    site.installation_id = await findInstallation(c.env, site.repo);
    if (site.installation_id === null) return c.json({ error: "app_not_installed" }, 409);
    await c.env.DB.prepare("UPDATE sites SET installation_id = ? WHERE id = ?").bind(site.installation_id, site.id).run();
  }
  c.set("site", site);
  c.set("ref", { installationId: site.installation_id, repo: site.repo, branch: site.branch });
  await next();
});

async function readConfig(env: Env, ref: RepoRef, path: string): Promise<CmsConfig> {
  const file = await readFile(env, ref, path);
  const config = JSON.parse(file.text) as CmsConfig;
  if (config?.version !== 1 || !Array.isArray(config.collections)) throw new GitHubError(422, "invalid_config");
  return config;
}

/** Rutas que el CMS puede leer (contenido + esquemas) y escribir (solo contenido) según el contrato. */
function allowedPaths(config: CmsConfig): { writable: Set<string>; readable: Set<string> } {
  const writable = new Set<string>();
  const readable = new Set<string>();
  for (const col of config.collections) {
    const paths = col.path.includes("{locale}") ? config.locales.map((l) => col.path.replace("{locale}", l)) : [col.path];
    for (const p of paths) {
      writable.add(p);
      readable.add(p);
    }
    if (col.schema) readable.add(col.schema);
  }
  return { writable, readable };
}

const toContentFile = (path: string, sha: string, text: string): ContentFile => ({ path, sha, content: JSON.parse(text) });

export const sites = new Hono<SitesEnv>();

sites.get("/", requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT s.id, s.name, s.repo, s.branch, m.role
     FROM sites s JOIN memberships m ON m.site_id = s.id WHERE m.user_id = ? ORDER BY s.name`,
  )
    .bind(c.var.user.id)
    .all<SitesResponse["sites"][number]>();
  return c.json<SitesResponse>({ sites: results });
});

sites.use("/:siteId/*", requireAuth, loadSite);

sites.get("/:siteId/config", async (c) => {
  const { site, ref } = c.var;
  const config = await readConfig(c.env, ref, site.config_path);
  return c.json<SiteConfigResponse>({
    site: { id: site.id, name: site.name, repo: site.repo, branch: site.branch, role: site.role },
    config,
  });
});

sites.get("/:siteId/content", async (c) => {
  const { site, ref } = c.var;
  const path = c.req.query("path") ?? "";
  const config = await readConfig(c.env, ref, site.config_path);
  if (!allowedPaths(config).readable.has(path)) return c.json({ error: "path_not_allowed" }, 403);
  const file = await readFile(c.env, ref, path);
  return c.json(toContentFile(path, file.sha, file.text));
});

sites.put("/:siteId/content", async (c) => {
  const { site, ref, user } = c.var;
  const body = await c.req.json<Partial<SaveContentRequest>>().catch(() => ({}) as Partial<SaveContentRequest>);
  const { path, content, sha } = body;
  if (typeof path !== "string" || content === undefined || (sha !== null && typeof sha !== "string"))
    return c.json({ error: "invalid_request" }, 400);
  if (content === null || typeof content !== "object") return c.json({ error: "invalid_content" }, 400);

  const config = await readConfig(c.env, ref, site.config_path);
  if (!allowedPaths(config).writable.has(path)) return c.json({ error: "path_not_allowed" }, 403);

  const custom = typeof body.message === "string" ? body.message.trim().slice(0, MAX_MESSAGE) : "";
  const message = custom || `cms: actualizar ${path}`;
  const author = { name: user.name || user.email.split("@")[0] || user.email, email: user.email };
  // Mismo formato que los archivos del repo: 2 espacios y salto de línea final.
  const text = `${JSON.stringify(content, null, 2)}\n`;

  try {
    const saved = await writeFile(c.env, ref, path, text, sha, message, author);
    return c.json<SaveContentResponse>({ path, ...saved });
  } catch (err) {
    if (!(err instanceof GitHubError) || err.code !== "conflict") throw err;
    const current = await readFile(c.env, ref, path).then(
      (f) => toContentFile(path, f.sha, f.text),
      (e) => (e instanceof GitHubError && e.code === "file_not_found" ? null : Promise.reject(e)),
    );
    return c.json<ConflictResponse>({ error: "conflict", current }, 409);
  }
});

sites.get("/:siteId/media", (c) => listMedia(c, c.var.site.id));
sites.post("/:siteId/media", (c) => uploadMedia(c, c.var.site.id, c.var.user.email));

sites.onError(async (err, c) => {
  if (err instanceof SyntaxError) return c.json({ error: "invalid_json_in_repo" }, 422);
  if (!(err instanceof GitHubError)) throw err;
  // La app se desinstaló o reinstaló: olvidar el id para volver a buscarlo en la próxima petición.
  if (err.code === "app_not_installed")
    await c.env.DB.prepare("UPDATE sites SET installation_id = NULL WHERE id = ?").bind(c.req.param("siteId")).run();
  return c.json({ error: err.code }, err.status as ContentfulStatusCode);
});

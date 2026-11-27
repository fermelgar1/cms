import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  SLUG_PATTERN,
  type CmsCollection,
  type CmsConfig,
  type CollectionEntriesResponse,
  type ConflictResponse,
  type ContentFile,
  type DeleteContentRequest,
  type FolderEntry,
  type MarkdownContent,
  type Role,
  type SaveContentRequest,
  type SaveContentResponse,
  type Site,
  type SiteConfigResponse,
  type SitesResponse,
} from "../shared/types";
import { requireAuth, type AuthEnv } from "./auth";
import { listMedia, uploadMedia } from "./media";
import { isMarkdownContent, parseMarkdown, serializeMarkdown } from "./frontmatter";
import { deleteFile, findInstallation, GitHubError, listFolders, readFile, writeFile, type RepoRef } from "./github";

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

/** Rutas (o carpetas) de una colección por idioma; `locale` es null si no lleva {locale}. */
function expand(config: CmsConfig, col: CmsCollection): { path: string; locale: string | null }[] {
  return col.path.includes("{locale}")
    ? config.locales.map((l) => ({ path: col.path.replace("{locale}", l), locale: l }))
    : [{ path: col.path, locale: null }];
}

const slugRe = new RegExp(SLUG_PATTERN);

/**
 * Qué es `path` según el contrato: esquema (solo lectura), archivo de un singleton (JSON) o entrada
 * `<carpeta>/<slug>.md` de una colección folder. null = no declarado.
 */
type Target = { kind: "schema" | "json" | "markdown" };

function resolvePath(config: CmsConfig, path: string): Target | null {
  for (const col of config.collections) {
    if (col.schema === path) return { kind: "schema" };
    for (const { path: p } of expand(config, col)) {
      if (col.type === "singleton" && p === path) return { kind: "json" };
      if (col.type === "folder" && col.format === "frontmatter" && col.extension === "md" && path.startsWith(`${p}/`)) {
        const name = path.slice(p.length + 1);
        const slug = name.slice(0, -`.${col.extension}`.length);
        if (name === `${slug}.${col.extension}` && slugRe.test(slug)) return { kind: "markdown" };
      }
    }
  }
  return null;
}

const decode = (kind: Target["kind"], path: string, sha: string, text: string): ContentFile => ({
  path,
  sha,
  content: kind === "markdown" ? parseMarkdown(text) : JSON.parse(text),
});

const authorOf = (user: { name: string | null; email: string }) => ({
  name: user.name || user.email.split("@")[0] || user.email,
  email: user.email,
});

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
  const target = resolvePath(config, path);
  if (!target) return c.json({ error: "path_not_allowed" }, 403);
  const file = await readFile(c.env, ref, path);
  return c.json(decode(target.kind, path, file.sha, file.text));
});

sites.put("/:siteId/content", async (c) => {
  const { site, ref, user } = c.var;
  const body = await c.req.json<Partial<SaveContentRequest>>().catch(() => ({}) as Partial<SaveContentRequest>);
  const { path, content, sha } = body;
  if (typeof path !== "string" || content === undefined || (sha !== null && typeof sha !== "string"))
    return c.json({ error: "invalid_request" }, 400);
  if (content === null || typeof content !== "object") return c.json({ error: "invalid_content" }, 400);

  const config = await readConfig(c.env, ref, site.config_path);
  const target = resolvePath(config, path);
  if (!target || target.kind === "schema") return c.json({ error: "path_not_allowed" }, 403);
  if (target.kind === "markdown" && !isMarkdownContent(content)) return c.json({ error: "invalid_content" }, 400);

  const custom = typeof body.message === "string" ? body.message.trim().slice(0, MAX_MESSAGE) : "";
  const message = custom || `cms: ${sha ? "actualizar" : "crear"} ${path}`;
  // Mismo formato que los archivos del repo: JSON con 2 espacios y salto de línea final; .md con frontmatter.
  const text =
    target.kind === "markdown" ? serializeMarkdown(content as MarkdownContent) : `${JSON.stringify(content, null, 2)}\n`;

  try {
    const saved = await writeFile(c.env, ref, path, text, sha, message, authorOf(user));
    return c.json<SaveContentResponse>({ path, ...saved });
  } catch (err) {
    if (!(err instanceof GitHubError) || err.code !== "conflict") throw err;
    return c.json<ConflictResponse>({ error: "conflict", current: await currentFile(c.env, ref, target, path) }, 409);
  }
});

/** Versión actual en la rama tras un conflicto (null si ya no existe). */
function currentFile(env: Env, ref: RepoRef, target: Target, path: string): Promise<ContentFile | null> {
  return readFile(env, ref, path).then(
    (f) => decode(target.kind, path, f.sha, f.text),
    (e) => (e instanceof GitHubError && e.code === "file_not_found" ? null : Promise.reject(e)),
  );
}

// Solo se borran entradas de colecciones folder (los singletons no).
sites.delete("/:siteId/content", async (c) => {
  const { site, ref, user } = c.var;
  const body = await c.req.json<Partial<DeleteContentRequest>>().catch(() => ({}) as Partial<DeleteContentRequest>);
  const { path, sha } = body;
  if (typeof path !== "string" || typeof sha !== "string") return c.json({ error: "invalid_request" }, 400);

  const config = await readConfig(c.env, ref, site.config_path);
  const target = resolvePath(config, path);
  if (target?.kind !== "markdown") return c.json({ error: "path_not_allowed" }, 403);

  const custom = typeof body.message === "string" ? body.message.trim().slice(0, MAX_MESSAGE) : "";
  try {
    const { commit } = await deleteFile(c.env, ref, path, sha, custom || `cms: borrar ${path}`, authorOf(user));
    return c.json({ path, commit });
  } catch (err) {
    if (!(err instanceof GitHubError) || err.code !== "conflict") throw err;
    return c.json<ConflictResponse>({ error: "conflict", current: await currentFile(c.env, ref, target, path) }, 409);
  }
});

/** Entradas de una colección folder con su frontmatter (una sola consulta GraphQL para todos los idiomas). */
sites.get("/:siteId/collections/:name", async (c) => {
  const { site, ref } = c.var;
  const config = await readConfig(c.env, ref, site.config_path);
  const col = config.collections.find((x) => x.name === c.req.param("name"));
  if (!col) return c.json({ error: "collection_not_found" }, 404);
  if (col.type !== "folder") return c.json({ error: "not_a_folder" }, 400);

  const dirs = expand(config, col);
  const trees = await listFolders(c.env, ref, dirs.map((d) => d.path));
  const suffix = `.${col.extension}`;
  const bySlug = new Map<string, FolderEntry>();
  trees.forEach((files, i) => {
    const { path: dir, locale } = dirs[i]!;
    for (const f of files ?? []) {
      const slug = f.name.slice(0, -suffix.length);
      if (!f.name.endsWith(suffix) || !slugRe.test(slug)) continue;
      let data: Record<string, unknown> | null = null;
      try {
        data = f.text === null ? null : parseMarkdown(f.text).data;
      } catch {
        data = null;
      }
      const entry = bySlug.get(slug) ?? { slug, files: {} };
      entry.files[locale ?? ""] = { path: `${dir}/${f.name}`, sha: f.sha, data };
      bySlug.set(slug, entry);
    }
  });
  return c.json<CollectionEntriesResponse>({ entries: [...bySlug.values()] });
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

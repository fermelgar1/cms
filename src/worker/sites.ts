import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import {
  SLUG_PATTERN,
  type CmsCollection,
  type CmsConfig,
  type CollectionEntriesResponse,
  type CreateSiteRequest,
  type ConflictResponse,
  type ContentFile,
  type FolderEntry,
  type MarkdownContent,
  type PublishRequest,
  type PublishResponse,
  type Role,
  type Site,
  type SiteConfigResponse,
  type SitesResponse,
} from "../shared/types";
import { requireAuth, type AuthEnv } from "./auth";
import { listMedia, uploadMedia } from "./media";
import { members } from "./members";
import { isMarkdownContent, parseMarkdown, serializeMarkdown } from "./frontmatter";
import {
  branchState,
  commitFiles,
  findInstallation,
  GitHubError,
  listFolders,
  readFile,
  type FileChange,
  type RepoRef,
} from "./github";

// Contenido de un sitio leído/commiteado en su repo vía la GitHub App. Solo se tocan los archivos
// que declara su cms.config.json; el editor debe ser miembro del sitio (owner o editor).

type SiteRow = Pick<Site, "id" | "name" | "repo" | "branch" | "config_path" | "installation_id"> & { role: Role };
type SitesEnv = { Bindings: AuthEnv["Bindings"]; Variables: AuthEnv["Variables"] & { site: SiteRow; ref: RepoRef } };

const MAX_MESSAGE = 200;
const MAX_CHANGES = 100;
const BRANCH_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;
const REPO_RE = /^[A-Za-z0-9-]+\/(?!\.\.?$)[A-Za-z0-9._-]+$/;
const PATH_RE = /^(?!.*(?:^|\/)\.\.?(?:\/|$))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.json$/;

/** Carga el sitio si el usuario es miembro (solo D1). */
const loadSite = createMiddleware<SitesEnv>(async (c, next) => {
  const site = await c.env.DB.prepare(
    `SELECT s.id, s.name, s.repo, s.branch, s.config_path, s.installation_id, m.role
     FROM sites s JOIN memberships m ON m.site_id = s.id WHERE s.id = ? AND m.user_id = ?`,
  )
    .bind(c.req.param("siteId"), c.var.user.id)
    .first<SiteRow>();
  if (!site) return c.json({ error: "site_not_found" }, 404);
  c.set("site", site);
  await next();
});

/** Resuelve (y guarda) la instalación de la GitHub App en el repo del sitio. */
const loadRepo = createMiddleware<SitesEnv>(async (c, next) => {
  const { site } = c.var;
  if (site.installation_id === null) {
    site.installation_id = await findInstallation(c.env, site.repo);
    if (site.installation_id === null) return c.json({ error: "app_not_installed" }, 409);
    await c.env.DB.prepare("UPDATE sites SET installation_id = ? WHERE id = ?").bind(site.installation_id, site.id).run();
  }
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

// #6: alta de un sitio (solo admins). Se valida que la app esté instalada y que el contrato del repo
// declare este mismo repo y rama; el id del sitio es `site.id` del contrato y quien lo registra queda como owner.
sites.post("/", requireAuth, async (c) => {
  if (!c.var.user.is_admin) return c.json({ error: "forbidden" }, 403);
  const body = await c.req.json<Partial<CreateSiteRequest>>().catch(() => ({}) as Partial<CreateSiteRequest>);
  const str = (v: unknown, def: string) => (v === undefined || v === "" ? def : typeof v === "string" ? v.trim() : null);
  const repo = str(body.repo, "");
  const branch = str(body.branch, "main");
  const configPath = str(body.config_path, "cms.config.json");
  const name = str(body.name, "");
  if (!repo || !REPO_RE.test(repo) || !branch || !BRANCH_RE.test(branch)) return c.json({ error: "invalid_request" }, 400);
  // Sin caracteres de control: el nombre va en el asunto del email de invitación.
  if (!configPath || !PATH_RE.test(configPath) || name === null || name.length > 100 || /[\x00-\x1f\x7f]/.test(name))
    return c.json({ error: "invalid_request" }, 400);

  const installationId = await findInstallation(c.env, repo);
  if (installationId === null) return c.json({ error: "app_not_installed" }, 409);
  const config = await readConfig(c.env, { installationId, repo, branch }, configPath);
  const id = config.site?.id;
  if (typeof id !== "string" || !slugRe.test(id)) return c.json({ error: "invalid_config" }, 422);
  if (typeof config.site.repo !== "string" || typeof config.site.branch !== "string")
    return c.json({ error: "invalid_config" }, 422);
  if (config.site.repo.toLowerCase() !== repo.toLowerCase() || config.site.branch !== branch)
    return c.json({ error: "config_mismatch" }, 422);

  // GitHub ignora mayúsculas en owner/name: el duplicado se busca sin distinguirlas.
  const exists = await c.env.DB.prepare("SELECT 1 FROM sites WHERE id = ? OR (LOWER(repo) = LOWER(?) AND branch = ?)")
    .bind(id, repo, branch)
    .first();
  if (exists) return c.json({ error: "site_exists" }, 409);
  const site = { id, name: name || id, repo: config.site.repo, branch };
  try {
    await c.env.DB.batch([
      c.env.DB.prepare(
        "INSERT INTO sites (id, name, repo, branch, config_path, installation_id) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(id, site.name, site.repo, branch, configPath, installationId),
      c.env.DB.prepare("INSERT INTO memberships (user_id, site_id, role) VALUES (?, ?, 'owner')").bind(c.var.user.id, id),
    ]);
  } catch (err) {
    // Dos altas simultáneas: la segunda choca con PRIMARY KEY / UNIQUE (repo, branch).
    if (String(err).includes("UNIQUE constraint failed")) return c.json({ error: "site_exists" }, 409);
    throw err;
  }
  return c.json<SitesResponse["sites"][number]>({ ...site, role: "owner" }, 201);
});

// Orden importa: /members solo necesita la membresía (D1); el resto además el repo vía la GitHub App.
sites.use("/:siteId/*", requireAuth, loadSite);
sites.route("/:siteId/members", members);
sites.use("/:siteId/*", loadRepo);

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

// #19: todos los cambios pendientes del editor en un solo commit (un solo deploy). `publish` va a la rama del
// sitio; `preview` aplica lo mismo sobre la punta de esa rama y sobrescribe la rama de preview.
const commitChanges = (target: "publish" | "preview") =>
  createMiddleware<SitesEnv>(async (c) => {
    const { site, ref, user } = c.var;
    const body = await c.req.json<Partial<PublishRequest>>().catch(() => ({}) as Partial<PublishRequest>);
    const changes = body.changes;
    if (!Array.isArray(changes) || changes.length === 0 || changes.length > MAX_CHANGES)
      return c.json({ error: "invalid_request" }, 400);
    if (new Set(changes.map((x) => x?.path)).size !== changes.length) return c.json({ error: "invalid_request" }, 400);

    const config = await readConfig(c.env, ref, site.config_path);
    let branch = site.branch;
    if (target === "preview") {
      if (!config.preview) return c.json({ error: "preview_not_configured" }, 400);
      branch = config.preview.branch ?? "cms-preview";
      if (branch === site.branch || !BRANCH_RE.test(branch)) return c.json({ error: "invalid_config" }, 422);
    }

    const files: (FileChange & { kind: Target["kind"]; sha: string | null })[] = [];
    for (const ch of changes) {
      const { path, content, sha } = ch ?? {};
      if (typeof path !== "string" || (sha !== null && typeof sha !== "string")) return c.json({ error: "invalid_request" }, 400);
      const t = resolvePath(config, path);
      if (!t || t.kind === "schema") return c.json({ error: "path_not_allowed" }, 403);
      if (content === null) {
        // Solo se borran entradas de colecciones folder (los singletons no).
        if (t.kind !== "markdown" || sha === null) return c.json({ error: "path_not_allowed" }, 403);
        files.push({ path, text: null, kind: t.kind, sha });
        continue;
      }
      if (typeof content !== "object" || (t.kind === "markdown" && !isMarkdownContent(content)))
        return c.json({ error: "invalid_content" }, 400);
      // Mismo formato que los archivos del repo: JSON con 2 espacios y salto de línea final; .md con frontmatter.
      const text =
        t.kind === "markdown" ? serializeMarkdown(content as MarkdownContent) : `${JSON.stringify(content, null, 2)}\n`;
      files.push({ path, text, kind: t.kind, sha });
    }

    // Conflictos: el blob actual de cada archivo en la rama del sitio debe ser el que se editó.
    const state = await branchState(c.env, ref, files.map((f) => f.path));
    const conflicts: ConflictResponse["conflicts"] = [];
    state.files.forEach((cur, i) => {
      const f = files[i]!;
      if ((cur?.sha ?? null) === f.sha) return;
      if (cur && cur.text === null) throw new GitHubError(413, "file_too_large");
      conflicts.push({ path: f.path, current: cur ? decode(f.kind, f.path, cur.sha, cur.text!) : null });
    });
    if (conflicts.length) return c.json<ConflictResponse>({ error: "conflict", conflicts }, 409);

    const custom = typeof body.message === "string" ? body.message.trim().slice(0, MAX_MESSAGE) : "";
    const verb = (f: FileChange & { sha: string | null }) => (f.text === null ? "borrar" : f.sha ? "actualizar" : "crear");
    const auto = files.length === 1 ? `${verb(files[0]!)} ${files[0]!.path}` : `actualizar ${files.length} archivos`;
    const message = custom || `cms${target === "preview" ? " (preview)" : ""}: ${auto}`;

    const commit = await commitFiles(c.env, { ...ref, branch }, {
      parent: state.head,
      baseTree: state.tree,
      files: files.map(({ path, text }) => ({ path, text })),
      message,
      author: authorOf(user),
      force: target === "preview",
    });
    return c.json<PublishResponse>({ commit, branch, url: target === "preview" ? (config.preview?.url ?? null) : null });
  });

sites.post("/:siteId/publish", commitChanges("publish"));
sites.post("/:siteId/preview", commitChanges("preview"));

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
  if (err.code === "app_not_installed" && c.req.param("siteId"))
    await c.env.DB.prepare("UPDATE sites SET installation_id = NULL WHERE id = ?").bind(c.req.param("siteId")).run();
  return c.json({ error: err.code }, err.status as ContentfulStatusCode);
});

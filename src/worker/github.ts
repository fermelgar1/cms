// Cliente mínimo de la GitHub App: JWT de la app (RS256) → installation token → Contents API.
// Secretos: GITHUB_APP_ID y GITHUB_APP_PRIVATE_KEY (PEM PKCS#1 tal como lo descarga GitHub, o PKCS#8;
// en .dev.vars puede ir en una línea con "\n" escapados).

const API = "https://api.github.com";
const UA = "cms-worker";

export class GitHubError extends Error {
  status: number;
  code: string;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

type AppEnv = Pick<Env, "GITHUB_APP_ID" | "GITHUB_APP_PRIVATE_KEY">;

// ---------- JWT de la app ----------

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlJson = (v: unknown) => b64url(new TextEncoder().encode(JSON.stringify(v)));

function derLen(n: number): number[] {
  if (n < 0x80) return [n];
  const out: number[] = [];
  for (; n > 0; n >>= 8) out.unshift(n & 0xff);
  return [0x80 | out.length, ...out];
}

/** Envuelve una clave RSA PKCS#1 en PKCS#8 (lo único que importa WebCrypto). */
function pkcs1ToPkcs8(pkcs1: Uint8Array): Uint8Array {
  const version = [0x02, 0x01, 0x00];
  const rsaAlgo = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  const octet = [0x04, ...derLen(pkcs1.length)];
  const body = [...version, ...rsaAlgo, ...octet, ...pkcs1];
  return new Uint8Array([0x30, ...derLen(body.length), ...body]);
}

let cachedKey: { pem: string; key: CryptoKey } | undefined;

async function importKey(rawPem: string): Promise<CryptoKey> {
  if (cachedKey?.pem === rawPem) return cachedKey.key;
  const pem = rawPem.replace(/\\n/g, "\n");
  const isPkcs1 = pem.includes("BEGIN RSA PRIVATE KEY");
  const b64 = pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
  const der = Uint8Array.from(atob(b64), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    isPkcs1 ? pkcs1ToPkcs8(der) : der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  cachedKey = { pem: rawPem, key };
  return key;
}

async function appJwt(env: AppEnv): Promise<string> {
  if (!env.GITHUB_APP_ID || !env.GITHUB_APP_PRIVATE_KEY) throw new GitHubError(500, "github_not_configured");
  const t = Math.floor(Date.now() / 1000);
  // iat 60 s en el pasado por desfase de reloj; exp máx. 10 min.
  const unsigned = `${b64urlJson({ alg: "RS256", typ: "JWT" })}.${b64urlJson({ iat: t - 60, exp: t + 540, iss: env.GITHUB_APP_ID })}`;
  const sig = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    await importKey(env.GITHUB_APP_PRIVATE_KEY),
    new TextEncoder().encode(unsigned),
  );
  return `${unsigned}.${b64url(new Uint8Array(sig))}`;
}

// ---------- HTTP ----------

async function gh(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${API}${path}`, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "User-Agent": UA,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

async function fail(res: Response, context: string): Promise<never> {
  const text = await res.text().catch(() => "");
  console.error(`[github] ${context}: ${res.status} ${text.slice(0, 500)}`);
  throw new GitHubError(502, "github_error");
}

// ---------- Instalación y tokens ----------

/** Id de la instalación de la app en `owner/name`; null si no está instalada. */
export async function findInstallation(env: AppEnv, repo: string): Promise<number | null> {
  const res = await gh(`/repos/${repo}/installation`, await appJwt(env));
  if (res.status === 404) return null;
  if (!res.ok) await fail(res, `installation ${repo}`);
  return (await res.json<{ id: number }>()).id;
}

const tokenCache = new Map<string, { token: string; expiresAt: number }>();

/** Installation token restringido al repo y a contents (cacheado hasta 5 min antes de expirar). */
async function installationToken(env: AppEnv, installationId: number, repo: string): Promise<string> {
  const cacheKey = `${installationId}:${repo}`;
  const hit = tokenCache.get(cacheKey);
  if (hit && hit.expiresAt - 5 * 60_000 > Date.now()) return hit.token;

  const res = await gh(`/app/installations/${installationId}/access_tokens`, await appJwt(env), {
    method: "POST",
    body: JSON.stringify({ repositories: [repo.split("/")[1]], permissions: { contents: "write" } }),
  });
  if (res.status === 404 || res.status === 422) throw new GitHubError(409, "app_not_installed");
  if (!res.ok) await fail(res, `access_token ${installationId}`);
  const { token, expires_at } = await res.json<{ token: string; expires_at: string }>();
  tokenCache.set(cacheKey, { token, expiresAt: Date.parse(expires_at) });
  return token;
}

// ---------- Contents API ----------

export interface RepoRef {
  installationId: number;
  repo: string; // owner/name
  branch: string;
}

export interface RepoFile {
  path: string;
  sha: string;
  text: string;
}

const encodePath = (p: string) => p.split("/").map(encodeURIComponent).join("/");

function decodeBase64Utf8(b64: string): string {
  const bytes = Uint8Array.from(atob(b64.replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

export async function readFile(env: AppEnv, ref: RepoRef, path: string): Promise<RepoFile> {
  const token = await installationToken(env, ref.installationId, ref.repo);
  const res = await gh(`/repos/${ref.repo}/contents/${encodePath(path)}?ref=${encodeURIComponent(ref.branch)}`, token);
  if (res.status === 404) throw new GitHubError(404, "file_not_found");
  if (!res.ok) await fail(res, `read ${ref.repo}:${path}`);
  const data = await res.json<{ type: string; sha: string; content?: string; encoding?: string }>();
  if (data.type !== "file") throw new GitHubError(400, "not_a_file");
  // La Contents API no incluye el contenido de archivos > 1 MB.
  if (data.encoding !== "base64" || data.content === undefined) throw new GitHubError(413, "file_too_large");
  return { path, sha: data.sha, text: decodeBase64Utf8(data.content) };
}

export interface CommitAuthor {
  name: string;
  email: string;
}

// ---------- Git Data API: varios archivos en un solo commit (#19) ----------

/** `text` null = borrar el archivo. */
export interface FileChange {
  path: string;
  text: string | null;
}

/**
 * Crea un commit con `files` sobre `parent`/`baseTree` y mueve `branch` a él. El autor es el editor y el
 * committer la app. Sin `force`, si la rama ya no apunta a `parent` GitHub responde 422 → `branch_moved`.
 * Con `force` (rama de preview) se sobrescribe la rama, o se crea si no existe.
 */
export async function commitFiles(
  env: AppEnv,
  ref: RepoRef,
  opts: { parent: string; baseTree: string; files: FileChange[]; message: string; author: CommitAuthor; force: boolean },
): Promise<string> {
  const token = await installationToken(env, ref.installationId, ref.repo);
  const git = `/repos/${ref.repo}/git`;
  const post = async <T,>(path: string, body: unknown): Promise<T> => {
    const res = await gh(`${git}${path}`, token, { method: "POST", body: JSON.stringify(body) });
    if (!res.ok) await fail(res, `${path} ${ref.repo}`);
    return res.json<T>();
  };

  const tree = await post<{ sha: string }>("/trees", {
    base_tree: opts.baseTree,
    tree: opts.files.map((f) =>
      f.text === null
        ? { path: f.path, mode: "100644", type: "blob", sha: null }
        : { path: f.path, mode: "100644", type: "blob", content: f.text },
    ),
  });
  const commit = await post<{ sha: string }>("/commits", {
    message: opts.message,
    tree: tree.sha,
    parents: [opts.parent],
    author: opts.author,
  });

  const res = await gh(`${git}/refs/heads/${encodePath(ref.branch)}`, token, {
    method: "PATCH",
    body: JSON.stringify({ sha: commit.sha, force: opts.force }),
  });
  if (res.status === 422 && opts.force) {
    await post("/refs", { ref: `refs/heads/${ref.branch}`, sha: commit.sha });
  } else if (res.status === 422) {
    throw new GitHubError(409, "branch_moved");
  } else if (!res.ok) await fail(res, `ref ${ref.repo}:${ref.branch}`);
  return commit.sha;
}

// ---------- GraphQL: carpetas con el texto de sus archivos en una sola petición ----------

export interface TreeFile {
  name: string;
  sha: string;
  text: string | null; // null si es binario o demasiado grande
}

async function graphql<T>(token: string, ref: RepoRef, query: string, variables: Record<string, string>): Promise<T> {
  const res = await gh("/graphql", token, { method: "POST", body: JSON.stringify({ query, variables }) });
  if (!res.ok) await fail(res, `graphql ${ref.repo}`);
  const json = await res.json<{ data?: { repository: T | null }; errors?: unknown[] }>();
  if (json.errors?.length || !json.data?.repository) {
    console.error(`[github] graphql ${ref.repo}: ${JSON.stringify(json.errors ?? json).slice(0, 500)}`);
    throw new GitHubError(502, "github_error");
  }
  return json.data.repository;
}

export interface BranchState {
  head: string; // commit
  tree: string;
  files: ({ sha: string; text: string | null } | null)[]; // null = no existe; text null = binario o > 1 MB
}

/** Punta de la rama y el blob de cada ruta en ella, en una sola consulta. */
export async function branchState(env: AppEnv, ref: RepoRef, paths: string[]): Promise<BranchState> {
  const token = await installationToken(env, ref.installationId, ref.repo);
  const [owner, name] = ref.repo.split("/");
  const vars = paths.map((_, i) => `, $e${i}: String!`).join("");
  const fields = paths
    .map((_, i) => `f${i}: object(expression: $e${i}) { ... on Blob { oid text isTruncated } }`)
    .join("\n");
  const query = `query($owner: String!, $name: String!, $qn: String!${vars}) { repository(owner: $owner, name: $name) {
    ref(qualifiedName: $qn) { target { oid ... on Commit { tree { oid } } } }
    ${fields} } }`;
  const variables: Record<string, string> = { owner: owner!, name: name!, qn: `refs/heads/${ref.branch}` };
  paths.forEach((p, i) => (variables[`e${i}`] = `${ref.branch}:${p}`));

  type Blob = { oid: string; text: string | null; isTruncated: boolean } | null;
  const repo = await graphql<{ ref: { target: { oid: string; tree?: { oid: string } } } | null } & Record<string, Blob>>(
    token,
    ref,
    query,
    variables,
  );
  if (!repo.ref?.target.tree) throw new GitHubError(404, "branch_not_found");
  return {
    head: repo.ref.target.oid,
    tree: repo.ref.target.tree.oid,
    files: paths.map((_, i) => {
      const b = repo[`f${i}`] as Blob;
      return b?.oid ? { sha: b.oid, text: b.isTruncated ? null : b.text } : null;
    }),
  };
}

/** Archivos (no subcarpetas) de cada carpeta, en el mismo orden; null si la carpeta no existe. */
export async function listFolders(env: AppEnv, ref: RepoRef, dirs: string[]): Promise<(TreeFile[] | null)[]> {
  if (dirs.length === 0) return [];
  const token = await installationToken(env, ref.installationId, ref.repo);
  const [owner, name] = ref.repo.split("/");
  const vars = dirs.map((_, i) => `$e${i}: String!`).join(", ");
  const fields = dirs
    .map(
      (_, i) =>
        `d${i}: object(expression: $e${i}) { ... on Tree { entries { name type oid object { ... on Blob { text isTruncated } } } } }`,
    )
    .join("\n");
  const query = `query($owner: String!, $name: String!, ${vars}) { repository(owner: $owner, name: $name) { ${fields} } }`;
  const variables: Record<string, string> = { owner: owner!, name: name! };
  dirs.forEach((d, i) => (variables[`e${i}`] = `${ref.branch}:${d}`));

  type Entry = { name: string; type: string; oid: string; object: { text: string | null; isTruncated: boolean } | null };
  const repo = await graphql<Record<string, { entries?: Entry[] } | null>>(token, ref, query, variables);
  return dirs.map((_, i) => {
    const tree = repo[`d${i}`];
    if (!tree?.entries) return null;
    return tree.entries
      .filter((e) => e.type === "blob")
      .map((e) => ({ name: e.name, sha: e.oid, text: e.object && !e.object.isTruncated ? e.object.text : null }));
  });
}

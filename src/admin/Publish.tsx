import { useEffect, useState } from "react";
import type {
  CmsConfig,
  ConflictResponse,
  ContentFile,
  PublishRequest,
  PublishResponse,
  SiteConfigResponse,
} from "../shared/types";
import { ApiError, errorMessage, get, post } from "./api";
import { contentUrl } from "./Editor";
import { entrySchemaOf } from "./Folder";
import { dropPending, rebasePending, type Pending, type PendingMap } from "./pending";
import { diff, pathKey, pathLabel, type FieldSchema } from "./schema";

// #19: revisa los cambios guardados en local y los publica en un solo commit (un deploy), o los manda a la
// rama de preview si el sitio la declara. Los conflictos se resuelven por archivo: rebasar o descartar.

type Conflicts = Record<string, ContentFile | null>;
type Result = { target: "publish" | "preview"; res: PublishResponse };

const show = (v: unknown) => (v == null ? "—" : typeof v === "string" ? v : JSON.stringify(v));

export function PublishPanel({
  siteId,
  site,
  config,
  pending,
  onClose,
}: {
  siteId: string;
  site: SiteConfigResponse["site"];
  config: CmsConfig;
  pending: PendingMap;
  onClose: () => void;
}) {
  const [schemas, setSchemas] = useState<Record<string, FieldSchema>>({});
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState<"publish" | "preview" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<Conflicts>({});
  const [result, setResult] = useState<Result | null>(null);

  const items = Object.values(pending).sort((a, b) => a.path.localeCompare(b.path));

  // Esquemas de las colecciones con cambios, solo para mostrar etiquetas legibles en el diff.
  const names = [...new Set(items.map((p) => p.collection))].sort().join(",");
  useEffect(() => {
    for (const col of config.collections) {
      if (!names.split(",").includes(col.name) || !col.schema) continue;
      get<ContentFile>(`${contentUrl(siteId)}?path=${encodeURIComponent(col.schema)}`)
        .then((f) => {
          const s = f.content as FieldSchema;
          setSchemas((m) => ({ ...m, [col.name]: col.type === "folder" ? entrySchemaOf(s) : s }));
        })
        .catch(() => {});
    }
  }, [siteId, config, names]);

  async function send(target: "publish" | "preview") {
    setBusy(target);
    setError(null);
    setResult(null);
    const body: PublishRequest = {
      changes: items.map((p) => ({ path: p.path, content: p.draft, sha: p.sha })),
      message: message.trim() || undefined,
    };
    try {
      const res = await post<PublishResponse>(`/api/sites/${encodeURIComponent(siteId)}/${target}`, body);
      if (target === "publish") {
        dropPending(siteId, body.changes.map((c) => c.path));
        setMessage("");
      }
      setConflicts({});
      setResult({ target, res });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && e.data.error === "conflict")
        setConflicts(
          Object.fromEntries((e.data as unknown as ConflictResponse).conflicts.map((c) => [c.path, c.current])),
        );
      else setError(errorMessage(e));
    }
    setBusy(null);
  }

  const resolve = (path: string, keepMine: boolean) => {
    if (keepMine) rebasePending(siteId, path, conflicts[path] ?? null);
    else dropPending(siteId, [path]);
    setConflicts(({ [path]: _, ...rest }) => rest);
  };

  const discard = (p: Pending) => {
    if (confirm(`¿Descartar los cambios sin publicar de ${p.path}?`)) dropPending(siteId, [p.path]);
  };

  const nConflicts = Object.keys(conflicts).length;
  const commitUrl = (sha: string) => `https://github.com/${site.repo}/commit/${sha}`;

  return (
    <div className="fixed inset-0 z-10 flex justify-end bg-black/30" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="publish-title"
        className="flex h-full w-full max-w-2xl flex-col bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center border-b border-gray-200 px-6 py-4">
          <h2 id="publish-title" className="text-lg font-semibold">
            Cambios sin publicar
          </h2>
          <button onClick={onClose} className="ml-auto text-sm text-gray-500 hover:text-gray-900">
            Cerrar
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {result && (
            <div className="mb-4 rounded bg-green-50 p-3 text-sm text-green-800" role="status">
              {result.target === "publish" ? "Publicado en " : "Preview creada en "}
              <code>{result.res.branch}</code> ·{" "}
              <a href={commitUrl(result.res.commit)} target="_blank" rel="noreferrer" className="font-mono underline">
                {result.res.commit.slice(0, 7)}
              </a>
              {result.target === "publish" ? (
                <p className="mt-1 text-xs">El sitio se desplegará en unos minutos.</p>
              ) : result.res.url ? (
                <p className="mt-1 text-xs">
                  Estará lista en unos minutos en{" "}
                  <a href={result.res.url} target="_blank" rel="noreferrer" className="underline">
                    {result.res.url}
                  </a>
                  . Los cambios siguen sin publicar.
                </p>
              ) : (
                <p className="mt-1 text-xs">Los cambios siguen sin publicar.</p>
              )}
            </div>
          )}

          {nConflicts > 0 && (
            <p className="mb-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm" role="alert">
              {nConflicts === 1 ? "Un archivo cambió" : `${nConflicts} archivos cambiaron`} en GitHub desde que los
              editaste. Elige qué hacer con cada uno y vuelve a publicar.
            </p>
          )}

          {items.length === 0 && !result && <p className="text-sm text-gray-500">No hay cambios guardados.</p>}

          {items.map((p) => {
            const schema = schemas[p.collection];
            const changes = p.draft === null ? [] : diff(p.original, p.draft);
            const conflict = p.path in conflicts;
            return (
              <section key={p.path} className="mb-6">
                <div className="mb-2 flex items-center gap-2">
                  <h3 className="min-w-0 flex-1 truncate text-sm font-semibold">
                    {p.locale && `${p.locale.toUpperCase()} · `}
                    {p.path}{" "}
                    <span className="text-xs font-normal text-gray-500">
                      {p.draft === null ? "(borrar)" : p.sha === null ? "(archivo nuevo)" : ""}
                    </span>
                  </h3>
                  <button onClick={() => discard(p)} className="shrink-0 text-xs text-gray-500 hover:text-red-700">
                    Descartar
                  </button>
                </div>
                {conflict && (
                  <div className="mb-2 flex flex-wrap gap-2 rounded border border-amber-300 bg-amber-50 p-2 text-xs">
                    <span className="w-full">
                      {conflicts[p.path] ? "Alguien más lo cambió." : "Alguien más lo borró."}
                    </span>
                    <button onClick={() => resolve(p.path, true)} className="rounded bg-gray-900 px-2 py-1 text-white">
                      Aplicar mis cambios sobre la versión actual
                    </button>
                    <button onClick={() => resolve(p.path, false)} className="rounded border border-gray-300 px-2 py-1">
                      Descartar mis cambios
                    </button>
                  </div>
                )}
                {p.draft === null ? (
                  <p className="text-sm text-red-700">Se borrará el archivo.</p>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {changes.map((c) => (
                      <li key={pathKey(c.path)} className="rounded border border-gray-200 p-2 text-sm">
                        <p className="mb-1 text-xs text-gray-500">
                          {schema ? pathLabel(schema, c.path) : pathKey(c.path) || "Documento"}
                        </p>
                        {c.before !== undefined && (
                          <p className="whitespace-pre-wrap text-red-700 line-through decoration-red-300">{show(c.before)}</p>
                        )}
                        {c.after !== undefined && <p className="whitespace-pre-wrap text-green-800">{show(c.after)}</p>}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            );
          })}
        </div>

        {items.length > 0 && (
          <div className="flex flex-col gap-2 border-t border-gray-200 px-6 py-4">
            <label htmlFor="commit-msg" className="text-sm text-gray-700">
              Descripción del cambio (opcional)
            </label>
            <input
              id="commit-msg"
              value={message}
              maxLength={200}
              onChange={(e) => setMessage(e.target.value)}
              placeholder="cms: actualizar …"
              className="rounded border border-gray-300 px-2 py-1.5 text-sm"
            />
            {error && (
              <p className="text-sm text-red-600" role="alert">
                {error}
              </p>
            )}
            <div className="flex gap-2">
              {config.preview && (
                <button
                  onClick={() => send("preview")}
                  disabled={busy !== null || nConflicts > 0}
                  className="flex-1 rounded border border-gray-300 px-3 py-2 disabled:opacity-40"
                >
                  {busy === "preview" ? "Creando preview…" : "Crear preview"}
                </button>
              )}
              <button
                onClick={() => send("publish")}
                disabled={busy !== null || nConflicts > 0}
                className="flex-1 rounded bg-blue-600 px-3 py-2 text-white disabled:opacity-40"
              >
                {busy === "publish"
                  ? "Publicando…"
                  : `Publicar ${items.length === 1 ? "1 archivo" : `${items.length} archivos`} en ${site.branch}`}
              </button>
            </div>
            <p className="text-xs text-gray-500">Todo va en un solo commit: un solo deploy.</p>
          </div>
        )}
      </div>
    </div>
  );
}

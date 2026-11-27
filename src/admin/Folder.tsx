import { marked } from "marked";
import { useEffect, useMemo, useState } from "react";
import {
  SLUG_PATTERN,
  type CmsFolder,
  type CollectionEntriesResponse,
  type ContentFile,
  type FolderEntry,
  type MarkdownContent,
} from "../shared/types";
import { api, ApiError, errorMessage, get } from "./api";
import { contentUrl, Field, FormContext, inputCls, LeafRow, Message, Review, type Doc, type FormCtx } from "./Editor";
import { defaultValue, getIn, orderKeys, setIn, validate, type FieldSchema } from "./schema";

// Colecciones folder (#12): un `.md` por entrada y idioma. Lista de entradas → editor de una entrada con el
// frontmatter (formulario del esquema) y el cuerpo Markdown, idiomas lado a lado como en los singletons.
// El slug es el nombre del archivo y es el mismo en todos los idiomas; no se renombra una vez guardado.

const slugRe = new RegExp(SLUG_PATTERN);

interface Dir {
  path: string;
  locale: string | null;
}

const dirsOf = (col: CmsFolder, locales: string[]): Dir[] =>
  col.path.includes("{locale}")
    ? locales.map((l) => ({ path: col.path.replace("{locale}", l), locale: l }))
    : [{ path: col.path, locale: null }];

const fileKey = (locale: string | null) => locale ?? "";

/** Esquema del documento completo `{ data, body }` para reutilizar validación, diff y revisión. */
const entrySchemaOf = (fm: FieldSchema): FieldSchema => ({
  type: "object",
  properties: { data: fm, body: { type: "string", title: "Contenido", widget: "textarea" } },
  required: ["data", "body"],
});

const today = () => new Date().toLocaleDateString("sv-SE"); // AAAA-MM-DD en hora local

export function slugify(text: string): string {
  return text
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
}

const titleOf = (data: Record<string, unknown> | null | undefined) =>
  typeof data?.title === "string" && data.title.trim() ? data.title : null;

// ---------- Lista ----------

export function FolderCollection({
  siteId,
  repo,
  locales,
  defaultLocale,
  collection,
  onDirty,
}: {
  siteId: string;
  repo: string;
  locales: string[];
  defaultLocale: string;
  collection: CmsFolder;
  onDirty: (dirty: boolean) => void;
}) {
  const [schema, setSchema] = useState<FieldSchema | null>(null);
  const [entries, setEntries] = useState<FolderEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<{ entry: FolderEntry | null } | null>(null);
  const [query, setQuery] = useState("");
  const dirs = useMemo(() => dirsOf(collection, locales), [collection, locales]);

  const loadEntries = () =>
    get<CollectionEntriesResponse>(
      `/api/sites/${encodeURIComponent(siteId)}/collections/${encodeURIComponent(collection.name)}`,
    )
      .then((d) => setEntries(d.entries))
      .catch((e) => setError(errorMessage(e)));

  useEffect(() => {
    if (!collection.schema) return setError("La colección no declara un esquema (campo `schema` en cms.config.json).");
    get<ContentFile>(`${contentUrl(siteId)}?path=${encodeURIComponent(collection.schema)}`)
      .then((f) => setSchema(f.content as FieldSchema))
      .catch((e) => setError(errorMessage(e)));
    void loadEntries();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteId, collection]);

  const mainFile = (e: FolderEntry) =>
    e.files[fileKey(dirs.find((d) => d.locale === defaultLocale)?.locale ?? dirs[0]!.locale)] ??
    Object.values(e.files)[0];

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (entries ?? [])
      .map((e) => {
        const data = mainFile(e)?.data;
        return {
          entry: e,
          title: titleOf(data) ?? e.slug,
          date: typeof data?.date === "string" ? data.date : "",
          draft: Object.values(e.files).some((f) => f.data?.draft === true),
          missing: dirs.filter((d) => d.locale && !e.files[fileKey(d.locale)]).map((d) => d.locale!),
          invalid: Object.values(e.files).some((f) => f.data === null),
        };
      })
      .filter((r) => !q || r.title.toLowerCase().includes(q) || r.entry.slug.includes(q))
      .sort((a, b) => b.date.localeCompare(a.date) || a.entry.slug.localeCompare(b.entry.slug));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entries, query, dirs, defaultLocale]);

  if (error) return <Message text={error} />;
  if (!schema || !entries) return <Message text="Cargando entradas…" muted />;

  if (open)
    return (
      <EntryEditor
        key={open.entry?.slug ?? "nueva"}
        siteId={siteId}
        repo={repo}
        dirs={dirs}
        defaultLocale={defaultLocale}
        fmSchema={schema}
        entry={open.entry}
        existingSlugs={entries.map((e) => e.slug)}
        onDirty={onDirty}
        onBack={() => {
          setOpen(null);
          setEntries(null);
          void loadEntries();
        }}
      />
    );

  return (
    <main className="mx-auto w-full max-w-4xl p-6">
      <div className="mb-4 flex items-center gap-3">
        <h2 className="text-xl font-semibold">{collection.label}</h2>
        <input
          type="search"
          aria-label="Buscar entradas"
          placeholder="Buscar…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          className="ml-auto w-56 rounded border border-gray-300 px-2 py-1.5 text-sm"
        />
        <button onClick={() => setOpen({ entry: null })} className="rounded bg-gray-900 px-3 py-1.5 text-sm text-white">
          + Nueva entrada
        </button>
      </div>
      {rows.length === 0 ? (
        <p className="text-sm text-gray-500">{entries.length === 0 ? "Aún no hay entradas." : "Sin resultados."}</p>
      ) : (
        <ul className="divide-y divide-gray-200 rounded border border-gray-200">
          {rows.map((r) => (
            <li key={r.entry.slug}>
              <button
                onClick={() => setOpen({ entry: r.entry })}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-gray-50"
              >
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{r.title}</span>
                  <span className="block truncate text-xs text-gray-500">
                    {r.entry.slug}
                    {r.date && ` · ${r.date}`}
                  </span>
                </span>
                {r.invalid && <Badge tone="red">Frontmatter ilegible</Badge>}
                {r.missing.map((l) => (
                  <Badge key={l} tone="amber">
                    Falta {l.toUpperCase()}
                  </Badge>
                ))}
                <Badge tone={r.draft ? "gray" : "green"}>{r.draft ? "Borrador" : "Publicado"}</Badge>
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

const TONES = {
  red: "bg-red-100 text-red-700",
  amber: "bg-amber-100 text-amber-800",
  gray: "bg-gray-100 text-gray-700",
  green: "bg-green-100 text-green-800",
};

function Badge({ tone, children }: { tone: keyof typeof TONES; children: string | string[] }) {
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${TONES[tone]}`}>{children}</span>;
}

// ---------- Entrada ----------

function EntryEditor({
  siteId,
  repo,
  dirs,
  defaultLocale,
  fmSchema,
  entry,
  existingSlugs,
  onDirty,
  onBack,
}: {
  siteId: string;
  repo: string;
  dirs: Dir[];
  defaultLocale: string;
  fmSchema: FieldSchema;
  entry: FolderEntry | null; // null = entrada nueva
  existingSlugs: string[];
  onDirty: (dirty: boolean) => void;
  onBack: () => void;
}) {
  const schema = useMemo(() => entrySchemaOf(fmSchema), [fmSchema]);
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [slug, setSlug] = useState(entry?.slug ?? "");
  const [slugTouched, setSlugTouched] = useState(entry !== null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const normalize = (v: unknown): MarkdownContent => {
    const c = v as MarkdownContent;
    return { data: orderKeys(fmSchema, c.data) as Record<string, unknown>, body: c.body };
  };

  const blank = (locale: string | null): Doc => {
    const data = defaultValue(fmSchema) as Record<string, unknown>;
    for (const [k, s] of Object.entries(fmSchema.properties ?? {}))
      if ((s.widget === "date" || s.format === "date") && data[k] === "") data[k] = today();
    const dir = dirs.find((d) => d.locale === locale)!;
    return { path: `${dir.path}/${slug}.md`, locale, sha: null, original: null, draft: { data, body: "" } };
  };

  useEffect(() => {
    if (!entry) return setDocs(dirs.map((d) => blank(d.locale)));
    Promise.all(
      dirs
        .filter((d) => entry.files[fileKey(d.locale)])
        .map(async (d): Promise<Doc> => {
          const { path } = entry.files[fileKey(d.locale)]!;
          const f = await get<ContentFile>(`${contentUrl(siteId)}?path=${encodeURIComponent(path)}`);
          const content = normalize(f.content);
          return { path, locale: d.locale, sha: f.sha, original: content, draft: content };
        }),
    )
      .then(setDocs)
      .catch((e) => setError(errorMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry, siteId]);

  // Slug desde el título del idioma principal hasta que se edite a mano o se guarde.
  const locked = entry !== null || (docs ?? []).some((d) => d.sha !== null);
  const mainDoc = docs?.find((d) => d.locale === defaultLocale) ?? docs?.[0];
  const mainTitle = titleOf((mainDoc?.draft as MarkdownContent | undefined)?.data);
  useEffect(() => {
    if (!locked && !slugTouched) setSlug(slugify(mainTitle ?? ""));
  }, [locked, slugTouched, mainTitle]);

  // Los archivos aún no creados siguen al slug.
  useEffect(() => {
    setDocs((ds) =>
      ds?.map((d) => {
        if (d.sha !== null) return d;
        const path = `${dirs.find((x) => x.locale === d.locale)!.path}/${slug}.md`;
        return d.path === path ? d : { ...d, path };
      }) ?? null,
    );
  }, [slug, dirs, docs?.length]);

  const errors = useMemo(() => (docs ?? []).map((d) => validate(schema, d.draft)), [schema, docs]);
  const dirtyDocs = useMemo(
    () => (docs ?? []).filter((d) => JSON.stringify(d.original) !== JSON.stringify(d.draft)),
    [docs],
  );
  useEffect(() => onDirty(dirtyDocs.length > 0), [dirtyDocs.length, onDirty]);
  useEffect(() => () => onDirty(false), [onDirty]);

  if (error) return <Message text={error} />;
  if (!docs) return <Message text="Cargando entrada…" muted />;

  const slugError = locked
    ? null
    : !slug
      ? "Obligatorio"
      : !slugRe.test(slug)
        ? "Solo minúsculas, números y guiones"
        : existingSlugs.includes(slug)
          ? "Ya existe una entrada con ese slug"
          : null;
  const totalErrors = errors.reduce((n, e) => n + e.size, 0) + (slugError ? 1 : 0);
  const absent = dirs.filter((d) => !docs.some((x) => x.locale === d.locale));
  const saved = docs.filter((d) => d.sha !== null);

  const update = (fn: (d: Doc) => unknown, only?: number) =>
    setDocs((ds) => ds!.map((d, j) => (only === undefined || j === only ? { ...d, draft: normalize(fn(d)) } : d)));
  const ctx: FormCtx = {
    siteId,
    root: schema,
    docs,
    errors,
    setValue: (i, path, value) => update((d) => setIn(d.draft, path, value), i),
    setArrays: (path, fn) =>
      update((d) => {
        const arr = getIn(d.draft, path);
        return setIn(d.draft, path, fn(Array.isArray(arr) ? arr : []));
      }),
  };

  const back = () => {
    if (dirtyDocs.length === 0 || confirm("Tienes cambios sin guardar. ¿Salir y descartarlos?")) onBack();
  };

  const addLocale = (locale: string | null) =>
    setDocs((ds) => {
      const next = [...ds!, blank(locale)];
      return dirs.flatMap((d) => next.filter((x) => x.locale === d.locale));
    });
  const dropLocale = (locale: string | null) => setDocs((ds) => ds!.filter((d) => d.locale !== locale));

  async function remove() {
    const title = mainTitle ?? slug;
    const langs = saved.map((d) => d.locale?.toUpperCase()).filter(Boolean).join(", ");
    if (!confirm(`¿Borrar «${title}»${langs ? ` (${langs})` : ""}? Se hará un commit por idioma.`)) return;
    setDeleting(true);
    setError(null);
    for (const d of saved) {
      try {
        await api("DELETE", contentUrl(siteId), { path: d.path, sha: d.sha });
      } catch (e) {
        if (e instanceof ApiError && e.data.error === "file_not_found") continue;
        setDeleting(false);
        if (e instanceof ApiError && e.data.error === "conflict")
          return alert(`${d.path} cambió en GitHub desde que lo abriste. Vuelve a la lista y ábrelo de nuevo.`);
        return alert(errorMessage(e));
      }
    }
    onBack();
  }

  return (
    <main className="min-w-0 flex-1 p-6">
      <div className="mb-6 flex flex-wrap items-center gap-3">
        <button onClick={back} className="text-sm text-gray-500 hover:text-gray-900">
          ← Entradas
        </button>
        <h2 className="min-w-0 truncate text-xl font-semibold">{entry ? (mainTitle ?? entry.slug) : "Nueva entrada"}</h2>
        <div className="ml-auto flex items-center gap-3 text-sm">
          {totalErrors > 0 && <span className="text-red-700">{totalErrors} errores</span>}
          {saved.length > 0 && (
            <button
              onClick={remove}
              disabled={deleting}
              className="rounded border border-red-300 px-3 py-1.5 text-red-700 hover:bg-red-50 disabled:opacity-40"
            >
              {deleting ? "Borrando…" : "Borrar entrada"}
            </button>
          )}
          <button
            onClick={() => setReviewing(true)}
            disabled={dirtyDocs.length === 0}
            className="rounded bg-gray-900 px-3 py-1.5 text-white disabled:opacity-40"
          >
            Revisar y guardar
          </button>
        </div>
      </div>

      <div className="mb-6 flex flex-wrap items-end gap-6">
        <label className="flex flex-col gap-1">
          <span className="text-sm font-medium">Slug</span>
          <span className="text-xs text-gray-500">
            {locked ? "Nombre del archivo y URL; no se puede cambiar." : "Nombre del archivo y URL (desde el título)."}
          </span>
          <input
            value={slug}
            disabled={locked}
            onChange={(e) => (setSlugTouched(true), setSlug(e.target.value))}
            aria-invalid={slugError ? true : undefined}
            className={`${inputCls(!!slugError)} w-80 font-mono disabled:bg-gray-50 disabled:text-gray-600`}
          />
          {slugError && <span className="text-xs text-red-600">{slugError}</span>}
        </label>
        {dirs.length > 1 && (
          <div className="flex flex-wrap gap-2 text-sm">
            {absent.map((d) => (
              <button
                key={fileKey(d.locale)}
                onClick={() => addLocale(d.locale)}
                className="rounded border border-dashed border-gray-400 px-2 py-1 hover:bg-gray-50"
              >
                + Añadir {d.locale!.toUpperCase()}
              </button>
            ))}
            {docs.length > 1 &&
              docs
                .filter((d) => d.sha === null)
                .map((d) => (
                  <button
                    key={d.path}
                    onClick={() => dropLocale(d.locale)}
                    className="rounded border border-gray-300 px-2 py-1 text-gray-600 hover:bg-gray-50"
                  >
                    Sin {d.locale!.toUpperCase()}
                  </button>
                ))}
          </div>
        )}
      </div>

      <FormContext.Provider value={ctx}>
        <Field schema={fmSchema} path={["data"]} top />
        <div className="mt-8">
          <div className="mb-1 flex items-center gap-3">
            <span className="text-sm font-medium">Contenido</span>
            <span className="text-xs text-gray-500">Markdown</span>
            <div className="ml-auto flex overflow-hidden rounded border border-gray-300 text-xs">
              {(["Editar", "Vista previa"] as const).map((label, i) => (
                <button
                  key={label}
                  onClick={() => setPreview(i === 1)}
                  aria-pressed={preview === (i === 1)}
                  className={`px-2 py-1 ${preview === (i === 1) ? "bg-gray-900 text-white" : "hover:bg-gray-50"}`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <LeafRow schema={schema.properties!.body!} path={["body"]} bare>
            {(i) => {
              const d = docs[i]!;
              const body = (d.draft as MarkdownContent).body;
              return preview ? (
                <MarkdownPreview text={body} />
              ) : (
                <textarea
                  value={body}
                  rows={24}
                  aria-label={`Contenido${d.locale ? ` (${d.locale})` : ""}`}
                  onChange={(e) => ctx.setValue(i, ["body"], e.target.value)}
                  className={`${inputCls(false)} font-mono`}
                />
              );
            }}
          </LeafRow>
        </div>
      </FormContext.Provider>

      {reviewing && (
        <Review
          siteId={siteId}
          repo={repo}
          schema={schema}
          docs={docs}
          dirtyDocs={dirtyDocs}
          totalErrors={totalErrors}
          onDocs={setDocs}
          onClose={() => setReviewing(false)}
        />
      )}
    </main>
  );
}

// Iframe sin permisos (sin scripts ni mismo origen): el HTML del Markdown no puede tocar la sesión del CMS.
const PREVIEW_CSS = `body{font:15px/1.6 system-ui,sans-serif;color:#111;margin:12px;max-width:70ch}
h1,h2,h3{line-height:1.25}img{max-width:100%}pre{background:#f3f4f6;padding:8px;overflow:auto}
code{background:#f3f4f6;padding:0 3px}table{border-collapse:collapse}td,th{border:1px solid #ddd;padding:4px 8px}
blockquote{border-left:3px solid #ddd;margin-left:0;padding-left:12px;color:#555}`;

function MarkdownPreview({ text }: { text: string }) {
  const html = useMemo(() => marked.parse(text, { async: false, gfm: true }), [text]);
  return (
    <iframe
      title="Vista previa"
      sandbox=""
      srcDoc={`<!doctype html><meta charset="utf-8"><style>${PREVIEW_CSS}</style>${html}`}
      className="h-[36rem] w-full rounded border border-gray-300 bg-white"
    />
  );
}

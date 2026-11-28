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
import { errorMessage, get } from "./api";
import {
  contentUrl,
  docFromPending,
  Field,
  FormContext,
  inputCls,
  isUnsaved,
  LeafRow,
  Message,
  saveDocs,
  SaveButton,
  type Doc,
  type FormCtx,
} from "./Editor";
import { dropPending, readPending, savePending, usePending, type PendingMap } from "./pending";
import { defaultValue, getIn, orderKeys, setIn, validate, type FieldSchema } from "./schema";

// Colecciones folder (#12): un `.md` por entrada y idioma. Lista de entradas → editor de una entrada con el
// frontmatter (formulario del esquema) y el cuerpo Markdown, idiomas lado a lado como en los singletons.
// El slug es el nombre del archivo y es el mismo en todos los idiomas; no se renombra una vez guardado.
// Las entradas creadas, editadas o borradas sin publicar (#19) salen de pending.ts y se marcan en la lista.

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
export const entrySchemaOf = (fm: FieldSchema): FieldSchema => ({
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

/** Entradas de la rama con los cambios pendientes de esta colección encima (incluidas las nuevas). */
function withPending(entries: FolderEntry[], pending: PendingMap, collection: string, dirs: Dir[]) {
  const bySlug = new Map(entries.map((e) => [e.slug, { entry: e, pending: 0, deleted: 0, data: {} as Record<string, unknown> }]));
  for (const p of Object.values(pending)) {
    if (p.collection !== collection) continue;
    const dir = dirs.find((d) => d.locale === p.locale && p.path.startsWith(`${d.path}/`));
    if (!dir) continue;
    const slug = p.path.slice(dir.path.length + 1, -".md".length);
    const row = bySlug.get(slug) ?? { entry: { slug, files: {} }, pending: 0, deleted: 0, data: {} };
    row.pending++;
    if (p.draft === null) row.deleted++;
    else row.data[fileKey(p.locale)] = (p.draft as MarkdownContent).data;
    bySlug.set(slug, row);
  }
  return [...bySlug.values()];
}

export function FolderCollection({
  siteId,
  locales,
  defaultLocale,
  collection,
  onDirty,
}: {
  siteId: string;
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
  const pending = usePending(siteId);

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

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const mainKey = fileKey(dirs.find((d) => d.locale === defaultLocale)?.locale ?? dirs[0]!.locale);
    return withPending(entries ?? [], pending, collection.name, dirs)
      .map(({ entry: e, pending: n, deleted, data: pdata }) => {
        // Frontmatter por idioma: el pendiente si lo hay, si no el de la rama.
        const datas: Record<string, Record<string, unknown> | null> = {};
        for (const [k, f] of Object.entries(e.files)) datas[k] = f.data;
        Object.assign(datas, pdata);
        const data = datas[mainKey] ?? Object.values(datas)[0];
        return {
          entry: e,
          title: titleOf(data) ?? e.slug,
          date: typeof data?.date === "string" ? data.date : "",
          draft: Object.values(datas).some((d) => d?.draft === true),
          missing: dirs.filter((d) => d.locale && !(fileKey(d.locale) in datas)).map((d) => d.locale!),
          invalid: Object.values(datas).some((d) => d === null),
          pending: n > 0,
          deleted: n > 0 && deleted === n,
        };
      })
      .filter((r) => !q || r.title.toLowerCase().includes(q) || r.entry.slug.includes(q))
      .sort((a, b) => b.date.localeCompare(a.date) || a.entry.slug.localeCompare(b.entry.slug));
  }, [entries, pending, collection.name, query, dirs, defaultLocale]);

  if (error) return <Message text={error} />;
  if (!schema || !entries) return <Message text="Cargando entradas…" muted />;

  if (open)
    return (
      <EntryEditor
        key={open.entry?.slug ?? "nueva"}
        siteId={siteId}
        collection={collection.name}
        dirs={dirs}
        defaultLocale={defaultLocale}
        fmSchema={schema}
        entry={open.entry}
        existingSlugs={rows.map((r) => r.entry.slug)}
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
                disabled={r.deleted}
                title={r.deleted ? "Se borrará al publicar. Para deshacerlo, descártalo en Publicar." : undefined}
                className="flex w-full items-center gap-3 px-4 py-3 text-left hover:bg-gray-50 disabled:opacity-60 disabled:hover:bg-transparent"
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
                {r.deleted ? (
                  <Badge tone="red">Se borrará al publicar</Badge>
                ) : (
                  r.pending && <Badge tone="blue">Sin publicar</Badge>
                )}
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
  blue: "bg-blue-100 text-blue-800",
};

function Badge({ tone, children }: { tone: keyof typeof TONES; children: string | string[] }) {
  return <span className={`shrink-0 rounded px-1.5 py-0.5 text-xs ${TONES[tone]}`}>{children}</span>;
}

// ---------- Entrada ----------

function EntryEditor({
  siteId,
  collection,
  dirs,
  defaultLocale,
  fmSchema,
  entry,
  existingSlugs,
  onDirty,
  onBack,
}: {
  siteId: string;
  collection: string;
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

  const normalize = (v: unknown): MarkdownContent => {
    const c = v as MarkdownContent;
    return { data: orderKeys(fmSchema, c.data) as Record<string, unknown>, body: c.body };
  };

  const blank = (locale: string | null): Doc => {
    const data = defaultValue(fmSchema) as Record<string, unknown>;
    for (const [k, s] of Object.entries(fmSchema.properties ?? {}))
      if ((s.widget === "date" || s.format === "date") && data[k] === "") data[k] = today();
    const dir = dirs.find((d) => d.locale === locale)!;
    return { path: `${dir.path}/${slug}.md`, locale, sha: null, original: null, saved: null, draft: { data, body: "" } };
  };

  useEffect(() => {
    if (!entry) return setDocs(dirs.map((d) => blank(d.locale)));
    const pending = readPending(siteId);
    Promise.all(
      dirs.map(async (d): Promise<Doc | null> => {
        const path = `${d.path}/${entry.slug}.md`;
        const p = pending[path];
        if (p) return p.draft === null ? null : docFromPending(p);
        if (!entry.files[fileKey(d.locale)]) return null;
        const f = await get<ContentFile>(`${contentUrl(siteId)}?path=${encodeURIComponent(path)}`);
        const content = normalize(f.content);
        return { path, locale: d.locale, sha: f.sha, original: content, saved: content, draft: content };
      }),
    )
      .then((ds) => setDocs(ds.filter((d) => d !== null)))
      .catch((e) => setError(errorMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [entry, siteId]);

  // Slug desde el título del idioma principal hasta que se edite a mano o se guarde.
  const locked = entry !== null || (docs ?? []).some((d) => d.sha !== null || d.saved !== null);
  const mainDoc = docs?.find((d) => d.locale === defaultLocale) ?? docs?.[0];
  const mainTitle = titleOf((mainDoc?.draft as MarkdownContent | undefined)?.data);
  useEffect(() => {
    if (!locked && !slugTouched) setSlug(slugify(mainTitle ?? ""));
  }, [locked, slugTouched, mainTitle]);

  // Los archivos aún no creados siguen al slug.
  useEffect(() => {
    setDocs((ds) =>
      ds?.map((d) => {
        if (d.sha !== null || d.saved !== null) return d;
        const path = `${dirs.find((x) => x.locale === d.locale)!.path}/${slug}.md`;
        return d.path === path ? d : { ...d, path };
      }) ?? null,
    );
  }, [slug, dirs, docs?.length]);

  const errors = useMemo(() => (docs ?? []).map((d) => validate(schema, d.draft)), [schema, docs]);
  const unsaved = (docs ?? []).filter(isUnsaved).length;
  useEffect(() => onDirty(unsaved > 0), [unsaved, onDirty]);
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
  const stored = docs.filter((d) => d.sha !== null || d.saved !== null); // en la rama o guardada en local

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
    if (unsaved === 0 || confirm("Tienes cambios sin guardar. ¿Salir y descartarlos?")) onBack();
  };

  const addLocale = (locale: string | null) =>
    setDocs((ds) => {
      const next = [...ds!, blank(locale)];
      return dirs.flatMap((d) => next.filter((x) => x.locale === d.locale));
    });
  // Un idioma aún no publicado se quita también de los pendientes.
  const dropLocale = (doc: Doc) => {
    if (doc.saved !== null) dropPending(siteId, [doc.path]);
    setDocs((ds) => ds!.filter((d) => d.locale !== doc.locale));
  };

  /** Borrar = pendiente de publicar: los archivos de la rama se borran al publicar; los nuevos se descartan. */
  function remove() {
    const title = mainTitle ?? slug;
    const langs = stored.map((d) => d.locale?.toUpperCase()).filter(Boolean).join(", ");
    if (!confirm(`¿Borrar «${title}»${langs ? ` (${langs})` : ""}? Se borrará al publicar.`)) return;
    const inRepo = stored.filter((d) => d.sha !== null);
    dropPending(siteId, stored.filter((d) => d.sha === null).map((d) => d.path));
    savePending(
      siteId,
      inRepo.map((d) => ({ path: d.path, locale: d.locale, collection, sha: d.sha, original: d.original, draft: null })),
    );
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
          {stored.length > 0 && (
            <button
              onClick={remove}
              className="rounded border border-red-300 px-3 py-1.5 text-red-700 hover:bg-red-50"
            >
              Borrar entrada
            </button>
          )}
          <SaveButton
            unsaved={unsaved}
            errors={totalErrors}
            onSave={() => setDocs((ds) => saveDocs(siteId, collection, ds!))}
          />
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
                    onClick={() => dropLocale(d)}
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

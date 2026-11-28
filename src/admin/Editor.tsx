import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  MEDIA_MAX_BYTES,
  MEDIA_TYPES,
  type CmsSingleton,
  type ConflictResponse,
  type ContentFile,
  type MediaItem,
  type MediaListResponse,
  type SaveContentResponse,
  type SiteConfigResponse,
} from "../shared/types";
import { api, ApiError, errorMessage, get, uploadMedia } from "./api";
import { FolderCollection } from "./Folder";
import {
  countErrors,
  defaultValue,
  diff,
  getIn,
  pathKey,
  pathLabel,
  setIn,
  validate,
  type Errors,
  type FieldSchema,
  type Path,
} from "./schema";

// Editor generado desde el esquema del sitio: cada colección se edita con un formulario derivado de su
// content/schema.json. Las colecciones i18n muestran todos los idiomas lado a lado; la estructura
// (añadir/quitar/mover elementos de listas) se aplica a todos a la vez para mantenerlos alineados.
// Las colecciones folder (#12) viven en Folder.tsx y reutilizan el formulario y la revisión de aquí.

export interface Doc {
  path: string;
  locale: string | null;
  sha: string | null; // null = el archivo aún no existe en la rama
  original: unknown;
  draft: unknown;
}

type Loaded = SiteConfigResponse;

export function Editor({ siteId, navigate }: { siteId: string; navigate: (to: string) => void }) {
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [colName, setColName] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    get<Loaded>(`/api/sites/${encodeURIComponent(siteId)}/config`)
      .then((d) => {
        setData(d);
        setColName(d.config.collections[0]?.name ?? null);
      })
      .catch((e) => setError(errorMessage(e)));
  }, [siteId]);

  // Avisar antes de cerrar la pestaña con cambios sin guardar.
  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    addEventListener("beforeunload", onUnload);
    return () => removeEventListener("beforeunload", onUnload);
  }, [dirty]);

  const leave = (fn: () => void) => {
    if (!dirty || confirm("Tienes cambios sin guardar. ¿Salir y descartarlos?")) fn();
  };

  if (error) return <Message text={error} />;
  if (!data) return <Message text="Cargando sitio…" muted />;
  const collection = data.config.collections.find((c) => c.name === colName);

  return (
    <div className="flex min-h-screen flex-col font-sans">
      <header className="flex items-center gap-4 border-b border-gray-200 px-6 py-3">
        <a
          href="/"
          onClick={(e) => (e.preventDefault(), leave(() => navigate("/")))}
          className="text-sm text-gray-500 hover:text-gray-900"
        >
          ← Sitios
        </a>
        <h1 className="font-semibold">{data.site.name}</h1>
        <span className="text-xs text-gray-500">
          {data.site.repo} · rama <code>{data.site.branch}</code>
        </span>
        {data.config.collections.length > 1 && (
          <select
            aria-label="Colección"
            value={colName ?? ""}
            onChange={(e) => leave(() => (setDirty(false), setColName(e.target.value)))}
            className="ml-auto rounded border border-gray-300 px-2 py-1 text-sm"
          >
            {data.config.collections.map((c) => (
              <option key={c.name} value={c.name}>
                {c.label}
              </option>
            ))}
          </select>
        )}
      </header>
      {collection?.type === "folder" ? (
        <FolderCollection
          key={collection.name}
          siteId={siteId}
          repo={data.site.repo}
          locales={data.config.locales}
          defaultLocale={data.config.defaultLocale}
          collection={collection}
          onDirty={setDirty}
        />
      ) : collection ? (
        <CollectionEditor
          key={collection.name}
          siteId={siteId}
          repo={data.site.repo}
          locales={data.config.locales}
          collection={collection}
          onDirty={setDirty}
        />
      ) : (
        <Message text="El sitio no declara colecciones en cms.config.json." />
      )}
    </div>
  );
}

export function Message({ text, muted }: { text: string; muted?: boolean }) {
  return (
    <p className={`p-8 font-sans ${muted ? "text-sm text-gray-500" : ""}`} role={muted ? "status" : "alert"}>
      {text}{" "}
      {!muted && (
        <a href="/" className="underline">
          Volver
        </a>
      )}
    </p>
  );
}

// ---------- Colección ----------

export const contentUrl = (siteId: string) => `/api/sites/${encodeURIComponent(siteId)}/content`;

function filesOf(collection: CmsSingleton, locales: string[]): { path: string; locale: string | null }[] {
  if (collection.i18n && collection.path.includes("{locale}"))
    return locales.map((l) => ({ path: collection.path.replace("{locale}", l), locale: l }));
  return [{ path: collection.path, locale: null }];
}

interface Section {
  path: Path;
  label: string;
}

function sectionsOf(schema: FieldSchema, collection: CmsSingleton): Section[] {
  if (schema.type !== "object" || !schema.properties) return [{ path: [], label: collection.label }];
  const props = schema.properties;
  const grouped = (collection.groups ?? []).filter((g) => props[g.field]);
  const rest = Object.keys(props).filter((k) => !grouped.some((g) => g.field === k));
  return [
    ...grouped.map((g) => ({ path: [g.field], label: g.label })),
    ...rest.map((k) => ({ path: [k], label: props[k]?.title ?? k })),
  ];
}

function CollectionEditor({
  siteId,
  repo,
  locales,
  collection,
  onDirty,
}: {
  siteId: string;
  repo: string;
  locales: string[];
  collection: CmsSingleton;
  onDirty: (dirty: boolean) => void;
}) {
  const [schema, setSchema] = useState<FieldSchema | null>(null);
  const [docs, setDocs] = useState<Doc[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState(0);
  const [reviewing, setReviewing] = useState(false);

  useEffect(() => {
    if (!collection.schema) return setError("La colección no declara un esquema (campo `schema` en cms.config.json).");
    const url = contentUrl(siteId);
    (async () => {
      const s = (await get<ContentFile>(`${url}?path=${encodeURIComponent(collection.schema!)}`)).content as FieldSchema;
      const loaded = await Promise.all(
        filesOf(collection, locales).map(async ({ path, locale }): Promise<Doc> => {
          try {
            const f = await get<ContentFile>(`${url}?path=${encodeURIComponent(path)}`);
            return { path, locale, sha: f.sha, original: f.content, draft: f.content };
          } catch (e) {
            // Idioma nuevo: se crea al guardar a partir de un documento vacío.
            if (e instanceof ApiError && e.data.error === "file_not_found")
              return { path, locale, sha: null, original: null, draft: defaultValue(s) };
            throw e;
          }
        }),
      );
      setSchema(s);
      setDocs(loaded);
    })().catch((e) => setError(errorMessage(e)));
  }, [siteId, collection, locales]);

  const errors = useMemo(() => (schema && docs ? docs.map((d) => validate(schema, d.draft)) : []), [schema, docs]);
  const dirtyDocs = useMemo(
    () => (docs ?? []).filter((d) => JSON.stringify(d.original) !== JSON.stringify(d.draft)),
    [docs],
  );
  useEffect(() => onDirty(dirtyDocs.length > 0), [dirtyDocs.length, onDirty]);

  if (error) return <Message text={error} />;
  if (!schema || !docs) return <Message text="Cargando contenido…" muted />;

  const sections = sectionsOf(schema, collection);
  const current = sections[section] ?? sections[0]!;
  const totalErrors = errors.reduce((n, e) => n + e.size, 0);

  const ctx: FormCtx = {
    siteId,
    root: schema,
    docs,
    errors,
    setValue: (i, path, value) =>
      setDocs((ds) => ds!.map((d, j) => (j === i ? { ...d, draft: setIn(d.draft, path, value) } : d))),
    setArrays: (path, fn) =>
      setDocs((ds) =>
        ds!.map((d) => {
          const arr = getIn(d.draft, path);
          return { ...d, draft: setIn(d.draft, path, fn(Array.isArray(arr) ? arr : [])) };
        }),
      ),
  };
  const schemaAt = current.path.reduce<FieldSchema | undefined>((s, k) => s?.properties?.[k as string], schema);
  const isDirtyAt = (path: Path) =>
    dirtyDocs.some((d) => JSON.stringify(getIn(d.original, path)) !== JSON.stringify(getIn(d.draft, path)));

  return (
    <div className="flex flex-1">
      <nav aria-label="Secciones" className="w-60 shrink-0 border-r border-gray-200 py-4">
        <ul>
          {sections.map((s, i) => {
            const n = errors.reduce((acc, e) => acc + countErrors(e, s.path), 0);
            return (
              <li key={pathKey(s.path)}>
                <button
                  onClick={() => setSection(i)}
                  aria-current={i === section ? "page" : undefined}
                  className={`flex w-full items-center gap-2 px-4 py-1.5 text-left text-sm ${
                    i === section ? "bg-gray-100 font-medium" : "hover:bg-gray-50"
                  }`}
                >
                  <span className="flex-1">{s.label}</span>
                  {isDirtyAt(s.path) && <span title="Con cambios" className="h-2 w-2 rounded-full bg-blue-500" />}
                  {n > 0 && (
                    <span title={`${n} errores`} className="rounded bg-red-100 px-1.5 text-xs text-red-700">
                      {n}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <main className="min-w-0 flex-1 p-6">
        <div className="mb-6 flex items-center gap-4">
          <h2 className="text-xl font-semibold">{current.label}</h2>
          <div className="ml-auto flex items-center gap-3 text-sm">
            {totalErrors > 0 && <span className="text-red-700">{totalErrors} errores</span>}
            <button
              onClick={() => setReviewing(true)}
              disabled={dirtyDocs.length === 0}
              className="rounded bg-gray-900 px-3 py-1.5 text-white disabled:opacity-40"
            >
              Revisar y guardar
            </button>
          </div>
        </div>
        {schemaAt?.description && <p className="-mt-4 mb-6 text-sm text-gray-500">{schemaAt.description}</p>}
        <FormContext.Provider value={ctx}>
          {schemaAt && <Field schema={schemaAt} path={current.path} top />}
        </FormContext.Provider>
      </main>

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
    </div>
  );
}

// ---------- Formulario ----------

export interface FormCtx {
  siteId: string;
  root: FieldSchema;
  docs: Doc[];
  errors: Errors[];
  setValue: (doc: number, path: Path, value: unknown) => void;
  setArrays: (path: Path, fn: (arr: unknown[]) => unknown[]) => void;
}

export const FormContext = createContext<FormCtx>(null!);

export function Field({ schema, path, top, optional }: { schema: FieldSchema; path: Path; top?: boolean; optional?: boolean }) {
  if (schema.type === "object") return <ObjectField schema={schema} path={path} top={top} />;
  if (schema.type === "array") return <ArrayField schema={schema} path={path} />;
  return (
    <LeafRow schema={schema} path={path} optional={optional}>
      {(i) => <LeafInput schema={schema} path={path} doc={i} optional={optional} />}
    </LeafRow>
  );
}

function ObjectField({ schema, path, top }: { schema: FieldSchema; path: Path; top?: boolean }) {
  const fields = Object.entries(schema.properties ?? {}).map(([k, s]) => (
    <Field key={k} schema={s} path={[...path, k]} optional={!schema.required?.includes(k)} />
  ));
  if (top || typeof path[path.length - 1] === "number") return <div className="flex flex-col gap-5">{fields}</div>;
  return (
    <fieldset className="flex flex-col gap-5 rounded border border-gray-200 p-4">
      <legend className="px-1 text-sm font-semibold">{schema.title ?? path[path.length - 1]}</legend>
      {schema.description && <p className="-mt-2 text-xs text-gray-500">{schema.description}</p>}
      {fields}
    </fieldset>
  );
}

function ArrayField({ schema, path }: { schema: FieldSchema; path: Path }) {
  const { docs, errors, setArrays } = useContext(FormContext);
  const items = schema.items ?? {};
  const lengths = docs.map((d) => {
    const v = getIn(d.draft, path);
    return Array.isArray(v) ? v.length : 0;
  });
  const n = Math.max(0, ...lengths);
  const listErrors = docs.flatMap((d, i) => {
    const e = errors[i]?.get(pathKey(path));
    return e ? [docs.length > 1 && d.locale ? `${d.locale.toUpperCase()}: ${e}` : e] : [];
  });
  const isObject = items.type === "object";

  const move = (from: number, to: number) =>
    setArrays(path, (arr) => {
      if (to < 0 || to >= arr.length || from >= arr.length) return arr;
      const next = [...arr];
      [next[from], next[to]] = [next[to], next[from]];
      return next;
    });
  const remove = (at: number) => {
    if (confirm("¿Eliminar este elemento en todos los idiomas?"))
      setArrays(path, (arr) => arr.filter((_, j) => j !== at));
  };

  return (
    <section className="flex flex-col gap-3">
      <div>
        <h3 className="text-sm font-semibold">{schema.title ?? path[path.length - 1]}</h3>
        {schema.description && <p className="text-xs text-gray-500">{schema.description}</p>}
        {listErrors.map((e) => (
          <p key={e} className="text-xs text-red-600">
            {e}
          </p>
        ))}
        {lengths.some((l) => l !== n) && (
          <p className="text-xs text-amber-700">
            Los idiomas tienen distinto número de elementos ({lengths.join(" / ")}).
          </p>
        )}
      </div>
      <ol className="flex flex-col gap-3">
        {Array.from({ length: n }, (_, i) => {
          const controls = (
            <div className="flex shrink-0 gap-1 text-xs">
              <IconButton label="Subir" onClick={() => move(i, i - 1)} disabled={i === 0}>
                ↑
              </IconButton>
              <IconButton label="Bajar" onClick={() => move(i, i + 1)} disabled={i === n - 1}>
                ↓
              </IconButton>
              <IconButton label="Eliminar" onClick={() => remove(i)}>
                ✕
              </IconButton>
            </div>
          );
          return isObject ? (
            <li key={i} className="rounded border border-gray-200 p-4">
              <div className="mb-3 flex items-center gap-2">
                <span className="text-xs font-medium text-gray-500">{i + 1}.</span>
                <span className="flex-1 truncate text-sm font-medium">{summary(items, getIn(docs[0]?.draft, [...path, i]))}</span>
                {controls}
              </div>
              <Field schema={items} path={[...path, i]} />
            </li>
          ) : (
            <li key={i} className="flex items-start gap-2">
              <span className="w-5 pt-2 text-xs text-gray-500">{i + 1}.</span>
              <div className="flex-1">
                <LeafRow schema={items} path={[...path, i]} bare>
                  {(d) => <LeafInput schema={items} path={[...path, i]} doc={d} />}
                </LeafRow>
              </div>
              <div className="pt-1.5">{controls}</div>
            </li>
          );
        })}
      </ol>
      <div>
        <button
          onClick={() => setArrays(path, (arr) => [...arr, defaultValue(items)])}
          disabled={schema.maxItems !== undefined && n >= schema.maxItems}
          className="rounded border border-dashed border-gray-400 px-3 py-1 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-40"
        >
          + Añadir {items.title ? items.title.toLowerCase() : "elemento"}
        </button>
      </div>
    </section>
  );
}

/** Título de un elemento de lista: su primer campo de texto con valor. */
function summary(schema: FieldSchema, value: unknown): string {
  for (const k of Object.keys(schema.properties ?? {})) {
    const v = getIn(value, [k]);
    if (typeof v === "string" && v.trim()) return v;
  }
  return "";
}

export function IconButton({
  label,
  onClick,
  disabled,
  children,
}: {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className="h-7 w-7 rounded border border-gray-300 hover:bg-gray-50 disabled:opacity-30"
    >
      {children}
    </button>
  );
}

/** Un campo escalar: etiqueta y una columna por idioma. */
export function LeafRow({
  schema,
  path,
  optional,
  bare,
  children,
}: {
  schema: FieldSchema;
  path: Path;
  optional?: boolean;
  bare?: boolean;
  children: (doc: number) => ReactNode;
}) {
  const { docs, errors } = useContext(FormContext);
  const key = pathKey(path);
  return (
    <div>
      {!bare && (
        <div className="mb-1">
          <span className="text-sm font-medium">{schema.title ?? path[path.length - 1]}</span>
          {optional && <span className="ml-1 text-xs text-gray-400">(opcional)</span>}
          {schema.description && <p className="text-xs text-gray-500">{schema.description}</p>}
        </div>
      )}
      <div className="grid gap-3" style={{ gridTemplateColumns: `repeat(${docs.length}, minmax(0, 1fr))` }}>
        {docs.map((d, i) => {
          const err = errors[i]?.get(key);
          const changed = JSON.stringify(getIn(d.original, path)) !== JSON.stringify(getIn(d.draft, path));
          return (
            <div key={d.path} className={changed ? "border-l-2 border-blue-500 pl-2" : "border-l-2 border-transparent pl-2"}>
              {d.locale && docs.length > 1 && (
                <span className="text-[10px] font-semibold tracking-wide text-gray-400 uppercase">{d.locale}</span>
              )}
              {children(i)}
              {err && (
                <p className="mt-0.5 text-xs text-red-600" id={`err-${i}-${key}`}>
                  {err}
                </p>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const inputCls = (invalid: boolean) =>
  `w-full rounded border px-2 py-1.5 text-sm ${invalid ? "border-red-400" : "border-gray-300"}`;

function LeafInput({ schema, path, doc, optional }: { schema: FieldSchema; path: Path; doc: number; optional?: boolean }) {
  const { docs, errors, setValue } = useContext(FormContext);
  const d = docs[doc]!;
  const value = getIn(d.draft, path);
  const key = pathKey(path);
  const invalid = errors[doc]?.has(key) ?? false;
  const label = `${schema.title ?? path[path.length - 1]}${d.locale ? ` (${d.locale})` : ""}`;
  const a11y = {
    "aria-label": label,
    "aria-invalid": invalid || undefined,
    "aria-describedby": invalid ? `err-${doc}-${key}` : undefined,
  };
  const set = (v: unknown) => setValue(doc, path, v);

  if (schema.type === "boolean")
    return (
      <label className="flex items-center gap-2 py-1 text-sm">
        <input
          type="checkbox"
          checked={value === true}
          onChange={(e) => set(e.target.checked ? true : optional ? undefined : false)}
          {...a11y}
        />
        Sí
      </label>
    );

  if (schema.enum)
    return (
      <select
        value={value === undefined ? "" : String(value)}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === "") return set(undefined);
          set(schema.enum!.find((o) => String(o) === raw));
        }}
        className={inputCls(invalid)}
        {...a11y}
      >
        {(optional || value === undefined) && <option value="">—</option>}
        {schema.enum.map((o) => (
          <option key={String(o)} value={String(o)}>
            {String(o)}
          </option>
        ))}
      </select>
    );

  if (schema.type === "number" || schema.type === "integer")
    return (
      <input
        type="number"
        value={typeof value === "number" ? value : ""}
        min={schema.minimum}
        max={schema.maximum}
        step={schema.type === "integer" ? 1 : "any"}
        onChange={(e) => set(e.target.value === "" ? undefined : Number(e.target.value))}
        className={inputCls(invalid)}
        {...a11y}
      />
    );

  const text = typeof value === "string" ? value : "";
  const onText = (v: string) => set(v === "" && optional ? undefined : v);
  if (schema.widget === "date" || schema.format === "date")
    return <input type="date" value={text} onChange={(e) => onText(e.target.value)} className={inputCls(invalid)} {...a11y} />;
  if (schema.widget === "image")
    return <ImageInput value={text} onChange={onText} invalid={invalid} a11y={a11y} />;
  if (schema.widget === "textarea")
    return (
      <textarea
        value={text}
        rows={Math.min(10, Math.max(3, Math.ceil(text.length / 60)))}
        onChange={(e) => onText(e.target.value)}
        className={inputCls(invalid)}
        {...a11y}
      />
    );
  return (
    <input type="text" value={text} onChange={(e) => onText(e.target.value)} className={inputCls(invalid)} {...a11y} />
  );
}

// ---------- Imágenes (#5) ----------

const ACCEPT = Object.keys(MEDIA_TYPES).join(",");
const bytes = (n: number) =>
  n < 1024 ** 3 ? kb(n) : `${(n / 1024 ** 3).toFixed(n % 1024 ** 3 === 0 ? 0 : 1)} GB`;
const kb = (n: number) => (n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

/** URL de la imagen + subir una nueva o elegir una ya subida del sitio. */
function ImageInput({
  value,
  onChange,
  invalid,
  a11y,
}: {
  value: string;
  onChange: (v: string) => void;
  invalid: boolean;
  a11y: Record<string, unknown>;
}) {
  const { siteId } = useContext(FormContext);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [picking, setPicking] = useState(false);

  async function upload(file: File) {
    setError(null);
    if (!(file.type in MEDIA_TYPES)) return setError(errorMessage(new Error("unsupported_type")));
    if (file.size > MEDIA_MAX_BYTES) return setError(errorMessage(new Error("file_too_large")));
    setBusy(true);
    try {
      onChange((await uploadMedia<MediaItem>(siteId, file)).url);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      {value && (
        <img src={value} alt="" className="max-h-32 w-fit max-w-full rounded border border-gray-200 object-contain" />
      )}
      <input type="text" value={value} onChange={(e) => onChange(e.target.value)} className={inputCls(invalid)} {...a11y} />
      <div className="flex gap-2 text-xs">
        <label className={`rounded border border-gray-300 px-2 py-1 ${busy ? "opacity-50" : "cursor-pointer hover:bg-gray-50"}`}>
          {busy ? "Subiendo…" : "Subir imagen"}
          <input
            type="file"
            accept={ACCEPT}
            disabled={busy}
            className="sr-only"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void upload(f);
            }}
          />
        </label>
        <button type="button" onClick={() => setPicking(true)} className="rounded border border-gray-300 px-2 py-1 hover:bg-gray-50">
          Elegir subida
        </button>
      </div>
      {error && <p className="text-xs text-red-600">{error}</p>}
      {picking && (
        <MediaPicker
          siteId={siteId}
          onPick={(url) => {
            onChange(url);
            setPicking(false);
          }}
          onClose={() => setPicking(false)}
        />
      )}
    </div>
  );
}

function MediaPicker({ siteId, onPick, onClose }: { siteId: string; onPick: (url: string) => void; onClose: () => void }) {
  const [items, setItems] = useState<MediaItem[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [usage, setUsage] = useState<{ used: number; quota: number } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  async function load(after: string | null) {
    setLoading(true);
    try {
      const q = after ? `?cursor=${encodeURIComponent(after)}` : "";
      const res = await get<MediaListResponse>(`/api/sites/${encodeURIComponent(siteId)}/media${q}`);
      setItems((prev) => (after ? [...prev, ...res.items] : res.items));
      setCursor(res.cursor);
      setUsage({ used: res.usedBytes, quota: res.quotaBytes });
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [siteId]);

  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/30 p-4" onClick={onClose}>
      <div
        role="dialog"
        aria-label="Imágenes del sitio"
        className="flex max-h-[80vh] w-full max-w-3xl flex-col rounded bg-white shadow-lg"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-gray-200 px-4 py-2">
          <h2 className="text-sm font-semibold">Imágenes del sitio</h2>
          {usage && (
            <span
              className={`ml-auto mr-4 text-xs ${usage.used >= usage.quota * 0.9 ? "text-red-600" : "text-gray-500"}`}
            >
              {bytes(usage.used)} de {bytes(usage.quota)}
            </span>
          )}
          <button type="button" onClick={onClose} className="text-sm text-gray-500 hover:text-gray-800">
            Cerrar
          </button>
        </div>
        <div className="overflow-y-auto p-4">
          {error && <p className="text-sm text-red-600">{error}</p>}
          {!error && !loading && items.length === 0 && <p className="text-sm text-gray-500">Aún no hay imágenes.</p>}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(8rem,1fr))] gap-3">
            {items.map((m) => (
              <button
                key={m.key}
                type="button"
                onClick={() => onPick(m.url)}
                className="flex flex-col gap-1 rounded border border-gray-200 p-1 text-left hover:border-blue-500"
              >
                <img src={m.url} alt="" loading="lazy" className="h-24 w-full object-contain" />
                <span className="truncate text-xs">{m.name}</span>
                <span className="text-[10px] text-gray-400">{kb(m.size)}</span>
              </button>
            ))}
          </div>
          {loading && <p className="mt-3 text-sm text-gray-500">Cargando…</p>}
          {cursor && !loading && (
            <button type="button" onClick={() => void load(cursor)} className="mt-3 text-sm text-blue-600 hover:underline">
              Cargar más
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ---------- Vista previa y guardado ----------

const show = (v: unknown) => (v == null ? "—" : typeof v === "string" ? v : JSON.stringify(v));

export function Review({
  siteId,
  repo,
  schema,
  docs,
  dirtyDocs,
  totalErrors,
  onDocs,
  onClose,
}: {
  siteId: string;
  repo: string;
  schema: FieldSchema;
  docs: Doc[];
  dirtyDocs: Doc[];
  totalErrors: number;
  onDocs: (fn: (docs: Doc[] | null) => Doc[] | null) => void;
  onClose: () => void;
}) {
  const [message, setMessage] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [conflict, setConflict] = useState<{ path: string; current: ContentFile | null } | null>(null);
  const [commits, setCommits] = useState<SaveContentResponse[]>([]);

  const patch = (path: string, fn: (d: Doc) => Doc) => onDocs((ds) => ds!.map((d) => (d.path === path ? fn(d) : d)));

  async function save() {
    setSaving(true);
    setError(null);
    setConflict(null);
    // Un commit por archivo, en orden; si uno falla, los anteriores ya quedaron guardados.
    for (const d of dirtyDocs) {
      try {
        const saved = await api<SaveContentResponse>("PUT", contentUrl(siteId), {
          path: d.path,
          content: d.draft,
          sha: d.sha,
          message: message.trim() || undefined,
        });
        patch(d.path, (x) => ({ ...x, sha: saved.sha, original: d.draft }));
        setCommits((c) => [...c, saved]);
      } catch (e) {
        if (e instanceof ApiError && e.status === 409 && e.data.error === "conflict")
          setConflict({ path: d.path, current: (e.data as unknown as ConflictResponse).current });
        else setError(errorMessage(e));
        break;
      }
    }
    setSaving(false);
  }

  /** Aplica mis cambios (hoja a hoja) sobre la versión que hay ahora en la rama. */
  function rebase() {
    if (!conflict) return;
    const { path, current } = conflict;
    patch(path, (d) => {
      const base = current?.content ?? null;
      const mine = diff(d.original, d.draft).reduce<unknown>((acc, c) => setIn(acc, c.path, c.after), base);
      return { ...d, sha: current?.sha ?? null, original: base, draft: mine };
    });
    setConflict(null);
  }

  function discard() {
    if (!conflict) return;
    const { path, current } = conflict;
    patch(path, (d) => ({
      ...d,
      sha: current?.sha ?? null,
      original: current?.content ?? null,
      draft: current?.content ?? defaultValue(schema),
    }));
    setConflict(null);
  }

  const done = dirtyDocs.length === 0 && commits.length > 0;
  const label = (d: Pick<Doc, "locale" | "path">) => (d.locale ? `${d.locale.toUpperCase()} · ${d.path}` : d.path);

  return (
    <div className="fixed inset-0 z-10 flex justify-end bg-black/30" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="review-title"
        className="flex h-full w-full max-w-2xl flex-col bg-white shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center border-b border-gray-200 px-6 py-4">
          <h2 id="review-title" className="text-lg font-semibold">
            {done ? "Cambios guardados" : "Revisar cambios"}
          </h2>
          <button onClick={onClose} className="ml-auto text-sm text-gray-500 hover:text-gray-900">
            Cerrar
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-4">
          {commits.length > 0 && (
            <ul className="mb-4 rounded bg-green-50 p-3 text-sm text-green-800" role="status">
              {commits.map((c) => (
                <li key={c.commit}>
                  {c.path} →{" "}
                  <a
                    href={`https://github.com/${repo}/commit/${c.commit}`}
                    target="_blank"
                    rel="noreferrer"
                    className="font-mono underline"
                  >
                    {c.commit.slice(0, 7)}
                  </a>
                </li>
              ))}
            </ul>
          )}

          {conflict && (
            <div className="mb-4 rounded border border-amber-300 bg-amber-50 p-3 text-sm" role="alert">
              <p>
                <strong>{conflict.path}</strong> cambió en GitHub desde que lo abriste (alguien más guardó).
              </p>
              <div className="mt-2 flex gap-2">
                <button onClick={rebase} className="rounded bg-gray-900 px-3 py-1 text-white">
                  Aplicar mis cambios sobre la versión actual
                </button>
                <button onClick={discard} className="rounded border border-gray-300 px-3 py-1">
                  Descartar mis cambios
                </button>
              </div>
              <p className="mt-2 text-xs text-gray-600">Después de elegir, revisa el resultado y vuelve a guardar.</p>
            </div>
          )}

          {dirtyDocs.map((d) => {
            const changes = diff(d.original, d.draft);
            return (
              <section key={d.path} className="mb-6">
                <h3 className="mb-2 text-sm font-semibold">
                  {label(d)} {d.sha === null && <span className="text-xs font-normal text-gray-500">(archivo nuevo)</span>}
                </h3>
                <ul className="flex flex-col gap-2">
                  {changes.map((c) => (
                    <li key={pathKey(c.path)} className="rounded border border-gray-200 p-2 text-sm">
                      <p className="mb-1 text-xs text-gray-500">{pathLabel(schema, c.path)}</p>
                      {c.before !== undefined && (
                        <p className="whitespace-pre-wrap text-red-700 line-through decoration-red-300">{show(c.before)}</p>
                      )}
                      {c.after !== undefined && <p className="whitespace-pre-wrap text-green-800">{show(c.after)}</p>}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
          {dirtyDocs.length === 0 && !done && <p className="text-sm text-gray-500">No hay cambios.</p>}
          {docs.length > 1 && dirtyDocs.length > 0 && dirtyDocs.length < docs.length && (
            <p className="text-xs text-gray-500">
              Sin cambios en: {docs.filter((d) => !dirtyDocs.includes(d)).map(label).join(", ")}.
            </p>
          )}
        </div>

        {dirtyDocs.length > 0 && (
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
            <button
              onClick={save}
              disabled={saving || totalErrors > 0 || conflict !== null}
              className="rounded bg-gray-900 px-3 py-2 text-white disabled:opacity-40"
            >
              {totalErrors > 0
                ? `Corrige ${totalErrors} ${totalErrors === 1 ? "error" : "errores"} para guardar`
                : saving
                  ? "Guardando…"
                  : `Guardar en ${dirtyDocs.length === 1 ? "1 commit" : `${dirtyDocs.length} commits`}`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

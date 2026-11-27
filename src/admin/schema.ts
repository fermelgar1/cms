// Subconjunto de JSON Schema que emite `z.toJSONSchema` en los sitios (content/schema.json), más las
// anotaciones del CMS: `title`, `description` y `widget` ("input" | "textarea" | "image" | "date";
// "image" guarda la URL pública de una imagen subida a R2, ver #5; "date" guarda AAAA-MM-DD, ver #12).
// Aquí viven la validación en cliente, los valores por defecto y el diff de la vista previa.

export interface FieldSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean";
  title?: string;
  description?: string;
  widget?: "input" | "textarea" | "image" | "date";
  format?: string;
  default?: unknown;
  properties?: Record<string, FieldSchema>;
  required?: string[];
  items?: FieldSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: (string | number)[];
  minimum?: number;
  maximum?: number;
}

export type Path = (string | number)[];
export const pathKey = (p: Path) => p.join(".");

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

// ---------- Lectura / escritura inmutable ----------

export function getIn(value: unknown, path: Path): unknown {
  let cur = value;
  for (const k of path) {
    if (cur === null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return cur;
}

/** Copia con `path` = `next`; `undefined` borra la clave (campos opcionales vacíos). */
export function setIn(value: unknown, path: Path, next: unknown): unknown {
  if (path.length === 0) return next;
  const [k, ...rest] = path as [string | number, ...Path];
  if (typeof k === "number") {
    const arr = Array.isArray(value) ? [...value] : [];
    arr[k] = setIn(arr[k], rest, next);
    return arr;
  }
  const obj: Obj = isObj(value) ? { ...value } : {};
  const child = setIn(obj[k], rest, next);
  if (child === undefined) delete obj[k];
  else obj[k] = child;
  return obj;
}

// ---------- Valores por defecto (nuevos elementos de una lista) ----------

export function defaultValue(schema: FieldSchema): unknown {
  switch (schema.type) {
    case "object": {
      // Obligatorios y los que declaran `default`, en el orden del esquema.
      const out: Obj = {};
      for (const [k, s] of Object.entries(schema.properties ?? {})) {
        if (s.default !== undefined) out[k] = structuredClone(s.default);
        else if (schema.required?.includes(k)) out[k] = defaultValue(s);
      }
      return out;
    }
    case "array":
      return [];
    case "number":
    case "integer":
      return schema.enum?.[0] ?? schema.minimum ?? 0;
    case "boolean":
      return false;
    default:
      return schema.enum?.[0] ?? "";
  }
}

// ---------- Validación ----------

/** Errores por ruta (`pathKey`). Vacío = válido. */
export type Errors = Map<string, string>;

export function validate(schema: FieldSchema, value: unknown, path: Path = [], out: Errors = new Map()): Errors {
  const key = pathKey(path);
  const err = (msg: string) => out.set(key, msg);

  switch (schema.type) {
    case "object": {
      if (!isObj(value)) return err("Debe ser un objeto"), out;
      for (const [k, s] of Object.entries(schema.properties ?? {})) {
        if (value[k] === undefined) {
          if (schema.required?.includes(k)) out.set(pathKey([...path, k]), "Obligatorio");
        } else validate(s, value[k], [...path, k], out);
      }
      return out;
    }
    case "array": {
      if (!Array.isArray(value)) return err("Debe ser una lista"), out;
      if (schema.minItems !== undefined && value.length < schema.minItems)
        err(schema.minItems === 1 ? "Añade al menos un elemento" : `Mínimo ${schema.minItems} elementos`);
      if (schema.maxItems !== undefined && value.length > schema.maxItems) err(`Máximo ${schema.maxItems} elementos`);
      if (schema.items) value.forEach((v, i) => validate(schema.items!, v, [...path, i], out));
      return out;
    }
    case "number":
    case "integer": {
      if (typeof value !== "number" || !Number.isFinite(value)) return err("Debe ser un número"), out;
      if (schema.type === "integer" && !Number.isInteger(value)) return err("Debe ser un número entero"), out;
      if (schema.minimum !== undefined && value < schema.minimum) err(`Mínimo ${schema.minimum}`);
      else if (schema.maximum !== undefined && value > schema.maximum) err(`Máximo ${schema.maximum}`);
      return out;
    }
    case "boolean":
      if (typeof value !== "boolean") err("Debe ser sí/no");
      return out;
    case "string": {
      if (typeof value !== "string") return err("Debe ser texto"), out;
      if (schema.minLength !== undefined && value.trim().length < schema.minLength)
        err(schema.minLength === 1 ? "Obligatorio" : `Mínimo ${schema.minLength} caracteres`);
      else if (schema.maxLength !== undefined && value.length > schema.maxLength)
        err(`Máximo ${schema.maxLength} caracteres`);
      else if (schema.enum && !schema.enum.includes(value)) err("Valor no permitido");
      else if (schema.pattern && !new RegExp(schema.pattern, "u").test(value))
        err(schema.format === "date" ? "Fecha no válida (AAAA-MM-DD)" : patternHint(schema.pattern));
      return out;
    }
    default:
      return out;
  }
}

function patternHint(pattern: string): string {
  if (pattern === "^[a-z0-9-]+$") return "Solo minúsculas, números y guiones";
  return `Formato no válido (${pattern})`;
}

/** Errores en `path` o por debajo (para los contadores de la barra lateral). */
export function countErrors(errors: Errors, path: Path): number {
  const prefix = pathKey(path);
  let n = 0;
  for (const k of errors.keys()) if (k === prefix || k.startsWith(`${prefix}.`) || prefix === "") n++;
  return n;
}

/** Copia de un objeto con sus claves en el orden del esquema (las desconocidas al final). */
export function orderKeys(schema: FieldSchema, value: unknown): unknown {
  if (!isObj(value) || !schema.properties) return value;
  const out: Obj = {};
  for (const k of Object.keys(schema.properties)) if (value[k] !== undefined) out[k] = value[k];
  for (const k of Object.keys(value)) if (!(k in out)) out[k] = value[k];
  return out;
}

// ---------- Diff para la vista previa ----------

export interface Change {
  path: Path;
  before: unknown;
  after: unknown;
}

/** Cambios hoja a hoja (escalares; listas comparadas por posición). */
export function diff(before: unknown, after: unknown, path: Path = [], out: Change[] = []): Change[] {
  if (Array.isArray(before) && Array.isArray(after)) {
    for (let i = 0; i < Math.max(before.length, after.length); i++) diff(before[i], after[i], [...path, i], out);
  } else if (isObj(before) && isObj(after)) {
    for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) diff(before[k], after[k], [...path, k], out);
  } else if (JSON.stringify(before) !== JSON.stringify(after)) {
    out.push({ path, before, after });
  }
  return out;
}

/** Ruta legible con los títulos del esquema: "Servicios › Paquetes › 2 › Nombre". */
export function pathLabel(schema: FieldSchema, path: Path): string {
  const parts: string[] = [];
  let s: FieldSchema | undefined = schema;
  for (const k of path) {
    if (typeof k === "number") {
      parts.push(String(k + 1));
      s = s?.items;
    } else {
      s = s?.properties?.[k];
      parts.push(s?.title ?? k);
    }
  }
  return parts.join(" › ");
}

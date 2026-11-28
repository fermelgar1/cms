import { useSyncExternalStore } from "react";
import { diff, setIn } from "./schema";

// #19: cambios guardados pero sin publicar, en localStorage por sitio. Sobreviven a recargas y se publican
// todos juntos en un solo commit (un solo deploy). `original`/`sha` son la versión de la rama sobre la que
// se editó: sirven para el diff y para detectar conflictos al publicar.

export interface Pending {
  path: string;
  locale: string | null;
  collection: string;
  sha: string | null; // null = archivo nuevo
  original: unknown;
  draft: unknown; // null = borrar el archivo
  updated: number;
}

export type PendingMap = Record<string, Pending>;

const keyOf = (siteId: string) => `cms:pending:${siteId}`;
const EVENT = "cms:pending";
const EMPTY: PendingMap = {};
const cache = new Map<string, { raw: string | null; value: PendingMap }>();

export function readPending(siteId: string): PendingMap {
  const raw = localStorage.getItem(keyOf(siteId));
  const hit = cache.get(siteId);
  if (hit && hit.raw === raw) return hit.value;
  let value = EMPTY;
  try {
    value = raw ? (JSON.parse(raw) as PendingMap) : EMPTY;
  } catch {
    value = EMPTY;
  }
  cache.set(siteId, { raw, value });
  return value;
}

function write(siteId: string, fn: (m: PendingMap) => void) {
  const next = { ...readPending(siteId) };
  fn(next);
  if (Object.keys(next).length) localStorage.setItem(keyOf(siteId), JSON.stringify(next));
  else localStorage.removeItem(keyOf(siteId));
  dispatchEvent(new Event(EVENT));
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** Guarda (o quita, si ya no difieren de la rama) los cambios de estos archivos. */
export function savePending(siteId: string, items: Omit<Pending, "updated">[]) {
  write(siteId, (m) => {
    for (const p of items) {
      if (p.draft !== null && same(p.draft, p.original)) delete m[p.path];
      else m[p.path] = { ...p, updated: Date.now() };
    }
  });
}

export function dropPending(siteId: string, paths: string[]) {
  write(siteId, (m) => paths.forEach((p) => delete m[p]));
}

/** Conflicto: aplica mis cambios (hoja a hoja) sobre la versión que hay ahora en la rama. */
export function rebasePending(siteId: string, path: string, current: { sha: string; content: unknown } | null) {
  write(siteId, (m) => {
    const p = m[path];
    if (!p) return;
    if (p.draft === null && !current) return void delete m[path]; // ya estaba borrado
    const base = current?.content ?? null;
    const draft =
      p.draft === null ? null : diff(p.original, p.draft).reduce<unknown>((acc, c) => setIn(acc, c.path, c.after), base);
    if (draft !== null && same(draft, base)) return void delete m[path];
    m[path] = { ...p, sha: current?.sha ?? null, original: base, draft, updated: Date.now() };
  });
}

function subscribe(fn: () => void) {
  addEventListener(EVENT, fn);
  addEventListener("storage", fn); // otras pestañas
  return () => {
    removeEventListener(EVENT, fn);
    removeEventListener("storage", fn);
  };
}

export function usePending(siteId: string): PendingMap {
  return useSyncExternalStore(subscribe, () => readPending(siteId));
}

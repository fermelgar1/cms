import type { Context } from "hono";
import { Hono } from "hono";
import { MEDIA_MAX_BYTES, MEDIA_QUOTA_BYTES, MEDIA_TYPES, type MediaItem, type MediaListResponse, type MediaType } from "../shared/types";

// Medios de los sitios en R2 (binding MEDIA). Se suben desde el editor por la API (requiere membresía,
// ver sites.ts) y se sirven públicamente en /media/<key> para que el build del sitio los descargue y
// optimice. Las keys llevan el SHA-256 del contenido: subir lo mismo dos veces no duplica, y como un
// key nunca cambia de contenido se puede cachear como inmutable.

const MAX_NAME = 120;
const LIST_LIMIT = 100;

/** Firma de cada formato: el Content-Type declarado debe coincidir con los bytes. */
function sniff(b: Uint8Array): MediaType | null {
  const at = (off: number, ...bytes: number[]) => bytes.every((x, i) => b[off + i] === x);
  const ascii = (off: number, s: string) => at(off, ...[...s].map((ch) => ch.charCodeAt(0)));
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "GIF87a") || ascii(0, "GIF89a")) return "image/gif";
  if (ascii(4, "ftyp") && (ascii(8, "avif") || ascii(8, "avis"))) return "image/avif";
  return null;
}

const hex = (buf: ArrayBuffer) => [...new Uint8Array(buf)].map((x) => x.toString(16).padStart(2, "0")).join("");

const cleanName = (raw: string | undefined) =>
  (raw ?? "").replace(/[\p{Cc}\\/]/gu, "").trim().slice(0, MAX_NAME);

const publicUrl = (c: Context, key: string) => `${new URL(c.req.url).origin}/media/${key}`;

function toItem(c: Context, obj: R2Object): MediaItem {
  return {
    key: obj.key,
    url: publicUrl(c, obj.key),
    name: obj.customMetadata?.name || obj.key.split("/").pop()!,
    size: obj.size,
    contentType: obj.httpMetadata?.contentType as MediaType,
    uploaded: obj.uploaded.getTime(),
  };
}

// Genéricas en E para usarse desde el router de sites.ts (que añade variables a los bindings).

/** POST /api/sites/:siteId/media?name=… — cuerpo = bytes de la imagen, Content-Type = su tipo. */
export async function uploadMedia<E extends { Bindings: Env }>(c: Context<E>, siteId: string, uploadedBy: string) {
  const declared = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
  if (!(declared in MEDIA_TYPES)) return c.json({ error: "unsupported_type" }, 415);
  if (Number(c.req.header("content-length") ?? 0) > MEDIA_MAX_BYTES) return c.json({ error: "file_too_large" }, 413);

  const body = await c.req.arrayBuffer();
  if (body.byteLength === 0) return c.json({ error: "empty_file" }, 400);
  if (body.byteLength > MEDIA_MAX_BYTES) return c.json({ error: "file_too_large" }, 413);
  const type = declared as MediaType;
  if (sniff(new Uint8Array(body, 0, Math.min(16, body.byteLength))) !== type)
    return c.json({ error: "unsupported_type" }, 415);

  const key = `${siteId}/${hex(await crypto.subtle.digest("SHA-256", body))}.${MEDIA_TYPES[type]}`;
  const existing = await c.env.MEDIA.head(key);
  if (existing) return c.json<MediaItem>(toItem(c, existing), 200);

  // Cuota (#17): reservar los bytes con un UPDATE condicional (atómico en D1) antes de escribir en
  // R2; si el put falla se devuelven. Dos subidas simultáneas del mismo archivo nuevo contarían doble
  // (error del lado seguro).
  const size = body.byteLength;
  const reserved = await c.env.DB.prepare(
    "UPDATE sites SET media_bytes = media_bytes + ?1 WHERE id = ?2 AND media_bytes + ?1 <= ?3",
  )
    .bind(size, siteId, MEDIA_QUOTA_BYTES)
    .run();
  if (reserved.meta.changes === 0) return c.json({ error: "quota_exceeded" }, 413);

  let obj: R2Object;
  try {
    obj = await c.env.MEDIA.put(key, body, {
      httpMetadata: { contentType: type, cacheControl: "public, max-age=31536000, immutable" },
      customMetadata: { name: cleanName(c.req.query("name")), uploadedBy },
    });
  } catch (e) {
    await c.env.DB.prepare("UPDATE sites SET media_bytes = MAX(0, media_bytes - ?1) WHERE id = ?2")
      .bind(size, siteId)
      .run();
    throw e;
  }
  return c.json<MediaItem>(toItem(c, obj), 201);
}

/** GET /api/sites/:siteId/media?cursor=… */
export async function listMedia<E extends { Bindings: Env }>(c: Context<E>, siteId: string) {
  const res = await c.env.MEDIA.list({
    prefix: `${siteId}/`,
    limit: LIST_LIMIT,
    cursor: c.req.query("cursor") || undefined,
    include: ["httpMetadata", "customMetadata"],
  });
  const items = res.objects.map((o) => toItem(c, o)).sort((a, b) => b.uploaded - a.uploaded);
  const usage = await c.env.DB.prepare("SELECT media_bytes FROM sites WHERE id = ?")
    .bind(siteId)
    .first<number>("media_bytes");
  return c.json<MediaListResponse>({
    items,
    cursor: res.truncated ? res.cursor : null,
    usedBytes: usage ?? 0,
    quotaBytes: MEDIA_QUOTA_BYTES,
  });
}

/** GET /media/<key> — público (el build del sitio lo descarga sin sesión). */
export const media = new Hono<{ Bindings: Env }>();

media.get("/:key{.+}", async (c) => {
  const obj = await c.env.MEDIA.get(c.req.param("key"), { onlyIf: c.req.raw.headers });
  if (!obj) return c.json({ error: "not_found" }, 404);
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  headers.set("x-content-type-options", "nosniff");
  headers.set("content-security-policy", "default-src 'none'; sandbox");
  headers.set("access-control-allow-origin", "*");
  // Sin body = falló la precondición (If-None-Match coincide): el cliente ya lo tiene.
  if (!("body" in obj)) return new Response(null, { status: 304, headers });
  return new Response(obj.body, { headers });
});

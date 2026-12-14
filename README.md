# cms

CMS multi-sitio basado en Git para sitios estáticos (Cloudflare Workers + D1 + R2).

Edita los archivos de contenido de cada sitio según su contrato `cms.config.json` (p. ej. [`fermelgar1/portafolio`](https://github.com/fermelgar1/portafolio)) y los commitea al repo del sitio; GitHub Actions construye y Cloudflare publica. El CMS no guarda contenido: **Git es la fuente de verdad**; D1 solo guarda usuarios, sitios y permisos.

## Flujo de publicación

```mermaid
flowchart LR
    E["Editor<br/>(Admin UI)"] -->|"publicar"| W["API<br/>(Worker cms)"]
    W -->|"auth + rol<br/>(D1)"| W
    W -->|"commit JSON<br/>vía GitHub App"| G[("Repo del sitio<br/>content/*.json")]
    G -->|"push dispara"| A["GitHub Actions<br/>npm run build"]
    A -->|"deploy"| P["Cloudflare<br/>(sitio publicado)"]
    A -.->|"estado del build (#7)"| W
```

```
editar en el admin → guardar (local) → publicar: un commit vía GitHub App → Actions build → Cloudflare publica
```

"Guardar" deja los cambios en el navegador (localStorage por sitio) y "Publicar" los manda todos en **un solo commit** (Git Data API), así varios cambios generan un solo deploy. Si `cms.config.json` declara `"preview": { "branch": "cms-preview", "url": "https://…" }`, "Crear preview" commitea los mismos cambios sobre la rama del sitio en esa rama (sobrescribiéndola) sin publicarlos; para que Cloudflare la construya hay que activar los builds de ramas no productivas del Worker del sitio.

## Arquitectura

Un solo Worker sirve la **Admin UI** (SPA estática, React + Vite + Tailwind) y la **API** (`/api/*`, Hono) en el mismo origen, para que la sesión en cookie httpOnly (#2) funcione sin CORS.

| Pieza | Dónde | Notas |
| --- | --- | --- |
| Admin UI | `src/admin/` → `dist/client` | SPA; rutas desconocidas caen en `index.html` |
| API | `src/worker/index.ts` | Hono, `basePath("/api")`; `run_worker_first: ["/api/*"]` |
| Tipos compartidos | `src/shared/types.ts` | Reflejan el esquema de D1 |
| Base de datos | D1 `cms`, `migrations/` | `users`, `sites`, `memberships`, `login_tokens`, `sessions` |
| Auth | `src/worker/auth.ts` | Magic link por Cloudflare Email Service (binding `EMAIL`) |
| Contenido | `src/worker/sites.ts`, `github.ts` | Lee/commitea vía GitHub App (installation tokens) |
| Medios | `src/worker/media.ts`, R2 `cms-media` (binding `MEDIA`) | Subida por la API, servidos públicos en `/media/*` |

### Modelo de datos (D1)

```mermaid
erDiagram
    users ||--o{ memberships : tiene
    sites ||--o{ memberships : tiene
    users { TEXT id PK
            TEXT email UK
            TEXT name
            INTEGER created_at
            INTEGER last_login_at
            INTEGER is_admin "registra sitios (#6)" }
    sites { TEXT id PK "slug = site.id del contrato"
            TEXT name
            TEXT repo "owner/name"
            TEXT branch
            TEXT config_path
            INTEGER installation_id "GitHub App (#3)"
            INTEGER created_at }
    memberships { TEXT user_id PK,FK
                  TEXT site_id PK,FK
                  TEXT role "owner | editor"
                  INTEGER created_at }
```

Roles por sitio: un usuario puede ser `owner` de un sitio y `editor` de otro. Ambos editan y publican; el `owner` además gestiona miembros. `users.is_admin` (plataforma) solo sirve para registrar sitios.

## Desarrollo

Requiere Node 22 (`.node-version`).

```sh
npm install
cp .dev.vars.example .dev.vars   # secretos locales + APP_ENV=development
npm run db:migrate:local   # crea la D1 local en .wrangler/
npm run dev                # http://localhost:5173 (UI + /api en workerd)
```

| Script | Qué hace |
| --- | --- |
| `npm run build` | `tsc -b` + build de cliente y Worker |
| `npm run typecheck` | Solo tipos |
| `npm run cf-typegen` | Regenera `src/worker/worker-configuration.d.ts` tras cambiar `wrangler.jsonc` |
| `npm run deploy` | Build + `wrangler deploy` |

### Auth (magic link)

Solo entran usuarios ya dados de alta en `users` (invitación); un email desconocido recibe la misma respuesta pero ningún correo.

1. `POST /api/auth/request {email}` → guarda el hash de un token (15 min, un uso, máx. 3 por ventana) y envía `/login/verify?token=…`.
2. La SPA en `/login/verify` hace `POST /api/auth/verify {token}` (así los escáneres de email no consumen el token con un GET).
3. Se crea una sesión en D1 (30 días) y la cookie `cms_session` (httpOnly, `SameSite=Lax`, firmada con `SESSION_SECRET`).
4. `GET /api/auth/me` · `POST /api/auth/logout`. Para rutas protegidas: middleware `requireAuth` (`c.var.user`).

En local (`APP_ENV=development` en `.dev.vars`; `wrangler.jsonc` trae `production`) el link se imprime en la consola y miniflare guarda el email en `.wrangler/tmp/email/`. Alta de un usuario:

```sh
npx wrangler d1 execute cms --local --command "INSERT INTO users (id, email) VALUES (lower(hex(randomblob(16))), 'tu@correo.com')"
```

### Contenido (GitHub App)

El Worker se autentica como GitHub App (JWT RS256 → installation token limitado al repo y a `contents`). `sites.installation_id` se resuelve solo la primera vez (`GET /repos/{repo}/installation`).

| Ruta | Qué hace |
| --- | --- |
| `GET /api/sites/:id/config` | `cms.config.json` del repo + rol del usuario |
| `GET /api/sites/:id/content?path=…` | `{ path, sha, content }` |
| `PUT /api/sites/:id/content` | `{ path, content, sha, message? }` → commit en la rama del sitio |
| `DELETE /api/sites/:id/content` | `{ path, sha, message? }` → commit que borra una entrada de una colección folder |
| `GET /api/sites/:id/collections/:name` | Entradas de una colección folder: `{ entries: [{ slug, files: { [locale]: { path, sha, data } } }] }` (una consulta GraphQL con el texto de los blobs) |

- Requiere sesión y membresía en el sitio. Solo se leen las rutas del contrato (contenido y `schema`) y solo se escriben las de contenido (`{locale}` expandido con `locales`).
- Colecciones `folder` (#12): `path` es una carpeta; se aceptan `<carpeta>/<slug>.md` con slug `^[a-z0-9-]+$`. En `.md` el `content` es `{ data, body }` (frontmatter YAML con el paquete `yaml`, como el sitio; claves en el orden del esquema) + cuerpo Markdown. Renombrar slug no está soportado.
- Autor del commit = editor (nombre/email); committer = la app.
- Conflictos: el `PUT` manda el `sha` leído; si la rama cambió responde `409 { error: "conflict", current }` con la versión actual.
- Errores: `app_not_installed` (409), `path_not_allowed` (403), `file_not_found` (404), `github_not_configured` (500), `github_error` (502).

Local: crear una GitHub App de prueba (permisos *Contents: read & write*, *Metadata: read*), instalarla en el repo y poner `GITHUB_APP_ID` y `GITHUB_APP_PRIVATE_KEY` en `.dev.vars` (ver `.dev.vars.example`).

### Sitios y miembros (#6)

| Ruta | Qué hace |
| --- | --- |
| `GET /api/sites` | Sitios del usuario con su rol (selector de sitio en el editor) |
| `POST /api/sites` | Solo admins. `{ repo, branch?, config_path?, name? }` → valida que la app esté instalada y que el contrato declare ese `site.repo`/`site.branch`; `id` = `site.id`. Quien lo registra queda como owner |
| `GET /api/sites/:id/members` | Solo owners. Miembros con rol y `last_login_at` (null = invitación pendiente) |
| `POST /api/sites/:id/members` | Solo owners. `{ email, role }` → crea el usuario si no existe, le da acceso y le envía un email de invitación (`emailed: false` si falló el envío). Si ya era miembro y nunca entró, reenvía la invitación (200, sin cambiar el rol) |
| `PATCH /api/sites/:id/members/:userId` · `DELETE …` | Solo owners. Cambiar rol / quitar acceso; siempre queda al menos un owner (`409 last_owner`) |

- Errores: `forbidden` (403), `config_mismatch` (422), `site_exists`, `already_member`, `last_owner` (409), `member_not_found` (404).
- Primer admin: `UPDATE users SET is_admin = 1 WHERE email = '…'` (con `--local` o `--remote`).
- La invitación no lleva token: el invitado entra con el magic link normal. En el plan gratis de Email solo llega a direcciones verificadas (ver Producción).

### Medios (R2)

| Ruta | Qué hace |
| --- | --- |
| `POST /api/sites/:id/media?name=…` | Cuerpo = bytes de la imagen, `Content-Type` = su tipo → `MediaItem` (201 nueva, 200 si ya existía) |
| `GET /api/sites/:id/media?cursor=…` | Imágenes del sitio (100 por página) |
| `GET /media/<siteId>/<sha256>.<ext>` | Público, `Cache-Control: immutable`, sin sesión (lo descarga el build del sitio) |

- Requiere sesión y membresía (owner o editor). JPG, PNG, WebP, GIF o AVIF, máx. 5 MB; el tipo declarado debe coincidir con la firma de los bytes. Sin SVG (se serviría en el mismo origen que la cookie de sesión).
- La key es el SHA-256 del contenido: subir la misma imagen dos veces no duplica.
- En el JSON se guarda la URL absoluta (`https://cms.<dominio>/media/…`). El sitio la marca en su esquema con `widget: "image"` y la descarga y optimiza en su build.
- Local: vite/wrangler simulan el bucket en `.wrangler/`. Ojo: lo que se suba en local queda con URLs `http://localhost:…`.

### Producción

https://cms.fernandomelgar.dev — Worker `cms` con D1 `cms`, R2 `cms-media`, email desde `cms@fernandomelgar.dev` y la GitHub App instalada en `fermelgar1/portafolio`. Setup completo (recursos, secretos, alta del owner y pruebas) en el issue #10.

- Desplegar: `npm run deploy`. Migraciones nuevas: `npm run db:migrate:remote` antes del deploy.
- Email en el plan gratis: solo llega a direcciones verificadas en Email Routing > Destination addresses; cada editor nuevo debe verificarse (o pasar a Workers Paid).
- Alta de sitios y usuarios: desde la UI (admin → "Registrar un sitio"; owner → "Miembros"). Requiere `npm run db:migrate:remote` (0004) y marcar al admin con `is_admin = 1`.

## Hoja de ruta (fase 2)

#1 Scaffold · #2 Auth con magic link · #3 GitHub App · #4 Editor desde esquema · #5 Medios en R2 · #6 Multi-sitio · #7 Estado de publicación

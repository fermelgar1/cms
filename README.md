# cms

CMS multi-sitio basado en Git para sitios estáticos (Cloudflare Workers + D1 + R2).

Edita los archivos de contenido de cada sitio según su contrato `cms.config.json` (p. ej. [`fermelgar1/portafolio`](https://github.com/fermelgar1/portafolio)) y los commitea al repo del sitio; GitHub Actions construye y Cloudflare publica. El CMS no guarda contenido: **Git es la fuente de verdad**; D1 solo guarda usuarios, sitios y permisos.

## Flujo de publicación

```mermaid
flowchart LR
    E["Editor<br/>(Admin UI)"] -->|"guardar"| W["API<br/>(Worker cms)"]
    W -->|"auth + rol<br/>(D1)"| W
    W -->|"commit JSON<br/>vía GitHub App"| G[("Repo del sitio<br/>content/*.json")]
    G -->|"push dispara"| A["GitHub Actions<br/>npm run build"]
    A -->|"deploy"| P["Cloudflare<br/>(sitio publicado)"]
    A -.->|"estado del build (#7)"| W
```

```
editar en el admin → commit vía GitHub App → Actions build → Cloudflare publica
```

## Arquitectura

Un solo Worker sirve la **Admin UI** (SPA estática, React + Vite + Tailwind) y la **API** (`/api/*`, Hono) en el mismo origen, para que la sesión en cookie httpOnly (#2) funcione sin CORS.

| Pieza | Dónde | Notas |
| --- | --- | --- |
| Admin UI | `src/admin/` → `dist/client` | SPA; rutas desconocidas caen en `index.html` |
| API | `src/worker/index.ts` | Hono, `basePath("/api")`; `run_worker_first: ["/api/*"]` |
| Tipos compartidos | `src/shared/types.ts` | Reflejan el esquema de D1 |
| Base de datos | D1 `cms`, `migrations/` | `users`, `sites`, `memberships` |
| Medios | R2 (#5) | — |

### Modelo de datos (D1)

```mermaid
erDiagram
    users ||--o{ memberships : tiene
    sites ||--o{ memberships : tiene
    users { TEXT id PK
            TEXT email UK
            TEXT name
            INTEGER created_at
            INTEGER last_login_at }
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

Roles por sitio: un usuario puede ser `owner` de un sitio y `editor` de otro.

## Desarrollo

Requiere Node 22 (`.node-version`).

```sh
npm install
npm run db:migrate:local   # crea la D1 local en .wrangler/
npm run dev                # http://localhost:5173 (UI + /api en workerd)
```

| Script | Qué hace |
| --- | --- |
| `npm run build` | `tsc -b` + build de cliente y Worker |
| `npm run typecheck` | Solo tipos |
| `npm run cf-typegen` | Regenera `src/worker/worker-configuration.d.ts` tras cambiar `wrangler.jsonc` |
| `npm run deploy` | Build + `wrangler deploy` |

### Primer despliegue

```sh
npx wrangler d1 create cms          # copiar el database_id a wrangler.jsonc
npm run db:migrate:remote
npm run deploy
```

## Hoja de ruta (fase 2)

#1 Scaffold · #2 Auth con magic link · #3 GitHub App · #4 Editor desde esquema · #5 Medios en R2 · #6 Multi-sitio · #7 Estado de publicación

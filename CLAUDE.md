# cms · CMS multi-sitio basado en Git

Ver `README.md` (arquitectura, diagrama, modelo de datos). Un Worker (`wrangler.jsonc`) sirve la SPA (`src/admin`) y la API Hono (`src/worker`, `/api/*`). D1 `cms` con migraciones en `migrations/`. Contrato por sitio: `cms.config.json` del repo del sitio (ref: `../Portafolio/cms.config.json`).

## Comandos
- `npm run dev` (Vite + workerd) · `npm run build` (incluye `tsc -b`) · `npm run db:migrate:local`
- Tras cambiar `wrangler.jsonc`: `npm run cf-typegen`.

## Reglas
- Git es la fuente de verdad del contenido; D1 solo users/sites/memberships (+ sesiones en #2).
- Esquema nuevo = migración nueva `migrations/000N_*.sql` (nunca editar una aplicada) + actualizar `src/shared/types.ts`.
- Respuestas de la API en JSON, errores como `{ error: "codigo" }`.
- No crear recursos remotos de Cloudflare ni desplegar sin pedirlo.

## Flujo de trabajo
- Un issue por sesión: `gh issue view N`; rama `issue-N-slug`; commit con `Closes #N`; `npm run build 2>&1 | tail -15` antes de commit.
- Sin subagentes salvo que se pidan; leer lo mínimo (no `node_modules`, `dist/`, `.wrangler/`, `package-lock.json`, `worker-configuration.d.ts`).
- Respuestas cortas: qué cambió, resultado del build y siguiente paso.

## Regla temporal (borrar al cerrar #10)
- Todo lo que requiera Cloudflare (recurso, binding, secreto, var, dominio, DNS, dato de prod) o un placeholder nuevo en el repo se anota en el issue #10 (`gh issue view 10` → `gh issue edit 10 --body-file`), en la sección que toque y con el issue de origen. No se crea ni configura suelto.

# cms

CMS multi-sitio basado en Git para sitios estáticos (Cloudflare Pages + Workers + D1 + R2).

Edita los archivos de contenido de cada sitio según su contrato `cms.config.json` (p. ej. [`fermelgar1/portafolio`](https://github.com/fermelgar1/portafolio)) y los commitea al repo del sitio; GitHub Actions construye y Cloudflare Pages publica.

```
editar en el admin → commit vía GitHub App → Actions build → Cloudflare Pages
```

Hoja de ruta: issues #1–#7 (fase 2).

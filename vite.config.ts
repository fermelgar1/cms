import { cloudflare } from "@cloudflare/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// `vite dev` corre el Worker en workerd (bindings D1 locales) y sirve la SPA con HMR.
export default defineConfig({
  plugins: [react(), tailwindcss(), cloudflare()],
});

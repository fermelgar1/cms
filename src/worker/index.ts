import { Hono } from "hono";
import type { HealthResponse } from "../shared/types";
import { auth } from "./auth";
import { sites } from "./sites";

// Solo /api/* llega aquí (ver run_worker_first en wrangler.jsonc); el resto lo sirven los assets.
const app = new Hono<{ Bindings: Env }>().basePath("/api");

app.get("/health", async (c) => {
  let db: HealthResponse["db"] = "ok";
  try {
    await c.env.DB.prepare("SELECT 1").first();
  } catch {
    db = "error";
  }
  const body: HealthResponse = { ok: db === "ok", env: c.env.APP_ENV, db };
  return c.json(body, body.ok ? 200 : 503);
});

app.route("/auth", auth);
app.route("/sites", sites);

app.notFound((c) => c.json({ error: "not_found" }, 404));

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "internal_error" }, 500);
});

export default app satisfies ExportedHandler<Env>;

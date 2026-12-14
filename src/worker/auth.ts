import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { deleteCookie, getSignedCookie, setSignedCookie } from "hono/cookie";
import type { MeResponse, SessionUser } from "../shared/types";

// Magic link: POST /request envía un link a /login/verify?token=… (página de la SPA, no la API,
// para que los escáneres de email que hacen GET no consuman el token); la SPA hace POST /verify.

const COOKIE = "cms_session";
const TOKEN_TTL = 15 * 60; // 15 min
const SESSION_TTL = 30 * 24 * 60 * 60; // 30 días
const MAX_TOKENS_PER_WINDOW = 3; // por usuario cada TOKEN_TTL
export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type AuthEnv = { Bindings: Env; Variables: { user: SessionUser } };

const now = () => Math.floor(Date.now() / 1000);

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const isSecure = (url: string) => new URL(url).protocol === "https:";

/** Exige sesión válida; deja el usuario en c.var.user. */
export const requireAuth = createMiddleware<AuthEnv>(async (c, next) => {
  const sid = await getSignedCookie(c, c.env.SESSION_SECRET, COOKIE);
  if (!sid) return c.json({ error: "unauthorized" }, 401);
  const user = await c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256(sid), now())
    .first<SessionUser>();
  if (!user) return c.json({ error: "unauthorized" }, 401);
  c.set("user", user);
  await next();
});

export const auth = new Hono<AuthEnv>();

auth.post("/request", async (c) => {
  const body = await c.req.json<{ email?: unknown }>().catch(() => ({}) as { email?: unknown });
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email)) return c.json({ error: "invalid_email" }, 400);

  // Solo usuarios existentes (invitados). Misma respuesta exista o no, para no filtrar cuentas.
  const user = await c.env.DB.prepare("SELECT id, email FROM users WHERE email = ?")
    .bind(email)
    .first<{ id: string; email: string }>();
  if (!user) return c.json({ ok: true });

  const t = now();
  const recent = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM login_tokens WHERE user_id = ? AND created_at > ?",
  )
    .bind(user.id, t - TOKEN_TTL)
    .first<number>("n");
  if ((recent ?? 0) >= MAX_TOKENS_PER_WINDOW) return c.json({ error: "rate_limited" }, 429);

  const token = randomToken();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM login_tokens WHERE expires_at < ?").bind(t),
    c.env.DB.prepare("INSERT INTO login_tokens (token_hash, user_id, expires_at) VALUES (?, ?, ?)").bind(
      await sha256(token),
      user.id,
      t + TOKEN_TTL,
    ),
  ]);

  const link = `${new URL(c.req.url).origin}/login/verify?token=${token}`;
  if (c.env.APP_ENV === "development") console.log(`[auth] magic link para ${user.email}: ${link}`);

  await c.env.EMAIL.send({
    from: { name: "CMS", email: c.env.EMAIL_FROM },
    to: user.email,
    subject: "Tu enlace para entrar al CMS",
    text: `Entra al CMS con este enlace (válido 15 minutos, un solo uso):\n\n${link}\n\nSi no lo pediste, ignora este correo.`,
    html: `<p>Entra al CMS con este enlace (válido 15 minutos, un solo uso):</p><p><a href="${link}">Entrar al CMS</a></p><p>Si no lo pediste, ignora este correo.</p>`,
  });

  return c.json({ ok: true });
});

auth.post("/verify", async (c) => {
  const body = await c.req.json<{ token?: unknown }>().catch(() => ({}) as { token?: unknown });
  if (typeof body.token !== "string" || !body.token) return c.json({ error: "invalid_token" }, 400);

  const t = now();
  // Consumo atómico: solo una petición puede marcar el token como usado.
  const row = await c.env.DB.prepare(
    `UPDATE login_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
     RETURNING user_id`,
  )
    .bind(t, await sha256(body.token), t)
    .first<{ user_id: string }>();
  if (!row) return c.json({ error: "invalid_token" }, 400);

  const sid = randomToken();
  await c.env.DB.batch([
    c.env.DB.prepare("DELETE FROM sessions WHERE expires_at < ?").bind(t),
    c.env.DB.prepare("INSERT INTO sessions (id_hash, user_id, expires_at) VALUES (?, ?, ?)").bind(
      await sha256(sid),
      row.user_id,
      t + SESSION_TTL,
    ),
    c.env.DB.prepare("UPDATE users SET last_login_at = ? WHERE id = ?").bind(t, row.user_id),
  ]);

  await setSignedCookie(c, COOKIE, sid, c.env.SESSION_SECRET, {
    httpOnly: true,
    secure: isSecure(c.req.url),
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL,
  });
  return c.json({ ok: true });
});

auth.post("/logout", async (c) => {
  const sid = await getSignedCookie(c, c.env.SESSION_SECRET, COOKIE);
  if (sid) await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(await sha256(sid)).run();
  deleteCookie(c, COOKIE, { path: "/", secure: isSecure(c.req.url) });
  return c.json({ ok: true });
});

auth.get("/me", requireAuth, (c) => c.json<MeResponse>({ user: c.var.user }));

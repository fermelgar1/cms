import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { ROLES, type InviteRequest, type InviteResponse, type Member, type MembersResponse, type Role } from "../shared/types";
import { EMAIL_RE, type AuthEnv } from "./auth";

// #6: miembros de un sitio. Solo los owners los gestionan. Invitar = dar de alta el usuario (si no existía)
// y su membresía, y avisarle por email; entra con el magic link normal. Siempre queda al menos un owner.

export type MembersEnv = {
  Bindings: Env;
  Variables: AuthEnv["Variables"] & { site: { id: string; name: string; role: Role } };
};

const isRole = (v: unknown): v is Role => ROLES.includes(v as Role);

const escapeHtml = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]!);

const requireOwner = createMiddleware<MembersEnv>(async (c, next) => {
  if (c.var.site.role !== "owner") return c.json({ error: "forbidden" }, 403);
  await next();
});

const MEMBER_SQL = `SELECT u.id AS user_id, u.email, u.name, m.role, u.last_login_at
  FROM memberships m JOIN users u ON u.id = m.user_id WHERE m.site_id = ?`;

// El último owner no se puede degradar ni quitar (condición dentro del propio UPDATE/DELETE: atómico).
const NOT_LAST_OWNER = `(role <> 'owner' OR (SELECT COUNT(*) FROM memberships WHERE site_id = ?1 AND role = 'owner') > 1)`;

export const members = new Hono<MembersEnv>();

members.use("*", requireOwner);

members.get("/", async (c) => {
  const { results } = await c.env.DB.prepare(`${MEMBER_SQL} ORDER BY m.role DESC, u.email`).bind(c.var.site.id).all<Member>();
  return c.json<MembersResponse>({ members: results });
});

members.post("/", async (c) => {
  const { site, user } = c.var;
  const body = await c.req.json<Partial<InviteRequest>>().catch(() => ({}) as Partial<InviteRequest>);
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  if (!EMAIL_RE.test(email)) return c.json({ error: "invalid_email" }, 400);
  if (!isRole(body.role)) return c.json({ error: "invalid_request" }, 400);

  const [, inserted] = await c.env.DB.batch([
    c.env.DB.prepare("INSERT INTO users (id, email) VALUES (?, ?) ON CONFLICT (email) DO NOTHING").bind(
      crypto.randomUUID().replace(/-/g, ""),
      email,
    ),
    c.env.DB.prepare(
      `INSERT INTO memberships (user_id, site_id, role) SELECT id, ?, ? FROM users WHERE email = ?
       ON CONFLICT (user_id, site_id) DO NOTHING RETURNING user_id`,
    ).bind(site.id, body.role, email),
  ]);
  const member = await c.env.DB.prepare(`${MEMBER_SQL} AND u.email = ?`).bind(site.id, email).first<Member>();
  if (!member) return c.json({ error: "internal_error" }, 500);
  // Ya era miembro: si nunca entró, reenviar la invitación (p. ej. el primer envío falló); si no, 409.
  const isNew = !!inserted?.results.length;
  if (!isNew && member.last_login_at !== null) return c.json({ error: "already_member" }, 409);

  const link = `${new URL(c.req.url).origin}/`;
  const roleLabel = member.role === "owner" ? "propietario" : "editor";
  const inviter = user.name || user.email;
  let emailed = true;
  try {
    await c.env.EMAIL.send({
      from: { name: "CMS", email: c.env.EMAIL_FROM },
      to: email,
      subject: `Te invitaron a editar ${site.name}`,
      text: `${inviter} te dio acceso como ${roleLabel} a "${site.name}" en el CMS.\n\nEntra con tu email en ${link} y te enviaremos un enlace de acceso.`,
      html: `<p>${escapeHtml(inviter)} te dio acceso como ${roleLabel} a <strong>${escapeHtml(site.name)}</strong> en el CMS.</p><p><a href="${link}">Entra con tu email</a> y te enviaremos un enlace de acceso.</p>`,
    });
  } catch (err) {
    console.error(`[members] invitación a ${email}:`, err);
    emailed = false;
  }
  return c.json<InviteResponse>({ member, emailed }, isNew ? 201 : 200);
});

members.patch("/:userId", async (c) => {
  const body = await c.req.json<{ role?: unknown }>().catch(() => ({}) as { role?: unknown });
  if (!isRole(body.role)) return c.json({ error: "invalid_request" }, 400);
  const userId = c.req.param("userId");
  // Promover siempre se puede; degradar solo si queda otro owner.
  const row = await c.env.DB.prepare(
    `UPDATE memberships SET role = ?3 WHERE site_id = ?1 AND user_id = ?2 AND (?3 = 'owner' OR ${NOT_LAST_OWNER})
     RETURNING user_id`,
  )
    .bind(c.var.site.id, userId, body.role)
    .first();
  if (row) return c.json({ ok: true });
  return memberMissingOrLastOwner(c.env, c.var.site.id, userId);
});

members.delete("/:userId", async (c) => {
  const userId = c.req.param("userId");
  const row = await c.env.DB.prepare(
    `DELETE FROM memberships WHERE site_id = ?1 AND user_id = ?2 AND ${NOT_LAST_OWNER} RETURNING user_id`,
  )
    .bind(c.var.site.id, userId)
    .first();
  if (row) return c.json({ ok: true });
  return memberMissingOrLastOwner(c.env, c.var.site.id, userId);
});

async function memberMissingOrLastOwner(env: Env, siteId: string, userId: string): Promise<Response> {
  const exists = await env.DB.prepare("SELECT 1 FROM memberships WHERE site_id = ? AND user_id = ?").bind(siteId, userId).first();
  return Response.json(exists ? { error: "last_owner" } : { error: "member_not_found" }, { status: exists ? 409 : 404 });
}

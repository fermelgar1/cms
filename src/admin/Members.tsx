import { useEffect, useState, type FormEvent } from "react";
import { ROLES, type InviteResponse, type Member, type MembersResponse, type Role, type SessionUser } from "../shared/types";
import { del, errorMessage, get, patch, post } from "./api";

// #6: miembros de un sitio (solo owners). Invitar crea el usuario si no existía y le avisa por email.

const ROLE_LABEL: Record<Role, string> = { owner: "Propietario", editor: "Editor" };

export function Members({ siteId, user, navigate }: { siteId: string; user: SessionUser; navigate: (to: string) => void }) {
  const base = `/api/sites/${encodeURIComponent(siteId)}/members`;
  const toSite = `/sites/${encodeURIComponent(siteId)}`;
  const [members, setMembers] = useState<Member[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("editor");
  const [busy, setBusy] = useState(false);

  const load = () =>
    get<MembersResponse>(base)
      .then((d) => setMembers(d.members))
      .catch((e) => setError(errorMessage(e)));

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [base]);

  // `fn` devuelve adónde ir si el usuario perdió el acceso a esta página (se quitó o se degradó a sí mismo).
  async function run(fn: () => Promise<string | false | void>) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const to = await fn();
      if (to) return navigate(to);
      await load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  function invite(e: FormEvent) {
    e.preventDefault();
    run(async () => {
      const r = await post<InviteResponse>(base, { email, role });
      setEmail("");
      setNotice(
        r.emailed
          ? `Invitación enviada a ${r.member.email}.`
          : `${r.member.email} ya tiene acceso, pero no se pudo enviar el email: avísale que entre con su email.`,
      );
    });
  }
  return (
    <main className="mx-auto max-w-2xl p-8 font-sans">
      <a href={toSite} onClick={(e) => (e.preventDefault(), navigate(toSite))} className="text-sm text-gray-500 hover:text-gray-900">
        ← Volver al sitio
      </a>
      <h1 className="mt-2 text-2xl font-semibold">Miembros</h1>

      <form onSubmit={invite} className="mt-6 flex flex-wrap items-end gap-2">
        <label className="flex flex-1 flex-col gap-1 text-sm text-gray-700">
          Invitar por email
          <input
            type="email"
            required
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            className="rounded border border-gray-300 px-3 py-2"
          />
        </label>
        <select
          aria-label="Rol"
          value={role}
          onChange={(e) => setRole(e.target.value as Role)}
          className="rounded border border-gray-300 px-2 py-2 text-sm"
        >
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {ROLE_LABEL[r]}
            </option>
          ))}
        </select>
        <button type="submit" disabled={busy} className="rounded bg-gray-900 px-3 py-2 text-sm text-white disabled:opacity-50">
          Invitar
        </button>
      </form>
      <p className="mt-1 text-xs text-gray-500">Los editores editan y publican contenido; los propietarios además gestionan miembros.</p>

      {notice && (
        <p className="mt-4 text-sm text-green-700" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p className="mt-4 text-sm text-red-600" role="alert">
          {error}
        </p>
      )}

      {!members ? (
        <p className="mt-6 text-sm text-gray-500">…</p>
      ) : (
        <ul className="mt-6 divide-y divide-gray-200 rounded border border-gray-200">
          {members.map((m) => (
            <li key={m.user_id} className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-medium">
                  {m.name || m.email}
                  {m.user_id === user.id && <span className="ml-1 text-xs text-gray-500">(tú)</span>}
                </p>
                <p className="truncate text-xs text-gray-500">
                  {m.name ? `${m.email} · ` : ""}
                  {m.last_login_at ? "activo" : "invitación pendiente"}
                </p>
              </div>
              <select
                aria-label={`Rol de ${m.email}`}
                value={m.role}
                disabled={busy}
                onChange={(e) => {
                  const r = e.target.value;
                  run(async () => (await patch(`${base}/${m.user_id}`, { role: r }), m.user_id === user.id && r !== "owner" && toSite));
                }}
                className="rounded border border-gray-300 px-2 py-1 text-sm"
              >
                {ROLES.map((r) => (
                  <option key={r} value={r}>
                    {ROLE_LABEL[r]}
                  </option>
                ))}
              </select>
              <button
                disabled={busy}
                onClick={() =>
                  confirm(`¿Quitar el acceso de ${m.email} a este sitio?`) &&
                  run(async () => (await del(`${base}/${m.user_id}`), m.user_id === user.id && "/"))
                }
                className="text-sm text-red-600 hover:underline disabled:opacity-50"
              >
                Quitar
              </button>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

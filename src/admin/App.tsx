import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { CreateSiteRequest, MeResponse, SessionUser, SitesResponse } from "../shared/types";
import { errorMessage as message, get, post } from "./api";
import { Editor } from "./Editor";
import { Members } from "./Members";

// Rutas: /login/verify (magic link), / (sitios del usuario), /sites/:id (editor), /sites/:id/members.
export function App() {
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);
  const [path, setPath] = useState(location.pathname);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => (r.ok ? (r.json() as Promise<MeResponse>) : null))
      .then((d) => setUser(d?.user ?? null))
      .catch(() => setUser(null));
    const onPop = () => setPath(location.pathname);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  const navigate = useCallback((to: string) => {
    history.pushState(null, "", to);
    setPath(to);
  }, []);

  if (path === "/login/verify") return <Verify />;

  const siteMatch = /^\/sites\/([^/]+)(\/members)?\/?$/.exec(path);
  if (user && siteMatch) {
    const siteId = decodeURIComponent(siteMatch[1]!);
    return siteMatch[2] ? (
      <Members key={siteId} siteId={siteId} user={user} navigate={navigate} />
    ) : (
      <Editor key={siteId} siteId={siteId} navigate={navigate} />
    );
  }

  return (
    <main className="mx-auto max-w-xl p-8 font-sans">
      <h1 className="text-2xl font-semibold">CMS</h1>
      {user === undefined ? (
        <p className="mt-6 text-sm text-gray-500">…</p>
      ) : user ? (
        <Home user={user} onLogout={() => setUser(null)} navigate={navigate} />
      ) : (
        <Login />
      )}
    </main>
  );
}

function Login() {
  const [email, setEmail] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent">("idle");
  const [error, setError] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setState("sending");
    setError(null);
    try {
      await post("/api/auth/request", { email });
      setState("sent");
    } catch (err) {
      setError(message(err));
      setState("idle");
    }
  }

  if (state === "sent")
    return (
      <p className="mt-6" role="status">
        Si <strong>{email}</strong> tiene acceso, te llegará un enlace para entrar (válido 15 minutos).
      </p>
    );

  return (
    <form onSubmit={submit} className="mt-6 flex flex-col gap-3">
      <label htmlFor="email" className="text-sm text-gray-700">
        Entra con tu email
      </label>
      <input
        id="email"
        type="email"
        required
        autoComplete="email"
        value={email}
        onChange={(e) => setEmail(e.target.value)}
        className="rounded border border-gray-300 px-3 py-2"
      />
      <button
        type="submit"
        disabled={state === "sending"}
        className="rounded bg-gray-900 px-3 py-2 text-white disabled:opacity-50"
      >
        {state === "sending" ? "Enviando…" : "Enviarme un enlace"}
      </button>
      {error && (
        <p className="text-sm text-red-600" role="alert">
          {error}
        </p>
      )}
    </form>
  );
}

// El token es de un solo uso: una única petición aunque StrictMode monte el efecto dos veces.
let verifying: Promise<unknown> | null = null;

function Verify() {
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const token = new URLSearchParams(location.search).get("token") ?? "";
    verifying ??= post("/api/auth/verify", { token });
    verifying.then(() => location.replace("/")).catch((err) => setError(message(err)));
  }, []);

  return (
    <main className="mx-auto max-w-xl p-8 font-sans">
      <h1 className="text-2xl font-semibold">CMS</h1>
      {error ? (
        <p className="mt-6" role="alert">
          {error}{" "}
          <a href="/" className="underline">
            Volver
          </a>
        </p>
      ) : (
        <p className="mt-6 text-sm text-gray-500" role="status">
          Entrando…
        </p>
      )}
    </main>
  );
}

function Home({
  user,
  onLogout,
  navigate,
}: {
  user: SessionUser;
  onLogout: () => void;
  navigate: (to: string) => void;
}) {
  const [sites, setSites] = useState<SitesResponse["sites"] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    get<SitesResponse>("/api/sites")
      .then((d) => setSites(d.sites))
      .catch((e) => setError(message(e)));
  }, []);

  const open = (id: string) => navigate(`/sites/${encodeURIComponent(id)}`);

  return (
    <div className="mt-6">
      <h2 className="text-sm font-semibold text-gray-700">Tus sitios</h2>
      {error ? (
        <p className="mt-2 text-sm text-red-600" role="alert">
          {error}
        </p>
      ) : !sites ? (
        <p className="mt-2 text-sm text-gray-500">…</p>
      ) : sites.length === 0 ? (
        <p className="mt-2 text-sm text-gray-500">Aún no tienes acceso a ningún sitio.</p>
      ) : (
        <ul className="mt-2 divide-y divide-gray-200 rounded border border-gray-200">
          {sites.map((s) => (
            <li key={s.id}>
              <a
                href={`/sites/${encodeURIComponent(s.id)}`}
                onClick={(e) => (e.preventDefault(), open(s.id))}
                className="block px-4 py-3 hover:bg-gray-50"
              >
                <span className="font-medium">{s.name}</span>
                <span className="ml-2 text-xs text-gray-500">
                  {s.repo} · {s.branch} · {s.role}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
      {user.is_admin === 1 && <AddSite onAdded={(s) => open(s.id)} />}
      <p className="mt-8 text-sm text-gray-600">
        Sesión iniciada como <strong>{user.email}</strong>.{" "}
        <button onClick={() => post("/api/auth/logout").then(onLogout)} className="underline">
          Cerrar sesión
        </button>
      </p>
    </div>
  );
}

/** #6: alta de un sitio (solo admins). El id y la validación salen del cms.config.json del repo. */
function AddSite({ onAdded }: { onAdded: (site: SitesResponse["sites"][number]) => void }) {
  const [form, setForm] = useState<Required<CreateSiteRequest>>({ repo: "", branch: "main", config_path: "cms.config.json", name: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = (key: keyof CreateSiteRequest, label: string, placeholder?: string, required?: boolean) => (
    <label className="flex flex-col gap-1 text-xs text-gray-600">
      {label}
      <input
        required={required}
        placeholder={placeholder}
        value={form[key]}
        onChange={(e) => setForm({ ...form, [key]: e.target.value })}
        className="rounded border border-gray-300 px-2 py-1.5 text-sm"
      />
    </label>
  );

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onAdded(await post<SitesResponse["sites"][number]>("/api/sites", form));
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return (
    <details className="mt-6 rounded border border-gray-200 px-4 py-3">
      <summary className="cursor-pointer text-sm font-semibold text-gray-700">Registrar un sitio</summary>
      <form onSubmit={submit} className="mt-3 grid grid-cols-2 gap-3">
        {field("repo", "Repositorio", "owner/nombre", true)}
        {field("branch", "Rama", "main")}
        {field("config_path", "Contrato", "cms.config.json")}
        {field("name", "Nombre (opcional)", "site.id del contrato")}
        <p className="col-span-2 text-xs text-gray-500">
          La GitHub App debe estar instalada en el repo y su cms.config.json debe declarar ese mismo repo y rama. Quedarás como
          propietario.
        </p>
        <button
          type="submit"
          disabled={busy}
          className="col-span-2 rounded bg-gray-900 px-3 py-2 text-sm text-white disabled:opacity-50"
        >
          {busy ? "Validando…" : "Registrar"}
        </button>
        {error && (
          <p className="col-span-2 text-sm text-red-600" role="alert">
            {error}
          </p>
        )}
      </form>
    </details>
  );
}

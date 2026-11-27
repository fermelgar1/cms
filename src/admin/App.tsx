import { useEffect, useState, type FormEvent } from "react";
import type { MeResponse, SessionUser } from "../shared/types";

type ApiError = { error: string };

async function post<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json()) as T | ApiError;
  if (!res.ok) throw new Error((data as ApiError).error ?? "error");
  return data as T;
}

const ERRORS: Record<string, string> = {
  invalid_email: "Email inválido.",
  rate_limited: "Demasiados intentos. Espera unos minutos.",
  invalid_token: "El enlace no es válido o ya expiró. Pide uno nuevo.",
};
const message = (e: unknown) => ERRORS[(e as Error).message] ?? "Algo salió mal. Inténtalo de nuevo.";

export function App() {
  const [user, setUser] = useState<SessionUser | null | undefined>(undefined);

  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => (r.ok ? (r.json() as Promise<MeResponse>) : null))
      .then((d) => setUser(d?.user ?? null))
      .catch(() => setUser(null));
  }, []);

  if (location.pathname === "/login/verify") return <Verify />;

  return (
    <main className="mx-auto max-w-xl p-8 font-sans">
      <h1 className="text-2xl font-semibold">CMS</h1>
      {user === undefined ? (
        <p className="mt-6 text-sm text-gray-500">…</p>
      ) : user ? (
        <Home user={user} onLogout={() => setUser(null)} />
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

function Home({ user, onLogout }: { user: SessionUser; onLogout: () => void }) {
  return (
    <div className="mt-6">
      <p>
        Sesión iniciada como <strong>{user.email}</strong>.
      </p>
      <button
        onClick={() => post("/api/auth/logout").then(onLogout)}
        className="mt-4 rounded border border-gray-300 px-3 py-1 text-sm"
      >
        Cerrar sesión
      </button>
    </div>
  );
}

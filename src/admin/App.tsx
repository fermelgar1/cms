import { useEffect, useState } from "react";
import type { HealthResponse } from "../shared/types";

export function App() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    fetch("/api/health")
      .then((r) => r.json() as Promise<HealthResponse>)
      .then(setHealth)
      .catch(() => setError(true));
  }, []);

  return (
    <main className="mx-auto max-w-xl p-8 font-sans">
      <h1 className="text-2xl font-semibold">CMS</h1>
      <p className="mt-2 text-gray-600">Admin multi-sitio. Login, sitios y editor llegan en #2–#7.</p>
      <p className="mt-6 text-sm" role="status">
        API:{" "}
        {error ? "sin conexión" : health ? `${health.ok ? "ok" : "error"} (db: ${health.db}, ${health.env})` : "…"}
      </p>
    </main>
  );
}

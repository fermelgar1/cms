// Tipos compartidos entre la API (Worker) y la Admin UI. Reflejan migrations/0001_init.sql.

export const ROLES = ["owner", "editor"] as const;
export type Role = (typeof ROLES)[number];

export interface User {
  id: string;
  email: string;
  name: string | null;
  created_at: number;
  last_login_at: number | null;
}

export interface Site {
  id: string;
  name: string;
  repo: string;
  branch: string;
  config_path: string;
  installation_id: number | null;
  created_at: number;
}

export interface Membership {
  user_id: string;
  site_id: string;
  role: Role;
  created_at: number;
}

export interface HealthResponse {
  ok: boolean;
  env: string;
  db: "ok" | "error";
}

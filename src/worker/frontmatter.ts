import { parse, stringify } from "yaml";
import type { MarkdownContent } from "../shared/types";
import { GitHubError } from "./github";

// Markdown con frontmatter YAML, mismo formato que lee el sitio (paquete `yaml`, esquema core: las fechas
// AAAA-MM-DD quedan como texto). El orden de claves es el que manda el editor (el del esquema).

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n?---[ \t]*(?:\r?\n|$)([\s\S]*)$/;

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export function parseMarkdown(text: string): MarkdownContent {
  const m = FRONTMATTER.exec(text);
  if (!m) return { data: {}, body: text };
  let data: unknown;
  try {
    data = parse(m[1]!) ?? {};
  } catch {
    throw new GitHubError(422, "invalid_frontmatter");
  }
  if (!isPlainObject(data)) throw new GitHubError(422, "invalid_frontmatter");
  return { data, body: m[2]!.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd() };
}

export function serializeMarkdown({ data, body }: MarkdownContent): string {
  const yaml = stringify(data, { lineWidth: 0 });
  const text = body.replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd();
  return `---\n${yaml}---\n${text ? `\n${text}\n` : ""}`;
}

export const isMarkdownContent = (v: unknown): v is MarkdownContent =>
  isPlainObject(v) && isPlainObject(v.data) && typeof v.body === "string";

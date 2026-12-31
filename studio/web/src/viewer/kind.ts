// Format classification, Shiki language mapping, and color-coded file kind badges for the unified document viewer.
import type { Format } from "../../../src/shared/formats.ts";

export type ViewerKind = "markdown" | "csv" | "tsv" | "json" | "mermaid" | "code" | "text";

const CODE_LANGS: Record<string, string> = {
  py: "python",
  ts: "typescript",
  tsx: "tsx",
  mts: "typescript",
  cts: "typescript",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  sql: "sql",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  css: "css",
  scss: "scss",
  html: "html",
  htm: "html",
  xml: "xml",
  svg: "xml",
  diff: "diff",
  patch: "diff",
  r: "r",
  rs: "rust",
  go: "go",
  java: "java",
  c: "c",
  h: "c",
  cpp: "cpp",
  hpp: "cpp",
  jsonl: "json",
  dockerfile: "dockerfile",
};

export function fileExt(path: string): string {
  const base = path.split("/").at(-1)?.toLowerCase() ?? "";
  if (base === "dockerfile") return "dockerfile";
  const idx = base.lastIndexOf(".");
  return idx > 0 ? base.slice(idx + 1) : "";
}

export function viewerKindOf(path: string, format?: Format): ViewerKind {
  const ext = fileExt(path);
  if (ext === "mmd" || ext === "mermaid") return "mermaid";
  if (ext === "tsv") return "tsv";
  if (ext === "csv" || format === "csv") return "csv";
  if (ext === "json" || format === "json") return "json";
  if (ext === "md" || ext === "markdown" || ext === "mdx" || format === "markdown") return "markdown";
  if (format === "python" || CODE_LANGS[ext]) return "code";
  return "text";
}

export function codeLangOf(path: string, format?: Format): string {
  const ext = fileExt(path);
  if (CODE_LANGS[ext]) return CODE_LANGS[ext]!;
  if (format === "python") return "python";
  if (format === "json") return "json";
  if (format === "markdown") return "markdown";
  return "text";
}

/** Extract an array of flat-ish objects from parsed JSON for automatic Table & Chart views. */
export function jsonRecords(value: unknown): Record<string, unknown>[] | null {
  const isRecords = (v: unknown): v is Record<string, unknown>[] =>
    Array.isArray(v) && v.length > 0 && v.every((row) => row !== null && typeof row === "object" && !Array.isArray(row));
  if (isRecords(value)) return value;
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return Object.values(value).find(isRecords) ?? null;
  }
  return null;
}

export function kindBadgeOf(path: string, format?: Format): { kind: ViewerKind; label: string } {
  const kind = viewerKindOf(path, format);
  const ext = fileExt(path);
  const label =
    kind === "markdown" ? "MD"
    : kind === "mermaid" ? "DIAG"
    : kind === "code" ? (ext.slice(0, 4) || "CODE").toUpperCase()
    : kind === "text" ? (ext && ext.length <= 4 ? ext.toUpperCase() : "TXT")
    : kind.toUpperCase();
  return { kind, label };
}

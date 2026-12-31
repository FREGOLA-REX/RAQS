// Lazy-loaded Shiki code highlighter using the pure-JS regex engine (zero WASM), with Light & Dark GitHub themes.
// Explicit language loaders keep Vite output clean (only real quant & engineering languages, never 200+ unused grammars).
import type { HighlighterCore, LanguageRegistration } from "shiki/core";

const LIGHT_THEME = "github-light";
const DARK_THEME = "github-dark";
const HIGHLIGHT_LIMIT = 200_000;

type LangLoader = () => Promise<{ default: LanguageRegistration[] }>;

const LANG_LOADERS: Record<string, LangLoader> = {
  python: () => import("shiki/langs/python.mjs"),
  py: () => import("shiki/langs/python.mjs"),
  typescript: () => import("shiki/langs/typescript.mjs"),
  ts: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  js: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  yml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  ini: () => import("shiki/langs/ini.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  bash: () => import("shiki/langs/shellscript.mjs"),
  sh: () => import("shiki/langs/shellscript.mjs"),
  zsh: () => import("shiki/langs/shellscript.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  md: () => import("shiki/langs/markdown.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
  diff: () => import("shiki/langs/diff.mjs"),
  r: () => import("shiki/langs/r.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  dockerfile: () => import("shiki/langs/dockerfile.mjs"),
};

const CANONICAL_LANG: Record<string, string> = {
  py: "python",
  ts: "typescript",
  js: "javascript",
  yml: "yaml",
  bash: "shellscript",
  sh: "shellscript",
  zsh: "shellscript",
  md: "markdown",
};

let corePromise: Promise<HighlighterCore> | undefined;

async function getCore(): Promise<HighlighterCore> {
  if (!corePromise) {
    corePromise = Promise.all([
      import("shiki/core"),
      import("shiki/engine/javascript"),
      import("shiki/themes/github-light.mjs"),
      import("shiki/themes/github-dark.mjs"),
    ]).then(([core, engine, light, dark]) =>
      core.createHighlighterCore({
        themes: [light.default, dark.default],
        langs: [],
        engine: engine.createJavaScriptRegexEngine(),
      }),
    );
  }
  return corePromise;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Highlight code to Shiki HTML; falls back cleanly to line-numbered plain text for huge files or unknown languages. */
export async function highlightCode(code: string, lang: string, dark: boolean): Promise<string> {
  const clean = code.replace(/\n$/, "");
  if (clean.length > HIGHLIGHT_LIMIT) {
    const lines = clean.split("\n");
    return `<pre class="viewer-code-plain"><code>${lines.map((l) => `<span class="line">${escapeHtml(l)}</span>`).join("\n")}</code></pre>`;
  }
  const h = await getCore();
  const rawId = lang.toLowerCase();
  const canonical = CANONICAL_LANG[rawId] ?? rawId;
  const loader = LANG_LOADERS[canonical] ?? LANG_LOADERS[rawId];
  let use = "text";
  if (loader) {
    if (!h.getLoadedLanguages().includes(canonical)) {
      const mod = await loader();
      await h.loadLanguage(mod.default);
    }
    use = canonical;
  }
  return h.codeToHtml(clean, { lang: use, theme: dark ? DARK_THEME : LIGHT_THEME });
}

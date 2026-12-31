// Lazy-loaded KaTeX renderer (trust: false for strict XSS safety; CSS loads on first math formula).
let katexModule: Promise<typeof import("katex")> | undefined;

async function loadKatex() {
  if (!katexModule) {
    katexModule = Promise.all([import("katex"), import("katex/dist/katex.min.css")]).then(([mod]) => mod);
  }
  return katexModule;
}

export async function renderKatexHtml(expr: string, displayMode: boolean): Promise<string> {
  const katex = (await loadKatex()).default;
  return katex.renderToString(expr, {
    displayMode,
    throwOnError: false,
    strict: false,
    trust: false,
  });
}

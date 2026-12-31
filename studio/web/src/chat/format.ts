// Transform references after parsing Markdown, so authored links keep their labels and code stays literal.
// Also emits semantic placeholders for quant-safe KaTeX math, Shiki fenced code blocks, Mermaid diagrams, and heading anchors.
import MarkdownIt from "markdown-it";
import {
  AGENT_BARE_ID,
  AGENT_LINK_ID,
  ART_ID,
  DATA_ID,
  FACTOR_ID,
  OUTPUT_ID,
  PROJECT_ID,
  RUN_ID,
  SECTION_SUFFIX,
  STRATEGY_ID,
  STUDY_ID,
  WORK_REF,
} from "../../../src/shared/references.ts";
import { parseWorkFileRef, parseWorkResultRef } from "../../../src/shared/work-result.ts";
import { parseResourceReference, resourceReference } from "./resourceReference.ts";
import { parseAssetVersionReference } from "./assetReference.ts";
import { conversation } from "../i18n/conversation.ts";

const copy = conversation.references;
const renderer = new MarkdownIt({ html: false, linkify: true, breaks: false, typographer: false }).disable("image");

function escapeAttr(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Qlib / quant field identifiers that start with `$` and must NEVER be parsed as inline LaTeX math. */
const QLIB_FIELD_RE = /^\$(?:close|open|high|low|volume|vwap|factor|amount|market_cap|industry|tradable|st|member(?:_[a-z0-9]+)?|turn|pct_chg|change)\b/i;

/** Quant-safe inline math rule: supports `\(...\)` and guarded `$...$` without corrupting `$close`, `$volume`, or `$100`. */
renderer.inline.ruler.before("escape", "raqs_math_inline", (state, silent) => {
  if (state.env?.source) return false;
  const src = state.src;
  const pos = state.pos;
  const max = state.posMax;

  // \( ... \) inline math
  if (src.charCodeAt(pos) === 0x5c /* \ */ && src.charCodeAt(pos + 1) === 0x28 /* ( */) {
    const close = src.indexOf("\\)", pos + 2);
    if (close < 0 || close >= max) return false;
    const expr = src.slice(pos + 2, close).trim();
    if (!expr) return false;
    if (!silent) {
      const token = state.push("math_inline", "", 0);
      token.content = expr;
    }
    state.pos = close + 2;
    return true;
  }

  // $ ... $ inline math (strict Pandoc-style guards + Qlib/currency protection)
  if (src.charCodeAt(pos) !== 0x24 /* $ */) return false;
  if (pos + 1 < max && src.charCodeAt(pos + 1) === 0x24) return false; // leave $$ for block math
  if (pos > 0 && /[A-Za-z0-9\\]/.test(src[pos - 1]!)) return false;
  if (pos + 1 >= max || /\s/.test(src[pos + 1]!)) return false;
  if (QLIB_FIELD_RE.test(src.slice(pos))) return false;

  let end = pos + 1;
  while (end < max) {
    const ch = src.charCodeAt(end);
    if (ch === 0x5c /* \ */) {
      end += 2;
      continue;
    }
    if (ch === 0x0a) return false; // inline math does not span lines
    if (ch === 0x24 /* $ */) break;
    end += 1;
  }
  if (end >= max || end === pos + 1) return false;
  if (/\s/.test(src[end - 1]!)) return false;
  // Closing `$` followed directly by a word char or digit (e.g., `$close / $open` or `$100 and $200`) is NOT math.
  if (end + 1 < max && /[A-Za-z0-9]/.test(src[end + 1]!)) return false;

  const expr = src.slice(pos + 1, end);
  // Reject bare currency ranges like "$100 to $200" unless real math tokens exist inside.
  if (/^\d/.test(expr) && !/[\\^_=<>±×÷]|\\[a-zA-Z]/.test(expr)) return false;
  // Reject prose-like spans with multiple space-separated plain English words and no LaTeX/math operators.
  if (/\s[A-Za-z]{4,}\s/.test(expr) && !/[\\^_]/.test(expr)) return false;

  if (!silent) {
    const token = state.push("math_inline", "", 0);
    token.content = expr.trim();
  }
  state.pos = end + 1;
  return true;
});

/** Block math rule: supports `$$ ... $$` and `\[ ... \]` (single-line or multi-line). */
renderer.block.ruler.before("fence", "raqs_math_block", (state, startLine, endLine, silent) => {
  if (state.env?.source) return false;
  const startPos = state.bMarks[startLine]! + state.tShift[startLine]!;
  const maxPos = state.eMarks[startLine]!;
  const line = state.src.slice(startPos, maxPos);

  const isDollar = line.startsWith("$$");
  const isBracket = line.startsWith("\\[");
  if (!isDollar && !isBracket) return false;

  const closeMark = isDollar ? "$$" : "\\]";

  // Single-line display math: $$ ... $$ or \[ ... \]
  const rest = line.slice(2);
  if (rest.trim().endsWith(closeMark) && rest.trim().length > closeMark.length) {
    if (silent) return true;
    const expr = rest.trim().slice(0, -closeMark.length).trim();
    const token = state.push("math_block", "", 0);
    token.block = true;
    token.content = expr;
    token.map = [startLine, startLine + 1];
    state.line = startLine + 1;
    return true;
  }

  let nextLine = startLine + 1;
  let found = false;
  while (nextLine < endLine) {
    const p = state.bMarks[nextLine]! + state.tShift[nextLine]!;
    const m = state.eMarks[nextLine]!;
    const cur = state.src.slice(p, m).trim();
    if (cur.endsWith(closeMark)) {
      found = true;
      break;
    }
    nextLine += 1;
  }
  if (!found) return false;
  if (silent) return true;

  const contentLines: string[] = [];
  if (rest.trim()) contentLines.push(rest);
  for (let l = startLine + 1; l < nextLine; l++) {
    contentLines.push(state.src.slice(state.bMarks[l]!, state.eMarks[l]!));
  }
  const closingLine = state.src.slice(state.bMarks[nextLine]! + state.tShift[nextLine]!, state.eMarks[nextLine]!).trim();
  const beforeClose = closingLine.slice(0, -closeMark.length).trim();
  if (beforeClose) contentLines.push(beforeClose);

  const token = state.push("math_block", "", 0);
  token.block = true;
  token.content = contentLines.join("\n").trim();
  token.map = [startLine, nextLine + 1];
  state.line = nextLine + 1;
  return true;
});

renderer.renderer.rules.math_inline = (tokens, idx) => {
  const expr = tokens[idx]!.content;
  return `<span class="md-math-inline" data-math="${escapeAttr(expr)}">${escapeAttr(expr)}</span>`;
};
renderer.renderer.rules.math_block = (tokens, idx) => {
  const expr = tokens[idx]!.content;
  return `<div class="md-math-block" data-math="${escapeAttr(expr)}"><code>${escapeAttr(expr)}</code></div>\n`;
};

// Canonical RAQS object/evidence reference patterns (imported from shared/references.ts):
// - Bare object IDs (study, run, data, output, factor, strategy, project, agent, bare res) navigate to their visual page.
// - Sliced references (:section, [a:b], @rev:pN), engine receipts (art-...), and Work originals (work:...[#file=N]) open in the Evidence modal.
// - Explicit Markdown link targets accept any valid plugin agent slug (agent-quant-reviewer); bare prose requires agent-builder, a digit, or @sha.
const references: [RegExp, (match: RegExpExecArray) => { href: string; label: string }][] = [
  [new RegExp(`^(${OUTPUT_ID})$`), (m) => ({ href: `/artifacts/${m[1]}`, label: copy.artifact })],
  [new RegExp(`^((?:${STUDY_ID}|${DATA_ID}|${RUN_ID})${SECTION_SUFFIX})$`), (m) => ({ href: `#evidence=${encodeURIComponent(m[1]!)}`, label: copy.recordedEvidence })],
  [new RegExp(`^(${STUDY_ID})$`), (m) => ({ href: `/studies/${m[1]}`, label: copy.report })],
  [new RegExp(`^(${RUN_ID})$`), (m) => ({ href: `/runs/${m[1]}`, label: copy.run })],
  [new RegExp(`^(${DATA_ID})$`), (m) => ({ href: `/data/${m[1]}`, label: copy.dataset })],
  [new RegExp(`^(${FACTOR_ID})$`), (m) => ({ href: `/factors/${m[1]}`, label: copy.factor })],
  [new RegExp(`^(${STRATEGY_ID})$`), (m) => ({ href: `/strategies/${m[1]}`, label: copy.strategy })],
  [new RegExp(`^(${PROJECT_ID})$`), (m) => ({ href: `/projects/${m[1]}`, label: copy.project })],
  [new RegExp(`^(${AGENT_LINK_ID})(?:@[0-9a-f]{16,64})?$`), (m) => ({ href: `/agents/${m[1]}`, label: copy.agent })],
  [new RegExp(`^(${ART_ID}(?:${SECTION_SUFFIX})?)$`), (m) => ({ href: `#evidence=${encodeURIComponent(m[1]!)}`, label: copy.evidence })],
  [new RegExp(`^(${WORK_REF})$`), (m) => ({ href: `#evidence=${encodeURIComponent(m[1]!)}`, label: m[1]!.includes("#file=") ? copy.workFile : copy.workResult })],
];

export const referenceTarget = (text: string) => {
  const resource = parseResourceReference(text);
  if (resource) {
    const pages = [...new Set(resource.spans.map((span) => span.page))];
    const web = resource.id.startsWith("res-web-");
    return {
      href: resource.revision || resource.section || resource.spans.length ? `#evidence=${encodeURIComponent(text)}` : `/resources/${resource.id}`,
      label: web ? copy.webPage : pages.length === 1 ? copy.documentPage(pages[0]!) : pages.length ? copy.documentPages(pages.join(copy.pageSeparator)) : resource.section ? copy.documentSection : copy.document,
    };
  }
  for (const [pattern, target] of references) {
    const match = pattern.exec(text);
    if (match) return target(match);
  }
  if (parseWorkFileRef(text) || parseWorkResultRef(text)) {
    return { href: `#evidence=${encodeURIComponent(text)}`, label: text.includes("#file=") ? copy.workFile : copy.workResult };
  }
  if (parseAssetVersionReference(text)) return { href: `#evidence=${encodeURIComponent(text)}`, label: copy.savedVersion };
};

/** An opening excerpt, not a generated summary. Do not show a table/fence cut by the host's short overview. */
export function workUpdateExcerpt(text: string): string {
  const lines = text.split("\n");
  const blocks = renderer.parse(text, { source: true }).filter((token) => token.level === 0 && token.map && token.nesting !== -1);
  let end = 0;
  let count = 0;
  for (const block of blocks) {
    if (["table_open", "fence", "code_block", "html_block"].includes(block.type) || count === 2) break;
    end = block.map![1];
    count++;
  }
  return end ? lines.slice(0, end).join("\n").trim() : "";
}

const handles = new RegExp(
  `\\b(?:${resourceReference.source.slice(1, -1)}(?![:@+\\[\\w-])`
  + `|(?:${STUDY_ID}|${DATA_ID}|${RUN_ID}|${ART_ID})(?:${SECTION_SUFFIX})?(?![\\w-])`
  + `|(?:${OUTPUT_ID}|${FACTOR_ID}|${STRATEGY_ID}|${PROJECT_ID})(?![:@+\\[\\w-])`
  + `|${AGENT_BARE_ID}(?:@[0-9a-f]{16,64})?(?![:@+\\[\\w-])`
  + `|${AGENT_LINK_ID}@[0-9a-f]{16,64}(?![:@+\\[\\w-])`
  + `|${WORK_REF}(?![\\w#-]))`,
  "gu",
);
const numbered = new Set<string>([copy.evidence, copy.recordedEvidence, copy.workResult, copy.workFile]);

function slugHeading(text: string): string {
  return `md-${text.toLowerCase().trim().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "section"}`;
}

export type MarkdownHeading = { id: string; text: string; level: number };

/** Extract deterministic heading outline (H1–H3) matching the rendered heading `id` attributes. */
export function extractHeadings(markdown: string): MarkdownHeading[] {
  const tokens = renderer.parse(markdown, { source: true });
  const out: MarkdownHeading[] = [];
  const used = new Map<string, number>();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]!;
    if (t.type !== "heading_open") continue;
    const level = Number(t.tag.slice(1));
    if (level < 1 || level > 3) continue;
    const inline = tokens[i + 1];
    const text = (inline?.children ?? []).map((c) => c.content).join("").trim();
    if (!text) continue;
    const base = slugHeading(text);
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    out.push({ id: n ? `${base}-${n}` : base, text, level });
  }
  return out;
}

renderer.core.ruler.after("inline", "heading-anchors", (state) => {
  const used = new Map<string, number>();
  for (let i = 0; i < state.tokens.length; i++) {
    const t = state.tokens[i]!;
    if (t.type !== "heading_open") continue;
    const level = Number(t.tag.slice(1));
    if (level < 1 || level > 3) continue;
    const inline = state.tokens[i + 1];
    const text = (inline?.children ?? []).map((c) => c.content).join("").trim();
    if (!text) continue;
    const base = slugHeading(text);
    const n = used.get(base) ?? 0;
    used.set(base, n + 1);
    t.attrSet("id", n ? `${base}-${n}` : base);
  }
});

renderer.core.ruler.after("inline", "evidence-references", (state) => {
  if (state.env?.source) return;
  const env = state.env as { cited?: Map<string, number> };
  const cited = (env.cited ??= new Map<string, number>());
  const label = (target: { href: string; label: string }) => {
    if (!numbered.has(target.label)) return target.label;
    if (!cited.has(target.href)) cited.set(target.href, cited.size + 1);
    return `${target.label} ${cited.get(target.href)}`;
  };
  for (const block of state.tokens) {
    if (!block.children) continue;
    let linked = false;
    block.children = block.children.flatMap((token) => {
      if (token.type === "link_open") {
        linked = true;
        let href = String(token.attrGet("href") ?? "");
        try { href = decodeURIComponent(href); } catch { /* Keep an invalid authored URL literal. */ }
        const target = referenceTarget(href.startsWith("/artifacts/art-") ? href.slice("/artifacts/".length) : href);
        if (target) token.attrSet("href", target.href);
      }
      if (token.type === "link_close") linked = false;
      if (linked || !["text", "code_inline"].includes(token.type)) return [token];
      if (token.type === "code_inline" && !referenceTarget(token.content)) return [token];
      const out = [];
      let start = 0;
      const text = (content: string) => { const t = new state.Token("text", "", 0); t.content = content; return t; };
      for (const match of token.content.matchAll(handles)) {
        const reference = token.type === "text" ? match[0].replace(/\.+$/u, "") : match[0];
        const target = referenceTarget(reference);
        if (!target) continue;
        if (match.index > start) out.push(text(token.content.slice(start, match.index)));
        const open = new state.Token("link_open", "a", 1);
        open.attrSet("href", target.href);
        out.push(open, text(label(target)), new state.Token("link_close", "a", -1));
        start = match.index + reference.length;
      }
      if (!out.length) return [token];
      if (start < token.content.length) out.push(text(token.content.slice(start)));
      return out;
    });
  }
});

renderer.renderer.rules.table_open = () => `<div class="prose-table-scroll" tabindex="0" role="region" aria-label="${escapeAttr(copy.table)}"><table>\n`;
renderer.renderer.rules.table_close = () => "</table></div>\n";

renderer.renderer.rules.fence = (tokens, idx, _options, env) => {
  const token = tokens[idx]!;
  const lang = token.info.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  const code = token.content;
  if (!env?.source && lang === "mermaid") {
    return `<div class="md-diagram" data-mermaid="${escapeAttr(code)}"><pre class="md-diagram-source">${escapeAttr(code)}</pre></div>\n`;
  }
  const shownLang = lang || "text";
  return `<div class="md-code-block" data-lang="${escapeAttr(shownLang)}"><div class="md-code-bar"><span class="md-code-lang">${escapeAttr(shownLang)}</span><button type="button" class="md-code-copy">${escapeAttr(copy.copy)}</button></div><pre class="md-code-pre"><code>${escapeAttr(code)}</code></pre></div>\n`;
};

export function renderMarkdown(text: string, source = false): string {
  // CommonMark otherwise leaves **…。** literal when followed immediately by another CJK character.
  return renderer.render(text.replace(/\*\*([^*\n]+?)([。，；：！？、])\*\*(?=[^\s*])/gu, "**$1**$2"), { source, cited: new Map() });
}

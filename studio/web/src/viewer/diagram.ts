// Lazy-loaded Mermaid diagram renderer, strictly sandboxed and theme-reactive for RAQS Light & Dark modes.
import { assets } from "../i18n/assets.ts";

let seq = 0;

function themeFor(dark: boolean) {
  if (dark) {
    return {
      background: "transparent",
      primaryColor: "#1e293b",
      primaryBorderColor: "#60a5fa",
      primaryTextColor: "#eef2f8",
      secondaryColor: "#142922",
      secondaryBorderColor: "#34d399",
      tertiaryColor: "#262038",
      tertiaryBorderColor: "#a78bfa",
      lineColor: "#8b98ad",
      edgeLabelBackground: "#151a24",
      clusterBkg: "#121722",
      clusterBorder: "#2b3446",
      textColor: "#e6ecf5",
      noteBkgColor: "#2b2414",
      noteBorderColor: "#d99a3e",
      noteTextColor: "#f3e6c8",
      fontSize: "13.5px",
    };
  }
  return {
    background: "transparent",
    primaryColor: "#eef4ff",
    primaryBorderColor: "#2563eb",
    primaryTextColor: "#18212f",
    secondaryColor: "#eaf7f0",
    secondaryBorderColor: "#15803d",
    tertiaryColor: "#f3efff",
    tertiaryBorderColor: "#7c3aed",
    lineColor: "#64748b",
    edgeLabelBackground: "#ffffff",
    clusterBkg: "#f8fafc",
    clusterBorder: "#d5dce6",
    textColor: "#18212f",
    noteBkgColor: "#fef7e6",
    noteBorderColor: "#d97706",
    noteTextColor: "#4b3610",
    fontSize: "13.5px",
  };
}

const BLOCKED_SVG_TAGS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "img",
  "image",
  "feimage",
  "audio",
  "video",
  "link",
  "meta",
  "base",
  "foreignobject",
  // C4BV4-04: SMIL animation & SVG event handler elements can rewrite href/active attrs dynamically.
  "set",
  "animate",
  "animatetransform",
  "animatemotion",
  "animatecolor",
  "mpath",
  "handler",
  "listener",
]);

const SVG_URI_PRESENTATION_ATTRS = new Set([
  "filter",
  "fill",
  "stroke",
  "mask",
  "mask-image",
  "clip-path",
  "marker",
  "marker-start",
  "marker-mid",
  "marker-end",
  "cursor",
  "background",
  "background-image",
  "shape-inside",
  "shape-outside",
  "offset-path",
]);

const SVG_URI_PRESENTATION_ATTR_PATTERN = Array.from(SVG_URI_PRESENTATION_ATTRS).join("|");
const LOCAL_SVG_FRAGMENT_RE = /^#[A-Za-z0-9_.:-]+$/;
const SAFE_MERMAID_SHAPE_META_KEYS = new Set(["label", "shape", "w", "h", "pos", "constraint", "dir"]);

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&#([0-9]+);?/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
    })
    .replace(/&colon;/gi, ":")
    .replace(/&tab;/gi, "\t")
    .replace(/&newline;/gi, "\n")
    .replace(/&amp;/gi, "&");
}

function isUnsafeSvgUri(value: string): boolean {
  const decoded = decodeBasicEntities(value);
  const normalized = decoded.replace(/[\s\u0000-\u0020]+/g, "").toLowerCase();
  return (
    normalized.startsWith("javascript:") ||
    normalized.startsWith("vbscript:") ||
    normalized.startsWith("data:") ||
    normalized.startsWith("http:") ||
    normalized.startsWith("https:") ||
    normalized.startsWith("//")
  );
}

/**
 * Single shared CSS normalization pipeline (C4BV5-01 / MCA-C4BV4-P1-01 / UX-RA-C4B-06):
 * decodes HTML entities, strips CSS comments, decodes W3C CSS Syntax L3 §4.3.7 BOTH hex escapes
 * (`\\([0-9a-f]{1,6})\\s?`) AND non-hex single-character backslash escapes (`\\([^\\r\\n\\f0-9a-f])`),
 * and removes control chars iteratively to fixpoint so obfuscations like `u\\rl(...)` or `@\\import`
 * cannot evade detection.
 */
function normalizeCssText(raw: string): string {
  if (!raw) return "";
  let out = raw;
  for (let pass = 0; pass < 5; pass += 1) {
    const next = decodeBasicEntities(out)
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\\([0-9a-f]{1,6})[ \t\r\n\f]?/gi, (_, hex: string) => {
        const code = Number.parseInt(hex, 16);
        return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "";
      })
      .replace(/\\([^\r\n\f0-9a-f])/gi, "$1")
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
    if (next === out) break;
    out = next;
  }
  return out;
}

const UNSAFE_CSS_NON_URL_RE =
  /(?:(?:-webkit-)?image-set|cross-fade|expression)\s*\(|(?:^|[^a-z0-9_-])src\s*\(|@import\b|-moz-binding\s*:|behavior\s*:/i;

const UNSAFE_CSS_RE =
  /(?:(?:-webkit-)?image-set|cross-fade|url|expression)\s*\(|(?:^|[^a-z0-9_-])src\s*\(|@import\b|-moz-binding\s*:|behavior\s*:/i;

function isUnsafeCssStyle(value: string): boolean {
  return UNSAFE_CSS_RE.test(normalizeCssText(value));
}

/**
 * Validate SVG presentation/URI attribute values (`filter`, `fill`, `stroke`, `mask`, `clip-path`,
 * `marker-*`, `cursor`, `background`, `shape-inside`, etc.) (C4BV6-01 / UX-RA-C4B-07):
 * rejects every external/active CSS function and any non-fragment `url(...)`, while explicitly
 * preserving strictly local in-document fragment references `url(#id)` / `url("#id")` / `url('#id')`
 * (e.g. Mermaid arrowheads `marker-end="url(#flowchart-v2-pointEnd)"`).
 */
function isUnsafeCssPresentationValue(value: string): boolean {
  if (!value) return false;
  const norm = normalizeCssText(value);
  if (UNSAFE_CSS_NON_URL_RE.test(norm) || isUnsafeSvgUri(norm)) {
    return true;
  }
  const urlRe = /(?:^|[^a-z0-9_-])(url\s*\()/gi;
  while (urlRe.exec(norm) !== null) {
    const argStart = urlRe.lastIndex;
    let i = argStart;
    let depth = 1;
    let quote: string | null = null;
    while (i < norm.length && depth > 0) {
      const ch = norm[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < norm.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
      }
      i += 1;
    }
    if (depth !== 0) return true;
    let inner = norm.slice(argStart, i - 1).trim();
    if (
      (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2) ||
      (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2)
    ) {
      inner = inner.slice(1, -1).trim();
    }
    if (!LOCAL_SVG_FRAGMENT_RE.test(inner)) {
      return true;
    }
    urlRe.lastIndex = i;
  }
  return false;
}

/** Strip balanced-parenthesis calls of dangerous CSS functions (`url(...)`, `image-set(...)`, `cross-fade(...)`, `src(...)`, `expression(...)`). */
function stripDangerousCssFunctions(css: string): string {
  const fnRe = /(?:(?:-webkit-)?image-set|cross-fade|url|expression)\s*\(|(?:^|[^a-z0-9_-])(src\s*\()/gi;
  let out = "";
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = fnRe.exec(css)) !== null) {
    const fnStart = match[1] ? match.index + (match[0].length - match[1].length) : match.index;
    out += css.slice(cursor, fnStart);
    let i = fnRe.lastIndex;
    let depth = 1;
    let quote: string | null = null;
    while (i < css.length && depth > 0) {
      const ch = css[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < css.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "(") {
        depth += 1;
      } else if (ch === ")") {
        depth -= 1;
      }
      i += 1;
    }
    out += "none";
    cursor = i;
    fnRe.lastIndex = i;
  }
  out += css.slice(cursor);
  return out;
}

/**
 * Sanitize inline SVG `<style>` stylesheet text (C4BV4-04 / C4BV5-01):
 * normalizes CSS escapes/comments via `normalizeCssText`, iteratively strips `@import`, `url(...)`,
 * `image-set(...)`, `-webkit-image-set(...)`, `cross-fade(...)`, `src(...)`, `expression(...)`,
 * `-moz-binding:`, and `behavior:` until fixpoint (failing closed to `""` if anything unsafe remains),
 * while preserving benign Mermaid theme CSS rules.
 */
function sanitizeCssStylesheet(rawCss: string): string {
  if (!rawCss) return "";
  let css = normalizeCssText(rawCss);
  for (let pass = 0; pass < 5; pass += 1) {
    const next = stripDangerousCssFunctions(css)
      .replace(/@import\b[^;\n}]*;?/gi, "")
      .replace(/(?:-moz-binding|behavior)\s*:[^;\n}]*;?/gi, "");
    if (next === css) break;
    css = normalizeCssText(next);
  }
  if (UNSAFE_CSS_RE.test(css)) {
    return "";
  }
  return css;
}

/** Split text on top-level delimiter characters outside quotes and paired brackets. */
function splitTopLevel(text: string, delimiters: Set<string>, trackSquareAndCurly = true): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let parenDepth = 0;
  let squareDepth = 0;
  let curlyDepth = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < text.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth += 1;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth -= 1;
      continue;
    }
    if (trackSquareAndCurly) {
      if (ch === "[") {
        squareDepth += 1;
        continue;
      }
      if (ch === "]" && squareDepth > 0) {
        squareDepth -= 1;
        continue;
      }
      if (ch === "{") {
        curlyDepth += 1;
        continue;
      }
      if (ch === "}" && curlyDepth > 0) {
        curlyDepth -= 1;
        continue;
      }
    }
    if (parenDepth === 0 && squareDepth === 0 && curlyDepth === 0 && delimiters.has(ch)) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Sanitize Mermaid v11/v12 `@{ ... }` node shape metadata blocks (C4BV6-01 / UX-RA-C4B-07):
 * only allowlists benign layout/text keys (`label`, `shape` excluding `image`/`img`/`icon`, `w`, `h`,
 * `pos`, `constraint`, `dir`) with URI-free values so `imageSquare` (`img: ...`) or external `icon:`
 * can never trigger `new Image().src` outbound requests inside `mermaid.render()`.
 */
function sanitizeMermaidShapeMetadata(src: string): string {
  let out = "";
  let cursor = 0;
  while (cursor < src.length) {
    const atIdx = src.indexOf("@{", cursor);
    if (atIdx === -1) {
      out += src.slice(cursor);
      break;
    }
    out += src.slice(cursor, atIdx);
    const bodyStart = atIdx + 2;
    let i = bodyStart;
    let depth = 1;
    let quote: string | null = null;
    while (i < src.length && depth > 0) {
      const ch = src[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < src.length) {
          i += 2;
          continue;
        }
        if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === "{") {
        depth += 1;
      } else if (ch === "}") {
        depth -= 1;
      }
      i += 1;
    }
    if (depth !== 0) {
      // Unclosed `@{`: fail closed to end of line.
      const nl = src.indexOf("\n", atIdx);
      cursor = nl === -1 ? src.length : nl;
      continue;
    }
    const body = src.slice(bodyStart, i - 1);
    const entries = splitTopLevel(body, new Set([",", ";", "\n", "\r"]), true);
    const safeEntries: string[] = [];
    for (const rawEntry of entries) {
      const trimmed = rawEntry.trim();
      if (!trimmed) continue;
      const kv = trimmed.match(/^["']?([a-zA-Z0-9_-]+)["']?\s*:\s*([\s\S]+)$/);
      if (!kv) continue;
      const key = kv[1]!.toLowerCase();
      const rawVal = kv[2]!.trim();
      if (!SAFE_MERMAID_SHAPE_META_KEYS.has(key)) continue;
      const normVal = normalizeCssText(rawVal);
      if (/https?:|\/\/|data:|javascript:|vbscript:|url\s*\(|image-set\s*\(|cross-fade\s*\(|<|>/i.test(normVal)) {
        continue;
      }
      if (key === "shape") {
        let shapeName = normVal.trim();
        if (
          (shapeName.startsWith('"') && shapeName.endsWith('"') && shapeName.length >= 2) ||
          (shapeName.startsWith("'") && shapeName.endsWith("'") && shapeName.length >= 2)
        ) {
          shapeName = shapeName.slice(1, -1).trim();
        }
        if (/image|img|icon/i.test(shapeName) || !/^[a-z0-9_-]+$/i.test(shapeName)) {
          continue;
        }
      }
      safeEntries.push(`${key}: ${rawVal}`);
    }
    if (safeEntries.length > 0) {
      const rebuilt = `@{ ${safeEntries.join(", ")} }`;
      if (
        !/\b(?:img|icon|src|href)\s*:|https?:|\/\/|data:|javascript:|vbscript:|imagesquare|shape\s*:\s*["']?[^,}\s]*(?:image|img|icon)/i.test(
          normalizeCssText(rebuilt),
        )
      ) {
        out += rebuilt;
      }
    }
    cursor = i;
  }
  return out;
}

/**
 * Pre-render untrusted Mermaid source sanitizer (C4BV5-01 / C4BV6-01 / UX-RA-C4B-06 / UX-RA-C4B-07):
 * - Strips YAML frontmatter `--- ... ---` even with leading whitespace/blank lines/BOM, and all `%%{...}%%` directives.
 * - Neutralizes Mermaid v11/v12 `@{ ... }` shape metadata (`img`, `shape: image*`, `icon`, external URIs)
 *   before `mermaid.render()` can execute `new Image().src`.
 * - Sanitizes EVERY semicolon-separated statement on each line for `classDef` / `style` / `linkStyle` / `click`
 *   (closing `stateDiagram-v2` `Active --> [*]; classDef evil ...` bypasses while preserving benign styles).
 */
export function sanitizeMermaidSource(rawSource: string): string {
  if (!rawSource) return "";
  let src = rawSource;
  while (/^[\s\uFEFF]*---[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*---[ \t]*(?:\r?\n|$)/.test(src)) {
    src = src.replace(/^[\s\uFEFF]*---[ \t]*\r?\n[\s\S]*?\r?\n[ \t]*---[ \t]*(?:\r?\n|$)/, "");
  }
  src = src.replace(/%%\{[\s\S]*?\}%%/g, "");
  src = sanitizeMermaidShapeMetadata(src);

  const cleanedLines: string[] = [];
  for (const line of src.split(/\r?\n/)) {
    const statements = splitTopLevel(line, new Set([";"]), true);
    const cleanedStatements: string[] = [];
    let sawStyleDirectiveOnLine = false;
    for (const stmt of statements) {
      const directiveMatch = stmt.match(/^(\s*(?:classDef|style|linkStyle)\s+\S+\s+)(.*)$/i);
      if (directiveMatch) {
        sawStyleDirectiveOnLine = true;
        const prefix = directiveMatch[1]!;
        const body = directiveMatch[2]!;
        if (isUnsafeCssStyle(body)) {
          const safeSegments = splitTopLevel(body, new Set([",", ";"]), false)
            .map((seg) => seg.trim())
            .filter((seg) => seg.length > 0 && !isUnsafeCssStyle(seg));
          if (!safeSegments.length) continue;
          const rebuilt = `${prefix}${safeSegments.join(",")}`;
          if (isUnsafeCssStyle(rebuilt)) continue;
          cleanedStatements.push(rebuilt);
          continue;
        }
        cleanedStatements.push(stmt);
        continue;
      }
      if (sawStyleDirectiveOnLine && isUnsafeCssStyle(stmt)) {
        continue;
      }
      if (/^\s*click\b/i.test(stmt) && /https?:|javascript:|vbscript:|data:|\/\//i.test(normalizeCssText(stmt))) {
        continue;
      }
      cleanedStatements.push(stmt);
    }
    const rebuiltLine = cleanedStatements.join(";");
    if (rebuiltLine.trim().length > 0 || line.trim().length === 0) {
      cleanedLines.push(rebuiltLine);
    }
  }
  return cleanedLines.join("\n").trim();
}

const BLOCKED_PAIR_TAG_LIST =
  "script|iframe|object|embed|foreignObject|audio|video|set|animate|animateTransform|animateMotion|animateColor|mpath|handler|listener";
const BLOCKED_ANY_TAG_LIST = `${BLOCKED_PAIR_TAG_LIST}|img|image|feImage|link|meta|base`;

/**
 * Strict SVG sanitizer for Mermaid output (C4BV2-10 / C4BV3-06 / C4BV4-04 / C4BV5-01 / C4BV6-01):
 * - In browser environments (DOMParser available), fails closed returning `""` on `parsererror`,
 *   non-`<svg>` root, or parse exception (NEVER falls through to regex on malformed XML).
 * - Blocks arbitrary XML namespace prefixes (e.g. `<s:script>`, `x:href`, `x:src`) in BOTH DOMParser
 *   (via `localName`) and Node fallback regex paths.
 * - Blocks SMIL/event/`<feImage>` tags, `on*`/`srcdoc`, active/external URIs, and all active/external CSS functions
 *   (`url`, `image-set`, `-webkit-image-set`, `cross-fade`, `src`, `expression`, `@import`, `-moz-binding`, `behavior:`),
 *   including W3C CSS Syntax L3 hex and non-hex backslash escapes.
 * - Validates SVG URI/paint presentation attributes (`filter`, `fill`, `stroke`, `mask`, `clip-path`, `marker-*`,
 *   `cursor`, `background`, `shape-inside`, etc.) while explicitly preserving local fragment `url(#id)` references.
 */
export function sanitizeMermaidSvg(rawSvg: string): string {
  if (!rawSvg) return "";
  if (typeof DOMParser !== "undefined" && typeof XMLSerializer !== "undefined") {
    try {
      const parser = new DOMParser();
      const doc = parser.parseFromString(rawSvg, "image/svg+xml");
      const root = doc.documentElement;
      const hasParserError =
        Boolean(doc.querySelector("parsererror")) ||
        doc.getElementsByTagName("parsererror").length > 0 ||
        doc.getElementsByTagNameNS("*", "parsererror").length > 0;
      const rootLocal = (root?.localName || root?.tagName || "").toLowerCase().split(":").pop() ?? "";
      if (!root || rootLocal !== "svg" || hasParserError) {
        return "";
      }
      const nodes = [root, ...Array.from(root.querySelectorAll("*"))];
      for (const node of nodes) {
        const tag = (node.localName || node.tagName || "").toLowerCase().split(":").pop() ?? "";
        if (BLOCKED_SVG_TAGS.has(tag)) {
          node.remove();
          continue;
        }
        if (tag === "style") {
          node.textContent = sanitizeCssStylesheet(node.textContent ?? "");
        }
        for (const attr of Array.from(node.attributes)) {
          const rawName = attr.name.toLowerCase();
          const localName = (attr.localName || rawName.slice(rawName.indexOf(":") + 1)).toLowerCase();
          if (localName.startsWith("on") || rawName.startsWith("on") || localName === "srcdoc") {
            node.removeAttribute(attr.name);
            continue;
          }
          if ((localName === "href" || localName === "src") && isUnsafeSvgUri(attr.value)) {
            node.removeAttribute(attr.name);
            continue;
          }
          if (localName === "style" && isUnsafeCssStyle(attr.value)) {
            node.removeAttribute(attr.name);
            continue;
          }
          if (SVG_URI_PRESENTATION_ATTRS.has(localName) && isUnsafeCssPresentationValue(attr.value)) {
            node.removeAttribute(attr.name);
          }
        }
      }
      return new XMLSerializer().serializeToString(root);
    } catch {
      return "";
    }
  }
  // Non-DOMParser environment (Node.js tests/SSR): fail closed if not an <svg> document.
  if (!/<(?:[a-z0-9_-]+:)?svg\b/i.test(rawSvg) || !/<\/(?:[a-z0-9_-]+:)?svg\s*>/i.test(rawSvg)) return "";
  return rawSvg
    .replace(
      new RegExp(`<(?:[a-z0-9_-]+:)?(${BLOCKED_PAIR_TAG_LIST})\\b[^>]*>[\\s\\S]*?<\\/(?:[a-z0-9_-]+:)?\\1\\s*>`, "gi"),
      "",
    )
    .replace(new RegExp(`<(?:[a-z0-9_-]+:)?(${BLOCKED_ANY_TAG_LIST})\\b[^>]*\\/?>`, "gi"), "")
    .replace(
      /<((?:[a-z0-9_-]+:)?style)\b([^>]*)>([\s\S]*?)<\/\1\s*>/gi,
      (_m, tagName: string, attrs: string, body: string) => `<${tagName}${attrs}>${sanitizeCssStylesheet(body)}</${tagName}>`,
    )
    .replace(/\s+(?:[a-z0-9_-]+:)?(?:on[a-z]+|srcdoc)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/\s+(?:[a-z0-9_-]+:)?(?:href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (match, dq, sq, uq) => {
      const val = String(dq ?? sq ?? uq ?? "");
      return isUnsafeSvgUri(val) ? "" : match;
    })
    .replace(/\s+(?:[a-z0-9_-]+:)?style\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi, (match, dq, sq, uq) => {
      const val = String(dq ?? sq ?? uq ?? "");
      return isUnsafeCssStyle(val) ? "" : match;
    })
    .replace(
      new RegExp(
        `\\s+(?:[a-z0-9_-]+:)?(?:${SVG_URI_PRESENTATION_ATTR_PATTERN})\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
        "gi",
      ),
      (match, dq, sq, uq) => {
        const val = String(dq ?? sq ?? uq ?? "");
        return isUnsafeCssPresentationValue(val) ? "" : match;
      },
    );
}

export async function renderMermaidSvg(source: string, dark: boolean): Promise<{ svg?: string; error?: string }> {
  try {
    const safeSource = sanitizeMermaidSource(source);
    if (!safeSource) return { error: assets.viewer.invalidMermaid };
    const { default: mermaid } = await import("mermaid");
    const fontFamily = getComputedStyle(document.documentElement).getPropertyValue("--font-sans").trim() || "sans-serif";
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      flowchart: { htmlLabels: false },
      class: { htmlLabels: false },
      theme: "base",
      themeCSS: "",
      secure: [
        "secure",
        "securityLevel",
        "startOnLoad",
        "maxTextSize",
        "maxEdges",
        "htmlLabels",
        "themeCSS",
        "flowchart",
        "class",
      ],
      fontFamily,
      themeVariables: themeFor(dark),
    });
    const id = `raqs-mmd-${++seq}`;
    const { svg } = await mermaid.render(id, safeSource);
    const clean = sanitizeMermaidSvg(svg);
    if (!clean) return { error: assets.viewer.invalidMermaid };
    return { svg: clean };
  } catch (error) {
    const msg = error instanceof Error ? error.message.split("\n")[0] : String(error);
    return { error: msg || assets.viewer.invalidMermaid };
  }
}

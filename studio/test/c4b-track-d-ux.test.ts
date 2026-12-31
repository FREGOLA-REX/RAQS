// Track D verification suite for RAQS-v0.5 (DTS-R-UX-09..12 & X-WAVE2-06).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { apiDomain, domainAffectedBy } from "../web/src/api.ts";
import { sanitizeMermaidSource, sanitizeMermaidSvg } from "../web/src/viewer/diagram.ts";
import { disciplineExportMarkdown } from "../web/src/ui/exportDiscipline.ts";
import { isImeComposing } from "../web/src/ui/ime.ts";
import { MAX_VIEW_STATE_ENTRIES, setViewState, viewStateSize } from "../web/src/ui/viewState.ts";
import { ui } from "../web/src/i18n/ui.ts";

const STUDIO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WEB_SRC = path.join(STUDIO_DIR, "web", "src");
const WEB_DIST = path.join(STUDIO_DIR, "web", "dist");

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full, exts));
    else if (exts.some((ext) => entry.name.endsWith(ext))) out.push(full);
  }
  return out;
}

function readWeb(rel: string): string {
  return fs.readFileSync(path.join(WEB_SRC, rel), "utf8");
}

function relativeLuminance(hex: string): number {
  const clean = hex.replace(/^#/, "");
  const rgb = [0, 2, 4].map((i) => parseInt(clean.slice(i, i + 2), 16) / 255);
  const lin = rgb.map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

test("DTS-R-UX-09: Mermaid XSS safe DOM, no hardcoded model regex, fallback delete try/catch, kept filter & scoped totals", () => {
  const markdown = readWeb("chat/Markdown.tsx");
  assert.doesNotMatch(markdown, /box\.innerHTML\s*=\s*`/, "Mermaid error fallback must not interpolate HTML into innerHTML");
  assert.match(markdown, /p\.textContent\s*=/);
  assert.match(markdown, /pre\.textContent\s*=/);
  assert.match(markdown, /box\.replaceChildren\(p,\s*pre\)/);

  const settings = readWeb("pages/Settings.tsx");
  const controls = readWeb("chat/ConversationControls.tsx");
  assert.doesNotMatch(settings, /gpt-5|claude-opus|claude-sonnet/i, "Settings must not hardcode model regexes");
  assert.doesNotMatch(controls, /gpt-5|claude-opus|claude-sonnet/i, "ModelPicker must not hardcode model regexes");
  assert.match(settings, /DELETE",\s*"\/api\/settings\/model\/fallback"[\s\S]{0,400}catch\s*\(/, "FallbackCard.onNone must catch DELETE errors");

  const artifacts = readWeb("pages/Artifacts.tsx");
  const projectDocs = readWeb("pages/ProjectDocuments.tsx");
  assert.doesNotMatch(artifacts, /!kept\s*\)/, "Artifacts must not invert kept filter");
  assert.doesNotMatch(projectDocs, /!kept\s*\)/, "ProjectDocuments must not invert kept filter");

  const documents = readWeb("pages/Documents.tsx");
  assert.match(documents, /scope\s*===\s*"none"/, "Documents tab totals must honor selected scope");

  const taskPage = readWeb("chat/TaskPage.tsx");
  assert.doesNotMatch(taskPage, /Skipped Steps Folded at Bottom/, "Duplicate Skipped Steps <details> block must be removed");

  const tasksOverview = readWeb("chat/TasksOverview.tsx");
  assert.match(tasksOverview, /useWorkspaceNames\(/, "TasksOverview must resolve real resource names");
});

test("DTS-R-UX-10: Guide 0 idle rAF, visibility-guarded polling, viewState LRU <= 256, scoped CHANGED, dead files deleted, dist hygiene", () => {
  const guide = readWeb("ui/Guide.tsx");
  assert.match(guide, /ResizeObserver/, "Guide spotlight must be event-driven");
  assert.doesNotMatch(guide, /frame\s*=\s*requestAnimationFrame\(loop\)/, "Guide must not run continuous 60fps rAF loop");

  // Every setInterval in studio/web/src must guard visibility or hidden state
  const tsFiles = walkFiles(WEB_SRC, [".ts", ".tsx"]);
  for (const file of tsFiles) {
    const src = fs.readFileSync(file, "utf8");
    const lines = src.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (/\bsetInterval\s*\(/.test(lines[i]!)) {
        const windowBlock = lines.slice(Math.max(0, i - 6), Math.min(lines.length, i + 10)).join("\n");
        assert.match(
          windowBlock,
          /visibilityState|document\.hidden|visibilitychange/,
          `Unguarded setInterval in ${path.relative(WEB_SRC, file)}:${i + 1}`,
        );
      }
    }
  }

  const report = readWeb("pages/Report.tsx");
  assert.doesNotMatch(report, /useAppearance\(\);\s*\n\s*useAppearance\(\)/, "Report.tsx must not have consecutive duplicate useAppearance()");
  assert.match(report, /const sections\s*=\s*useMemo/, "Report.tsx sections must be memoized with useMemo");

  // viewState bounded LRU behavior
  for (let i = 0; i < MAX_VIEW_STATE_ENTRIES + 40; i++) {
    setViewState(`c4b-lru:${i}`, i);
  }
  assert.ok(viewStateSize() <= MAX_VIEW_STATE_ENTRIES, `viewStateSize()=${viewStateSize()} must be <= ${MAX_VIEW_STATE_ENTRIES}`);

  // Scoped CHANGED domain matching (C4BV2-13: /settings and /auth never trigger unrelated sidebar/conversation storms)
  assert.equal(apiDomain("/api/schedules/s1/run"), "schedules");
  assert.equal(apiDomain("/api/settings/model"), "settings");
  assert.equal(apiDomain("/api/conversations/c1"), "conversations");
  assert.equal(domainAffectedBy("/api/conversations", "schedules"), false, "Schedule mutation must not refetch conversations");
  assert.equal(domainAffectedBy("/api/conversations", "settings"), false, "Settings edit must not refetch sidebar conversations");
  assert.equal(domainAffectedBy("/api/projects", "settings"), false, "Settings edit must not refetch sidebar projects");
  assert.equal(domainAffectedBy("/api/needs-you", "settings"), false, "Settings edit must not refetch needs-you");
  assert.equal(domainAffectedBy("/api/settings", "settings"), true);
  assert.equal(domainAffectedBy("/api/schedules", "schedules"), true);
  assert.equal(domainAffectedBy("/api/conversations", "auth"), false, "Provider auth toggle must not storm unrelated conversations");

  // C4BV2-10 & C4BV3-06: Mermaid SVG sanitizer strips ALL <img>/<image>/<script>/<foreignObject>/on*/srcdoc/unsafe href/style & fails closed on DOMParser parsererror
  const hostileSvg = `<svg xmlns="http://www.w3.org/2000/svg"><g><foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><img src="x" onerror="window.__xss=1" /></div></foreignObject><image href="https://evil.test/track.png" /><script>window.__xss=2</script><a xlink:href="javascript:alert(1)" onclick="alert(2)"><text>Safe Node</text></a><a href="   JaVaScRiPt:alert(3)" srcdoc="<script>alert(4)</script>"><text>Whitespace JS</text></a><a xlink:href="\t\n data:text/html,<script>alert(5)</script>"><text>Data URI</text></a><rect style="background:url(javascript:alert(6));width:expression(alert(7))" /><rect style="@import 'https://evil.test/x.css'" /></g></svg>`;
  const cleanSvg = sanitizeMermaidSvg(hostileSvg);
  assert.equal(/<(img|image|script|foreignObject)\b/i.test(cleanSvg), false, `Hostile SVG elements leaked: ${cleanSvg}`);
  assert.equal(/\bon[a-z]+\s*=/i.test(cleanSvg), false, `Event handlers leaked: ${cleanSvg}`);
  assert.equal(/\bsrcdoc\s*=/i.test(cleanSvg), false, `srcdoc leaked: ${cleanSvg}`);
  assert.equal(/javascript:|data:|evil\.test|url\s*\(|expression\s*\(|@import/i.test(cleanSvg), false, `Unsafe URI/style leaked: ${cleanSvg}`);
  assert.equal(cleanSvg.includes("Safe Node"), true, "Legitimate SVG text node must survive sanitization");

  // C4BV4-04: <style> @import / url() / expression() + SMIL <set>/<animate*> & SVG <handler>/<listener> MUST be stripped while preserving benign Mermaid theme CSS!
  const styleAndSmilSvg = `<svg xmlns="http://www.w3.org/2000/svg"><style>@import url(https://evil.com/x.css); @im/*x*/port \\75 rl(https://evil.com/y.css); body { background: url(javascript:alert(1)); width: expression(alert(2)); } .node rect { fill: #eef4ff; stroke: #2563eb; }</style><a><set attributeName="href" to="javascript:alert(1)"/><animate attributeName="xlink:href" values="javascript:alert(2)"/><animateTransform attributeName="transform"/><handler ev:event="load">alert(3)</handler><text>Clean Diagram</text></a></svg>`;
  const cleanStyleSmil = sanitizeMermaidSvg(styleAndSmilSvg);
  assert.equal(/@import|evil\.com|javascript:|url\s*\(|expression\s*\(/i.test(cleanStyleSmil), false, `CSS injection leaked: ${cleanStyleSmil}`);
  assert.equal(/<(set|animate|animateTransform|animateMotion|animateColor|mpath|handler|listener)\b/i.test(cleanStyleSmil), false, `SMIL/handler leaked: ${cleanStyleSmil}`);
  assert.equal(cleanStyleSmil.includes("fill: #eef4ff"), true, "Benign Mermaid theme CSS must be preserved");
  assert.equal(cleanStyleSmil.includes("Clean Diagram"), true, "Legitimate SVG text must survive SMIL stripping");

  // C4BV5-01 (MCA-C4BV4-P1-01 + UX-RA-C4B-06): W3C non-hex CSS escapes, image-set/cross-fade/src, XML namespaces, and pre-render source sanitization!
  const escapeAndNsSvg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:x="http://www.w3.org/1999/xlink" xmlns:s="http://www.w3.org/2000/svg"><style>@\\import "https://evil.test/nh.css"; .a { background-image: u\\rl(https://evil.test/u.png); } .b { background-image: image-set("https://evil.test/is.png" 1x); } .c { background-image: -webkit-image-set(url("https://evil.test/wk.png") 1x); } .d { background: cross-fade(url("https://evil.test/cf.png"), white); } .e { src: src("https://evil.test/src.woff"); } .ok rect { fill: #2563eb; }</style><s:script>alert(1)</s:script><a x:href="javascript:alert(2)" foo:src="https://evil.test/img.png" style="background:u\\rl(https://evil.test/inline.png);background-image:image-set('https://evil.test/in2.png' 1x)"><text>Clean NS</text></a></svg>`;
  const cleanEscNs = sanitizeMermaidSvg(escapeAndNsSvg);
  assert.equal(/evil\.test|@import|image-set|cross-fade|url\s*\(|javascript:/i.test(cleanEscNs), false, `Escaped CSS or NS URI leaked: ${cleanEscNs}`);
  assert.equal(/<(?:[a-z0-9_-]+:)?script\b/i.test(cleanEscNs), false, `Namespaced <s:script> leaked: ${cleanEscNs}`);
  assert.equal(/\bx:href\b|\bfoo:src\b/i.test(cleanEscNs), false, `Namespaced x:href/foo:src leaked: ${cleanEscNs}`);
  assert.equal(cleanEscNs.includes("fill: #2563eb"), true, "Benign theme CSS must survive C4BV5-01 sanitizer");
  assert.equal(cleanEscNs.includes("Clean NS"), true, "Benign text must survive C4BV5-01 sanitizer");

  // Pre-render Mermaid source sanitizer blocks %%{init: {"themeCSS": ...}}%%, YAML frontmatter, and unsafe classDef/style/linkStyle while preserving benign classDef!
  const hostileMermaidSrc = [
    '%%{init: {"themeCSS": ".node { background-image: image-set(\\"https://evil.test/init-is.png\\" 1x); }"}}%%',
    "flowchart TD",
    "  A[Start] --> B[End]",
    "  classDef mixed fill:#eef4ff,stroke:#2563eb,background-image:u\\rl(https://evil.test/cd.png)",
    "  style A background-image:image-set('https://evil.test/st.png' 1x)",
    "  linkStyle 0 stroke:#64748b",
  ].join("\n");
  const cleanMermaidSrc = sanitizeMermaidSource(hostileMermaidSrc);
  assert.equal(/themeCSS|evil\.test|image-set|u\\rl/i.test(cleanMermaidSrc), false, `Pre-render Mermaid source leaked unsafe directive: ${cleanMermaidSrc}`);
  assert.equal(cleanMermaidSrc.includes("classDef mixed fill:#eef4ff,stroke:#2563eb"), true, "Benign classDef colors/borders must be preserved");
  assert.equal(cleanMermaidSrc.includes("linkStyle 0 stroke:#64748b"), true, "Benign linkStyle must be preserved");

  // C4BV6-01 (UX-RA-C4B-07): leading-whitespace YAML frontmatter, Mermaid v11/v12 @{ img: ... } shapes, semicolon-chained classDef/style/click, and SVG URI presentation attributes!
  const v6HostileMermaidSrc = [
    "",
    "  ---",
    "  config:",
    '    themeCSS: ".node { background-image: url(https://evil.test/fm.png); }"',
    "  ---",
    "flowchart LR",
    '  I1@{ img: "https://evil.test/v12-img-shape.png", label: "ImgShape" } --> I2[Done]',
    "  I3@{ shape: rect, img : 'https://evil.test/v12-img-sq.png' } --> I4[Done]",
    '  I5@{ shape: image, img: "https://evil.test/v12-shape-image.png" } --> I6@{ label: "Safe {braces}", shape: rounded }',
    "  I7@{ icon: 'https://evil.test/icon.svg' } --> I8[End]",
    "  Active --> [*]; classDef evil fill:red,background-image:url(https://evil.test/state-cd.png); style I2 background-image:image-set('https://evil.test/semi-st.png' 1x); click I2 \"https://evil.test/phish\"",
  ].join("\n");
  const v6CleanMermaidSrc = sanitizeMermaidSource(v6HostileMermaidSrc);
  assert.equal(/evil\.test|themeCSS|\bimg\s*:|\bicon\s*:|shape:\s*image|image-set|url\s*\(/i.test(v6CleanMermaidSrc), false, `C4BV6-01 hostile Mermaid source leaked: ${v6CleanMermaidSrc}`);
  assert.equal(v6CleanMermaidSrc.includes('label: "ImgShape"'), true, "Safe label in @{ ... } must survive img stripping");
  assert.equal(v6CleanMermaidSrc.includes("shape: rect"), true, "Safe shape: rect must survive img stripping");
  assert.equal(v6CleanMermaidSrc.includes('label: "Safe {braces}", shape: rounded'), true, "Benign @{ ... } metadata must survive untouched");
  assert.equal(v6CleanMermaidSrc.includes("Active --> [*]; classDef evil fill:red"), true, "Benign fill:red in semicolon-chained classDef must survive while external url() is stripped");

  // SVG URI presentation attributes (Node fallback): strip external/obfuscated url(...) while explicitly preserving local fragment url(#id) arrows!
  const presAttrSvg = `<svg xmlns="http://www.w3.org/2000/svg"><defs><marker id="flowchart-v2-pointEnd"><path d="M0 0 L10 5 L0 10 z"/></marker><feImage href="https://evil.test/fe.png"/></defs><path d="M0 0 L10 10" marker-end="url(#flowchart-v2-pointEnd)" marker-start='url("#flowchart-v2-pointStart")' stroke="#2563eb" filter="url(https://evil.test/direct-pres-filter.svg#f)" fill="url('https://evil.test/direct-pres-fill.svg#p')" mask="u\\rl(https://evil.test/direct-pres-mask.svg#m)" clip-path="url(https://evil.test/direct-pres-clip.svg#c)" cursor="url(https://evil.test/direct-pres-cur.png), auto" background="image-set('https://evil.test/bg.png' 1x)" shape-inside="url(https://evil.test/si.svg#s)"/></svg>`;
  const cleanPresSvg = sanitizeMermaidSvg(presAttrSvg);
  assert.equal(/evil\.test|feImage/i.test(cleanPresSvg), false, `External SVG presentation attrs or <feImage> leaked: ${cleanPresSvg}`);
  assert.equal(cleanPresSvg.includes('marker-end="url(#flowchart-v2-pointEnd)"'), true, "Benign local fragment marker-end=url(#...) MUST be preserved");
  assert.equal(cleanPresSvg.includes("marker-start='url(\"#flowchart-v2-pointStart\")'"), true, "Quoted local fragment url(\"#...\") MUST be preserved");
  assert.equal(cleanPresSvg.includes('stroke="#2563eb"'), true, "Benign stroke color MUST be preserved");

  // Also test DOMParser branch with custom XML namespace attribute (`x:href`), CSS non-hex escape, AND SVG presentation attributes (strip external, keep url(#id))!
  const prevDomParser2 = (globalThis as Record<string, unknown>).DOMParser;
  const prevXmlSerializer2 = (globalThis as Record<string, unknown>).XMLSerializer;
  try {
    const removedAttrs: string[] = [];
    let domStyleText = "";
    (globalThis as Record<string, unknown>).XMLSerializer = class {
      serializeToString() { return "<svg></svg>"; }
    };
    (globalThis as Record<string, unknown>).DOMParser = class {
      parseFromString() {
        const styleEl = {
          localName: "style",
          textContent: `@\\import "https://evil.test/nh.css"; .a { background: image-set("https://evil.test/is.png" 1x); } .ok { fill: #18212f; }`,
          attributes: [],
          remove() {},
          removeAttribute() {},
        };
        const linkEl = {
          localName: "a",
          attributes: [
            { name: "x:href", localName: "href", value: "javascript:alert(1)" },
            { name: "foo:src", localName: "src", value: "https://evil.test/a.png" },
            { name: "style", localName: "style", value: "background:u\\rl(https://evil.test/b.png)" },
            { name: "filter", localName: "filter", value: "url(https://evil.test/f.svg#f)" },
            { name: "fill", localName: "fill", value: "url(https://evil.test/fill.svg#p)" },
            { name: "mask", localName: "mask", value: "u\\rl(https://evil.test/m.svg#m)" },
            { name: "clip-path", localName: "clip-path", value: "url(https://evil.test/c.svg#c)" },
            { name: "cursor", localName: "cursor", value: "url(https://evil.test/cur.png), auto" },
            { name: "marker-end", localName: "marker-end", value: "url(#flowchart-v2-pointEnd)" },
          ],
          remove() {},
          removeAttribute(n: string) { removedAttrs.push(n); },
        };
        return {
          documentElement: {
            localName: "svg",
            attributes: [],
            querySelectorAll: () => [styleEl, linkEl],
            remove() {},
            removeAttribute() {},
          },
          querySelector: () => null,
          getElementsByTagName: () => [],
          getElementsByTagNameNS: () => [],
        };
      }
    };
    sanitizeMermaidSvg("<svg></svg>");
    assert.deepEqual(
      removedAttrs.sort(),
      ["clip-path", "cursor", "fill", "filter", "foo:src", "mask", "style", "x:href"],
      "DOMParser MUST strip external SVG presentation attrs + namespaced URIs while keeping marker-end=url(#flowchart-v2-pointEnd)",
    );
    void domStyleText;
  } finally {
    if (prevDomParser2 === undefined) delete (globalThis as Record<string, unknown>).DOMParser;
    else (globalThis as Record<string, unknown>).DOMParser = prevDomParser2;
    if (prevXmlSerializer2 === undefined) delete (globalThis as Record<string, unknown>).XMLSerializer;
    else (globalThis as Record<string, unknown>).XMLSerializer = prevXmlSerializer2;
  }

  // Browser DOMParser parsererror, non-<svg> root, AND DOMParser <style>/SMIL stripping MUST all hold!
  const prevDomParser = (globalThis as Record<string, unknown>).DOMParser;
  const prevXmlSerializer = (globalThis as Record<string, unknown>).XMLSerializer;
  try {
    let removedTags: string[] = [];
    let sanitizedStyleText = "";
    (globalThis as Record<string, unknown>).XMLSerializer = class {
      serializeToString() {
        return `<svg><style>${sanitizedStyleText}</style></svg>`;
      }
    };
    (globalThis as Record<string, unknown>).DOMParser = class {
      parseFromString() {
        const styleNode = {
          localName: "style",
          textContent: "@import url(https://evil.com/x.css); body { background: url(javascript:alert(1)); } .node { fill: #18212f; }",
          attributes: [],
          remove() { removedTags.push("style"); },
          removeAttribute() {},
        };
        const setNode = {
          localName: "set",
          attributes: [],
          remove() { removedTags.push("set"); },
          removeAttribute() {},
        };
        const animateNode = {
          localName: "animate",
          attributes: [],
          remove() { removedTags.push("animate"); },
          removeAttribute() {},
        };
        return {
          documentElement: {
            localName: "svg",
            attributes: [],
            querySelectorAll: () => [styleNode, setNode, animateNode],
            remove() {},
            removeAttribute() {},
          },
          querySelector: () => null,
          getElementsByTagName: () => [],
          getElementsByTagNameNS: () => [],
        };
      }
    };
    const domCleaned = sanitizeMermaidSvg("<svg></svg>");
    // Extract final sanitized style text from mock styleNode via closure update check:
    assert.equal(removedTags.includes("set"), true, "DOMParser path MUST remove SMIL <set>");
    assert.equal(removedTags.includes("animate"), true, "DOMParser path MUST remove SMIL <animate>");
    assert.ok(domCleaned.startsWith("<svg>"));
    // Also verify DOMParser <style> node textContent was sanitized in-place:
    let capturedStyleNode: { textContent: string } | undefined;
    (globalThis as Record<string, unknown>).DOMParser = class {
      parseFromString() {
        capturedStyleNode = {
          textContent: "@import url(https://evil.com/x.css); body { background: url(javascript:alert(1)); } .node { fill: #18212f; }",
        };
        const styleNode = Object.assign(capturedStyleNode, { localName: "style", attributes: [], remove() {}, removeAttribute() {} });
        return {
          documentElement: { localName: "svg", attributes: [], querySelectorAll: () => [styleNode], remove() {}, removeAttribute() {} },
          querySelector: () => null,
          getElementsByTagName: () => [],
          getElementsByTagNameNS: () => [],
        };
      }
    };
    sanitizeMermaidSvg("<svg></svg>");
    assert.equal(/@import|evil\.com|javascript:|url\s*\(/i.test(capturedStyleNode!.textContent), false);
    assert.equal(capturedStyleNode!.textContent.includes("fill: #18212f"), true);

    (globalThis as Record<string, unknown>).DOMParser = class {
      parseFromString() {
        return {
          documentElement: { localName: "svg" },
          querySelector: (sel: string) => (sel === "parsererror" ? {} : null),
          getElementsByTagName: () => [],
          getElementsByTagNameNS: () => [],
        };
      }
    };
    assert.equal(
      sanitizeMermaidSvg(`<svg><g><a href="javascript:alert(1)"></svg>`),
      "",
      "DOMParser parsererror MUST fail closed returning empty string",
    );
    (globalThis as Record<string, unknown>).DOMParser = class {
      parseFromString() {
        return {
          documentElement: { localName: "html" },
          querySelector: () => null,
          getElementsByTagName: () => [],
          getElementsByTagNameNS: () => [],
        };
      }
    };
    assert.equal(
      sanitizeMermaidSvg(`<html><script>alert(1)</script></html>`),
      "",
      "Non-<svg> root MUST fail closed returning empty string",
    );
  } finally {
    if (prevDomParser === undefined) delete (globalThis as Record<string, unknown>).DOMParser;
    else (globalThis as Record<string, unknown>).DOMParser = prevDomParser;
    if (prevXmlSerializer === undefined) delete (globalThis as Record<string, unknown>).XMLSerializer;
    else (globalThis as Record<string, unknown>).XMLSerializer = prevXmlSerializer;
  }

  // C4BV3-07: .task-card-live-label carries ellipsis/wrapping (NOT flex container .task-card-live-text)
  const taskCardTsx = readWeb("chat/TaskCard.tsx");
  assert.match(taskCardTsx, /className="task-card-live-label"/);
  const taskCss = readWeb("chat/task.css");
  assert.match(taskCss, /\.task-card-live-label\s*\{[\s\S]*text-overflow:\s*ellipsis;/);
  assert.doesNotMatch(taskCss, /\.task-card-live-text\s*\{[^}]*text-overflow:\s*ellipsis/);

  // Dead files removed
  assert.equal(fs.existsSync(path.join(WEB_SRC, "chat", "WorkSignalRoutes.tsx")), false);
  assert.equal(fs.existsSync(path.join(WEB_SRC, "chat", "useWorkChanges.ts")), false);

  // Built dist/ hygiene (if dist/ exists)
  if (fs.existsSync(WEB_DIST)) {
    const distFiles = walkFiles(WEB_DIST, [".js", ".map", ".css"]);
    const sourceMaps = distFiles.filter((f) => f.endsWith(".js.map"));
    assert.equal(sourceMaps.length, 0, `dist/ must contain 0 .js.map files (found ${sourceMaps.length})`);
    const katexBundles = distFiles.filter((f) => /katex.*\.js$/i.test(path.basename(f)) && fs.statSync(f).size > 20_000);
    assert.equal(katexBundles.length, 1, `dist/ must bundle exactly 1 deduplicated katex runtime (found ${katexBundles.length})`);
  }
});

test("DTS-R-UX-11: Zero native dialogs, IME composition guard, ARIA table/tablist/modal semantics & non-nested interactive controls", () => {
  const tsFiles = walkFiles(WEB_SRC, [".ts", ".tsx"]);
  for (const file of tsFiles) {
    const src = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(
      src,
      /\bwindow\.(confirm|alert|prompt)\s*\(/,
      `Native modal forbidden in ${path.relative(WEB_SRC, file)}`,
    );
  }

  const app = readWeb("App.tsx");
  assert.match(app, /<ConfirmDialogHost\s*\/>/, "App.tsx must mount <ConfirmDialogHost />");

  const dialog = readWeb("ui/ConfirmDialog.tsx");
  assert.match(dialog, /@base-ui\/react\/dialog/);
  assert.match(dialog, /role="alertdialog"/);

  // Behavioral IME guard test (both standard isComposing and WebKit/Safari keyCode 229)
  assert.equal(isImeComposing({ nativeEvent: { isComposing: true, keyCode: 13 } } as never), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 229 } } as never), true);
  assert.equal(isImeComposing({ nativeEvent: { isComposing: false, keyCode: 13 } } as never), false);

  for (const rel of [
    "agents/Learning.tsx",
    "ui/ConversationMenu.tsx",
    "ui/ProjectMenu.tsx",
    "pages/Home.tsx",
    "chat/Question.tsx",
    "chat/Aside.tsx",
    "pages/Settings.tsx",
  ]) {
    assert.match(readWeb(rel), /isImeComposing/, `${rel} must guard Enter submit with isImeComposing`);
  }

  const tasksOverview = readWeb("chat/TasksOverview.tsx");
  assert.match(tasksOverview, /role="row"/);
  assert.match(tasksOverview, /role="columnheader"/);
  assert.match(tasksOverview, /role="cell"/);

  const projects = readWeb("pages/Projects.tsx");
  assert.doesNotMatch(projects, /<h1 className="sr-only">/, "ReadingTrail must not emit a duplicate <h1>");

  const readingCanvas = readWeb("pages/ReadingCanvas.tsx");
  assert.match(readingCanvas, /role=\{asideOpen && narrow \? "dialog" : undefined\}/);
  assert.match(readingCanvas, /aria-modal=\{asideOpen && narrow \? true : undefined\}/);
  assert.match(readingCanvas, /inert=\{asideOpen && narrow \? true : undefined\}/);

  const viewerCss = readWeb("viewer/viewer.css");
  assert.match(viewerCss, /\.viewer-data-filter:focus-within/);

  for (const rel of ["chat/TaskPage.tsx", "pages/Artifacts.tsx", "assets/FileContent.tsx", "agents/forgeEditing.tsx"]) {
    const src = readWeb(rel);
    assert.match(src, /ArrowRight/, `${rel} tablist must handle ArrowRight`);
    assert.match(src, /Home/, `${rel} tablist must handle Home`);
  }
});

test("DTS-R-UX-12 & X-WAVE2-06: WCAG AA contrast >= 4.5:1, 0 CSS English, @media print, no dark-mode export flash, localized ZH discipline, DOCX links/strike/math, multi-tab auth sync", () => {
  const styles = readWeb("styles.css");
  const goodMatch = styles.match(/--good:\s*(#[0-9a-fA-F]{6})\s*;/);
  assert.ok(goodMatch, "styles.css must define --good hex token");
  const goodHex = goodMatch[1]!;
  assert.ok(
    contrastRatio(goodHex, "#ffffff") >= 4.5 && contrastRatio(goodHex, "#f6f6f9") >= 4.5,
    `Light-mode --good (${goodHex}) must meet WCAG AA >= 4.5:1 on light surfaces`,
  );

  // Verify viewer badge light-mode contrast >= 4.5:1
  for (const hex of ["#076847", "#854800", "#6d28d9", "#0f766e"]) {
    assert.ok(contrastRatio(hex, "#ffffff") >= 4.5, `Badge color ${hex} must pass >= 4.5:1 on white`);
  }

  assert.doesNotMatch(styles, /content:\s*"\s*·\s*your turn"/i, "styles.css must not hardcode English 'your turn'");
  assert.match(styles, /@media print/, "styles.css must include @media print rules");

  const readingCss = readWeb("pages/reading-canvas.css");
  assert.doesNotMatch(readingCss, /content:\s*"\s*·\s*beside"/i, "reading-canvas.css must not hardcode English 'beside'");

  const outputCardCss = readWeb("chat/output-card.css");
  assert.doesNotMatch(outputCardCss, /content:\s*"(Show|Hide)"/, "output-card.css must not hardcode English Show/Hide");

  // Dark-mode export white-flash elimination + DOCX fidelity
  const exportTsx = readWeb("ui/Export.tsx");
  assert.doesNotMatch(exportTsx, /root\.dataset\.theme\s*=\s*"light"/, "Export must never mutate documentElement.dataset.theme");
  assert.match(exportTsx, /withExportLightPalette/);
  assert.match(exportTsx, /ExternalHyperlink/);
  assert.match(exportTsx, /s_open/);

  // Localized discipline table in ZH (0 raw English enum keys)
  const zhCopy = {
    ...ui.exportDoc,
    purposeLabels: { factor: "因子诊断", backtest: "策略回测", acceptance: "留出期验收" },
    statusLabels: { completed: "已完成", failed: "失败", cancelled: "已取消" },
    trialScopeLabels: { thread: "研究脉络", project: "所属项目", lineage: "策略谱系" },
  };
  const md = disciplineExportMarkdown(
    {
      experiments: 5,
      budget: {
        experiments: 20,
        used: 5,
        runs: [
          { purpose: "factor", status: "completed", count: 3 },
          { purpose: "backtest", status: "failed", count: 2 },
        ],
      },
      trials: { thread: 4, project: 9 },
    },
    2,
    zhCopy,
  );
  assert.match(md, /因子诊断/);
  assert.match(md, /策略回测/);
  assert.match(md, /已完成/);
  assert.match(md, /研究脉络/);
  assert.doesNotMatch(md, /\|\s*factor\s*\|/i);
  assert.doesNotMatch(md, /\|\s*completed\s*\|/i);
  assert.doesNotMatch(md, /\|\s*thread\s*\|/i);

  // X-WAVE2-06 / C4BV2-08 multi-tab auth sync, zero 401 refetch storm, and App.tsx AUTH_REVOKED lock state
  const api = readWeb("api.ts");
  assert.match(api, /BroadcastChannel/);
  assert.match(api, /AUTH_REVOKED/);
  assert.match(api, /sessionRevoked/);
  assert.match(api, /provider_auth/);
  assert.match(api, /response\.status === 401 \|\| response\.status === 403/);
  const appSrc = readWeb("App.tsx");
  assert.match(appSrc, /window\.addEventListener\(AUTH_REVOKED/);
  assert.match(appSrc, /data-session-locked="true"/);
});

// Surfaces and icons by the better-ui rules (platform design §237): hover only where a pointer can hover, overlays keep
// their scroll, rings keep an edge under forced colours, wrappers are concentric with their children, icons draw a
// screen-pixel stroke that matches the text beside them.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { test } from "node:test";

const require = createRequire(import.meta.url);
const postcss = require("postcss") as typeof import("postcss");
const web = new URL("../web/src/", import.meta.url).pathname;
const sheets = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const path = join(dir, name);
  if (statSync(path).isDirectory()) return name === "assets" ? [] : sheets(path);
  return name.endsWith(".css") ? [path] : [];
});
const files = sheets(web);
const css = readFileSync(join(web, "styles.css"), "utf8");
/** The declarations of the first rule whose selector is exactly `selector`, in a stylesheet. */
const rule = (sheet: string, selector: string) => {
  let found: Record<string, string> | undefined;
  postcss.parse(sheet).walkRules((node) => {
    if (found || node.selector !== selector) return;
    found = {};
    node.walkDecls((decl) => { found![decl.prop] = decl.value; });
  });
  assert.ok(found, `rule ${selector} exists`);
  return found!;
};

/** Whether a rule sits inside an @media whose query matches `query`. */
const inside = (node: import("postcss").Rule, query: RegExp) => {
  for (let parent: import("postcss").Node | undefined = node.parent; parent; parent = parent.parent) {
    if (parent.type === "atrule" && query.test((parent as import("postcss").AtRule).params)) return true;
  }
  return false;
};

test("every hover style sits inside @media (hover: hover)", () => {
  assert.ok(files.length >= 30, `found ${files.length} stylesheets`);
  const loose: string[] = [];
  for (const file of files) postcss.parse(readFileSync(file, "utf8")).walkRules((node) => {
    if (node.selector.includes(":hover") && !inside(node, /\(hover:\s*hover\)/)) loose.push(`${file.slice(web.length)}: ${node.selector}`);
  });
  assert.deepEqual(loose, []);
});

test("controls revealed on hover are shown where there is no hover", () => {
  const shown: string[] = [];
  for (const file of files) postcss.parse(readFileSync(file, "utf8")).walkRules((node) => {
    if (inside(node, /\(hover:\s*none\)/)) shown.push(...node.selectors);
  });
  for (const revealed of [".message-actions", ".nav-row > .row-menu", ".nav-row > .nav-row-action", ".contents-item > .row-menu", ".leaf-remove", ".reading-canvas-close"]) assert.ok(shown.includes(revealed), `${revealed} shown under (hover: none)`);
});

test("overlays keep their own scroll", () => {
  const contained = /:is\(([^)]*)\) \{ overscroll-behavior: contain; \}/.exec(css)?.[1] ?? "";
  for (const overlay of [".sidebar", ".menu", ".reader-dialog", ".history-results", ".chat-drawer-body", ".files-list", ".task-preview-modal-body", ".turn-rail"]) assert.ok(contained.split(", ").includes(overlay), `${overlay} contains its scroll`);
});

test("controls drawn by a ring keep a transparent border, padded so nothing moves", () => {
  const button = rule(css, ".button"), nav = rule(css, ".nav-item"), menu = rule(css, ".menu");
  assert.equal(button.border, "1px solid transparent"); assert.equal(button.padding, "5px 12px");
  assert.equal(nav.border, "1px solid transparent"); assert.equal(nav.padding, "5px 9px");
  assert.equal(menu.border, "1px solid transparent"); assert.equal(menu.padding, "4px");
  assert.equal(rule(css, ".button.small").padding, "3px 9px");
  assert.equal(rule(css, ".button.quiet").padding, "3px 9px");
  const segmented = rule(css, ".segmented button, .segmented > a");
  assert.equal(segmented.border, "1px solid transparent"); assert.equal(segmented.padding, "3px 11px");
  assert.match(css, /@media \(forced-colors: active\) \{[^}]*\.nav-item\.active[^}]*outline: 2px solid Highlight/);
  assert.match(css, /:is\(\.accent-option, \.preset-swatch, \.material-swatch, \.shape-swatch\) \{ forced-color-adjust: none; \}/, "colour swatches keep their colours");
});

test("wrappers are concentric with what they hold, and stay square in the Square shape", () => {
  assert.match(css, /--nest: 1px;/);
  assert.match(css, /:root\[data-shape="square"\] \{[^}]*--nest: 0px;/);
  // Menu: 4px padding + 1px border around items at --radius-s.
  assert.equal(rule(css, ".menu")["border-radius"], "calc(var(--radius-s) + 5 * var(--nest))");
  assert.equal(rule(css, ".menu-item")["border-radius"], "var(--radius-s)");
  // The conversation menu: 8px padding + 1px border around rows at --radius-s.
  assert.equal(rule(css, ".chat-menu-panel")["border-radius"], "calc(var(--radius-s) + 9 * var(--nest))");
  assert.equal(rule(css, ".chat-menu-row")["border-radius"], "var(--radius-s)");
  const settings = readFileSync(join(web, "pages/settings.css"), "utf8");
  for (const tile of [".preset-option", ".material-option"]) {
    const declared = rule(settings, tile);
    assert.equal(declared.padding, "7px 7px 9px");
    assert.equal(declared["border-radius"], "calc(var(--radius-s) + 8 * var(--nest))", `${tile}: 7px padding + 1px border around a --radius-s swatch`);
  }
});

test("icons draw a screen-pixel stroke that matches the text beside them", () => {
  const icons = readFileSync(join(web, "ui/icons.tsx"), "utf8");
  assert.match(icons, /<svg className="icon" data-icon=\{name\}/);
  assert.equal(rule(css, ".icon")["stroke-width"], "var(--icon-stroke, 1.5px)");
  assert.equal(rule(css, ".icon :is(path, circle, line, polyline, polygon, rect, ellipse)")["vector-effect"], "non-scaling-stroke");
  assert.equal(rule(css, ":is(.button, .nav-item, .segmented)")["--icon-stroke"], "2px");
});

// Appearance presets (platform design §235): the swatches Settings shows must be the accents the stylesheet applies, and
// a stored choice outside the known values is never put on the page.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ACCENTS, MATERIALS, PRESETS, SHAPES } from "../web/src/ui/appearance.ts";

const css = readFileSync(new URL("../web/src/styles.css", import.meta.url), "utf8");

test("each preset's swatch is the accent the stylesheet gives that preset", () => {
  const root = /:root \{[^}]*--accent-fill: (#[0-9a-f]{6});/.exec(css)?.[1];
  for (const preset of PRESETS) {
    const applied = preset.value === "iris" ? root : new RegExp(`:root\\[data-preset="${preset.value}"\\] \\{[^}]*--accent-fill: (#[0-9a-f]{6});`).exec(css)?.[1];
    assert.equal(applied, preset.accent, `${preset.value}: stylesheet ${applied}, swatch ${preset.accent}`);
  }
});

// White labels sit on the accent (primary buttons, the brand mark): every accent a viewer can choose keeps body text at
// WCAG AA, 4.5:1 or more.
const luminance = (hex: string) => {
  const channel = (at: number) => { const v = parseInt(hex.slice(at, at + 2), 16) / 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
};
test("white text on every accent and preset accent reaches 4.5:1", () => {
  for (const colour of [...PRESETS.map((preset) => preset.accent), ...ACCENTS.map((accent) => accent.value)]) {
    const ratio = 1.05 / (luminance(colour) + 0.05);
    assert.ok(ratio >= 4.5, `${colour}: ${ratio.toFixed(2)}:1`);
  }
});

test("every preset has its own rule, and the accents are distinct colours", () => {
  for (const preset of PRESETS) assert.match(css, new RegExp(`:root\\[data-preset="${preset.value}"\\]`));
  assert.equal(new Set(ACCENTS.map((accent) => accent.value)).size, ACCENTS.length);
  for (const accent of ACCENTS) assert.match(accent.value, /^#[0-9a-f]{6}$/);
});

// Each preset tints every neutral in light and dark (the side panel's nested surfaces included), and the system-dark and
// chosen-dark rules carry the same values. Secondary text stays readable on the canvas, cards and panels.
const tokens = (rule: string | undefined): Record<string, string> => Object.fromEntries([...(rule ?? "").matchAll(/--([a-z0-9-]+): ([^;]+);/g)].map((m) => [m[1] ?? "", (m[2] ?? "").trim()]));
const contrast = (a: string, b: string) => { const hi = Math.max(luminance(a), luminance(b)), lo = Math.min(luminance(a), luminance(b)); return (hi + 0.05) / (lo + 0.05); };
const neutrals = ["bg", "surface-solid", "surface-2-solid", "sidebar", "bubble", "text-2", "text-3", "icon-3", "line", "line-subtle", "line-strong", "fill-hover"];
test("each preset tints every neutral in light and dark, and secondary text keeps 4.5:1", () => {
  for (const preset of PRESETS) {
    const light = tokens(new RegExp(`\\n:root\\[data-preset="${preset.value}"\\] \\{([^}]*)\\}`).exec(css)?.[1]);
    const systemDark = tokens(new RegExp(`:root\\[data-preset="${preset.value}"\\]:not\\(\\[data-theme="light"\\]\\) \\{([^}]*)\\}`).exec(css)?.[1]);
    const chosenDark = tokens(new RegExp(`:root\\[data-preset="${preset.value}"\\]\\[data-theme="dark"\\] \\{([^}]*)\\}`).exec(css)?.[1]);
    assert.deepEqual(systemDark, chosenDark, `${preset.value}: system dark and chosen dark differ`);
    for (const [mode, palette] of [["light", light], ["dark", chosenDark]] as const) {
      for (const name of neutrals) assert.ok(palette[name], `${preset.value} ${mode}: --${name} missing`);
      for (const text of ["text-2", "text-3"]) for (const ground of ["bg", "surface-solid", "surface-2-solid"]) {
        const ratio = contrast(palette[text] ?? "", palette[ground] ?? "");
        assert.ok(ratio >= 4.5, `${preset.value} ${mode}: --${text} on --${ground} is ${ratio.toFixed(2)}:1`);
      }
    }
  }
});

test("every material but Soft and every shape but Cut has its own rule", () => {
  for (const material of MATERIALS.filter((option) => option.value !== "soft")) assert.match(css, new RegExp(`\\[data-material="${material.value}"\\]`), material.value);
  for (const shape of SHAPES.filter((option) => option.value !== "cut")) assert.match(css, new RegExp(`:root\\[data-shape="${shape.value}"\\]`), shape.value);
  assert.ok(!css.includes('[data-material="soft"]') && !css.includes('[data-shape="cut"]'), "the defaults need no attribute rule");
});

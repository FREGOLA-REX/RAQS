import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// A custom property that is referenced but never declared makes its whole declaration invalid at computed time, so the
// color or size silently falls back to inheritance. Every var() the web client reads must name a declared property.
const root = join(import.meta.dirname, "..", "web", "src");
const files = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((item) => {
  const path = join(directory, item.name);
  return item.isDirectory() ? files(path) : /\.(css|tsx?)$/.test(item.name) ? [path] : [];
});

test("every CSS custom property the web client reads is declared", () => {
  const declared = new Set<string>(), read = new Map<string, Set<string>>();
  for (const path of files(root)) {
    const text = readFileSync(path, "utf8");
    // Declarations in stylesheets and inline style objects, and properties set from script.
    for (const match of text.matchAll(/(?:^|[\s;{"'`])(--[\w-]+)["'`]?\s*:/g)) declared.add(match[1]!);
    for (const match of text.matchAll(/setProperty\(\s*["'`](--[\w-]+)/g)) declared.add(match[1]!);
    for (const match of text.matchAll(/var\(\s*(--[\w-]+)/g)) read.set(match[1]!, (read.get(match[1]!) ?? new Set()).add(path.slice(root.length + 1)));
  }
  const undeclared = [...read].filter(([name]) => !declared.has(name)).map(([name, where]) => `${name} in ${[...where].join(", ")}`);
  assert.deepEqual(undeclared, []);
});

// Interactive motion comes from the duration tokens (UI review C1, platform design §159): a hover, a disclosure or a meter
// moves at the same pace everywhere. Keyframe animations keep their own choreographed lengths; the reduced-motion
// override (0.01ms) is the one literal transition.
test("every transition takes its duration from a token", () => {
  const literal = files(root).filter((path) => path.endsWith(".css")).flatMap((path) =>
    readFileSync(path, "utf8").split("\n").flatMap((line, index) =>
      [...line.matchAll(/transition(?:-duration)?\s*:([^;}]*)/g)].some((match) => /(^|[\s,(])\d*\.?\d+m?s\b/.test(match[1]!.replace(/var\([^)]*\)/g, "")) && !/0\.01ms/.test(match[1]!))
        ? [`${path.slice(root.length + 1)}:${index + 1}`] : []));
  assert.deepEqual(literal, []);
});

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { HIDDEN_TOOLS, toolLabel } from "../web/src/chat/toolLabels.ts";

// Every tool an agent can call reads as a step in plain words (platform design §143, §191): a new tool without its
// label would show as "Worked on it" in the user's conversation.
test("every tool the host defines has a step label, or is hidden from the steps", () => {
  const root = join(import.meta.dirname, "..", "src");
  const files: string[] = [];
  const walk = (dir: string) => { for (const name of readdirSync(dir)) { const path = join(dir, name); if (statSync(path).isDirectory()) walk(path); else if (name.endsWith(".ts")) files.push(path); } };
  walk(root);
  const names = new Set(files.flatMap((path) => [...readFileSync(path, "utf8").matchAll(/defineTool\(\{\s*name:\s*"([a-z_]+)"/g)].map((match) => match[1]!)));
  assert.ok(names.size > 40, "the tool definitions are found");
  assert.deepEqual([...names].filter((name) => !HIDDEN_TOOLS.has(name) && toolLabel(name) === "Worked on it").sort(), []);
});

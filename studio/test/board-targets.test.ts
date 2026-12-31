import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { schema } from "../src/models/codex.ts";
import { boardReadParameters } from "../src/team/team.ts";

test("the actual board wire keeps each read target exclusive and typed while valid paging and optional nulls stay usable", () => {
  const wire = schema([{ name: "board_read", description: "Read the original question or selected board evidence.", parameters: boardReadParameters }]);
  const call = wire.properties.tool_calls.items as { properties: { arguments?: { anyOf?: { properties: Record<string, unknown> }[]; properties: Record<string, unknown> } } };
  assert.ok("arguments" in call.properties, "target branches must remain on the typed channel under its existing size budget");
  const parameters = call.properties.arguments!;
  const fill = (values: Record<string, unknown>) => {
    const branches = parameters.anyOf ?? [parameters];
    const nullable = (field: unknown): boolean => {
      const value = field as { type?: string | string[]; anyOf?: unknown[] };
      return value.type === "null" || Array.isArray(value.type) && value.type.includes("null") || Boolean(value.anyOf?.some(nullable));
    };
    const branch = branches.find((candidate: { properties: Record<string, unknown> }) => Object.keys(values).every(key => key in candidate.properties) && Object.entries(candidate.properties).every(([key, field]) => values[key] !== undefined || nullable(field)));
    const candidate = branch ?? branches[0]!;
    return Object.fromEntries([...Object.keys(candidate.properties).map(key => [key, values[key] ?? null]), ...Object.entries(values)]);
  };
  const args = [ { section: "question" }, { entry: "e1" }, { entries: ["e1", "e2"] }, {},
    { entry: "e1", keyword: "source", context: 0 }, { entry: "e1", from_line: 2, to_line: 3 }, { offset: 20, limit: 5 },
    { section: "question", entry: "e1" }, { section: "question", entries: ["e1"] }, { entry: "e1", entries: ["e2"] } ];
  const cases = args.map(value => ({ message: "", tool_calls: [{ name: "board_read", arguments: fill(value) }] }));
  const python = process.env.RAQS_TEST_PYTHON ?? resolve(import.meta.dirname, "../../.venv/bin/python");
  const result = spawnSync(python, ["-c", "import sys,json,jsonschema; x=json.load(sys.stdin); v=jsonschema.Draft202012Validator(x['wire']); print(json.dumps([v.is_valid(c) for c in x['cases']]))"], { input: JSON.stringify({ wire, cases }), encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [true,true,true,true,true,true,true,false,false,false]);
});

// Validate the actual emitted strict wire schema, not merely its apparent nullable type (§89).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { Type } from "@earendil-works/pi-ai";
import { schema } from "../src/models/codex.ts";

test("optional literal and enum selectors remain omissible on the strict typed channel while required enums stay required", () => {
  const wire = schema([{ name: "controlled_read", description: "Read one controlled entry or its question.", parameters: Type.Object({
    section: Type.Optional(Type.Literal("question")),
    format: Type.Optional(Type.Unsafe({ type: "string", enum: ["text", "json"] })),
    entry: Type.Optional(Type.String()),
    flag: Type.Optional(Type.Literal(true)),
    revision: Type.Optional(Type.Literal(1)),
    required_state: Type.Union([Type.Literal("active"), Type.Literal("paused")]),
  }) }]);
  const arguments_ = { section: null, format: null, entry: "e1", flag: null, revision: null, required_state: "active" };
  const reply = (args: object) => ({ message: "", tool_calls: [{ name: "controlled_read", arguments: args }] });
  const cases = [reply(arguments_), reply({ ...arguments_, section: "question", entry: null }),
    reply({ ...arguments_, required_state: null }), reply({ ...arguments_, section: "foreign" }), reply({ ...arguments_, format: "xml" }),
    reply({ ...arguments_, flag: true, revision: 1 }), reply({ ...arguments_, flag: false }), reply({ ...arguments_, revision: 2 })];
  const python = process.env.RAQS_TEST_PYTHON ?? resolve(import.meta.dirname, "../../.venv/bin/python");
  const checked = spawnSync(python, ["-c", "import sys,json,jsonschema; d=json.load(sys.stdin); v=jsonschema.Draft202012Validator(d['schema']); print(json.dumps([v.is_valid(x) for x in d['cases']]))"], { input: JSON.stringify({ schema: wire, cases }), encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout), [true, true, false, false, false, true, false, false], "optional nulls represent omission; required and unknown enum values are rejected");
});

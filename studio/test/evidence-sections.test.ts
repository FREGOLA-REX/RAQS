import assert from "node:assert/strict";
import { test } from "node:test";
import { evidenceSections } from "../web/src/chat/evidenceSections.ts";

test("source sections retain exact pointer boundaries for slash, tilde and reserved root names", () => {
  const options = evidenceSections(["coverage", "a/b", "overview", "constructor"], { coverage: ["instruments"], "a/b": ["x~y", "x/y"] });
  assert.deepEqual(options.find((option) => option.value === "/coverage/instruments"), { value: "/coverage/instruments", label: "coverage › instruments" });
  assert.deepEqual(options.find((option) => option.value === "/a~1b/x~0y"), { value: "/a~1b/x~0y", label: "a/b › x~y" });
  assert.deepEqual(options.find((option) => option.value === "/a~1b/x~1y"), { value: "/a~1b/x~1y", label: "a/b › x/y" });
  assert.ok(options.some((option) => option.value === "overview" && option.label === "Overview"));
  assert.ok(options.some((option) => option.value === "/overview" && option.label === "overview"));
  assert.ok(options.some((option) => option.value === "/constructor"));
});

test("an exact cited section stays selected even when the directory has not loaded", () => {
  assert.deepEqual(evidenceSections([], {}, "/coverage/instruments"), [{ value: "overview", label: "Overview" }, { value: "/coverage/instruments", label: "coverage › instruments" }]);
  assert.deepEqual(evidenceSections(["coverage"], {}, "coverage"), [{ value: "overview", label: "Overview" }, { value: "coverage", label: "coverage" }]);
});

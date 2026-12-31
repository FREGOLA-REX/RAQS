import assert from "node:assert/strict";
import { test } from "node:test";
import { documentBody } from "../web/src/assets/content.ts";

test("a known duplicate document title is presented once while all following bytes are preserved", () => {
  const rest = "## Evidence\r\n\r\n| Source | Value |\r\n| --- | --- |\r\n| quoted | **unchanged** |\r\n";
  const original = "# Exact title\r\n\r\n" + rest;
  assert.equal(documentBody(original, "Exact title"), rest);
  assert.equal(original, "# Exact title\r\n\r\n" + rest);
  assert.equal(documentBody("Exact title\n\n" + rest, "Exact title"), rest);
});

test("metadata cannot remove a different heading, unknown title or a title that appears later", () => {
  for (const text of ["# Different title\n\nExact title\n", "Opening paragraph.\n\n# Exact title\n", "```md\n# Exact title\n```\n", "# Exact title plus a qualification\n\nBody\n"])
    assert.equal(documentBody(text, "Exact title"), text);
  const original = "# Exact title\n\nBody\n";
  assert.equal(documentBody(original), original);
  assert.equal(documentBody(original, "Renamed document"), original);
});

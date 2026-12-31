import assert from "node:assert/strict";
import { test } from "node:test";
import { skillFile, upload } from "../web/src/assets/packages.ts";

test("manual and imported skill transports preserve long UTF-8 source bytes and metadata", async () => {
  const body = "原文引用，保留 −3.91% 和 189.04 CNY。\n".repeat(20000);
  const file = skillFile("  Controlled UTF-8 Skill  ", " When source evidence must remain exact ", body);
  const expected = `---\nname: Controlled UTF-8 Skill\ndescription: When source evidence must remain exact\n---\n\n${body.trim()}\n`;
  assert.equal(Buffer.from(file.data, "base64").toString("utf8"), expected);
  assert.equal(file.filename, "SKILL.md");
  const imported = await upload(new File([expected], "source-skill.md", { type: "text/markdown" }));
  assert.equal(imported.filename, "source-skill.md");
  assert.equal(imported.data, file.data);
});

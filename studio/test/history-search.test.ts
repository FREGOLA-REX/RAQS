// The history panel's search of what was said (platform design §141): its read, its link and its marks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { urlOf } from "../src/shared/pages.ts";
import { marked, searchable, searchNote, turnSearchPath, turnTarget } from "../web/src/ui/historySearch.ts";

test("the read follows the open tab and project, and needs two characters", () => {
  assert.equal(searchable("a"), false);
  assert.equal(searchable(" 反转 "), true);
  assert.equal(turnSearchPath(" momentum decay ", { archived: false }), "/api/conversations/search?q=momentum+decay&archived=0");
  assert.equal(turnSearchPath("ic", { archived: true, project: "project-1" }), "/api/conversations/search?q=ic&archived=1&project=project-1");
  assert.equal(turnSearchPath("ic", { archived: false, project: "none" }), "/api/conversations/search?q=ic&archived=0&project=none");
});

test("a match opens at the user's words in its conversation", () => {
  const turn = { conversation: "41", title: "t", project: null, archived: false, entry: "12", answer_entry: "13", said: "s", matched: { in: "answer" as const, text: "m" }, at: 1 };
  assert.equal(urlOf(turnTarget(turn)), "/c/41?at=12");
});

test("marks keep every character and prefer the longer word at the same place", () => {
  const parts = marked("Momentum decays; momentum-decay study", "momentum decay");
  assert.equal(parts.map((part) => part.text).join(""), "Momentum decays; momentum-decay study");
  assert.deepEqual(parts.filter((part) => part.mark).map((part) => part.text), ["Momentum", "decay", "momentum", "decay"]);
  assert.deepEqual(marked("no match here", "zz"), [{ text: "no match here", mark: false }]);
});

test("only loose matches are worth a note, and a missing time shows no date", async () => {
  const { saidAt } = await import("../web/src/ui/historySearch.ts");
  assert.match(searchNote({ weak: true })!, /loose/);
  assert.equal(searchNote({}), undefined);
  assert.equal(saidAt(0), undefined);
  assert.equal(saidAt(1792231938503), 1792231938503);
});

test("an excerpt reads without Markdown marks", async () => {
  const { plain } = await import("../web/src/ui/historySearch.ts");
  assert.equal(plain("The portfolio returned **4.73% after costs**, with `turnover`\n## Next\nsteps"), "The portfolio returned 4.73% after costs, with turnover Next steps");
});

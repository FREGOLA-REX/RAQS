import assert from "node:assert/strict";
import { test } from "node:test";
import { announce, canUndo, toasts, undo, undoable, UNDO_LIMIT } from "../web/src/ui/changes.ts";
import { dropLabel } from "../web/src/ui/memberDrag.ts";
import { freeNotePath, missing, where } from "../web/src/pages/projectOps.ts";

// A project's contents work like files (platform design §194): each change records its reverse, Undo puts back only
// what is gone, and a drop says where it lands.
const before = {
  folders: ["Round 1", "Round 1/References", "Round 2"],
  placements: [
    { kind: "file" as const, ref: "projects/p/plan.md", folder: "Round 1/References" },
    { kind: "conversation" as const, ref: "12", folder: "Round 1" },
    { kind: "conversation" as const, ref: "13", folder: "Round 2" },
  ],
};

test("undoing a folder delete rebuilds its subtree, parents first, and only what it held", () => {
  const now = { folders: ["Round 2"], placements: [before.placements[2]!] };
  assert.deepEqual(missing(before, now, "Round 1"), {
    folders: ["Round 1", "Round 1/References"],
    placements: [before.placements[0], before.placements[1]],
  });
});

test("an item moved since the change stays where it was moved", () => {
  const now = { folders: before.folders, placements: [{ ...before.placements[1]!, folder: "Round 2" }, before.placements[2]!] };
  assert.deepEqual(missing(before, now).placements, [before.placements[0]]);
});

test("a new note takes a free name in the project's notes", () => {
  assert.equal(freeNotePath("projects/p", "Ideas: next round?", []), "projects/p/notes/Ideas next round.md");
  assert.equal(freeNotePath("projects/p", "Ideas", ["projects/p/notes/Ideas.md", "projects/p/notes/Ideas (2).md"]), "projects/p/notes/Ideas (3).md");
});

test("a sentence names a folder by its last part, or the project root", () => {
  assert.equal(where("Round 1/References"), "“References”");
  assert.equal(where(null), "the project root");
});

test("a drop on the folder an item is already in says so", () => {
  assert.equal(dropLabel({ folder: "Round 1" }, "Round 1"), "Already here");
  assert.equal(dropLabel({ folder: "Round 1" }, null), "Move here");
  assert.equal(dropLabel({ folder: null }, null), "Already here");
});

test("Undo takes back the latest change first and keeps at most the limit", async () => {
  const done: number[] = [];
  for (let n = 0; n < UNDO_LIMIT + 5; n++) announce(`change ${n}`, async () => { done.push(n); });
  announce("not undoable");
  await undo();
  await undo();
  assert.deepEqual(done, [UNDO_LIMIT + 4, UNDO_LIMIT + 3]);
  for (let n = 0; n < UNDO_LIMIT; n++) await undo();
  assert.equal(done.length, UNDO_LIMIT);
  assert.equal(canUndo(), false);
  assert.equal(undoable(1), undefined);
  assert.equal(typeof toasts.add, "function");
});

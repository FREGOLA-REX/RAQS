// A project's tree (platform design §193 P1): members counted by folder without titles, one folder or a query's matches
// a page at a time in an order that does not move, and each item named by the identity the reading canvas uses.
import assert from "node:assert/strict";
import { test } from "node:test";
import { objectKey, projectTree, type TreeMember, treeMembers } from "../src/shared/project-tree.ts";

const members: TreeMember[] = [
  { kind: "conversation", ref: "41", title: "Momentum after costs", updated: 300 },
  { kind: "output", ref: "out-a", updated: 250 },
  { kind: "output", ref: "out-b", updated: 250 },
  { kind: "study", ref: "study-1", title: "Five-day reversal net of costs", updated: 200 },
  { kind: "resource", ref: "res-1", title: "Broker momentum note", updated: 0 },
  { kind: "file", ref: "projects/p/notes/plan.md", title: "Plan", updated: 100 },
];
const placements = [
  { kind: "output", ref: "out-a", folder: "Round 1" },
  { kind: "output", ref: "out-b", folder: "Round 1" },
  { kind: "resource", ref: "res-1", folder: "Round 1/References" },
  { kind: "conversation", ref: "41", folder: "Round 1" },
];
const folders = ["Round 1", "Round 1/References", "Round 2"];

test("counts every folder and the root without titles; a folder's page is its own members, newest first", () => {
  const tree = projectTree(members, placements, folders, { folder: "Round 1" });
  assert.deepEqual(tree.folders, [
    { path: "Round 1", counts: { output: 2, conversation: 1 } },
    { path: "Round 1/References", counts: { resource: 1 } },
    { path: "Round 2", counts: {} },
  ]);
  assert.deepEqual(tree.root, { study: 1, file: 1 });
  assert.deepEqual(tree.items.map((item) => item.ref), ["41", "out-a", "out-b"], "newest first, ties by kind then id");
  assert.equal(tree.items[1]!.title, undefined, "an output's title is read only for the page shown");
  assert.deepEqual(projectTree(members, placements, folders).items.map((item) => item.ref), ["study-1", "projects/p/notes/plan.md"], "no folder is the project root");
});

test("pages keep their order, a query searches the whole project, and the identity is the canvas's", () => {
  const first = projectTree(members, placements, folders, { folder: "Round 1", limit: 2 });
  assert.deepEqual([first.items.map((item) => item.ref), first.total, typeof first.next], [["41", "out-a"], 3, "string"]);
  const second = projectTree(members, placements, folders, { folder: "Round 1", limit: 2, cursor: first.next });
  assert.deepEqual([second.items.map((item) => item.ref), second.next], [["out-b"], null]);
  const found = projectTree(members, placements, folders, { query: "MOMENTUM" });
  assert.deepEqual(found.items.map((item) => [item.ref, item.folder]), [["41", "Round 1"], ["res-1", "Round 1/References"]], "matches wherever they sit, with their folder");
  assert.deepEqual([objectKey("output", "out-a"), objectKey("file", "projects/p/notes/plan.md"), objectKey("conversation", "41")], ["artifact:out-a", "note:projects/p/notes/plan.md", "conversation:41"]);
});

test("the engine's seconds and the studio's milliseconds sort on one clock, so a newer report outranks an older conversation", () => {
  const seconds = 1_792_262_166;
  const built = treeMembers({
    folder: "projects/p",
    conversations: [{ id: "41", title: "Older conversation", updated: (seconds - 3600) * 1000 }],
    sources: [],
    studies: [{ study_id: "study-1", objective: "Newest report", created: seconds, state: "done", experiments: 1 }],
    outputs: [{ id: "out-a", updated: seconds - 60, state: "current" }],
    files: [{ path: "projects/p/plan.md", modified: (seconds - 120) * 1000 }],
    strategies: [],
  });
  assert.deepEqual(projectTree(built, [], []).items.map((item) => item.ref), ["study-1", "out-a", "projects/p/plan.md", "41"]);
});

test("a member that moves between two reads moves alone: nothing repeats and nothing else is skipped", () => {
  const rows = (updated: Record<string, number>): TreeMember[] => Object.entries(updated).map(([ref, at]) => ({ kind: "file", ref, updated: at }));
  const first = projectTree(rows({ a: 50, b: 40, c: 30, d: 20, e: 10 }), [], [], { limit: 2 });
  assert.deepEqual(first.items.map((item) => item.ref), ["a", "b"]);
  // `d` is touched after the first page: as an offset, the second page would repeat `b` and never reach `c`.
  const second = projectTree(rows({ a: 50, b: 40, c: 30, d: 60, e: 10 }), [], [], { limit: 2, cursor: first.next });
  assert.deepEqual([second.items.map((item) => item.ref), second.next], [["c", "e"], null]);
  assert.deepEqual(projectTree(rows({ a: 50 }), [], [], { cursor: JSON.stringify([10, "file", "z"]) }).items, [], "a place past the end reads nothing");
});

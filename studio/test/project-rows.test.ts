import assert from "node:assert/strict";
import { test } from "node:test";
import { bump, childrenOf, mergeFrozen, pathTo, targetOf, totalIn, type TreeItem } from "../web/src/pages/projectTree.ts";

// A project's contents in the sidebar, as on its page (maintainer 2026-10-30), over the tree read (§193.9 P1): folder totals include their
// subfolders, rows keep the order first seen while the tree refreshes, and each row opens where it belongs.
const item = (kind: TreeItem["kind"], ref: string, updated: number, folder: string | null = null): TreeItem =>
  ({ kind, ref, title: ref, updated, folder, objectKey: `${kind === "output" ? "artifact" : kind === "file" ? "note" : kind}:${ref}` });

const folders = [
  { path: "Round 1", counts: { output: 2 } },
  { path: "Round 1/References", counts: { resource: 3, file: 1 } },
  { path: "Drafts", counts: {} },
];

test("a folder's total includes its subfolders, and its children are one level down", () => {
  assert.equal(totalIn(folders, "Round 1"), 6);
  assert.equal(totalIn(folders, "Round 1/References"), 4);
  assert.equal(totalIn(folders, "Drafts"), 0);
  assert.deepEqual(childrenOf(folders, "").map((folder) => folder.path), ["Round 1", "Drafts"]);
  assert.deepEqual(childrenOf(folders, "Round 1").map((folder) => folder.path), ["Round 1/References"]);
  assert.deepEqual(pathTo("Round 1/References"), ["Round 1", "Round 1/References"]);
  assert.deepEqual(pathTo(null), []);
});

test("rows keep the order first seen while the tree refreshes; new rows come first; a send moves its conversation up", () => {
  const first = [item("study", "s1", 30), item("output", "o1", 20), item("file", "n1", 10)];
  // s1 changed and would sort elsewhere; o1 is gone; s2 is new.
  const fresh = [item("output", "o2", 50), item("file", "n1", 40), item("study", "s1", 35)];
  assert.deepEqual(mergeFrozen(first, fresh).map((row) => row.ref), ["o2", "s1", "n1"]);
  assert.equal(mergeFrozen(first, fresh)[1]!.updated, 35);
  const conversations = [item("conversation", "a", 30), item("conversation", "b", 20)];
  assert.deepEqual(bump(conversations, "conversation:b").map((row) => row.ref), ["b", "a"]);
  assert.deepEqual(bump(conversations, "conversation:zz").map((row) => row.ref), ["a", "b"]);
});

test("a row opens in the project's canvas, conversations included; a strategy opens on its own page", () => {
  assert.deepEqual(targetOf({ kind: "conversation", ref: "42" }, "p1"), { page: "project", params: { id: "p1", read: "/c/42" } });
  assert.deepEqual(targetOf({ kind: "strategy", ref: "st-1" }, "p1"), { page: "strategy", params: { id: "st-1" } });
  assert.deepEqual(targetOf({ kind: "output", ref: "output-1" }, "p1"), { page: "project", params: { id: "p1", read: "/artifacts/output-1" } });
  assert.deepEqual(targetOf({ kind: "file", ref: "projects/p1/notes/plan.md" }, "p1").params.read, "/notes?path=projects%2Fp1%2Fnotes%2Fplan.md");
});

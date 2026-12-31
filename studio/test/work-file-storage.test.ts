import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { err, FileError } from "@earendil-works/pi-durable/env";
import { FileHistoryDoc, FileObservationsDoc, WorkspaceFiles, versioned } from "../src/workspace/files.ts";

test("a frozen file retains exact bytes and production facts after working-file revision or deletion", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-work-file-version-"));
  try {
    const files = new WorkspaceFiles(join(root, "workspace"), join(root, "history"));
    const path = ".raqs-work/11/核对说明.md", text = "# Source review\n\nThe result is simulated, not live performance.\n";
    assert.equal(files.writeObserved(path, text, null, BG, ".raqs-work/11").ok, true);
    const sha = files.capture(path)!;
    const producer = { by: "agent" as const, conversation: "11", request: "2/request", node: "agent-reviewer", call: "write-original", tool: "write", at: 100, work: { parent: "2", unit: "u1" } };
    const original = files.snapshot(path, { sha, before: null, by: "agent", at: 100, conversation: "11", producer });
    const view = files.materialize(original);
    assert.equal(files.read(view), text); assert.deepEqual(original.producer, producer);
    assert.equal(files.materialize(structuredClone(original)), view, "materializing the same version is idempotent");
    assert.equal(files.writeObserved(path, "A later working revision.", sha, BG, ".raqs-work/11").ok, true);
    await rm(join(files.root, path));
    assert.equal(files.snapshotBytes(original).toString("utf8"), text);
    assert.equal(files.read(view), text);
    assert.throws(() => files.put(view, files.store("Do not replace an adopted snapshot")), /frozen file version/);
    assert.equal(files.writeObserved(view, "bad", original.sha256, BG).ok, false);
    await symlink(join(files.root, view), join(files.root, "view-alias.md"));
    assert.throws(() => files.put("view-alias.md", files.store("bad")), /frozen file version/);
    assert.equal(files.read(view), text);
    await writeFile(join(files.root, view), "controlled out-of-band view damage");
    assert.throws(() => files.read(view), /does not match its recorded version/);
    assert.throws(() => files.materialize(original), /view changed/);
    assert.equal(files.snapshotBytes(original).toString("utf8"), text, "damage to a view does not replace the source version");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a bounded file write cannot escape to a parent, sibling Work, frozen view or an aliased target", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-work-file-bounds-"));
  try {
    const files = new WorkspaceFiles(join(root, "workspace"), join(root, "history"));
    files.put("parent.md", files.store("Parent original"));
    assert.equal(files.writeObserved(".raqs-work/12/result.md", "Sibling original", null, BG, ".raqs-work/12").ok, true);
    assert.equal(files.writeObserved(".raqs-work/11/result.md", "Own original", null, BG, ".raqs-work/11").ok, true);
    const before = files.capture("parent.md");
    assert.equal(files.writeObserved("parent.md", "bad", before, BG, ".raqs-work/11").ok, false);
    assert.equal(files.writeObserved(".raqs-work/12/result.md", "bad", files.capture(".raqs-work/12/result.md"), BG, ".raqs-work/11").ok, false);
    assert.equal(files.writeObserved(".raqs-work/12/result.md", "bad", files.capture(".raqs-work/12/result.md"), BG, ".raqs-work").ok, false);
    await symlink(files.root, join(files.root, ".raqs-work/11/escape"), "dir");
    assert.equal(files.writeObserved(".raqs-work/11/escape/parent.md", "bad", before, BG, ".raqs-work/11").ok, false);
    await symlink(join(files.root, ".raqs-work/12/result.md"), join(files.root, "sibling-alias.md"));
    assert.throws(() => files.put("sibling-alias.md", files.store("bad")), /private working folder/);
    assert.throws(() => files.moveFolder(".raqs-work/12", "copied"), /private working folder/);
    assert.equal(files.read("parent.md"), "Parent original");
    assert.equal(files.read(".raqs-work/12/result.md"), "Sibling original");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("snapshot metadata never borrows an old producer for unrecorded content, and corrupted objects are refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-work-file-integrity-"));
  try {
    const files = new WorkspaceFiles(join(root, "workspace"), join(root, "history"));
    const old = files.store("User original"); files.put("note.md", old);
    const original = files.snapshot("note.md", { sha: old, before: null, by: "user", at: 12 });
    assert.equal(original.producer.by, "user");
    files.put("note.md", files.store("Unrecorded external content"));
    assert.equal(files.snapshot("note.md", { sha: old, before: null, by: "user", at: 12 }).producer.by, "unknown");
    await writeFile(join(root, "history/objects", original.sha256), "controlled object corruption");
    assert.throws(() => files.snapshotBytes(original), /integrity check/);
    assert.throws(() => files.put("restored.md", original.sha256), /integrity check/);
    assert.equal(files.read("restored.md"), null);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("a denied environment path is not reinterpreted as a writable workspace-relative target", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-denied-write-"));
  try {
    const files = new WorkspaceFiles(join(root, "workspace"), join(root, "history"));
    const at = "notes/denied.md", sha = files.store("Unchanged original"); files.put(at, sha);
    const observed = { files: { [at]: sha } }, history = { files: {} };
    let invoked = false;
    const api = { conversationId: 1, callId: "denied-operation", env: { absolutePath: async () => err(new FileError("permission_denied", "Controlled environment refusal", at)) }, snapshot: async () => observed,
      commit: async (run: (tx: unknown) => Promise<unknown>) => run({ doc: async (token: unknown) => token === FileObservationsDoc ? observed : token === FileHistoryDoc ? history : undefined }) };
    await assert.rejects(versioned(files, "write", at, api as never, BG, async (_path, checked) => {
      invoked = true;
      const written = await checked.env!.writeFile(join(files.root, at), "bad", BG);
      assert.equal(written.ok, true);
      return { output: [{ type: "text", text: "saved" }] };
    }), /Controlled environment refusal/);
    assert.equal(invoked, false); assert.equal(files.read(at), "Unchanged original");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("file references select exactly one publication member and never parse as a bundle grant", async () => {
  const { parseWorkFileRef, parseWorkResultRef, workFileRef } = await import("../src/shared/work-result.ts");
  const reference = workFileRef("work:12/u3@41", 0);
  assert.deepEqual(parseWorkFileRef(reference), { owner: "12", unit: "u3", entry: 41, publication: "work:12/u3@41", file: 0 });
  assert.equal(parseWorkResultRef(reference), undefined);
  for (const invalid of ["work:12/u3@41#file=-1", "work:12/u3@41#file=01", "work:12/u3@41#file=9007199254740993", "work:12/u3@41#file=0/../1", "work:12/u3@41"]) assert.equal(parseWorkFileRef(invalid), undefined);
});

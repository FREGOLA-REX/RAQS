// Workspace files: confined to one directory, every agent change versioned, and undone with the turn that made it.

import assert from "node:assert/strict";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { FileHistoryDoc, FileObservationsDoc, WorkspaceEnv, WorkspaceFiles, workspaceFindExtension, type FileReadAccess } from "../src/workspace/files.ts";
import { parseUrl } from "../src/shared/pages.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";
import { isTurnGuard } from "../src/shared/speakers.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("a fresh conversation discovers and reads a note from its original folder without guessing host paths", async () => {
  let located: { path: string; workspace_path: string }[] = [];
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user") return call("files_find", { query: "review memo", limit: 1 });
    if (last.role === "toolResult" && last.toolName === "files_find") {
      located = JSON.parse(text).matches;
      return call("read", { path: located[0]!.path });
    }
    return say(text);
  }), "file-discovery");
  try {
    const original = await studio.conversations.create();
    const source = `conversations/${original.id}/notes/review-memo.md`;
    const content = "A preserved review copy; the original completion message has not been authenticated.";
    studio.files.put(source, studio.files.store(content));
    await symlink(tmpdir(), join(studio.files.root, "outside-review-memo"));
    const fresh = await studio.conversations.create();
    const handle = await studio.conversations.conversation(fresh.id);
    const earlier = await handle.agent(BG);
    await handle.configure({ extensions: earlier.extensions.filter((extension) => extension.name !== "workspace-find") }, BG);
    await studio.conversations.send(fresh.id, "Find the review memo that was kept earlier.");
    await studio.harness.waitForIdle(BG);
    assert.equal(located.length, 1);
    assert.equal(located[0]!.workspace_path, source);
    assert.ok(located[0]!.path.startsWith("../"));
    const messages = (await (await studio.conversations.conversation(fresh.id)).context(BG)).messages;
    const read = messages.find((m) => m.role === "toolResult" && m.toolName === "read");
    assert.ok(read && read.role === "toolResult" && !read.isError);
    assert.match(JSON.stringify(read.content), /original completion message has not been authenticated/);
    assert.equal(studio.files.read(source), content, "discovery and reading preserve the original");
    assert.deepEqual((await handle.agent(BG)).model, earlier.model, "platform tools refresh without replacing the selected model");
  } finally { await studio.close(); }
});

test("files_find lists files named by the words first, then files that say them, with the line to read from (§69 step 4)", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-files-find-"));
  try {
    const files = new WorkspaceFiles(join(root, "workspace"), join(root, "history"));
    const memo = files.store("# Momentum\nThe 60-day rule led.");
    const costs = files.store("# Costs\nStamp duty halved; momentum turnover costs more.");
    files.put("notes/momentum-memo.md", memo);
    files.put("notes/costs.md", costs);
    const allow: FileReadAccess = async (_api, files) => ({ visible: new Set(files.map(file => file.path)), record: async () => {} });
    // What the engine's core returned: a file it said, the named one, and one no longer in the workspace.
    const said = [{ path: "notes/costs.md", sha256: costs, line: 2, excerpt: "Stamp duty halved; momentum turnover costs more." }, { path: "notes/momentum-memo.md", sha256: memo, line: 1, excerpt: "# Momentum" }, { path: "gone.md", sha256: null, line: 1, excerpt: "gone" }];
    const tool = workspaceFindExtension(files, allow, async () => said).tools![0]!;
    const result = await tool.execute({ query: "momentum" }, { agent: async () => ({ cwd: "" }) } as never, BG);
    const matches = JSON.parse((result.output![0] as { text: string }).text).matches as { workspace_path: string; line?: number; excerpt?: string }[];
    assert.deepEqual(matches.map((match) => [match.workspace_path, match.line]), [["notes/momentum-memo.md", 1], ["notes/costs.md", 2]], "named first, then said; a file gone is not listed");
    const failing = workspaceFindExtension(files, allow, async () => { throw new Error("engine down"); }).tools![0]!;
    const names = JSON.parse(((await failing.execute({ query: "momentum" }, { agent: async () => ({ cwd: "" }) } as never, BG)).output![0] as { text: string }).text).matches;
    assert.deepEqual(names.map((match: { workspace_path: string }) => match.workspace_path), ["notes/momentum-memo.md"], "a failed search leaves the names");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a saved note returns a canonical page address and a nonexistent target never claims it opened", async () => {
  let location: { workspace_path: string; note_url: string } | undefined;
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.includes("wrong path")) return call("ui_open", { page: "note", params: { path: "notes/review 中文.md" } });
    if (last.role === "user") return call("write", { path: "notes/review 中文.md", content: "# Existing evidence\n\nNo new research was run." });
    if (last.role === "toolResult" && last.toolName === "write") {
      const receipt = last.content.at(-1)!;
      assert.equal(receipt.type, "text");
      location = JSON.parse((receipt as { text: string }).text);
      return call("ui_open", { page: "note", params: { path: location!.workspace_path } });
    }
    return say(text);
  }), "note-address");
  try {
    const created = await studio.conversations.create();
    await studio.conversations.send(created.id, "Save the existing-evidence checklist and open it.");
    await studio.harness.waitForIdle(BG);
    assert.equal(location?.workspace_path, `conversations/${created.id}/notes/review 中文.md`);
    const url = new URL(location!.note_url, "http://local");
    assert.deepEqual(parseUrl(url.pathname, url.search), { page: "note", params: { path: location!.workspace_path } });
    assert.match(studio.files.read(location!.workspace_path)!, /No new research was run/);
    const handle = await studio.conversations.conversation(created.id);
    const first = (await handle.context(BG)).messages.find((m) => m.role === "toolResult" && m.toolName === "ui_open");
    assert.ok(first && first.role === "toolResult" && !first.isError);
    assert.match(JSON.stringify(first), /Prepared the Note page link/);
    await studio.conversations.send(created.id, "Try opening the wrong path.");
    await studio.harness.waitForIdle(BG);
    const refused = (await handle.context(BG)).messages.findLast((m) => m.role === "toolResult" && m.toolName === "ui_open");
    assert.ok(refused && refused.role === "toolResult" && refused.isError);
    assert.match(JSON.stringify(refused), /No saved note/);
  } finally { await studio.close(); }
});

test("the workspace environment refuses paths and links that lead outside it, and runs no commands", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-ws-"));
  try {
    await symlink(tmpdir(), join(root, "escape"));
    const env = new WorkspaceEnv(root);
    assert.ok((await env.absolutePath("notes/a.md", BG)).ok);
    for (const path of ["../outside.md", "/etc/hosts", "escape/x.md"]) {
      const result = await env.absolutePath(path, BG);
      assert.ok(!result.ok && result.error.code === "permission_denied", path);
    }
    const exec = await env.exec("ls", undefined, BG);
    assert.ok(!exec.ok);
    // A conversation's working folder: relative paths resolve there, the whole workspace stays reachable, no further.
    const project = new WorkspaceEnv(root, "projects/p1");
    const inProject = await project.absolutePath("notes/a.md", BG);
    assert.ok(inProject.ok && inProject.value.endsWith("/projects/p1/notes/a.md"));
    assert.ok((await project.absolutePath("../../notes/a.md", BG)).ok, "another folder of the workspace by explicit path");
    assert.ok(!(await project.absolutePath("../../../outside.md", BG)).ok);
    assert.throws(() => new WorkspaceEnv(root, "../elsewhere"), /Outside the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("an agent's writes and edits are versioned, a workspace path in its folder names the same file, and outside paths reach it as errors", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") return call("write", { path: "notes/momentum.md", content: "# Momentum\nIC 0.03\n" });
    // The edit names the file by the workspace path the write handed back, as gpt-5-nano did (finding 110).
    if (last.role === "toolResult" && last.toolName === "write") return call("edit", { path: /"workspace_path":"([^"]+)"/.exec(text)![1]!, edits: [{ oldText: "IC 0.03", newText: "IC 0.03 (simulated)" }] });
    if (last.role === "toolResult" && last.toolName === "edit") return call("read", { path: "/etc/hosts" });
    return say(`done: ${text.slice(0, 40)}`);
  });
  const studio = await openStudio(fixture, models, "files");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Write a note");
    await studio.harness.waitForIdle(BG);
    const home = `conversations/${id}`;
    assert.equal(studio.files.read(`${home}/notes/momentum.md`), "# Momentum\nIC 0.03 (simulated)\n", "relative paths land in the conversation's own folder");
    const versions = (await studio.harness.snapshot(FileHistoryDoc, BG))!.files[`${home}/notes/momentum.md`]!;
    assert.deepEqual(versions.map((version) => [version.tool, version.by, version.before === null]), [["write", "agent", true], ["edit", "agent", false]]);
    assert.equal(versions[1]!.before, versions[0]!.sha);
    const messages = (await (await studio.conversations.conversation(id)).context(BG)).messages;
    const read = messages.find((message): message is ToolResultMessage => message.role === "toolResult" && message.toolName === "read");
    assert.ok(read?.isError && JSON.stringify(read.content).includes("Outside the workspace"));
  } finally {
    await studio.close();
  }
});

test("taking back a turn restores the files it changed, and leaves a file changed since alone", async () => {
  const models = scriptedModels(({ last, text }) => {
    // The platform's reminder of a file left unsubmitted (§58.5) names it; it is not the user asking for a draft.
    if (last.role === "user" && isTurnGuard(text)) return say("ok");
    if (last.role === "user" && text.includes("draft")) return call("write", { path: "reports/draft.md", content: "draft one" });
    if (last.role === "user" && text.includes("both")) return call("write", { path: "notes/a.md", content: "agent a" });
    if (last.role === "toolResult" && text.includes("notes/a.md")) return call("write", { path: "notes/b.md", content: "agent b" });
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "files-revert");
  try {
    const { id } = await studio.conversations.create();
    const home = `conversations/${id}`;
    await studio.conversations.send(id, "write a draft");
    await studio.harness.waitForIdle(BG);
    const reverted = await studio.conversations.revert(id);
    assert.deepEqual(reverted.files, [`${home}/reports/draft.md`]);
    assert.equal(studio.files.read(`${home}/reports/draft.md`), null, "a file the turn created is gone again");

    await studio.conversations.send(id, "write both");
    await studio.harness.waitForIdle(BG);
    await writeFile(join(studio.files.root, home, "notes", "b.md"), "the user changed this");
    const second = await studio.conversations.revert(id);
    assert.deepEqual(second.files, [`${home}/notes/a.md`]);
    assert.deepEqual(second.conflicts, [`${home}/notes/b.md`]);
    assert.equal(studio.files.read(`${home}/notes/b.md`), "the user changed this");
    const history = (await studio.harness.snapshot(FileHistoryDoc, BG))!.files;
    assert.equal(history[`${home}/reports/draft.md`]!.at(-1)!.by, "revert");
  } finally {
    await studio.close();
  }
});

test("a stored version can be put back and the file history keeps it", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-ws-"));
  try {
    const files = new WorkspaceFiles(join(root, "workspace"), join(root, "history"));
    await writeFile(join(files.root, "a.md"), "first");
    const first = files.capture("a.md")!;
    await writeFile(join(files.root, "a.md"), "second");
    assert.equal(files.put("a.md", first), files.store("second"), "put returns the content it replaced");
    assert.equal(files.read("a.md"), "first");
    assert.throws(() => files.put("a.md", "0".repeat(64)), /No stored version/);
    assert.throws(() => files.path("../x"), /Outside the workspace/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("a caller cannot overwrite an unread or newer note, and rereading lets it reconcile the current version", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && !isTurnGuard(text)) {
      if (text.startsWith("Read")) return call("read", { path: "../../shared-note.md" });
      return call("write", { path: "../../shared-note.md", content: text.startsWith("Second") ? "Second writer preserved the new scope." : "Reconciled the current scope." });
    }
    return say("The file operation returned its result.");
  });
  let studio = await openStudio(fixture, models, "file-stale-writer");
  try {
    studio.files.put("shared-note.md", studio.files.store("Original scope."));
    const first = await studio.conversations.create();
    const second = await studio.conversations.create();
    const send = async (id: string, text: string) => { await studio.conversations.send(id, text); await studio.harness.waitForIdle(BG); };
    const latestWrite = async (id: string) => (await (await studio.conversations.conversation(id)).context(BG)).messages.findLast((m): m is ToolResultMessage => m.role === "toolResult" && m.toolName === "write");
    await send(first.id, "Blind replacement must be refused.");
    assert.equal((await latestWrite(first.id))?.isError, true, "an unread existing original must not be replaced");
    assert.equal(studio.files.read("shared-note.md"), "Original scope.");
    await send(first.id, "Read the existing note.");
    const observations = await studio.harness.snapshot(FileObservationsDoc, (await studio.conversations.conversation(first.id)).id, BG);
    await studio.close();
    studio = await openStudio(fixture, models, "file-stale-writer");
    assert.deepEqual(await studio.harness.snapshot(FileObservationsDoc, (await studio.conversations.conversation(first.id)).id, BG), observations, "the observed version survives restart");
    await send(second.id, "Read the same original.");
    await send(second.id, "Second writer updates the scope.");
    assert.equal((await latestWrite(second.id))?.isError, false);
    assert.equal(studio.files.read("shared-note.md"), "Second writer preserved the new scope.");
    const before = (await studio.harness.snapshot(FileHistoryDoc, BG))!.files["shared-note.md"]!;
    await send(first.id, "Replace using the stale original.");
    assert.equal((await latestWrite(first.id))?.isError, true);
    assert.match(JSON.stringify(await latestWrite(first.id)), /changed.*read|reread/i);
    assert.equal(studio.files.read("shared-note.md"), "Second writer preserved the new scope.");
    assert.deepEqual((await studio.harness.snapshot(FileHistoryDoc, BG))!.files["shared-note.md"], before, "refusing a stale write creates no false content version");
    await send(first.id, "Read the current original again.");
    await send(first.id, "Reconcile the current scope.");
    assert.equal((await latestWrite(first.id))?.isError, false);
    assert.equal(studio.files.read("shared-note.md"), "Reconciled the current scope.");
    const versions = (await studio.harness.snapshot(FileHistoryDoc, BG))!.files["shared-note.md"]!;
    assert.equal(versions.length, before.length + 1);
    assert.equal(versions.at(-1)!.before, before.at(-1)!.sha);
    const writeObserved = studio.files.writeObserved.bind(studio.files);
    let injected = false;
    studio.files.writeObserved = (path, content, expected, context) => {
      injected = true;
      studio.files.put(path, studio.files.store("A concurrent change at the final write boundary."));
      return writeObserved(path, content, expected, context);
    };
    await send(first.id, "Replace after admission.");
    assert.equal(injected, true);
    assert.equal((await latestWrite(first.id))?.isError, true, "the check also runs after admission, at the final environment write");
    assert.equal(studio.files.read("shared-note.md"), "A concurrent change at the final write boundary.");
    assert.deepEqual((await studio.harness.snapshot(FileHistoryDoc, BG))!.files["shared-note.md"], versions);
  } finally { await studio.close(); }
});

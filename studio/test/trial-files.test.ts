// A private trial's file work (cf on §305's L2): a replayed turn runs in the folder of the turn it replays, so its writes
// would land in the user's own files and its submission in the user's Artifacts. In a trial, write and edit outside its
// own work folder (where a sandbox trial makes files for its judge, §208) go to the trial's overlay, which its reads see first; an edit of a real file starts from the real text; output_submit keeps
// nothing; and nothing of it enters the workspace's history.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { existsSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { FileHistoryDoc, TRIALS_DIRECTORY, trialPath, WorkspaceFiles } from "../src/workspace/files.ts";
import { HelpersDoc } from "../src/agent/subagents.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("a trial writes, reads and edits in its overlay, submits nothing, and leaves the user's files and Artifacts as they were", async () => {
  const seen: { tool: string; error: boolean; text: string }[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "toolResult") seen.push({ tool: last.toolName, error: Boolean(last.isError), text });
    if (last.role === "user" && text === "Write the report") return call("write", { path: "reports/momentum.md", content: "# Momentum\n\nTrial text.\n" });
    if (last.role === "toolResult" && last.toolName === "write") return call("read", { path: "reports/momentum.md" });
    if (last.role === "toolResult" && last.toolName === "read" && seen.filter((item) => item.tool === "read").length === 1) return call("read", { path: "notes/plan.md" });
    if (last.role === "toolResult" && last.toolName === "read") return call("edit", { path: "notes/plan.md", edits: [{ oldText: "Use 5 bps.", newText: "Use 3 bps." }] });
    if (last.role === "toolResult" && last.toolName === "edit") return call("output_submit", { title: "Momentum report", file: "reports/momentum.md" });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "trial-files");
  try {
    // The user's own conversation, with a note of theirs.
    const real = (await studio.conversations.create("Momentum")).id;
    const note = `conversations/${real}/notes/plan.md`;
    const sha = studio.files.store("# Plan\n\nUse 5 bps.\n");
    studio.files.put(note, sha);
    await studio.harness.commit((tx) => WorkspaceFiles.record(tx, note, { sha, before: null, at: Date.now(), by: "user" }), BG);
    // A trial of a turn of it: its own conversation, in the real conversation's folder, as a replay inherits it.
    const trial = (await studio.conversations.create("Trial")).id;
    const native = await studio.conversations.conversation(trial);
    await native.configure({ cwd: `conversations/${real}` }, BG);
    await studio.harness.commit(async (tx) => void ((await tx.doc(BindingDoc, conversationId(trial)!)).trial = true), BG);
    const historyBefore = Object.keys((await studio.harness.snapshot(FileHistoryDoc, BG))!.files).sort();

    await studio.conversations.send(trial, "Write the report");
    for (let tries = 0; tries < 400 && !seen.some((item) => item.tool === "output_submit"); tries++) await new Promise((done) => setTimeout(done, 25));
    await studio.harness.waitForIdle(BG);

    assert.deepEqual(seen.map((item) => [item.tool, item.error]), [["write", false], ["read", false], ["read", false], ["edit", false], ["output_submit", false]], JSON.stringify(seen));
    assert.match(seen[1]!.text, /Trial text\./, "the trial reads back what it wrote");
    assert.match(seen[2]!.text, /Use 5 bps\./, "and the user's note, as it is");
    const submitted = JSON.parse(seen[4]!.text);
    assert.deepEqual([submitted.trial, submitted.kept, submitted.would_keep.main], [true, false, "reports/momentum.md"]);

    const overlay = (path: string) => trialPath(conversationId(trial)!.toString(), path);
    assert.equal(studio.files.read(`conversations/${real}/reports/momentum.md`), null, "nothing is written in the user's folder");
    assert.equal(studio.files.read(note), "# Plan\n\nUse 5 bps.\n", "the user's note is unchanged");
    assert.equal(studio.files.read(overlay(`conversations/${real}/reports/momentum.md`)), "# Momentum\n\nTrial text.\n");
    assert.equal(studio.files.read(overlay(note)), "# Plan\n\nUse 3 bps.\n", "the edit is the trial's copy of the note");
    assert.deepEqual(Object.keys((await studio.harness.snapshot(FileHistoryDoc, BG))!.files).sort(), historyBefore, "no history of the trial's files");
    assert.deepEqual((await studio.engine.outputs({ conversation: trial })).outputs, [], "nothing in the user's Artifacts");
    assert.ok(!studio.files.list().some((file) => file.path.startsWith(TRIALS_DIRECTORY)), "no listing shows the overlay");

    // An overlay nobody has written to for a day is removed.
    const folder = join(studio.files.root, TRIALS_DIRECTORY, conversationId(trial)!.toString());
    const old = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    const touch = (path: string) => utimesSync(path, old, old);
    for (const path of [overlay(`conversations/${real}/reports/momentum.md`), overlay(note)]) touch(join(studio.files.root, path));
    for (const path of [`conversations/${real}/reports`, `conversations/${real}/notes`, `conversations/${real}`, "conversations", ""]) touch(join(folder, path));
    studio.files.sweepTrials();
    assert.ok(!existsSync(folder));
  } finally {
    await studio.close();
  }
});

test("a helper a trial calls is part of that trial: its binding, its guard, and the trial's overlay (cf on protect10)", async () => {
  let helperRead = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n")).join("\n");
    if (system.includes("You find what already exists")) {
      if (last.role === "user") return call("read", { path: "reports/draft.md" });
      helperRead = text;
      return say("The draft says: trial draft.");
    }
    if (last.role === "user" && text === "Draft and check") return call("write", { path: "reports/draft.md", content: "# Draft\n\nTrial draft.\n" });
    if (last.role === "toolResult" && last.toolName === "write") return call("subagent", { helper: "workspace_finder", task: "Read reports/draft.md and say what it holds." });
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "trial-helper");
  try {
    const real = (await studio.conversations.create("Momentum")).id;
    const trial = (await studio.conversations.create("Trial")).id;
    const native = await studio.conversations.conversation(trial);
    // As a sandbox replay runs: in the replayed turn's folder, with the sandbox guard, one candidate held, its decisions.
    await native.configure({ cwd: `conversations/${real}`, extensions: [...(await native.agent(BG)).extensions, studio.extensions.sandboxGuard] }, BG);
    await studio.harness.commit(async (tx) => void Object.assign(await tx.doc(BindingDoc, conversationId(trial)!), { trial: true, preview: "proposal-1", decisions: "approve" }), BG);

    // Straight to the conversation, as a replay submits its input: a user's turn would set the node's extensions again.
    await (await native.submit({ type: "input", content: "Draft and check", requestId: "trial-helper-1" }, BG)).wait(BG);
    await studio.harness.waitForIdle(BG);

    const run = (await studio.harness.snapshot(HelpersDoc, conversationId(trial)!, BG))!.runs[0]!;
    const child = conversationId(run.conversation)!;
    const binding = (await studio.harness.snapshot(BindingDoc, child, BG))!;
    assert.deepEqual([binding.trial, binding.overlay, binding.preview, binding.decisions], [true, String(conversationId(trial)), "proposal-1", "approve"]);
    const extensions = (await (await studio.harness.conversation(child, BG))!.agent(BG)).extensions.map((extension) => extension.name);
    assert.ok(extensions.includes("forge-sandbox"), "the helper is refused what its caller is refused");
    assert.match(helperRead, /Trial draft\./, "the helper reads what the trial wrote, from the trial's overlay");
    assert.equal(studio.files.read(`conversations/${real}/reports/draft.md`), null, "nothing is written in the user's folder");
    assert.ok(!existsSync(join(studio.files.root, TRIALS_DIRECTORY, String(child))), "the helper has no overlay of its own");
  } finally {
    await studio.close();
  }
});

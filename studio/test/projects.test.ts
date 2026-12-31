// Projects: a conversation created in a project keeps its notes in the project's folder, sees the project's
// instructions, measurement and catalog each turn, and drafts studies from its defaults. A conversation outside
// projects keeps its notes in a folder of its own and browses the workspace's catalog instead (platform design §69).

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import { Readable } from "node:stream";
import { projectNote, workspaceNote } from "../src/agent/project.ts";
import { type UnitRecord, WorkDoc } from "../src/agent/work.ts";
import type { JsonObject, OutputView } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const projectNotes = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[Project ")).map((message) => message.content as string);

test("a conversation in a project works in its folder, sees the project each turn and drafts from its defaults", async () => {
  const seen: string[] = [];
  const results: Record<string, string> = {};
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user") seen.push(projectNotes(messages).join("\n"));
    if (last.role === "user" && text.includes("note")) return call("write", { path: "notes/plan.md", content: "# Plan\nReversal first.\n" });
    if (last.role === "user" && text.includes("draft")) return call("study_draft", { objective: "Does a 5-day reversal survive costs?", auto_fields: [] });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Reversal plan", file: "notes/plan.md" });
    if (last.role === "toolResult") {
      results[last.toolName] = text;
      return say(last.isError ? "Refused." : "Done.");
    }
    return say("Hello.");
  });
  const studio = await openStudio(fixture, models, "projects");
  try {
    const prepared = (await studio.engine.call("data.prepare_example", {}, { kind: "workspace" }, "test/prepare", { test: "projects" })) as { evidence_ref: string };
    const project = await studio.engine.createProject({
      name: "Reversal line",
      description: "Short-term reversal on simulated data",
      dataset: prepared.evidence_ref,
      defaults: { sell_tax_bps: 5, price_limits: "a_share" },
      preferences: "Judge every idea after costs first.",
    });
    await assert.rejects(studio.conversations.create("Elsewhere", { project: "project-missing" }), /No active project/);

    const { id, project: belongs } = await studio.conversations.create("Reversal", { project: project.id });
    assert.equal(belongs, project.id);
    assert.equal((await studio.harness.snapshot(BindingDoc, conversationId(id)!, BG))?.project, project.id, "the host binds the project");
    await studio.conversations.send(id, "Keep a note of the plan");
    await studio.harness.waitForIdle(BG);
    assert.equal(studio.files.read(`projects/${project.id}/notes/plan.md`), "# Plan\nReversal first.\n", "a relative path lands in the project's folder");
    assert.match(seen[0]!, /^\[Project "Reversal line": Short-term reversal on simulated data/);
    assert.match(seen[0]!, /Judge every idea after costs first\./);
    assert.match(seen[0]!, /stamp duty on sells 5 bps, A-share price limits/);
    assert.match(seen[0]!, new RegExp(`Your working folder is projects/${project.id}/`));

    await studio.conversations.send(id, "Now draft a study");
    await studio.harness.waitForIdle(BG);
    assert.match(seen[1]!, /Outputs, what this project's agents produced in any of its conversations \(1\):\n- Reversal plan — Plan Reversal first\. \(output-[0-9a-f]{16}\)/, "the next turn's catalog lists the note the agent submitted");
    assert.doesNotMatch(seen[1]!, /The user's notes/, "a note the agent created is not one of the user's");
    const drafted = JSON.parse(results.study_draft ?? "{}") as { request?: { dataset: string; protocol: Record<string, unknown> } };
    assert.equal(drafted.request?.dataset, prepared.evidence_ref, "the project's dataset fills the draft");
    assert.equal(drafted.request?.protocol.sell_tax_bps, 5);
    assert.equal(drafted.request?.protocol.price_limits, "a_share");

    // Outside projects: a folder of its own and no project context.
    const loose = await studio.conversations.create("Loose");
    assert.equal(loose.project, undefined);
    await studio.conversations.send(loose.id, "Keep a note too");
    await studio.harness.waitForIdle(BG);
    assert.equal(studio.files.read(`conversations/${loose.id}/notes/plan.md`), "# Plan\nReversal first.\n");
    assert.equal(seen.at(-1), "", "no project, no project context");
    assert.equal(studio.files.list(`projects/${project.id}`).length, 1, "the other conversation's note stays out of the project");

    // Moved into the project, the conversation brings its own notes and its studies; moved out, its studies leave.
    const ran = (await studio.engine.call("study.draft", { objective: "A study the loose conversation ran", auto_fields: [], dataset: prepared.evidence_ref }, { kind: "workspace" }, "test/draft", { test: "projects" })) as { request: JsonObject };
    const study = await studio.engine.createStudy(ran.request, { kind: "studio_test", version: "1" }, "study-moved-conversation", "Moved study");
    await studio.harness.commit(async (tx) => {
      const unit: UnitRecord = { title: "Moved study", mode: "research", conversation: "999999", anchor: 0, status: "done", created: Date.now(), origin: "test", studyId: study.study_id, reported: [] };
      (await tx.doc(WorkDoc, conversationId(loose.id)!)).units.u1 = unit;
    }, BG);
    const moved = await studio.conversations.move(loose.id, project.id);
    assert.equal(moved.project, project.id);
    assert.equal(studio.files.read(`projects/${project.id}/notes/plan (2).md`), "# Plan\nReversal first.\n", "its note follows it, beside the project's note of the same name");
    assert.equal(studio.files.list(`conversations/${loose.id}`).length, 0);
    assert.deepEqual((await studio.engine.project(project.id)).studies.map((item) => item.study_id), [study.study_id], "its study joins the project");
    await studio.conversations.send(loose.id, "Keep a note once more");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.at(-1)!, /^\[Project "Reversal line"/, "the next turn works in the project");
    // The note it submitted moved with it: the same output, its main file where the note is now.
    const followed = (await studio.engine.outputs({ conversation: loose.id })).outputs.find((item) => item.body === `projects/${project.id}/notes/plan (2).md`);
    assert.equal(followed?.title, "Reversal plan");
    assert.match(seen.at(-1)!, new RegExp(`- Reversal plan — Plan Reversal first\\. \\(${followed!.id}\\)`), "and the project's catalog lists it");
    assert.doesNotMatch(seen.at(-1)!, /The user's notes/);
    await studio.conversations.move(loose.id, null);
    assert.deepEqual((await studio.engine.project(project.id)).studies, [], "moved out, its study leaves the project");
    assert.ok(studio.files.read(`projects/${project.id}/notes/plan (2).md`), "notes already in the project stay with it");
  } finally {
    await studio.close();
  }
});

test("the project context keeps to its budget and lists the latest work first", () => {
  const studies = Array.from({ length: 12 }, (_, index) => ({ study_id: `study-${index}`, title: `Idea ${index}`, objective: "x", kind: "research", state: "completed", experiments: 3, created: index, verdict: "v ".repeat(60) }));
  const outputs = {
    items: Array.from({ length: 6 }, (_, index): OutputView => ({ id: `output-${String(11 - index).padStart(16, "0")}`, title: `Idea ${11 - index}`, summary: "v ".repeat(60), state: "current", labels: ["backtested"], conversation: "11", projects: ["project-a"], source: {}, evidence: [], attachments: [{ ref: `study:study-${11 - index}`, kind: "study", id: `study-${11 - index}`, title: `Idea ${11 - index}` }], body: null, body_digest: null, versions: 1, pinned: false, created: 0, updated: 0 })),
    total: 12,
  };
  const project = { id: "project-a", name: "Line", description: "", dataset: null, defaults: {}, preferences: "", state: "active" as const, created: 0, updated: 0, studies, sources: [], datasets: [], strategies: [], experiments: 36, folders: [], placements: [] };
  const note = projectNote({ ...project, preferences: "p ".repeat(1500) }, outputs, Array.from({ length: 9 }, (_, index) => `projects/project-a/notes/${index}.md`));
  assert.ok(note.length <= 3000);
  const plain = projectNote(project, outputs, []);
  assert.match(plain, /Outputs, what this project's agents produced in any of its conversations \(12, latest 6\):\n- Idea 11 — v v/, "the latest output comes first");
  assert.match(plain, /\(output-0{14}11, measured by the platform; carries the research report “Idea 11”\)/, "what the platform measured says so, and what it carries");
  assert.match(plain, /ran 36 experiments; they count as trials/);
  assert.doesNotMatch(plain, /Studies here start from/, "no defaults, no measurement line");
  // The project's sources are not the Library (R1 on r56, finding 146).
  const bound = { ...project, sources: [{ id: "res-a", title: "A", revision: "r" }, { id: "res-b", title: "B", revision: "r" }] } as typeof project;
  assert.match(projectNote(bound, outputs, [], 5), /The Library holds 5 sources in all, 3 beyond the project's, readable here too: search with lookup for what is not listed here\.$/);
  assert.match(projectNote(bound, outputs, [], 2), /Search with lookup for what is not listed here\.$/);
});

/** Put a markdown source in the engine's Library, as an upload does. */
async function addSource(studio: Awaited<ReturnType<typeof openStudio>>, name: string, text: string) {
  const boundary = `----raqs-test-${Date.now()}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: text/markdown\r\n\r\n`),
    Buffer.from(text, "utf8"),
    Buffer.from(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="simulated"\r\n\r\ntrue\r\n--${boundary}--\r\n`),
  ]);
  const response = await studio.engine.forward("POST", "/v1/resources", { "content-type": `multipart/form-data; boundary=${boundary}`, "content-length": String(body.length) }, Readable.from(body));
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk as Buffer);
  assert.equal(response.statusCode, 200, Buffer.concat(chunks).toString());
}

test("a workspace conversation outside a project browses the Library and outputs; a study does not (§69)", async () => {
  const notes: string[] = [];
  const catalog = (messages: readonly Message[]) => messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[What this workspace holds to read]")).map((message) => message.content as string).join("\n");
  const models = scriptedModels(({ messages, last }) => {
    if (last.role === "user") notes.push(catalog(messages));
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "workspace-catalog");
  try {
    const empty = await studio.conversations.create("Before");
    await studio.conversations.send(empty.id, "What do we have?");
    await studio.harness.waitForIdle(BG);
    // Earlier tests of this file share the engine, so the workspace may already hold outputs; the source is new.
    assert.doesNotMatch(notes[0]!, /ic-weighting-sim\.md/, "not listed before it is added");
    await addSource(studio, "ic-weighting-sim.md", "# IC 加权\n多因子合成中，IC_IR 加权在样本外表现最好。\n## 风险\n权重会随因子相关性变化而失效。\n");
    const open = await studio.conversations.create("After");
    await studio.conversations.send(open.id, "Read the broker report in my library");
    await studio.harness.waitForIdle(BG);
    assert.match(notes[1]!, /Library sources \(broker reports, papers\) \(\d+(, latest \d+)?\):\n- ic-weighting-sim\.md \(simulated\) \(res-[0-9a-f]+, 2 sections\)/, "the newest source is listed first, with its id");
    assert.match(notes[1]!, /resource_outline and resource_read[\s\S]*Search with lookup for what is not listed here/);
    // The retrieval core ranks the Library as the switch says: hybrid by default, its dense path named when no model is set.
    const searched = (await studio.engine.call("resource.search", { query: "IC_IR 加权" }, { kind: "workspace" }, "test/search-hybrid", {})) as Record<string, any>;
    assert.match(searched.index, /^retrieval core, hybrid: lexical ok; dense not configured/);
    assert.ok(searched.matches.some((match: Record<string, any>) => match.title === "ic-weighting-sim.md"));
    const studied = await studio.conversations.create("A study");
    await studio.harness.commit(async (tx) => { Object.assign(await tx.doc(BindingDoc, conversationId(studied.id)!), { kind: "study", studyId: "study-test" }); }, BG);
    await studio.conversations.send(studied.id, "Go on");
    await studio.harness.waitForIdle(BG);
    assert.equal(notes[2], "", "a study reads only what it was granted");
  } finally {
    await studio.close();
  }
});

test("the workspace catalog keeps to its budget and lists the newest first", () => {
  const sources = { items: Array.from({ length: 6 }, (_, index) => ({ id: `res-${index}`, revision: "r", title: `Report ${index}`, sections: 9, summary: "s ".repeat(200) })), total: 14 };
  const outputs = { items: [] as OutputView[], total: 0 };
  const note = workspaceNote(sources, outputs);
  assert.ok(note.length <= 3000);
  assert.match(note, /^\[What this workspace holds to read\]\nLibrary sources \(broker reports, papers\) \(14, latest 6\):\n- Report 0 — navigation preview: s s/);
  assert.doesNotMatch(note, /Outputs, what agents produced/, "an empty kind is not listed");
  assert.equal(workspaceNote({ items: [], total: 0 }, outputs), "");
  const scoped = workspaceNote({ items: [{ ...sources.items[0]!, summary_coverage: { offset: 0, provided_chars: 6000, total_chars: 9000, truncated: true, basis: "section_introduction_and_headings" } }], total: 1 }, outputs);
  assert.match(scoped, /navigation preview of opening excerpt/);
  assert.match(scoped, /res-0, 9 sections/);
});

test("switch retrieval lexical ranks the Library lexically only (§69)", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "retrieval-lexical", { switches: { retrieval: "lexical" } });
  try {
    await addSource(studio, "momentum-sim.md", "# 动量\n60 日动量扣费后年化领先 1.8 个百分点。\n");
    const searched = (await studio.engine.call("resource.search", { query: "动量" }, { kind: "workspace" }, "test/search-lexical", {})) as Record<string, any>;
    assert.match(searched.index, /^retrieval core, lexical: lexical ok$/);
    assert.ok(searched.matches.length);
  } finally {
    await studio.close();
  }
});

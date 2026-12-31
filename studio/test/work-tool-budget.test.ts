// The same unit allowance covers file, engine and coordination tools, including parallel requests.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { call, calls, type Fixture, openStudio, say, scriptedModels, startEngine, withoutLoads } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

async function settled(studio: Awaited<ReturnType<typeof openStudio>>, parent: string, unit: string) {
  const end = Date.now() + 15_000;
  while ((await studio.harness.snapshot(WorkDoc, conversationId(parent)!, BG))?.units[unit]?.status === "running") {
    assert.ok(Date.now() < end, "the work unit did not settle");
    await delay(20);
  }
  await studio.harness.waitForIdle(BG);
}

test("parallel file reads cannot exceed a unit allowance and the next answer has no tools", async () => {
  let afterTools: string[] | undefined;
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, tools }) => {
    const worker = JSON.stringify(messages.filter((m) => m.role === "system")).includes("You complete one piece of work handed to you");
    if (!worker) return say("The reading result arrived.");
    if (last.role === "user") return calls(...Array.from({ length: 6 }, (_, index): [string, { path: string }] => ["read", { path: `../../notes/${index}.md` }]));
    afterTools = tools;
    return say("I read the material allowed by this task and have one unread note.");
  }), "parallel-read-budget");
  try {
    for (let index = 0; index < 6; index++) studio.files.put(`notes/${index}.md`, studio.files.store(`Existing evidence ${index}.`));
    const parent = await studio.conversations.create();
    const handle = await studio.conversations.conversation(parent.id);
    const started = await studio.extensions.work.start(studio.harness, handle, "bounded-files", {
      title: "Read existing notes", objective: "Read the existing notes.", budget: { tool_calls: 5 },
    }, BG);
    await settled(studio, parent.id, started.name);
    const id = conversationId(started.conversation)!;
    const unit = (await studio.harness.conversation(id, BG))!;
    const results = (await unit.context(BG)).messages.filter((m): m is ToolResultMessage => m.role === "toolResult" && m.toolName === "read");
    assert.equal(results.filter((m) => !m.isError).length, 5);
    assert.equal(results.filter((m) => m.isError).length, 1);
    assert.match(JSON.stringify(results.find((m) => m.isError)), /budget exhausted/);
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, id, BG))?.toolCalls, 5);
    assert.deepEqual(afterTools, [], "exhaustion lets the model deliver an answer without a futile tool loop");
  } finally { await studio.close(); }
});

test("mixed tools share one counter and an unfinished plan is reported without futile supervisor retries", async () => {
  let workerInputs = 0;
  const studio = await openStudio(fixture, scriptedModels(({ messages, last }) => {
    const worker = JSON.stringify(messages.filter((m) => m.role === "system")).includes("You complete one piece of work handed to you");
    if (!worker) return say("The incomplete handoff arrived.");
    if (last.role === "user") {
      workerInputs += 1;
      return call("plan_set", { goal: "Read evidence", steps: [{ id: "read", title: "Read and reconcile the evidence" }] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set") return calls(
      ["files_find", { query: "memo" }],
      ["read", { path: "../../notes/memo.md" }],
      ["workspace_overview", {}],
      ["work_status", {}],
    );
    return say("Partial evidence read; the reconciliation remains unfinished.");
  }), "mixed-tool-budget");
  try {
    studio.files.put("notes/memo.md", studio.files.store("Existing evidence, not yet reconciled."));
    const parent = await studio.conversations.create();
    const started = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "bounded-mixed", {
      title: "Read and reconcile", objective: "Read and reconcile existing evidence.", budget: { tool_calls: 5 },
    }, BG);
    await settled(studio, parent.id, started.name);
    const id = conversationId(started.conversation)!;
    // Loading a tool with find is not work and is not charged (§63): the work's own calls are counted.
    const results = withoutLoads((await (await studio.harness.conversation(id, BG))!.context(BG)).messages).filter((m) => m.role === "toolResult");
    assert.equal(results.length, 5, "each tool, including the engine tool, is charged exactly once");
    assert.equal(results.filter((m) => m.isError).length, 0);
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, id, BG))?.toolCalls, 5);
    assert.equal(workerInputs, 1, "no nudge can complete the remaining plan with an exhausted allowance");
    const record = (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))!.units[started.name]!;
    assert.equal(record.status, "blocked");
    assert.match(record.summary ?? "", /Partial evidence read/);
  } finally { await studio.close(); }
});

test("only a new user request can grant one bounded follow-up allowance without resetting consumed calls", async () => {
  let phase = "initial";
  const attempts = new Set<string>();
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text, tools }) => {
    const worker = JSON.stringify(messages.filter((m) => m.role === "system")).includes("You complete one piece of work handed to you");
    if (worker) {
      if (last.role === "user" && tools.length) return calls(...Array.from({ length: 6 }, (): [string, { path: string }] => ["read", { path: "../../notes/existing.md" }]));
      return say("Existing evidence inspected within the assigned allowance.");
    }
    if (last.role === "user" && text === "Start bounded work.") return call("work_start", { title: "Inspect existing evidence", objective: "Read existing evidence.", budget: { tool_calls: 5 } });
    if (last.role === "user" && text === "A new request: inspect the remaining evidence.") {
      phase = "followup";
      return calls(
        ["work_send", { unit: "u1", message: "Read the remaining existing evidence.", budget: { tool_calls: 5, wall_seconds: 60 } }],
        ["work_send", { unit: "u1", message: "Duplicate attempt to add more calls.", budget: { tool_calls: 5 } }],
      );
    }
    if (last.role === "user" && text.startsWith("[Work unit") && !attempts.has(phase)) {
      attempts.add(phase);
      return call("work_send", { unit: "u1", message: "Retry in this same user request.", budget: { tool_calls: 5 } });
    }
    if (last.role === "user" && text === "Continue without a new allowance.") {
      phase = "no-grant";
      attempts.add(phase);
      return call("work_send", { unit: "u1", message: "Explain the evidence already collected." });
    }
    return say("The original consumption remains recorded.");
  }), "bounded-followup");
  try {
    studio.files.put("notes/existing.md", studio.files.store("Existing evidence."));
    const parent = await studio.conversations.create();
    await studio.conversations.send(parent.id, "Start bounded work.");
    await studio.harness.waitForIdle(BG);
    await settled(studio, parent.id, "u1");
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))!.units.u1!;
    const id = conversationId(unit.conversation)!;
    const original = (await studio.harness.snapshot(UnitInfoDoc, id, BG))!;
    assert.equal(original.toolCalls, 5);
    assert.equal(original.maxToolCalls, 5, "retrying the original request cannot grant more");
    await studio.conversations.send(parent.id, "A new request: inspect the remaining evidence.");
    await studio.harness.waitForIdle(BG);
    await settled(studio, parent.id, "u1");
    const extended = (await studio.harness.snapshot(UnitInfoDoc, id, BG))!;
    assert.equal(extended.toolCalls, 10);
    assert.equal(extended.maxToolCalls, 10, "parallel and settled repeats cannot duplicate the new grant");
    assert.equal(extended.wallSeconds, 60);
    assert.notEqual(extended.root, original.root, "new work facts belong to the new request");
    await studio.conversations.send(parent.id, "Continue without a new allowance.");
    await studio.harness.waitForIdle(BG);
    await settled(studio, parent.id, "u1");
    const unchanged = (await studio.harness.snapshot(UnitInfoDoc, id, BG))!;
    assert.equal(unchanged.toolCalls, 10);
    assert.equal(unchanged.maxToolCalls, 10);
    const results = (await (await studio.conversations.conversation(parent.id)).context(BG)).messages.filter((m) => m.role === "toolResult");
    assert.ok(results.some((m) => m.isError && JSON.stringify(m).includes("once for a new user request")));
  } finally { await studio.close(); }
});

test("work_status says the running time each unit used and what the request's work used in all, for a budget the user set", async () => {
  let status = "";
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const worker = JSON.stringify(messages.filter((m) => m.role === "system")).includes("You complete one piece of work handed to you");
    if (worker) return say("Read the notes; nothing more to add.");
    if (last.role === "user" && text.includes("[Work unit u1")) return call("work_status", {});
    if (last.role === "user" && text.includes("Read the notes")) return call("work_start", { title: "Read the notes", objective: "Read the existing notes.", deliverable: "What they say" });
    if (last.role === "toolResult" && last.toolName === "work_status") {
      status = text;
      return say("Within budget.");
    }
    return say("Started.");
  }), "status-running-time");
  try {
    const parent = await studio.conversations.create();
    await studio.conversations.send(parent.id, "Read the notes within an hour");
    await studio.harness.waitForIdle(BG);
    await settled(studio, parent.id, "u1");
    for (const end = Date.now() + 15_000; !status && Date.now() < end; ) await delay(20);
    assert.match(status, /- u1 "Read the notes" \[done, for p1 delegate, calls \d+\/\d+, ran under a minute\]/, "the delegated step and its running time");
    assert.match(status, /\[This request's work so far \(u1\): it began under a minute ago; summed unit running intervals: under a minute \(parallel overlaps included\); its studies used 0 experiments\.\]/);
    const record = (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))!.units.u1!;
    assert.ok(record.ran && record.ran.since === undefined && record.ran.ms >= 0, "a unit that answered keeps a fixed running time");
  } finally {
    await studio.close();
  }
});

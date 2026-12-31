import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

test("a user branch keeps its selected history and independent notes without adopting the original plan or work", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Recorded.")), "fork-user");
  try {
    const { id } = await studio.conversations.create("Research choices");
    await studio.conversations.send(id, "The cost is seven basis points.");
    await studio.harness.waitForIdle(BG);
    const original = await studio.conversations.conversation(id);
    const at = (await original.context(BG)).entries.at(-1)!.id;
    await studio.conversations.send(id, "Later direction: momentum.");
    await studio.harness.waitForIdle(BG);
    studio.files.put(`conversations/${id}/notes/brief.md`, studio.files.store("Current note"));
    await studio.harness.commit(async (tx) => Object.assign(await tx.doc(PlanDoc, original.id), { revision: 3, goal: "Original plan", steps: [] }), BG);
    const branched = await studio.conversations.fork(id, Number(at));
    const branch = await studio.conversations.conversation(branched.id);
    const text = JSON.stringify((await branch.context(BG)).messages);
    assert.match(text, /seven basis points/);
    assert.doesNotMatch(text, /Later direction/);
    assert.deepEqual((await studio.harness.snapshot(WorkDoc, branch.id, BG))?.units ?? {}, {});
    assert.deepEqual((await studio.harness.snapshot(PlanDoc, branch.id, BG))!.order, [], "the branch starts with no plans");
    assert.equal((await studio.harness.snapshot(TurnDoc, branch.id, BG))!.root, "");
    await assert.rejects(studio.conversations.revert(branched.id), /There is no turn to take back/);
    const note = `conversations/${branched.id}/notes/brief.md`;
    assert.equal(studio.files.read(note), "Current note");
    studio.files.put(note, studio.files.store("Branch revision"));
    assert.equal(studio.files.read(`conversations/${id}/notes/brief.md`), "Current note");
    await studio.conversations.send(branched.id, "Explore reversal instead.");
    await studio.harness.waitForIdle(BG);
    assert.doesNotMatch(JSON.stringify((await original.context(BG)).messages), /Explore reversal/);
    assert.ok((await studio.harness.snapshot(TurnDoc, branch.id, BG))!.root.startsWith(`${branched.id}/`));
    await studio.conversations.edit(id, "Revised direction: value.");
    await studio.harness.waitForIdle(BG);
    const latest = (await original.context(BG)).entries.at(-1)!.id;
    const edited = await studio.conversations.fork(id, Number(latest));
    const editedText = JSON.stringify((await (await studio.conversations.conversation(edited.id)).context(BG)).messages);
    assert.match(editedText, /Revised direction/);
    assert.doesNotMatch(editedText, /Later direction/);
  } finally { await studio.close(); }
});

test("delegated context is optional and native forks exclude the pending dispatch call and old control state", async () => {
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    if (last.role === "user" && text === "Delegate with context") return call("work_start", { title: "Read earlier choices", objective: "Report the earlier cost choice", context: "forked" });
    if (last.role === "user" && text.startsWith("Work:")) return say(JSON.stringify(messages).includes("seven basis points") ? "Cost: seven basis points." : "Cost not provided.");
    return say("Recorded.");
  }), "fork-unit");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "The cost is seven basis points.");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Delegate with context");
    await studio.harness.waitForIdle(BG);
    const parent = await studio.conversations.conversation(id);
    // The unit's return settles on its starter's record after its own conversation goes idle.
    assert.ok((await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units.u1,
      JSON.stringify((await parent.context(BG)).messages.filter(message => message.role === "toolResult").slice(-3)));
    for (let attempt = 0; attempt < 200 && (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units.u1!.status === "running"; attempt++) await delay(10);
    const record = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units.u1!;
    assert.equal(record.status, "done");
    assert.match(record.summary!, /seven basis points/);
    const child = (await studio.harness.conversation(conversationId(record.conversation)!, BG))!;
    const info = (await studio.harness.snapshot(UnitInfoDoc, child.id, BG))!;
    assert.equal(info.execution?.context?.conversation, id);
    const inherited = (await child.context(BG)).entries.filter((entry) => entry.conversationId !== child.id);
    assert.ok(!inherited.some((entry) => entry.model?.some((message) => message.role === "assistant" && message.content.some((block) => block.type === "toolCall" && block.name === "work_start"))), "the inherited context ends before the unresolved dispatch");
    assert.equal(info.question, undefined);
    assert.equal(info.depth, 1);
    assert.deepEqual((await studio.harness.snapshot(WorkDoc, child.id, BG))?.units ?? {}, {});
    const fresh = await studio.extensions.work.start(studio.harness, parent, "fresh", { title: "Fresh read", objective: "Report the earlier cost choice" }, BG);
    for (let attempt = 0; attempt < 200 && (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[fresh.name]!.status === "running"; attempt++) await delay(10);
    assert.match((await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[fresh.name]!.summary!, /not provided/);
  } finally { await studio.close(); }
});

test("a forked unit can take up a step of its starter's plan", async () => {
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    if (last.role === "user" && text === "Plan and delegate with context") return call("plan_set", { goal: "Review the cost choice", steps: [{ id: "cost", title: "Report the earlier cost choice" }] });
    if (last.role === "toolResult" && text.includes("[Plan p1, revision 1]")) return call("work_start", { title: "Read earlier choices", objective: "Report the earlier cost choice", context: "forked", plan: "p1", step: "cost" });
    if (last.role === "user" && text.startsWith("Work:")) return say(JSON.stringify(messages).includes("seven basis points") ? "Cost: seven basis points." : "Cost not provided.");
    return say("Recorded.");
  }), "fork-step");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "The cost is seven basis points.");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Plan and delegate with context");
    await studio.harness.waitForIdle(BG);
    const parent = await studio.conversations.conversation(id);
    for (let attempt = 0; attempt < 200 && (await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units.u1?.status !== "done"; attempt++) await delay(10);
    const record = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units.u1!;
    assert.equal(record.status, "done");
    assert.match(record.summary!, /seven basis points/, "the unit inherited the earlier discussion");
    assert.deepEqual([record.plan, record.step], ["p1", "cost"]);
    assert.equal((await studio.harness.snapshot(PlanDoc, parent.id, BG))!.plans.p1!.steps[0]!.status, "running", "the step is taken up, for its starter to deliver");
    assert.deepEqual((await studio.harness.snapshot(PlanDoc, conversationId(record.conversation)!, BG))!.order, [], "the unit's own plans start empty");
  } finally { await studio.close(); }
});

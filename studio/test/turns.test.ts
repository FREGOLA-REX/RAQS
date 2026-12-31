// Turn controls: taking back the last turn, editing the last message, and starting the context over with the goal.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { cut, handoff, partsAfter, type Request } from "../src/agent/episodes.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const isUnit = (messages: readonly Message[]) =>
  messages.some((message) => message.role === "system" && Object.values(message.sections ?? {}).some((text) => String(text).includes("You complete one piece of work handed to you")));
const userTexts = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "user").map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));

test("a corrective continuation receives the reader's reason and performs the missing operation", async () => {
  const why = 'The workspace check was never performed; use workspace_overview before claiming there is no source.';
  let checked = false;
  const reminders: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter(message => message.role === 'system').flatMap(message => [typeof message.content === 'string' ? message.content : '', ...Object.values(message.sections ?? {})]).join('\n');
    if (system.includes('You read the last message an assistant wrote before it ended its turn')) return call('record_turn_end', { ended: text.includes('Workspace checked') ? 'comes_back_to_the_user' : 'stopped_early', why });
    if (last.role === 'user' && text.startsWith("[The platform's turn guard")) { reminders.push(text); return text.includes(why.replace(/\.$/,'')) ? call('workspace_overview', {}) : say('I still cannot find a source.'); }
    if (last.role === 'toolResult' && last.toolName === 'workspace_overview') { checked = true; return say('Workspace checked; the result is now available.'); }
    return say('I cannot find a source.');
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, 'turn-reason');
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, 'Check the workspace for an existing source.');
    for (let tries=0;tries<400&&!checked;tries++) await delay(25);
    await studio.harness.waitForIdle(BG);
    assert.ok(checked, 'the caller can act on the diagnosed missing operation instead of repeating its unsupported refusal');
    assert.equal(reminders.length, 1);
    assert.ok(reminders[0]!.includes(why.replace(/\.$/,'')));
  } finally { await studio.close(); }
});

test("queued follow-ups activate a new root only when consumed, while steer remains in the current root", async () => {
  for (const steer of [false, true]) {
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const roots: string[] = [];
    let first = true;
    let studio: Awaited<ReturnType<typeof openStudio>>;
    let conversation: Awaited<ReturnType<typeof studio.conversations.conversation>>;
    const models = scriptedModels(async () => {
      roots.push((await studio.harness.snapshot(TurnDoc, conversation.id, BG))!.root);
      if (first) {
        first = false;
        entered();
        await blocked;
        return steer ? call("workspace_overview", {}) : say("First reply");
      }
      return say("Second reply");
    });
    studio = await openStudio(fixture, models, steer ? "steer-root" : "queued-root");
    try {
      const { id } = await studio.conversations.create();
      conversation = await studio.conversations.conversation(id);
      await studio.conversations.send(id, "First request", { requestId: "first" });
      await started;
      await studio.conversations.send(id, "Second instruction", { requestId: "second", steer });
      assert.equal((await studio.harness.snapshot(TurnDoc, conversation.id, BG))?.root, `${id}/first`, "queued input does not relabel active work");
      release();
      await studio.harness.waitForIdle(BG);
      assert.deepEqual([...new Set(roots)], steer ? [`${id}/first`] : [`${id}/first`, `${id}/second`]);
    } finally {
      release();
      await studio.close();
    }
  }
});

test("taking back a turn cancels its units, removes the plan it made while an earlier plan stays, and hides the turn from the model", async () => {
  const requests: Message[][] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (isUnit(messages)) return last.role === "user" ? call("ask_user", { question: "Which universe?", options: ["A", "B"], recommended: "A", why: "Wider" }) : say("waiting");
    requests.push([...messages]);
    if (last.role === "user" && text.includes("plan the data")) return call("plan_set", { goal: "Data", steps: [{ id: "data", title: "Check the data" }] });
    if (last.role === "user" && text.includes("plan the reading")) return call("plan_set", { goal: "Read", steps: [{ id: "read", title: "Read the note" }] });
    if (last.role === "toolResult" && text.includes("[Plan p2, revision 1]")) return call("work_start", { title: "Reader", objective: "Read.", plan: "p2", step: "read" });
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "revert");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "plan the data");
    await studio.harness.waitForIdle(BG);
    const earlier = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    await studio.conversations.send(id, "plan the reading");
    const conversation = await studio.conversations.conversation(id);
    for (let tries = 0; tries < 400; tries++) {
      if ((await studio.harness.snapshot(WorkDoc, conversation.id, BG))?.units.u1?.status === "waiting_input") break;
      await delay(25);
    }
    assert.equal((await studio.harness.snapshot(PlanDoc, conversation.id, BG))?.plans.p2?.steps.length, 1);
    assert.ok((await studio.harness.snapshot(WorkDoc, conversation.id, BG))?.units.u1, JSON.stringify((await conversation.context(BG)).messages));

    const result = await studio.conversations.revert(id);
    assert.deepEqual(result.units, ["u1"]);
    assert.equal((await studio.harness.snapshot(WorkDoc, conversation.id, BG))?.units.u1?.status, "discarded");
    const plans = (await studio.harness.snapshot(PlanDoc, conversation.id, BG))!;
    assert.deepEqual([plans.order, plans.plans.p1, plans.next], [["p1"], earlier, 3], "the plan the turn made is gone, the earlier one is as it was, and its id is not reused");
    const view = await conversation.context(BG);
    assert.deepEqual(userTexts(view.messages), ["plan the data"], "the turn is gone from the model's context");
    assert.ok(view.entries.some((entry) => entry.kind === "raqs.revert"));

    await studio.conversations.send(id, "what next?");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(userTexts(requests.at(-1)!), ["plan the data", "what next?"]);
    await assert.rejects(studio.extensions.work.send(studio.harness, conversation, "u1", "A", false, BG), /discarded/);
  } finally {
    await studio.close();
  }
});

test("taking back a turn that revised a plan restores that plan and stops only the work that turn started on it", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    if (isUnit(messages)) return last.role === "user" ? call("ask_user", { question: "Which page?" }) : say("waiting");
    if (last.role === "user" && text.includes("plan the reading")) return call("plan_set", { goal: "Read", steps: [{ id: "a", title: "Read the note" }, { id: "b", title: "Write it up", depends_on: ["a"] }] });
    if (last.role === "user" && text.includes("add a summary")) return call("plan_set", { plan: "p1", why: "Add the requested summary of sources.", goal: "Read", steps: [{ id: "a", title: "Read the note" }, { id: "b", title: "Write it up", depends_on: ["a"] }, { id: "c", title: "Summarize the sources" }] });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("work_start", { title: "Reader", objective: "Read.", plan: "p1", step: "a" });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 2]")) return call("work_start", { title: "Summarizer", objective: "Summarize.", plan: "p1", step: "c" });
    return say("ok");
  });
  const studio = await openStudio(fixture, models, "revert-revision");
  try {
    const { id } = await studio.conversations.create();
    const conversation = await studio.conversations.conversation(id);
    const unit = async (name: string) => (await studio.harness.snapshot(WorkDoc, conversation.id, BG))?.units[name]?.status;
    const waiting = async (name: string) => { for (let tries = 0; tries < 400 && (await unit(name)) !== "waiting_input"; tries++) await delay(25); };
    await studio.conversations.send(id, "plan the reading");
    await waiting("u1");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "add a summary step");
    await waiting("u2");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual((await studio.harness.snapshot(PlanDoc, conversation.id, BG))!.plans.p1!.steps.map((step) => step.id), ["a", "b", "c"]);

    const result = await studio.conversations.revert(id);
    assert.deepEqual(result.units, ["u2"], "only the work the revising turn started is taken back");
    assert.equal(await unit("u2"), "discarded");
    assert.equal(await unit("u1"), "waiting_input", "work an earlier turn started on the same plan goes on");
    const plan = (await studio.harness.snapshot(PlanDoc, conversation.id, BG))!.plans.p1!;
    assert.deepEqual([plan.steps.map((step) => [step.id, step.status]), plan.revision], [[["a", "running"], ["b", "pending"]], 3], "the plan as it stood, at a newer revision");
    await studio.extensions.work.send(studio.harness, conversation, "u1", "Page 3.", false, BG, (await studio.harness.snapshot(UnitInfoDoc, conversationId((await studio.harness.snapshot(WorkDoc, conversation.id, BG))!.units.u1!.conversation)!, BG))?.question?.id);
  } finally {
    await studio.close();
  }
});

test("editing the last message replaces it in the model's context", async () => {
  const models = scriptedModels(({ last }) => say(`echo ${typeof last.content === "string" ? last.content : JSON.stringify(last.content)}`));
  const studio = await openStudio(fixture, models, "edit");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "momentum, 20 days");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.edit(id, "momentum, 60 days");
    await studio.harness.waitForIdle(BG);
    const view = await (await studio.conversations.conversation(id)).context(BG);
    assert.deepEqual(userTexts(view.messages), ["momentum, 60 days"]);
    const answers = view.messages.filter((message) => message.role === "assistant");
    assert.equal(answers.length, 1);
  } finally {
    await studio.close();
  }
});

test("with episodes off, starting over keeps the goal and later instructions as facts and drops the earlier context", async () => {
  const models = scriptedModels(() => say("working on it"));
  const studio = await openStudio(fixture, models, "restart", { switches: { episodes: "off" } });
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Test 20-day momentum on CSI300");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Use weekly rebalancing");
    await studio.harness.waitForIdle(BG);
    const { handoff } = await studio.conversations.restart(id);
    await studio.harness.waitForIdle(BG);
    assert.match(handoff, /goal, in their words: "Test 20-day momentum on CSI300"/);
    assert.match(handoff, /- "Use weekly rebalancing"/);
    const view = await (await studio.conversations.conversation(id)).context(BG);
    assert.ok(!view.messages.some((message) => message.role === "assistant"), "earlier answers are not in the new context");
    assert.match(userTexts(view.messages).join("\n"), /cleared at the user's request/);
  } finally {
    await studio.close();
  }
});


test("starting over keeps the earlier parts verbatim and the part that went off track as the user's words, each readable again (§70)", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");
    // The documents model's reading: the second request starts a new topic.
    if (system.includes("say where its topics change")) return say('{"starts": [1], "topics": {"0": "Momentum on the CSI 300", "1": "Low volatility in bull markets"}}');
    if (last.role === "user" && text.includes("Test 20-day momentum")) return say("20-day momentum on the CSI 300: IC 0.04, net 6.1% a year after costs.");
    if (last.role === "user" && text.includes("Now low volatility")) return say("I'll reverse the sign of every factor first.");
    if (last.role === "toolResult" && last.toolName === "episode_read") return say("Read it.");
    if (last.role === "user" && text.includes("What did the momentum part find")) return call("episode_read", { id: "e1" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "restart-parts");
  try {
    const { id, uid } = await studio.conversations.create();
    await studio.conversations.send(id, "Test 20-day momentum on the CSI 300");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Now low volatility in bull markets");
    await studio.harness.waitForIdle(BG);
    const { handoff } = await studio.conversations.restart(id);
    assert.match(handoff, /## Earlier part e1: Momentum on the CSI 300\nUser: Test 20-day momentum on the CSI 300\nAnswer: 20-day momentum on the CSI 300: IC 0\.04, net 6\.1% a year after costs\./, "an earlier part, verbatim");
    assert.match(handoff, /## The part that went off track \(e2\): Low volatility in bull markets\nUser: Now low volatility in bull markets$/m, "the part gone wrong keeps the user's words");
    assert.doesNotMatch(handoff, /reverse the sign/, "none of its reasoning is carried on");
    assert.match(handoff, /The restart does not let a plan go on by itself: check what is running and what was delivered first\.$/);
    const view = await (await studio.conversations.conversation(id)).context(BG);
    assert.ok(!view.messages.some((message) => message.role === "assistant"));
    // The parts stay readable: by id, and found by what they were about.
    await studio.conversations.send(id, "What did the momentum part find?");
    await studio.harness.waitForIdle(BG);
    const read = (await (await studio.conversations.conversation(id)).context(BG)).messages.find((message) => message.role === "toolResult" && message.toolName === "episode_read");
    assert.match(JSON.stringify(read?.role === "toolResult" ? read.content : ""), /Part e1: Momentum on the CSI 300.*IC 0\.04/);
    const found = await studio.engine.searchEpisodes(id, "low volatility bull market", undefined, uid);
    assert.deepEqual(found.parts.map((part) => [part.id, part.wrong ?? false]), [["e2", true]]);
  } finally {
    await studio.close();
  }
});


test("a request that made a new plan starts a part; the reading places the rest, and a failed reading keeps the plan marks only (§70)", () => {
  const request = (said: string, plan = false): Request => ({ root: said, said, answer: `answer to ${said}`, plan, entry: said, at: 0 });
  const requests = [request("Test momentum"), request("Use weekly rebalancing"), request("Compare value and quality", true), request("Now crowding")];
  assert.deepEqual(cut(requests).map((part) => [part.start, part.end]), [[0, 1], [2, 3]], "without a reading, the new plan alone starts a part");
  const read = cut(requests, { starts: new Set([3]), topics: new Map([[0, "Momentum"], [2, "Value against quality"], [3, "Crowding"]]) });
  assert.deepEqual(read.map((part) => [part.start, part.end, part.topic]), [[0, 1, "Momentum"], [2, 2, "Value against quality"], [3, 3, "Crowding"]]);
  const parts = partsAfter([], requests, read);
  assert.deepEqual(parts.map((part) => [part.id, part.wrong ?? false]), [["e1", false], ["e2", false], ["e3", true]]);
  assert.doesNotMatch(parts[2]!.text, /answer to/, "the part gone wrong keeps the user's words only");
  // Past the budget the oldest are named, to read again; the newest earlier part stays whole.
  // Stored originals are complete; prompt previews keep the existing 2,000/3,000 bounds, so four previews pass 16,000.
  const big = (letter: string) => ({ ...request(letter.repeat(9000)), answer: letter.repeat(9000) });
  const long = partsAfter([], [big("w"), big("x"), big("y"), big("v"), request("z")], ["First", "Second", "Third", "Fourth", "Fifth"].map((topic, index) => ({ start: index, end: index, topic })));
  const text = handoff(long, []);
  assert.match(text, /Earlier part e1, "First": read it with episode_read/);
  assert.match(text, /## Earlier part e2: Second[\s\S]*## Earlier part e4: Fourth[\s\S]*## The part that went off track \(e5\): Fifth/, "the newest kept, shown oldest first");
});

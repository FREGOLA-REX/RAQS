// Plan mode (platform design §191.6): in a conversation set to plan, the host lets through only reads, the plan itself,
// drafts and asking; a plan is put to the user with the platform's three options, and the option chosen sets the mode
// it runs in, in the commit that records the answer. The user's own words keep Plan.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { EngineError } from "../src/engine/client.ts";
import { startGateway } from "../src/http/server.ts";
import { planAllows } from "../src/agent/modes.ts";
import { conversationId, ConversationsDoc } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { UnitInfoDoc } from "../src/agent/work.ts";
import { decisionMode, PLAN_ANSWERS, planAnswerMode } from "../src/shared/decisions.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

async function until(check: () => Promise<boolean>, what: string, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await delay(50);
  }
}

const systemText = (messages: readonly Message[]) =>
  messages.flatMap((message) => (message.role !== "system" ? [] : [typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""), ...Object.values(message.sections ?? {}).filter((value): value is string => typeof value === "string")])).join("\n");

const SAVE = { scope: "user", kind: "preference", text: "Use 5 bp commission for SSE 50 studies.", quote: "use 5 bp commission" };

test("Plan lets reads, the plan, drafts and asking through, and holds the rest; an unknown tool is held", () => {
  for (const tool of ["read", "lookup", "output_read", "work_status", "plan_set", "plan_make", "ask_user", "present", "workspace_overview", "study_draft", "resource_search"]) assert.ok(planAllows(tool), tool);
  for (const tool of ["work_start", "team_start", "write", "edit", "memory_save", "output_submit", "plan_control", "connector_call", "study_evaluate", "data_fetch", "schedule_set", "some_new_tool"]) assert.ok(!planAllows(tool), tool);
  assert.equal(decisionMode("plan"), "plan");
  assert.deepEqual(PLAN_ANSWERS.map((item) => [item.option, planAnswerMode(` ${item.option} `)]), [["Run on Auto", "auto"], ["Run, asking before key steps", "approve"], ["Keep planning", "plan"]]);
  assert.equal(planAnswerMode("Run it, but on 60 days"), "plan", "the user's own words keep Plan");
});

test("a Plan conversation is held from lasting changes, puts its plan with the platform's options, and runs it on the mode chosen", async () => {
  const results: string[] = [];
  const notes: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "toolResult") results.push(`${last.toolName}: ${text}`);
    if (last.role === "user") notes.push(systemText(messages));
    if (last.role === "user" && text === "Test 20-day momentum after costs") return call("memory_save", SAVE);
    if (last.role === "toolResult" && last.toolName === "memory_save" && text.includes("Plan mode: memory_save")) return call("plan_set", { goal: "Test 20-day momentum after costs", steps: [{ id: "measure", title: "Measure the costed baseline" }] });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("ask_user", { question: text.includes("revision 2") ? "The revised plan: two studies, 18 experiments." : "The plan is ready: one costed baseline study, 12 experiments.", plan: "p1", options: ["Go", "Stop"], recommended: "Go", why: "mine" });
    if (last.role === "user" && text.includes("Keep planning")) return call("plan_set", { plan: "p1", why: "Include the requested 60-day comparison.", goal: "Test 20-day momentum after costs", steps: [{ id: "measure", title: "Measure the costed baseline" }, { id: "sixty", title: "Measure a 60-day variant" }] });
    if (last.role === "user" && text.includes("Run on Auto")) return call("memory_save", SAVE);
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "plan-mode");
  const gateway = await startGateway(studio, { port: 0 });
  const api = async (path: string, method: string, body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${gateway.port}${path}`, { method, headers: { "x-raqs-token": gateway.token, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: response.status === 204 ? {} : ((await response.json().catch(() => ({}))) as Record<string, unknown>) };
  };
  const mode = async (id: string) => (await studio.harness.snapshot(ConversationsDoc, BG))?.items[id]?.decisions;
  try {
    const { id, uid } = await studio.conversations.create();
    assert.equal((await api(`/api/conversations/${id}`, "PATCH", { decisions: "plan" })).status < 300, true, "PATCH takes plan");
    assert.equal(await mode(id), "plan");
    assert.equal((await api(`/api/conversations/${id}`, "PATCH", { decisions: "planning" })).status, 400, "an unknown mode is refused");

    await studio.conversations.send(id, "Test 20-day momentum after costs");
    await until(async () => (await api(`/api/conversations/${id}/work`, "GET")).body.question !== null, "the plan question");
    assert.match(notes[0]!, /This conversation is in Plan mode: work out a research plan with the user and spend nothing/);
    assert.match(results.find((line) => line.startsWith("memory_save"))!, /Tool call blocked: Plan mode: memory_save would start work or change something lasting, so it is not run\./);
    const question = (await api(`/api/conversations/${id}/work`, "GET")).body.question as Record<string, unknown>;
    assert.deepEqual(question.options, PLAN_ANSWERS.map((item) => item.option), "the platform's options, not the model's");
    assert.equal(question.plan, "p1");
    assert.equal(question.recommended, undefined, "in Plan the user always chooses");

    // "Keep planning" keeps Plan: the agent revises the same plan and puts it again.
    await studio.conversations.send(id, "Keep planning", { question: question.id as number });
    await until(async () => ((await api(`/api/conversations/${id}/work`, "GET")).body.question as { text?: string } | null)?.text === "The revised plan: two studies, 18 experiments.", "the revised plan put again");
    assert.equal(await mode(id), "plan");
    const again = (await api(`/api/conversations/${id}/work`, "GET")).body.question as Record<string, unknown>;
    assert.deepEqual(again.options, PLAN_ANSWERS.map((item) => item.option));

    // "Run on Auto": the mode is Auto in the commit that records the answer, and the same request runs the held step.
    const before = results.length;
    await studio.conversations.send(id, "Run on Auto", { question: again.id as number });
    assert.equal(await mode(id), "auto", "set with the answer");
    const fence = await studio.engine.getConversationFence(uid!);
    assert.equal(fence.decisions, "auto");
    assert.equal(fence.applied_seq, fence.control_seq);
    await until(async () => results.slice(before).some((line) => line.startsWith("memory_save")), "the step run under Auto");
    assert.doesNotMatch(results.slice(before).find((line) => line.startsWith("memory_save"))!, /Plan mode/, "no longer held");
    assert.match(notes.at(-1)!, /This conversation runs on Auto/);
  } finally {
    await gateway.close();
    await studio.close();
  }
});

test("an old plan card arms the Engine before its answer enters Plan, including through a task reference", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Draft a plan") return call("plan_set", {
      goal: "Read one source", steps: [{ id: "read", title: "Read the source" }],
    });
    if (last.role === "user" && text === "Revise the plan") return call("plan_set", {
      plan: "p1", why: "Changed the evidence window.", goal: "Read one source",
      steps: [{ id: "read", title: "Read the revised source" }],
    });
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("ask_user", { plan: "p1", question: "Proceed?" });
    return say("Ready.");
  });
  const studio = await openStudio(fixture, models, "plan-answer-prearm", { switches: { turn_end_reading: "off" } });
  const original = studio.engine.setConversationFence.bind(studio.engine);
  try {
    for (const route of ["conversation", "task", "stale"] as const) {
      const { id, uid } = await studio.conversations.create();
      const cutoff = "My research briefs always begin with the cutoff date.";
      await studio.conversations.send(id, cutoff);
      await studio.harness.waitForIdle(BG);
      const conversation = await studio.conversations.conversation(id);
      const source = (await conversation.context(BG)).entries.find(entry => entry.kind === "raqs.user")!;
      const root = (source.data as { root: string }).root;
      await studio.conversations.update(id, { decisions: "plan" });
      await studio.conversations.send(id, "Draft a plan");
      await studio.harness.waitForIdle(BG);
      const question = (await studio.harness.snapshot(UnitInfoDoc, conversation.id, BG))!.question!;
      await studio.conversations.update(id, { decisions: "auto" });
      const fence = await studio.engine.getConversationFence(uid!);
      const armed = Promise.withResolvers<void>();
      const continueAnswer = Promise.withResolvers<void>();
      studio.engine.setConversationFence = async (key, body) => {
        const result = await original(key, body);
        if (key === uid && body.decisions === "plan" && !body.transitions) {
          armed.resolve();
          await continueAnswer.promise;
        }
        return result;
      };
      const answer = studio.conversations.send(id, "Revise it to cover a 60-day window.", {
        question: question.id,
        ...(route === "task" ? { reference: { task: "p1", step: "read", path: [] } } : {}),
      });
      try {
        await Promise.race([armed.promise, answer.then(() => { throw new Error("Plan answer committed without pre-arming"); })]);
        assert.equal((await studio.harness.snapshot(ConversationsDoc, BG))?.items[id]?.decisions, "auto");
        assert.equal((await studio.harness.snapshot(UnitInfoDoc, conversation.id, BG))?.question?.answered, false);
        await studio.conversations.reconcileConversationFence(id);
        assert.equal((await studio.engine.getConversationFence(uid!)).decisions, "plan");
        await assert.rejects(studio.engine.saveMemory({
          scope: "user", owner: "", kind: "preference", text: "Research briefs begin with the cutoff date.",
          source: { conversation: uid!, entry: Number(source.id), root, quote: cutoff, origin: "memory_backfill",
            source_key: `${uid}:${source.id}:${root}`, mode_revision: fence.revision, source_epoch: fence.source_epoch },
        }), (error: unknown) => error instanceof EngineError && error.code === "memory_plan_mode");
        if (route === "stale") {
          await studio.conversations.send(id, "Revise the plan");
          await studio.harness.waitForIdle(BG);
          const rejected = assert.rejects(answer, /question changed|plan changed/i);
          continueAnswer.resolve();
          await rejected;
          const recovered = await studio.engine.getConversationFence(uid!);
          assert.equal(recovered.decisions, "auto");
          assert.equal(recovered.control_seq, recovered.applied_seq);
          continue;
        }
      } finally {
        continueAnswer.resolve();
        await answer.catch(() => undefined);
        studio.engine.setConversationFence = original;
      }
      await answer;
      await studio.harness.waitForIdle(BG);
      const settled = await studio.engine.getConversationFence(uid!);
      assert.equal(settled.decisions, "plan");
      assert.equal(settled.applied_seq, settled.control_seq);
    }
  } finally {
    studio.engine.setConversationFence = original;
    await studio.close();
  }
});

test("Ask first points an unscoped Plan approval to the exact step and records that scope", async () => {
  const results: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "toolResult") results.push(`${last.toolName}: ${text}`);
    if (last.role === "user" && text === "Prepare the plan") return call("plan_set", { goal: "Read the evidence", steps: [{ id: "read", title: "Read the evidence", check: "Confirm the scope" }] });
    if (last.role === "user" && text === "Put a plan") return call("ask_user", { question: "Ready?", plan: "p1" });
    if (last.role === "user" && text === "Put a step") return call("ask_user", { question: "Read the evidence?", plan: "p1", step: "read" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "plan-mode-refusals");
  try {
    const askFirst = await studio.conversations.create();
    const id = conversationId(askFirst.id)!;
    await studio.conversations.update(askFirst.id, { decisions: "approve" });
    await studio.conversations.send(askFirst.id, "Prepare the plan");
    await until(async () => !!(await studio.harness.snapshot(PlanDoc, id, BG))?.plans.p1, "the stored Plan");
    await studio.conversations.send(askFirst.id, "Put a plan");
    await until(async () => results.some((line) => line.includes("Ask first approves a specific step")), "the scope correction under Ask first");
    assert.match(results.find((line) => line.includes("Ask first approves a specific step"))!, /Use plan "p1" and the step ID/);
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, id, BG))?.question, undefined);
    const owner = await studio.conversations.conversation(askFirst.id);
    await assert.rejects(studio.extensions.work.start(studio.harness, owner, "no-unscoped-approval", { plan: "p1", step: "read", title: "Read", objective: "Read the evidence" }, BG), /Use ask_user with plan "p1" and step "read"/);
    await studio.conversations.send(askFirst.id, "Put a step");
    await until(async () => !!(await studio.harness.snapshot(UnitInfoDoc, id, BG))?.question, "the scoped question");
    const question = (await studio.harness.snapshot(UnitInfoDoc, id, BG))!.question!;
    assert.deepEqual([question.plan, question.planRevision, question.planStep, question.options], ["p1", 1, "read", ["Go ahead", "Change the settings"]]);
    await studio.conversations.send(askFirst.id, "Go ahead", { question: question.id });
    assert.deepEqual((await studio.harness.snapshot(PlanDoc, id, BG))?.plans.p1?.stepApprovals, { read: 1 });
    const planned = await studio.conversations.create();
    await studio.conversations.update(planned.id, { decisions: "plan" });
    await studio.conversations.send(planned.id, "Put a plan");
    await until(async () => results.some((line) => line.includes("There is no plan p1 to put in this conversation")), "the refusal without a plan");
  } finally {
    await studio.close();
  }
});

test("the ending inspector receives captured Plan-mode records, including a choice for an earlier plan, without forcing every explanation to create a plan", async () => {
  const readings: { input: string; system: string }[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You read the last message an assistant wrote")) {
      readings.push({ input: String(last.content), system });
      // This checks host facts and routing, not the semantic accuracy of a scripted verdict.
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Controlled inspection capture." });
    }
    if (last.role === "user" && text === "Prepare the stored plan") {
      return call("plan_set", { goal: "Read existing data", steps: [{ id: "read", title: "Read the available data", assignee: { kind: "general" } }] });
    }
    if (last.role === "user" && text === "Put the stored plan") return call("ask_user", { plan: "p1", question: "Review the stored data-reading plan before it runs." });
    return say("Plan mode prepares work; it does not start the planned research before the user chooses.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "plan-ending-facts");
  try {
    const made = await studio.conversations.create();
    const id = conversationId(made.id)!;
    const ask = async (text: string, question?: number) => {
      const before = readings.length;
      await studio.conversations.send(made.id, text, question === undefined ? {} : { question });
      await until(async () => readings.length > before && !studio.extensions.turnEnd.reading(id), "captured ending inspection");
      assert.equal(readings.length, before + 1, "a controlled explanation does not force a planning loop");
      return readings.at(-1)!;
    };
    const state = (reading: { input: string }) => {
      const encoded = /^Host Plan-mode state: (.+)$/m.exec(reading.input)?.[1];
      return encoded ? JSON.parse(encoded) as { plans: { id: string; revision: number; currentRequest: boolean }[]; question: { plan: string; answered: boolean } | null } : undefined;
    };
    await studio.conversations.update(made.id, { decisions: "plan" });
    const explanation = await ask("Explain the mode");
    assert.deepEqual(state(explanation), { plans: [], question: null });
    assert.equal((await studio.harness.snapshot(PlanDoc, id, BG))?.order.length ?? 0, 0);
    const prepared = await ask("Prepare the stored plan");
    assert.equal(state(prepared)?.plans[0]?.id, "p1");
    assert.equal(state(prepared)?.plans[0]?.revision, 1);
    assert.equal(state(prepared)?.plans[0]?.currentRequest, true);
    assert.equal(state(prepared)?.question, null);
    await studio.conversations.update(made.id, { decisions: "auto" });
    assert.equal(state(await ask("Explain the mode again")), undefined, "ordinary inspection has no Plan-mode requirement");
    await studio.conversations.update(made.id, { decisions: "plan" });
    const beforeQuestion = readings.length;
    await studio.conversations.send(made.id, "Put the stored plan");
    await until(async () => (await studio.harness.snapshot(UnitInfoDoc, id, BG))?.question?.plan === "p1", "the actual plan question");
    await studio.harness.waitForIdle(BG);
    const question = (await studio.harness.snapshot(UnitInfoDoc, id, BG))!.question!;
    assert.equal(question.answered, false);
    assert.equal(readings.length, beforeQuestion, "ask_user terminates its tool round without manufacturing another assistant ending");
    const put = state(await ask("Explain the mode before I decide", question.id));
    assert.equal(put?.plans[0]?.id, "p1", "the question's referenced plan remains relevant across requests");
    assert.equal(put?.plans[0]?.currentRequest, false);
    assert.deepEqual(put?.question, { plan: "p1", answered: true });
  } finally { await studio.close(); }
});

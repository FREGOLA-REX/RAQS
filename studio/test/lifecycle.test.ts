// Lifecycle semantics of work units: human input, plan revision, pause/resume and restart.

import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { PlanDoc, renderInputs } from "../src/agent/plan.ts";
import { judgeTrace } from "../src/agent/trace.ts";
import { STILL_STOPPED, TURN_END } from "../src/agent/guard.ts";
import { UnitInfoDoc, type UnitRecord, type UnitStatus, WorkDoc } from "../src/agent/work.ts";
import type { Studio } from "../src/studio.ts";
import { call, calls, type Fixture, inspectionEvidence, openStudio, say, type Script, scriptedModels, startEngine, transcript } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

type Actor = "copilot" | "study" | "task";


function actorOf(messages: readonly Message[]): Actor {
  const system = messages
    .filter((message) => message.role === "system")
    .flatMap((message) => Object.values(message.sections ?? {}))
    .join("\n");
  if (system.includes("You run one admitted quantitative study")) return "study";
  if (system.includes("You complete one piece of work handed to you")) return "task";
  return "copilot";
}

const json = (message: Message | undefined): Record<string, any> => {
  if (!message || message.role !== "toolResult") return {};
  const text = (message.content[0] as { text: string }).text;
  return text.startsWith("{") ? JSON.parse(text) : {};
};

function byActor(scripts: Record<Actor, Script>): Script {
  return (request) => scripts[actorOf(request.messages)](request);
}

/** `state` describes what was seen instead, for a timeout that says where it stopped. */
async function until(check: () => Promise<boolean>, what: string, ms = 60_000, state?: () => Promise<unknown>): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${state ? `; seen: ${JSON.stringify(await state())}` : ""}`);
    await delay(50);
  }
}

async function unitStatus(studio: Studio, copilot: string, name: string): Promise<UnitStatus | undefined> {
  return (await studio.harness.snapshot(WorkDoc, conversationId(copilot)!, BG))?.units[name]?.status;
}

async function copilotMessages(studio: Studio, id: string): Promise<Message[]> {
  return [...(await (await studio.conversations.conversation(id)).context(BG)).messages];
}

const reportsOf = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes("[Work unit"));

const studyStart = (messages: readonly Message[], last: Message, text: string) => {
  if (last.role === "toolResult" && text.includes("synthetic-pit-research-market") && !text.includes('"request"'))
    return call("study_draft", { objective: "Momentum IC.", dataset: json(last).id, auto_fields: [], budget: { experiments: 2 } });
  if (last.role === "toolResult" && text.includes('"prepared_by_agent"'))
    return call("work_start", { title: "Momentum", research: true, objective: "Measure momentum IC.", study_draft: json(last).draft_id });
  return undefined;
};

test("a unit asks the user, the copilot relays the answer and the unit finishes", async () => {
  const models = scriptedModels(
    byActor({
      copilot: ({ last, text }) => {
        if (last.role === "user" && text.includes("waiting_input")) return call("work_send", { unit: "u1", message: "CSI300" });
        if (last.role === "user" && text.includes('"Reader" done')) return say("Done.");
        if (last.role === "user") return call("work_start", { title: "Reader", objective: "Read the note." });
        return say("ok");
      },
      task: ({ last, text }) => {
        if (last.role === "user" && text.includes("Answer to your question")) return say("Done with CSI300.");
        if (last.role === "user") return call("ask_user", { question: "Which universe?", options: ["CSI300", "CSI500"], recommended: "CSI300", why: "The broader liquid universe" });
        return say("waiting");
      },
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "ask");
  try {
    const { id } = await studio.conversations.create();
    // A question waits for the user only when the conversation asks for approval (§191); Auto, the default, takes its recommendation.
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Please read the document");
    await until(async () => (await unitStatus(studio, id, "u1")) === "done", "unit done");
    await studio.harness.waitForIdle(BG);
    const messages = await copilotMessages(studio, id);
    const reports = reportsOf(messages).map((message) => JSON.stringify(message.content));
    assert.equal(reports.length, 2, transcript(messages));
    assert.match(reports[0]!, /waiting_input[\s\S]*Which universe\?[\s\S]*CSI300 \/ CSI500/);
    assert.match(reports[1]!, /done[\s\S]*Done with CSI300/);
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, BG);
    assert.equal(info?.question?.answered, true);
  } finally {
    await studio.close();
  }
});

test("a stale or duplicate question answer cannot resume different work", async () => {
  const models = scriptedModels(byActor({
    copilot: ({ last, text }) => last.role === "user" && text === "Start the questions" ? call("work_start", { title: "Reader", objective: "Ask for the two missing choices." }) : say("Waiting for your answer."),
    task: ({ last, text }) => {
      if (last.role !== "user") return say("waiting");
      if (text.includes('Answer to your question "Which market?"')) return call("ask_user", { question: "Which cost?" });
      if (text.includes('Answer to your question "Which cost?"')) return say("Finished with the user's market and cost.");
      return call("ask_user", { question: "Which market?" });
    },
    study: () => say("unused"),
  }));
  const studio = await openStudio(fixture, models, "question-identity");
  try {
    const { id } = await studio.conversations.create();
    const conversation = await studio.conversations.conversation(id);
    await studio.conversations.send(id, "Start the questions");
    await until(async () => await unitStatus(studio, id, "u1") === "waiting_input", "first question");
    await assert.rejects(studio.extensions.work.send(studio.harness, conversation, "u1", "Wrong", false, BG, 99), /question changed/);
    await studio.extensions.work.send(studio.harness, conversation, "u1", "CSI300", false, BG, 1);
    await until(async () => await unitStatus(studio, id, "u1") === "waiting_input", "second question");
    await assert.rejects(studio.extensions.work.send(studio.harness, conversation, "u1", "Old answer", false, BG, 1), /question changed/);
    await studio.extensions.work.send(studio.harness, conversation, "u1", "7 bps", false, BG, 2);
    await until(async () => await unitStatus(studio, id, "u1") === "done", "questions completed");
    await assert.rejects(studio.extensions.work.send(studio.harness, conversation, "u1", "Duplicate", false, BG, 2), /already answered/);
  } finally { await studio.close(); }
});

test("revising a plan step stops the unit serving it and discards its result, only when the revision names it in restart", async () => {
  let revised = false;
  let refusal = "";
  const models = scriptedModels(
    byActor({
      copilot: ({ last, text }) => {
        // Changing the deliverable while work is active requires an explicit restart.
        if (last.role === "user" && text.includes("waiting_input")) return call("plan_set", { plan: "p1", why: "Request page-level quotations from source A.", goal: "Read", steps: [{ id: "read", title: "Read source A, carefully", deliverable: "Every quotation from source A with its page" }] });
        if (last.role === "toolResult" && last.toolName === "plan_set" && last.isError) {
          refusal = text;
          revised = true;
          return call("plan_set", { plan: "p1", why: "Switch to source B as requested.", goal: "Read", steps: [{ id: "read", title: "Read source B instead", deliverable: "A page-cited reading of source B" }], restart: ["read"] });
        }
        if (last.role === "toolResult" && last.toolName === "plan_set" && text.includes("Restarted: read")) return say(text);
        if (last.role === "user") return call("plan_set", { goal: "Read", steps: [{ id: "read", title: "Read source A" }] });
        if (last.role === "toolResult" && text.includes("revision 1"))
          return call("work_start", { title: "A", objective: "Read A.", step: "read" });
        return say("ok");
      },
      task: ({ last }) => (last.role === "user" ? call("ask_user", { question: "Which page?" }) : say("waiting")),
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "revise");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Read A");
    await until(async () => revised && (await unitStatus(studio, id, "u1")) === "discarded", "unit discarded");
    await studio.harness.waitForIdle(BG);
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))?.plans.p1;
    assert.equal(plan?.revision, 2);
    assert.deepEqual(
      plan?.steps.map((step) => [step.id, step.status, step.revision]),
      [["read", "pending", 2]],
    );
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    const view = await studio.harness.conversation(conversationId(unit.conversation)!, BG);
    await view!.waitForIdle(BG);
    const messages = await copilotMessages(studio, id);
    assert.equal(reportsOf(messages).length, 1, "only the question was reported; the stopped work reports nothing");
    assert.match(refusal, /The plan was not revised: it would restart read \(unit u1 "A" waiting input, which would stop\)\. A step whose work would stop, or whose result would be replaced, restarts only when you name it in restart/);
    const answer = messages.findLast((message) => message.role === "toolResult" && message.toolName === "plan_set" && !message.isError);
    assert.match(JSON.stringify(answer?.role === "toolResult" ? answer.content : ""), /Restarted: read\. Stopped: unit u1 \\"A\\" waiting input/, "the result says what the restart stopped");
  } finally {
    await studio.close();
  }
});

test("two plans in one conversation: same-named steps stay apart, a revision or a pause of one leaves the other's work alone", async () => {
  const models = scriptedModels(
    byActor({
      copilot: ({ last, text }) => {
        if (last.role === "user" && text === "Plan momentum") return call("plan_set", { goal: "Momentum", steps: [{ id: "read", title: "Read the momentum note" }] });
        if (last.role === "user" && text === "Plan reversal") return call("plan_set", { goal: "Reversal", steps: [{ id: "read", title: "Read the reversal note" }] });
        if (last.role === "user" && text === "Change reversal") return call("plan_set", { plan: "p2", why: "Use the reversal paper instead of the note.", goal: "Reversal", steps: [{ id: "read", title: "Read the reversal paper instead", deliverable: "Findings from the reversal paper instead of the note" }], restart: ["read"] });
        if (last.role === "user" && text === "Pause momentum") return call("plan_control", { plan: "p1", action: "pause" });
        if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("work_start", { title: "Momentum read", objective: "Read the momentum note.", plan: "p1", step: "read" });
        if (last.role === "toolResult" && text.startsWith("[Plan p2, revision 1]")) return call("work_start", { title: "Reversal read", objective: "Read the reversal note.", plan: "p2", step: "read" });
        return say("ok");
      },
      task: ({ last }) => (last.role === "user" ? call("ask_user", { question: "Which page?" }) : say("waiting")),
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "two-plans");
  try {
    const { id } = await studio.conversations.create();
    const plans = async () => (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!;
    const units = async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units;
    await studio.conversations.send(id, "Plan momentum");
    await until(async () => (await unitStatus(studio, id, "u1")) === "waiting_input", "momentum unit waiting");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Plan reversal");
    await until(async () => (await unitStatus(studio, id, "u2")) === "waiting_input", "reversal unit waiting");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual([(await units()).u1!.plan, (await units()).u2!.plan], ["p1", "p2"], "each unit serves its own plan's read step");
    assert.deepEqual((await plans()).order, ["p1", "p2"]);

    // Revising the reversal plan replaces its read step only: the momentum plan's read step and its unit are untouched.
    await studio.conversations.send(id, "Change reversal");
    await until(async () => (await unitStatus(studio, id, "u2")) === "discarded", "reversal unit discarded");
    await studio.harness.waitForIdle(BG);
    assert.equal(await unitStatus(studio, id, "u1"), "waiting_input");
    assert.deepEqual([(await plans()).plans.p1!.revision, (await plans()).plans.p1!.steps[0]!.status], [1, "running"]);
    assert.deepEqual([(await plans()).plans.p2!.revision, (await plans()).plans.p2!.steps[0]!.status], [2, "pending"]);

    // Pausing the momentum plan pauses its work and refuses new work on it; the other plan stays active.
    await studio.conversations.send(id, "Pause momentum");
    await until(async () => (await unitStatus(studio, id, "u1")) === "paused", "momentum unit paused");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual([(await plans()).plans.p1!.state, (await plans()).plans.p2!.state], ["paused", "active"]);
    const parent = await studio.conversations.conversation(id);
    await assert.rejects(studio.extensions.work.start(studio.harness, parent, "more-momentum", { title: "More", objective: "More.", plan: "p1", step: "read" }, BG), /Plan p1 is paused/);

    // Resuming from the product continues its work where it stopped, and the conversation tells the agent so. The unit
    // was waiting for an answer, so it waits for the same answer again: the platform's resume answers nothing (§59).
    const waiting = conversationId((await units()).u1!.conversation)!;
    const asked = (await studio.harness.snapshot(UnitInfoDoc, waiting, BG))!.question;
    const inputs = async () => (await (await studio.harness.conversation(waiting, BG))!.context(BG)).messages.filter((message) => message.role === "user").length;
    const before = await inputs();
    await studio.extensions.work.plan(studio.harness, parent, "p1", "resume", BG);
    await until(async () => (await unitStatus(studio, id, "u1")) === "waiting_input", "momentum unit continued");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual((await studio.harness.snapshot(UnitInfoDoc, waiting, BG))!.question, asked);
    assert.equal(await inputs(), before, "nothing is handed to a unit that waits for an answer");
    assert.equal((await plans()).plans.p1!.state, "active");
    const told = (await parent.context(BG)).messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[On the page"));
    assert.deepEqual(told.map((message) => message.content), ["[On the page, the user resumed plan p1 (Momentum); work paused with it continues.]"]);
  } finally {
    await studio.close();
  }
});

test("a unit on a plan node starts from what the node's dependencies delivered, as references, and is told what has not come yet", async () => {
  let first = "";
  const models = scriptedModels(
    byActor({
      copilot: () => say("ok"),
      task: ({ last, text }) => {
        if (last.role === "user" && text.startsWith("Work:")) first = text;
        return say("Done.");
      },
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "inputs");
  try {
    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    const steps = [
      { id: "data", title: "Check the data", dependsOn: [], status: "delivered", revision: 1, delivery: { summary: "Coverage from 2023-01-03, no gaps", evidence: ["data-1"], revision: 1, at: 0 } },
      { id: "notes", title: "Read the notes", dependsOn: [], status: "pending", revision: 1 },
      { id: "ic", title: "Measure the IC", dependsOn: ["data", "notes"], status: "pending", revision: 1 },
    ];
    await studio.harness.commit(async (tx) => Object.assign(await tx.doc(PlanDoc, parent.id), { plans: { p1: { id: "p1", state: "active", revision: 1, goal: "Momentum", steps } }, order: ["p1"], next: 2 }), BG);
    const started = await studio.extensions.work.start(studio.harness, parent, "ic", { title: "IC", objective: "Measure the IC.", step: "ic" }, BG);
    await until(async () => (await unitStatus(studio, id, started.name)) === "done", "unit done");
    assert.match(first, /What the steps this work depends on delivered[\s\S]*- Check the data \(data\): Coverage from 2023-01-03, no gaps \[evidence: data-1\][\s\S]*Not delivered yet: notes\./);
    const info = await studio.harness.snapshot(UnitInfoDoc, conversationId(started.conversation)!, BG);
    assert.deepEqual(info?.brief?.inputs?.map((input) => [input.plan, input.step, input.evidence]), [["p1", "data", ["data-1"]]], "the references are kept with the unit, for what reads its work later");
  } finally {
    await studio.close();
  }
});

test("a study on a plan node is given its dependencies' summaries without handles it has no reader for", () => {
  // C03 on B07a: a research unit told to read through the evidence handles tried artifact_read on a work reference; a
  // study reads only the sources its request admits, which its starter drafted from these deliveries.
  const given = { inputs: [{ plan: "p1", step: "data", title: "Check the data", status: "delivered" as const, summary: "Coverage from 2023-01-03, no gaps", evidence: ["work:2/u1@166"] }], waiting: [] };
  assert.match(renderInputs(given), /read what you need through the evidence handles[\s\S]*\[evidence: work:2\/u1@166\]/);
  const study = renderInputs(given, false);
  assert.match(study, /^What the steps this study depends on delivered, as summaries: its request was drafted from them, and a study reads only the sources its request admits\.\n- Check the data \(data\): Coverage from 2023-01-03, no gaps$/);
});

test("work on a decided step follows the decision: its doer, what goes along and what it hands back", async () => {
  // Platform design §49: doing a step otherwise is a revision of the plan first.
  let first = "";
  const models = scriptedModels(
    byActor({
      copilot: () => say("ok"),
      task: ({ last, text }) => {
        if (last.role === "user" && text.startsWith("Work:")) first = text;
        return say("Done.");
      },
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "decided");
  try {
    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    const steps = [
      { id: "mine", title: "Write the summary", dependsOn: [], status: "pending", revision: 1, assignee: { kind: "self" } },
      { id: "team", title: "Compare three ways", dependsOn: [], status: "pending", revision: 1, assignee: { kind: "team", topology: "diverge" } },
      { id: "check", title: "Check the data", dependsOn: [], status: "pending", revision: 1, assignee: { kind: "general" }, deliverable: "Coverage notes", inputs: { memories: ["memory-cost"], outputs: ["output-1"] } },
    ];
    await studio.harness.commit(async (tx) => Object.assign(await tx.doc(PlanDoc, parent.id), { plans: { p1: { id: "p1", state: "active", revision: 1, goal: "Momentum", steps } }, order: ["p1"], next: 2 }), BG);
    await assert.rejects(studio.extensions.work.start(studio.harness, parent, "o1", { title: "Summary", objective: "Write it.", step: "mine" }, BG), /Step mine is yours to do/);
    await assert.rejects(studio.extensions.work.start(studio.harness, parent, "o2", { title: "Compare", objective: "Compare.", step: "team" }, BG), /Step team is a diverge team's: start it with team_start/);
    await assert.rejects(studio.extensions.work.start(studio.harness, parent, "o3", { title: "Check", objective: "Check.", step: "check", agent: "agent-builder" }, BG), /Step check is a general unit's: start a general unit for it; or, to hand its pieces to their doers yourself, revise the plan with plan_set so each piece is its own step/);
    const started = await studio.extensions.work.start(studio.harness, parent, "o4", { title: "Check", objective: "Check the data.", step: "check" }, BG);
    await until(async () => (await unitStatus(studio, id, started.name)) === "done", "unit done");
    assert.match(first, /Deliverable: Coverage notes/, "what the step hands back reaches the work");
    assert.match(first, /Memory entries handed along for this step \(read each with memory_read\): memory-cost\.[\s\S]*Outputs handed along for this step \(read each with output_read\): output-1\./);
    // The step planned again (retitled, as a rerun at other costs was on C1 r52): its next work replaces the earlier
    // unit's result, so the user is not left with two answers (finding 138).
    await studio.harness.commit(async (tx) => {
      const plan = (await tx.doc(PlanDoc, parent.id)).plans.p1!;
      plan.revision = 2;
      const step = plan.steps.find((item) => item.id === "check")!;
      Object.assign(step, { title: "Check the data again at 10 bps", revision: 2, status: "pending" });
    }, BG);
    const again = await studio.extensions.work.start(studio.harness, parent, "o5", { title: "Check again", objective: "Check the data again.", step: "check" }, BG);
    assert.equal((await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[again.name]!.replaces, started.name);
  } finally {
    await studio.close();
  }
});

test("a paused study resumes on the answer and completes with one experiment", async () => {
  const models = scriptedModels(
    byActor({
      copilot: ({ messages, last, text }) => {
        if (last.role === "user" && text.includes("waiting_input")) return call("work_stop", { unit: "u1", mode: "pause" });
        if (last.role === "toolResult" && text.includes("Stopped u1")) return call("work_send", { unit: "u1", message: "Use horizon 1." });
        if (last.role === "user" && text.includes('"Momentum" done')) return say("Done.");
        if (last.role === "user") return call("data_prepare_example", { professional: true });
        return studyStart(messages, last, text) ?? say("ok");
      },
      study: ({ messages, last, text }) => {
        if (last.role === "user" && text.includes("Answer to your question"))
          return call("factor_analyze", { candidate: { name: "mom20", expression: "$close/Ref($close,20)-1" } });
        if (last.role === "user" && text.includes("Work: Momentum"))
          return call("plan_set", { goal: "IC", steps: [{ id: "ic", title: "IC" }] });
        if (last.role === "toolResult" && text.includes("revision 1") && !text.includes("delivered"))
          return call("ask_user", { question: "Which horizon?" });
        if (last.role === "toolResult" && text.includes('"purpose":"factor"'))
          return call("plan_deliver", { step: "ic", status: "delivered", summary: "IC", evidence: [json(last).artifact_id] });
        if (last.role === "toolResult" && text.includes("[delivered] ic")) {
          const artifact = /art-[0-9a-f]{24}/.exec(JSON.stringify(messages))![0];
          return call("study_finish", { summary: "Weak IC on simulated data.", evidence: [artifact], report: { verdict: "The signal is weak.", findings: ["IC is close to zero."], limitations: ["Simulated data."], next_steps: [] } });
        }
        if (last.role === "toolResult" && text.includes('"state":"completed"')) return say("Weak IC.");
        return say("waiting");
      },
      task: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "pause");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Research momentum");
    await until(async () => (await unitStatus(studio, id, "u1")) === "done", "study unit done", 120_000);
    await studio.harness.waitForIdle(BG);
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    const study = await studio.engine.study(unit.studyId!);
    assert.equal(study.state, "completed");
    assert.equal(study.experiments, 1);
  } finally {
    await studio.close();
  }
});

test("a study that delivers its last step and finishes in one round of calls finishes after the delivery (finding 102)", async () => {
  const models = scriptedModels(
    byActor({
      copilot: ({ messages, last, text }) => (last.role === "user" && text === "Research momentum" ? call("data_prepare_example", { professional: true }) : (studyStart(messages, last, text) ?? say("ok"))),
      study: ({ messages, last, text }) => {
        if (last.role === "user" && text.includes("Work: Momentum")) return call("plan_set", { goal: "IC", steps: [{ id: "ic", title: "IC" }] });
        if (last.role === "toolResult" && last.toolName === "plan_set") return call("factor_analyze", { candidate: { name: "mom20", expression: "$close/Ref($close,20)-1" } });
        if (last.role === "toolResult" && last.toolName === "factor_analyze") {
          const artifact = json(last).artifact_id as string;
          return calls(
            ["plan_deliver", { step: "ic", status: "delivered", summary: "IC", evidence: [artifact] }],
            ["study_finish", { summary: "Weak IC on simulated data.", evidence: [artifact], report: { verdict: "The signal is weak.", findings: ["IC is close to zero."], limitations: ["Simulated data."], next_steps: [] } }],
          );
        }
        return say("Weak IC.");
      },
      task: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "finish-in-round");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Research momentum");
    await until(async () => ["done", "blocked", "failed"].includes((await unitStatus(studio, id, "u1")) ?? ""), "the study unit to settle", 120_000);
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    assert.equal(unit.status, "done");
    assert.equal((await studio.engine.study(unit.studyId!)).state, "completed", "the finish ran after the delivery it needed");
  } finally {
    await studio.close();
  }
});

test("a restart during a computation neither repeats nor loses the report", async () => {
  const script = byActor({
    copilot: ({ messages, last, text }) => {
      if (last.role === "user" && text.includes('"Momentum" done')) return say("Done.");
      if (last.role === "user") return call("data_prepare_example", { professional: true });
      return studyStart(messages, last, text) ?? say("ok");
    },
    study: ({ messages, last, text }) => {
      if (last.role === "user" && text.includes("Work: Momentum"))
        return call("factor_analyze", { candidate: { name: "rev5", expression: "-1*($close/Ref($close,5)-1)" } });
      if (last.role === "toolResult" && text.includes('"purpose":"factor"'))
        return call("study_finish", { summary: "Reversal IC measured.", evidence: [json(last).artifact_id], report: { verdict: "Reversal IC was measured.", findings: ["IC measured once."], limitations: ["Simulated data."], next_steps: [] } });
      if (last.role === "toolResult" && text.includes('"state":"completed"')) return say("Reversal measured.");
      return say("study: unexpected");
    },
    task: () => say("unused"),
  });
  const models = scriptedModels(script);
  let studio = await openStudio(fixture, models, "restart");
  const { id } = await studio.conversations.create();
  await studio.conversations.send(id, "Research reversal");
  await until(async () => {
    const studyId = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.studyId;
    return studyId !== undefined && (await studio.engine.study(studyId)).experiments === 1;
  }, "computation started");
  const closing = Date.now();
  await studio.close();
  assert.ok(Date.now() - closing < 3000, "closing interrupts the computation instead of waiting for it");
  studio = await openStudio(fixture, models, "restart");
  try {
    await until(async () => (await unitStatus(studio, id, "u1")) === "done", "unit done after restart", 120_000);
    // Terminal unit state precedes its asynchronous post. Observe the receipt and its parent's answer, as a user does.
    await until(async () => {
      const read = await copilotMessages(studio, id);
      return reportsOf(read).length > 0 && read.some(message => message.role === "assistant" && message.content.some(part => part.type === "text" && part.text === "Done.")) && !(await studio.conversations.busy(id));
    }, "the restarted report delivered and consumed", 120_000);
    await studio.harness.waitForIdle(BG);
    const messages = await copilotMessages(studio, id);
    assert.equal(reportsOf(messages).length, 1, transcript(messages));
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    const study = await studio.engine.study(unit.studyId!);
    assert.equal(study.state, "completed");
    assert.equal(study.experiments, 1, "the replayed computation reuses its reservation");
    const database = new DatabaseSync(join(fixture.root, "research.sqlite"), { readOnly: true });
    const kinds = database
      .prepare("SELECT kind, count(*) AS n FROM events WHERE task_id=? GROUP BY kind")
      .all(unit.studyId!) as { kind: string; n: number }[];
    database.close();
    const count = (kind: string) => kinds.find((row) => row.kind === kind)?.n ?? 0;
    assert.equal(count("tool_interrupted"), 1, `the restart interrupted the computation: ${JSON.stringify(kinds)}`);
    assert.equal(count("tool_started"), 2, "factor_analyze started once and was replayed once after the restart");
    assert.equal(count("experiment_reserved"), 1);
  } finally {
    await studio.close();
  }
});

test("a paused unit settles as paused, resumes from its transcript, and a cancelled one cannot be revived", async () => {
  const models = scriptedModels(
    byActor({
      copilot: ({ last }) => (last.role === "user" && !JSON.stringify(last.content).includes("[Work unit") ? call("work_start", { title: "Data", objective: "Prepare the professional sample." }) : say("noted")),
      task: ({ last, text }) => {
        if (last.role === "user" && text.includes("Continue from where you stopped")) return say("Resumed and finished.");
        if (last.role === "user") return call("data_prepare_example", { professional: true });
        return say("Prepared.");
      },
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "pause");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Prepare the data");
    const copilot = await studio.conversations.conversation(id);
    await until(async () => (await unitStatus(studio, id, "u1")) === "running", "unit running");
    const unit = (await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u1!;
    const unitConversation = (await studio.harness.conversation(conversationId(unit.conversation)!, BG))!;
    await until(async () => (await unitConversation.context(BG)).messages.some((message) => message.role === "assistant"), "the unit's tool call");
    await studio.extensions.work.stop(studio.harness, copilot, "u1", "pause", BG);
    await studio.harness.waitForIdle(BG);
    assert.equal(await unitStatus(studio, id, "u1"), "paused", "the abort settles as the requested pause");

    await studio.extensions.work.send(studio.harness, copilot, "u1", "Continue from where you stopped.", false, BG);
    await until(async () => (await unitStatus(studio, id, "u1")) === "done", "resumed unit done");
    const unitMessages = (await unitConversation.context(BG)).messages;
    assert.ok(unitMessages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("Prepare the professional sample")), "the same transcript continues");

    // A finished unit has nothing to stop: its result stands (C1 r52, finding 136).
    await assert.rejects(studio.extensions.work.stop(studio.harness, copilot, "u1", "cancel", BG), /u1 already finished \(done\)/);
    assert.equal(await unitStatus(studio, id, "u1"), "done");
    const before = (await unitConversation.context(BG)).messages.filter((message) => message.role === "assistant").length;
    await studio.extensions.work.send(studio.harness, copilot, "u1", "Prepare it again.", false, BG);
    await until(async () => (await unitConversation.context(BG)).messages.filter((message) => message.role === "assistant").length > before, "the unit's next tool call");
    await studio.extensions.work.stop(studio.harness, copilot, "u1", "cancel", BG);
    await studio.harness.waitForIdle(BG);
    assert.equal(await unitStatus(studio, id, "u1"), "stopped");
    await assert.rejects(studio.extensions.work.send(studio.harness, copilot, "u1", "More please.", false, BG), /cancelled earlier: nothing of it is running, so there is nothing to pause or stop/);
  } finally {
    await studio.close();
  }
});

test("a resume right after a pause leaves the resumed unit to finish, and the paused run stays as history (B01)", async () => {
  // The paused run settles on its own task, so a resume can land before it does. That late settlement, without an
  // answer, once marked the resumed unit stopped, and the work it then finished was reported as aborted.
  const models = scriptedModels(
    byActor({
      copilot: ({ last }) => (last.role === "user" && !JSON.stringify(last.content).includes("[Work unit") ? call("work_start", { title: "Notes", objective: "Write the notes." }) : say("noted")),
      task: async ({ last, text, signal }) => {
        if (last.role === "user" && text.includes("Continue from where you stopped")) return say("Resumed and finished.");
        await new Promise((resolve) => signal?.addEventListener("abort", resolve, { once: true }));
        return say("Never received.");
      },
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "pause-then-resume");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Write the notes");
    const copilot = await studio.conversations.conversation(id);
    const record = async () => (await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units.u1 as UnitRecord;
    await until(async () => (await record())?.status === "running", "the unit running", 10_000);
    const unitConversation = (await studio.harness.conversation(conversationId((await record()).conversation)!, BG))!;
    await until(async () => (await unitConversation.context(BG)).messages.some((message) => message.role === "user"), "the unit's work", 10_000);
    assert.equal(await studio.extensions.work.stop(studio.harness, copilot, "u1", "pause", BG), "paused");
    await studio.extensions.work.send(studio.harness, copilot, "u1", "Continue from where you stopped.", false, BG);
    await until(async () => (await record()).status === "done", "the resumed unit to finish", 20_000, record);
    await studio.harness.waitForIdle(BG);
    const unit = await record();
    assert.equal(unit.summary, "Resumed and finished.");
    const published = await Promise.all((unit.publications ?? []).map(async (entry) => (await studio.harness.commit((tx) => tx.entry(entry as never), BG))!.data as { status: string; superseded?: boolean }));
    assert.deepEqual(published.at(-1), { ...published.at(-1), status: "done" });
    assert.ok(published.slice(0, -1).every((item) => item.status === "paused"), JSON.stringify(published));
    assert.equal(unit.resultRef?.entry, unit.publications!.at(-1));
  } finally {
    await studio.close();
  }
});

test("a message while a pause is still taking effect is refused, and the resume after it settles finishes the work (B01)", async () => {
  // Landing before the abort took effect, it queued behind the run being aborted and was never taken up.
  let reached!: () => void, release!: () => void;
  const atCall = new Promise<void>((resolve) => { reached = resolve; });
  const slowAbort = new Promise<void>((resolve) => { release = resolve; });
  const models = scriptedModels(
    byActor({
      copilot: ({ last }) => (last.role === "user" && !JSON.stringify(last.content).includes("[Work unit") ? call("work_start", { title: "Notes", objective: "Write the notes." }) : say("noted")),
      task: async ({ last, text }) => {
        if (last.role === "user" && text.includes("Continue from where you stopped")) return say("Resumed and finished.");
        // The first run's model call returns only once released, whatever abort reached it meanwhile.
        reached();
        await slowAbort;
        return say("A late answer of the paused run.");
      },
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "pause-pending");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Write the notes");
    const copilot = await studio.conversations.conversation(id);
    await atCall;
    const record = async () => (await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u1!;
    const pausing = studio.extensions.work.stop(studio.harness, copilot, "u1", "pause", BG);
    await until(async () => (await record()).control === "pause", "the pause request", 10_000);
    await assert.rejects(studio.extensions.work.send(studio.harness, copilot, "u1", "Continue from where you stopped.", false, BG), /pause is still taking effect; resume or message it once it shows paused/);
    release();
    assert.equal(await pausing, "paused");
    await studio.extensions.work.send(studio.harness, copilot, "u1", "Continue from where you stopped.", false, BG);
    await until(async () => (await record()).status === "done", "the resumed unit to finish", 20_000, record);
    assert.equal((await record()).summary, "Resumed and finished.");
  } finally {
    release();
    await studio.close();
  }
});

test("cancelling the last waiting unit blocks its current plan step without changing a newer plan revision", async () => {
  const studio = await openStudio(fixture, scriptedModels(({ last }) => last.role === "user" ? call("ask_user", { question: "Which window?", options: ["Short", "Long"], recommended: "Long", why: "More history" }) : say("Waiting.")), "cancel-step");
  try {
    const { id } = await studio.conversations.create();
    // A question waits for the user only when the conversation asks for approval (§191); Auto, the default, takes its recommendation.
    await studio.conversations.update(id, { decisions: "approve" });
    const parent = await studio.conversations.conversation(id);
    await studio.harness.commit(async (tx) => Object.assign(await tx.doc(PlanDoc, parent.id), { plans: { p1: { id: "p1", state: "active", revision: 1, goal: "Choose a window", steps: [{ id: "window", title: "Choose", dependsOn: [], status: "pending", revision: 1 }] } }, order: ["p1"], next: 2 }), BG);
    const first = await studio.extensions.work.start(studio.harness, parent, "ask-window", { title: "Window", objective: "Ask for the window and wait", step: "window" }, BG);
    await until(async () => await unitStatus(studio, id, first.name) === "waiting_input", "waiting for input");
    await studio.extensions.work.stop(studio.harness, parent, first.name, "cancel", BG);
    assert.equal((await studio.harness.snapshot(PlanDoc, parent.id, BG))!.plans.p1!.steps[0]!.status, "blocked");
    const next = await studio.extensions.work.start(studio.harness, parent, "ask-again", { title: "Window again", objective: "Ask for the window and wait", step: "window" }, BG);
    await until(async () => await unitStatus(studio, id, next.name) === "waiting_input", "second question");
    await studio.harness.commit(async (tx) => { const plan = (await tx.doc(PlanDoc, parent.id)).plans.p1!; plan.revision = 2; plan.steps[0]!.revision = 2; plan.steps[0]!.status = "pending"; }, BG);
    await studio.extensions.work.stop(studio.harness, parent, next.name, "cancel", BG);
    assert.equal((await studio.harness.snapshot(PlanDoc, parent.id, BG))!.plans.p1!.steps[0]!.status, "pending");
  } finally { await studio.close(); }
});

test("a unit that stops with its plan open is reminded as the platform, never as the user (finding 84)", async () => {
  const reminders: string[] = [];
  const models = scriptedModels(
    byActor({
      copilot: ({ last, text }) => (last.role === "user" && text.startsWith("Check") ? call("work_start", { title: "Check", objective: "Check the data." }) : say("ok")),
      task: ({ last, text }) => {
        if (last.role === "user" && text.includes("[Source:")) return call("plan_set", { goal: "Check", steps: [{ id: "data", title: "Check the data" }] });
        if (last.role === "user") reminders.push(text);
        return say("Stopping here.");
      },
      study: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "reminded");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check the data");
    await until(async () => (await unitStatus(studio, id, "u1")) === "blocked", "the unit to end blocked");
    assert.equal(reminders.length, 2);
    assert.ok(reminders.every((text) => text.startsWith("[The platform's turn guard, not the user or the coordinating agent:")), reminders[0]);
    // It names the tools the unit holds, so a belief that they are missing meets the facts (finding 88).
    assert.match(reminders[0]!, /Your tools now: [a-z_, ]*\bplan_deliver\b[a-z_, ]*\./);
    // A later reading of the unit's conversation (the learning capture's) sees whose word it was.
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    const view = (await studio.harness.conversation(conversationId(unit.conversation)!, BG))!;
    const { process } = judgeTrace((await view.context(BG)).messages);
    assert.match(process, /PLATFORM REMINDER: \[The platform's turn guard, not the user/, "the platform's word, never the user's (findings 84, 96)");
    assert.doesNotMatch(process, /USER: \[The platform's turn guard/);
    assert.match(process, /^COORDINATING AGENT: Work: /m, "the unit's work is its coordinator's words, not the user's");
  } finally {
    await studio.close();
  }
});

test("a refused start is retried after its plan is corrected, and a reminder's answer is checked against tool outcomes (173)", async () => {
  let reminders = 0;
  const readings: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => typeof message.content === "string" ? message.content : "").join("\n");
    if (system.includes("You read the last message an assistant wrote")) {
      const inspection = inspectionEvidence(messages);
      if (inspection.pending) return inspection.pending;
      readings.push(inspection.observed);
      const text = inspection.original;
      const stalled = /The message:\n(?:I'll arrange|The audit is running)/.test(text);
      return call("record_turn_end", { ended: stalled ? "stopped_early" : "comes_back_to_the_user", why: stalled ? "No audit was started; the call was refused before the plan existed." : "The actual audit returned." });
    }
    if (actorOf(messages) === "task") return say("Coverage checked; no missing dates in the supplied sample.");
    if (last.role === "user" && text.startsWith("Audit coverage now")) return say("I'll arrange the coverage audit now.");
    if (last.role === "user" && text.startsWith("[The platform's turn guard")) {
      reminders++;
      return call("work_start", { title: "Coverage audit", objective: "Check the supplied coverage sample.", plan: "p1", step: "check" });
    }
    if (last.role === "toolResult" && last.toolName === "work_start" && last.isError) return call("plan_set", { goal: "Audit coverage", steps: [{ id: "check", title: "Check coverage", assignee: { kind: "general" }, deliverable: "Verified coverage and gaps" }] });
    if (last.role === "toolResult" && last.toolName === "plan_set") return say("The audit is running.");
    return say("The actual audit returned; coverage is checked.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "guard-rejected-start");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Audit coverage now; do not stop after the plan.");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the rejected start to be retried after the corrected plan", 10_000);
    await studio.harness.waitForIdle(BG);
    assert.equal(reminders, 2);
    const corrected = readings.find((text) => text.includes("The message:\nThe audit is running."));
    assert.ok(corrected, "the reminder-driven answer is read");
    assert.match(corrected, /work_start[^]*failed[^]*No plan p1/);
    assert.match(corrected, /plan_set[^]*succeeded/);
  } finally {
    await studio.close();
  }
});

test("a conversation that says what it will do and stops, plan or no plan, is reminded once; one that asks the user is not (finding 87)", async () => {
  const system = (messages: readonly Message[]) => messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
  const judged: string[] = [];
  const reminders: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (system(messages).includes("ended its turn in a research conversation")) {
      const inspection = inspectionEvidence(messages, "workspace_overview");
      if (inspection.pending) return inspection.pending;
      const text = inspection.original;
      judged.push(inspection.observed);
      return call("record_turn_end", { ended: text.includes("Shall I") || text.includes("The message:\nBlocked, as recorded.") || text.includes("The message:\nChecked:") ? "comes_back_to_the_user" : "stopped_early", why: "read" });
    }
    const first = messages.find((message) => message.role === "user");
    const asking = typeof first?.content === "string" && first.content.startsWith("Ask first");
    if (last.role === "user" && text.startsWith("Compare")) return call("plan_set", { goal: "Compare two weightings", steps: [{ id: "compare", title: "Compare the two weightings after costs" }] });
    if (last.role === "user" && text.startsWith("Ask first")) return call("plan_set", { goal: "Compare after asking", steps: [{ id: "compare", title: "Compare once the user confirms the costs" }] });
    if (last.role === "user" && text.startsWith("Check my adopted")) return say("I'll check the adopted strategy next.");
    if (last.role === "toolResult" && last.toolName === "plan_set") return say(asking ? "Shall I use 10 bps per side?" : "The draft was refused; I'll correct the windows and run the comparison.");
    if (last.role === "user") {
      reminders.push(text);
      if (typeof first?.content === "string" && first.content.startsWith("Check my adopted")) return say("Checked: it is in use, with no change waiting for you.");
      if (typeof first?.content === "string" && first.content.startsWith("Compare again")) return say("I'll run it now.");
      return call("plan_deliver", { plan: "p1", step: "compare", status: "blocked", summary: "Blocked: the data has no valuation history.", evidence: [] });
    }
    return say("Blocked, as recorded.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "conversation-guard");
  // The answer commits first; the guard reads it after and reminds by the conversation's next input.
  const settled = async (what: () => boolean, label: string) => {
    await until(async () => what(), label);
    await delay(200);
    await studio.harness.waitForIdle(BG);
  };
  try {
    const stalled = await studio.conversations.create();
    await studio.conversations.send(stalled.id, "Compare IC_IR with equal weights");
    await settled(() => reminders.length === 1, "the stalled turn to be reminded");
    await until(async () => (await studio.harness.snapshot(PlanDoc, conversationId(stalled.id)!, BG))!.plans.p1!.steps[0]!.status === "blocked", "it went on and settled the step");
    assert.match(reminders[0]!, /^\[The platform's turn guard, not the user or the coordinating agent: this request still has unfinished work: read\./);
    assert.match(reminders[0]!, /These steps of your plan are still open: compare "Compare the two weightings after costs"\./);
    // The judge reads the answer beside the user's words of its request (finding 97).
    assert.match(judged[0]!, /^The user's request:\nCompare IC_IR with equal weights\n\nThe plan's goal: Compare two weightings\n[^]*The message:\nThe draft was refused; I'll correct the windows/);
    const reminder = (await (await studio.conversations.conversation(stalled.id)).context(BG)).entries.find((entry) => entry.kind === "raqs.turn-guard");
    assert.ok(reminder, "the reminder is the platform's entry, not the user's");
    const asking = await studio.conversations.create();
    await studio.conversations.send(asking.id, "Ask first, then compare");
    await settled(() => judged.length >= 3, "the asking turn to be read");
    assert.equal(reminders.length, 1, "a turn that comes back to the user is not reminded");
    // A run that stalls again after its reminder is not reminded again: the next word is the user's.
    const twice = await studio.conversations.create();
    await studio.conversations.send(twice.id, "Compare again IC_IR with equal weights");
    await settled(() => reminders.length === 2, "the first stall to be reminded");
    await delay(300);
    await studio.harness.waitForIdle(BG);
    assert.equal(reminders.length, 2, "one reminder for this request");
    assert.equal(judged.length, 5, "its second stop is read, but no new progress rearms a reminder");
    // The user is told once that the last message describes work the turn did not do (§178); the run that went on and
    // settled its step is told nothing.
    const notices = async (id: string) => (await (await studio.conversations.conversation(id)).context(BG)).entries.filter((entry) => entry.kind === "raqs.notice").map((entry) => (entry.data as { text?: string }).text);
    await until(async () => (await notices(twice.id)).length === 1, "the still-stopped notice");
    assert.deepEqual(await notices(twice.id), [STILL_STOPPED]);
    assert.deepEqual(await notices(stalled.id), [], "a run that went on after its reminder is told nothing");
    // A turn with no plan that says what it will do and stops is a stall too (D1 request 4, arm B, on r23).
    const planless = await studio.conversations.create();
    await studio.conversations.send(planless.id, "Check my adopted strategy");
    await settled(() => reminders.length === 3, "the plan-less stall to be reminded");
    assert.match(judged[5]!, /^The user's request:\nCheck my adopted strategy\n\nIt has no open plan steps for this request\./);
    assert.match(judged[5]!, /\n- workspace_overview: /, "the reading is shown the tool's registered purpose");
    assert.match(judged[5]!, /The message:\nI'll check the adopted strategy next\./);
    assert.doesNotMatch(reminders[2]!, /steps of your plan/);
  } finally {
    await studio.close();
  }
});

test("a turn that starts its work and says so beside the call has told the user, though its last message is empty; one that says nothing is told its work is under way (D209)", async () => {
  const system = (messages: readonly Message[]) => messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
  const judged: string[] = [];
  const reminders: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const models = scriptedModels(async ({ messages, last, text }) => {
    if (system(messages).includes("ended its turn in a research conversation")) {
      judged.push(inspectionEvidence(messages).observed);
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: "read" });
    }
    if ((getCurrentSystemPrompt(messages) ?? "").includes("You are work unit")) return (await gate, say("Read."));
    const brief = { title: "Read the report", objective: "Read the broker report." };
    if (last.role === "user" && text === "Read the report for me") return fauxAssistantMessage([fauxText("I've asked a reader to go through the report; I'll summarize it when it reports back."), fauxToolCall("work_start", brief)], { stopReason: "toolUse" });
    if (last.role === "user" && text === "Read it quietly") return call("work_start", brief);
    if (last.role === "toolResult" && last.toolName === "work_start") return say("");
    if (last.role === "user") reminders.push(text);
    return say("Noted.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "waiting-guard");
  try {
    const told = await studio.conversations.create();
    await studio.conversations.send(told.id, "Read the report for me");
    await until(async () => judged.length === 1, "the waiting turn to be read");
    await delay(200);
    await studio.harness.waitForIdle(BG);
    assert.match(judged[0]!, /The message:\nI've asked a reader to go through the report; I'll summarize it when it reports back\./, "what it said beside the call is read as its word to the user");
    assert.equal(reminders.length, 0, "not reminded while its work runs");
    const silent = await studio.conversations.create();
    await studio.conversations.send(silent.id, "Read it quietly");
    await until(async () => reminders.length === 1, "the silent turn to be reminded");
    assert.match(reminders[0]!, /this request still has unfinished work: the turn ended without a word to the user\. Its work is under way\./);
    assert.doesNotMatch(reminders[0]!, /Nothing it started is running/);
  } finally {
    release();
    await studio.close();
  }
});

test("an answer that closes with its cards is read like any final answer; one whose card failed is read when it ends (finding 103)", async () => {
  const system = (messages: readonly Message[]) => messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
  const judged: string[] = [];
  const reminders: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (system(messages).includes("ended its turn in a research conversation")) {
      const inspection = inspectionEvidence(messages);
      if (inspection.pending) return inspection.pending;
      const text = inspection.original;
      judged.push(text);
      return call("record_turn_end", { ended: text.includes("I'll run") ? "stopped_early" : "comes_back_to_the_user", why: "read" });
    }
    if (last.role === "user" && text.startsWith("Show the study")) return fauxAssistantMessage([fauxText("Here is the report; I'll run the cost comparison next."), fauxToolCall("present", { kind: "study", id: "study-1" })], { stopReason: "toolUse" });
    if (last.role === "user" && text.startsWith("Show the chart")) return fauxAssistantMessage([fauxText("Here is the chart."), fauxToolCall("present", { kind: "chart", id: "chart-1" })], { stopReason: "toolUse" });
    if (last.role === "toolResult" && last.toolName === "present") return say("The chart cannot be shown as a card; the report has it on page two.");
    if (last.role === "user") reminders.push(text);
    return say("Ran the comparison: costs take 1.2 points a year.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "present-guard");
  const settled = async (what: () => boolean, label: string) => {
    await until(async () => what(), label);
    await delay(200);
    await studio.harness.waitForIdle(BG);
  };
  try {
    const shown = await studio.conversations.create();
    await studio.conversations.send(shown.id, "Show the study I ran");
    await settled(() => reminders.length === 1, "the card-closing stall to be reminded");
    assert.match(judged[0]!, /The message:\nHere is the report; I'll run the cost comparison next\.$/);
    assert.match(reminders[0]!, /^\[The platform's turn guard, not the user or the coordinating agent: this request still has unfinished work: read\./);
    // A card that could not be shown keeps the turn going: only its final answer is read, once.
    const failed = await studio.conversations.create();
    await studio.conversations.send(failed.id, "Show the chart");
    await settled(() => judged.length >= 3, "the failed card's final answer to be read");
    assert.match(judged[2]!, /The message:\nThe chart cannot be shown as a card/);
    await delay(200);
    assert.equal(judged.length, 3, "the failed card itself is not read; its final answer and the earlier reminder's answer are read");
  } finally {
    await studio.close();
  }
});

test("a candidate's replay is a trial run: the turn-end guard does not read its answer (finding 94a)", async () => {
  const system = (messages: readonly Message[]) => messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
  const judged: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (system(messages).includes("ended its turn in a research conversation")) {
      judged.push(text);
      return call("record_turn_end", { ended: "stopped_early", why: "read" });
    }
    return last.role === "user" ? say("I'll check the adopted strategy next.") : say("ok");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "replay-guard");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check my adopted strategy");
    await until(async () => judged.length >= 2, "the conversation's own answer and unchanged reminder answer to be read");
    await delay(300);
    await studio.harness.waitForIdle(BG);
    const execution = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.execution!;
    const replayed = await studio.replays(undefined, false).sandbox(execution, "Check my adopted strategy");
    assert.match(replayed?.answer ?? "", /I'll check the adopted strategy next/);
    await delay(300);
    await studio.harness.waitForIdle(BG);
    assert.equal(judged.length, 2, "a replay's answer adds no reading or reminder");
  } finally {
    await studio.close();
  }
});

test("a unit that delegated reports after its own unit's report, with the answer it gave then", async () => {
  const everything = (messages: readonly Message[]) =>
    messages
      .filter((message) => message.role === "system")
      .flatMap((message) => [typeof message.content === "string" ? message.content : "", ...Object.values(message.sections ?? {})])
      .join("\n");
  const coordinatorInputs: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = everything(messages);
    if (system.includes('"Read part one"')) return say("Part one says momentum decays within a month (p. 4).");
    if (system.includes('"Coordinate the reading"')) {
      if (last.role === "user") coordinatorInputs.push(text);
      if (last.role === "user" && text.includes("Read the report in parts")) return call("work_start", { title: "Read part one", objective: "Read part one of the report." });
      if (last.role === "toolResult" && text.includes("Started u1")) return say("Waiting for the reader.");
      if (last.role === "user" && text.includes("[Work unit u1")) return say("Combined: momentum decays within a month (p. 4).");
      return say("coordinator: unexpected");
    }
    if (last.role === "user" && text.startsWith("Coordinate a reading")) return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings." });
    if (last.role === "toolResult" && text.includes("Started u1")) return say("Started.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "nested");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Coordinate a reading of the report");
    await until(async () => (await unitStatus(studio, id, "u1")) === "done", "the coordinator to report");
    const record = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    assert.equal(record.summary, "Combined: momentum decays within a month (p. 4).");
    assert.ok(!coordinatorInputs.some((input) => input.includes("You stopped while required work is still open")), "a waiting coordinator is not nudged");
    await studio.harness.waitForIdle(BG);
    assert.equal(reportsOf(await copilotMessages(studio, id)).length, 1, "the copilot hears from the coordinator once");
  } finally {
    await studio.close();
  }
});

test("a message to a unit whose first answer is still being read is reported once, with the latest answer (finding 121)", async () => {
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  let readings = 0;
  const models = scriptedModels(
    async ({ messages, last, text }) => {
      if (messages.some((message) => message.role === "system" && typeof message.content === "string" && message.content.includes(TURN_END.slice(0, 60)))) {
        // The first answer's reading takes long enough for the starter's message to start another run.
        if (text.includes("First answer") && readings++ === 0) await held;
        return call("record_turn_end", { ended: "comes_back_to_the_user", why: "scripted test" });
      }
      if (actorOf(messages) === "task") {
        if (last.role === "user" && text.includes("Also check the 60-day window")) return say("Second answer: 20-day and 60-day momentum both persist (p. 4).");
        return say("First answer: 20-day momentum persists (p. 4).");
      }
      if (last.role === "user" && text.startsWith("Read the report")) return call("work_start", { title: "Read the report", objective: "Read the report on momentum." });
      if (last.role === "toolResult" && text.includes("Started u1")) return say("Started.");
      return say("Noted.");
    },
    { readsTurnEnds: true },
  );
  const studio = await openStudio(fixture, models, "steer-once");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Read the report");
    await until(async () => readings > 0, "the first answer to be read");
    const parent = (await studio.harness.conversation(conversationId(id)!, BG))!;
    await studio.extensions.work.send(studio.harness, parent, "u1", "Also check the 60-day window.", true, BG);
    await until(async () => reportsOf(await copilotMessages(studio, id)).length > 0, "the unit to report");
    release();
    await until(async () => (await unitStatus(studio, id, "u1")) === "done", "the unit to settle");
    // The first supervisor is background work: it decides after the release, within moments.
    await delay(1_500);
    await studio.harness.waitForIdle(BG);
    const reports = reportsOf(await copilotMessages(studio, id)).map((message) => JSON.stringify(message.content));
    assert.equal(reports.length, 1, `one report: ${reports.join(" | ")}`);
    assert.match(reports[0]!, /Second answer/);
    // Pausing it now would turn its result into a stop (C1 r52, finding 136).
    await assert.rejects(studio.extensions.work.stop(studio.harness, parent, "u1", "pause", BG), /u1 already finished \(done\): nothing of it is running/);
    assert.equal(await unitStatus(studio, id, "u1"), "done");
  } finally {
    await studio.close();
  }
});

test("a coordinator whose reader waits for the user is told, and if it does not relay the question the platform does; the answer goes back down through it (finding 111)", async () => {
  const opening = (messages: readonly Message[]) => {
    const first = messages.find((message) => message.role === "user");
    return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
  };
  const nudges: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const first = opening(messages);
    if (first.includes("Read part one and ask which window")) {
      if (last.role === "user" && text.includes("Answer to your question")) return say("Read with the long window: momentum decays within a month (p. 4).");
      if (last.role === "user") return call("ask_user", { question: "Which window should I use?", options: ["Short", "Long"], recommended: "Long", why: "More history" });
      return say("Asked.");
    }
    if (first.includes("Read the report in parts")) {
      if (last.role === "user" && text.includes("Your own units wait")) {
        nudges.push(text);
        return say("Still waiting for the readers.");
      }
      if (last.role === "user" && text.includes("Answer to the question your unit u1 asked")) return call("work_send", { unit: "u1", message: "Use the long window." });
      if (last.role === "toolResult" && last.toolName === "work_send") return say("Passed it on.");
      if (last.role === "user" && text.includes("[Work unit u1")) return say("Combined: with the long window, momentum decays within a month (p. 4).");
      if (last.role === "user") return call("work_start", { title: "Read part one", objective: "Read part one and ask which window to use." });
      return say("Waiting for the readers.");
    }
    if (last.role === "user" && text.startsWith("Coordinate a reading")) return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings." });
    if (last.role === "user" && text.includes("Question for the user: Which window should I use?")) return call("work_send", { unit: "u1", message: "Long." });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "relay");
  try {
    const { id } = await studio.conversations.create();
    // A question waits for the user only when the conversation asks for approval (§191); Auto, the default, takes its recommendation.
    await studio.conversations.update(id, { decisions: "approve" });
    await studio.conversations.send(id, "Coordinate a reading that needs a choice");
    await until(async () => (await unitStatus(studio, id, "u1")) === "done", "the coordinator to finish after the answer went down to its reader", 60_000);
    assert.equal(nudges.length, 2, "told twice before the platform relays");
    assert.match(nudges[0]!, /Your own units wait: u1 "Read part one" asks the user: "Which window should I use\?"\. A question of theirs reaches the user only if you ask it with ask_user/);
    const copilot = (await copilotMessages(studio, id)).filter((message) => message.role === "user").map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));
    assert.ok(copilot.some((input) => input.includes("Question for the user: Which window should I use?") && input.includes("Short / Long")), "the reader's question reached the user's agent as the coordinator's");
    const coordinator = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    assert.equal(coordinator.summary, "Combined: with the long window, momentum decays within a month (p. 4).", "it finished with its reader's answer, not with \"Waiting for the readers.\"");
    const info = (await studio.harness.snapshot(UnitInfoDoc, conversationId(coordinator.conversation)!, BG))!;
    assert.equal(info.question?.relayed, "u1");
    assert.equal(info.question?.answered, true);
  } finally {
    await studio.close();
  }
});

test("resuming a plan resumes what its pause reached below its units, and leaves work paused on its own paused (§59)", async () => {
  // Each conversation is told apart by its first input, its objective: the note of running work names the units a
  // conversation started, so a title in the system messages also appears in the conversation that started it.
  const opening = (messages: readonly Message[]) => {
    const first = messages.find((message) => message.role === "user");
    return typeof first?.content === "string" ? first.content : JSON.stringify(first?.content ?? "");
  };
  // The study agent's turns are held open, so its unit is running when the plan pauses and when it resumes; a held
  // turn ends when it is released or aborted.
  const held: { release: () => void }[] = [];
  const hold = (answer: AssistantMessage, signal?: AbortSignal) =>
    new Promise<AssistantMessage>((resolve) => {
      held.push({ release: () => resolve(answer) });
      signal?.addEventListener("abort", () => resolve(answer), { once: true });
    });
  const studyInputs: string[] = [];
  const appendixInputs: string[] = [];
  const models = scriptedModels(({ messages, last, text, signal }) => {
    const objective = opening(messages);
    if (objective.includes("Read the report in parts")) {
      if (last.role === "user" && text.includes("Read the report in parts")) return call("data_prepare_example", { professional: true });
      const study = studyStart(messages, last, text);
      if (study) return study;
      if (last.role === "toolResult" && text.includes("Started u1")) return call("work_start", { title: "Read part two", objective: "Read part two of the report." });
      // Part two waits on its own: its coordinator paused it.
      if (last.role === "toolResult" && text.includes("Started u2")) return call("work_stop", { unit: "u2", mode: "pause" });
      // The paused unit's report can join the turn before the coordinator reads the stop's result.
      const results = JSON.stringify(messages.filter((message) => message.role === "toolResult"));
      if (results.includes("Stopped u2") && !results.includes("Started u3")) return call("work_start", { title: "Read the appendix", objective: "Read the appendix of the report." });
      return say("Waiting for the readers.");
    }
    if (objective.includes("Work: Momentum")) {
      if (last.role === "user") studyInputs.push(text);
      return last.role === "user" ? hold(say("Measuring."), signal) : say("Measuring.");
    }
    if (objective.includes("Read part two")) return last.role === "user" ? call("ask_user", { question: "Which part?" }) : say("Waiting.");
    if (objective.includes("Read the appendix")) {
      if (last.role === "user") appendixInputs.push(text);
      return last.role === "user" ? call("ask_user", { question: "Which edition?" }) : say("Waiting.");
    }
    if (last.role === "user" && text === "Plan the reading") return call("plan_set", { goal: "Reading", steps: [{ id: "read", title: "Read the report" }] });
    if (last.role === "toolResult" && text.startsWith("[Plan p1, revision 1]")) return call("work_start", { title: "Coordinate the reading", objective: "Read the report in parts and combine the findings.", plan: "p1", step: "read" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "resume-below");
  try {
    const { id } = await studio.conversations.create();
    const parent = await studio.conversations.conversation(id);
    await studio.conversations.send(id, "Plan the reading");
    await until(async () => (await unitStatus(studio, id, "u1")) !== undefined, "the coordinator to start");
    const coordinator = conversationId((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!.conversation)!;
    const below = async () => (await studio.harness.snapshot(WorkDoc, coordinator, BG))?.units ?? {};
    const question = async (name: string) => (await studio.harness.snapshot(UnitInfoDoc, conversationId((await below())[name]!.conversation)!, BG))?.question;
    const studyState = async () => (await studio.engine.study((await below()).u1!.studyId!)).state;
    const seen = async () => ({ top: (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units, below: await below(), held: held.length, studyInputs, appendixInputs });
    await until(
      async () => held.length === 1 && (await below()).u2?.status === "paused" && (await below()).u3?.status === "waiting_input" && (await unitStatus(studio, id, "u1")) === "running",
      "the study held mid-turn, part two paused by its coordinator and the appendix waiting for an answer",
      60_000,
      seen,
    );
    assert.equal(await studyState(), "running");
    const asked = (await question("u3"))!;

    await studio.extensions.work.plan(studio.harness, parent, "p1", "pause", BG);
    await studio.harness.waitForIdle(BG);
    assert.equal(await unitStatus(studio, id, "u1"), "paused");
    const statuses = async () => Object.fromEntries(Object.entries(await below()).map(([name, unit]) => [name, [unit.status, unit.pausedBy ?? null]]));
    assert.deepEqual(await statuses(), { u1: ["paused", "parent"], u2: ["paused", null], u3: ["paused", "parent"] }, "the pause reached the study and the appendix; part two stays paused on its own");
    assert.equal(await studyState(), "paused");

    await studio.extensions.work.plan(studio.harness, parent, "p1", "resume", BG);
    await until(async () => held.length === 2, "the study to continue", 60_000, seen);
    assert.match(studyInputs[1]!, /The work above you was resumed: continue from where you stopped\.\n\n\[Source: the platform, about the work this unit serves; not the user or the coordinating agent\./);
    assert.equal(await studyState(), "running", "the study begins again with its unit");
    assert.deepEqual(await statuses(), { u1: ["running", null], u2: ["paused", null], u3: ["waiting_input", null] }, "work paused on its own is not resumed by the work above");
    assert.deepEqual(await question("u3"), asked, "the appendix waits for the same answer: the resume answered nothing");
    assert.equal(appendixInputs.length, 1, "and it was handed nothing");
    held[1]!.release();
  } finally {
    for (const turn of held) turn.release();
    await studio.close();
  }
});

test("pausing a study unit in the middle of its turn pauses its study, and resuming begins it again", async () => {
  const held: { release: () => void }[] = [];
  const inputs: string[] = [];
  const models = scriptedModels(
    byActor({
      copilot: ({ messages, last, text }) => (last.role === "user" && text === "Research momentum" ? call("data_prepare_example", { professional: true }) : (studyStart(messages, last, text) ?? say("ok"))),
      study: ({ last, text, signal }) => {
        if (last.role !== "user") return say("Measuring.");
        inputs.push(text);
        return new Promise((resolve) => {
          held.push({ release: () => resolve(say("Measuring.")) });
          signal?.addEventListener("abort", () => resolve(say("Measuring.")), { once: true });
        });
      },
      task: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "pause-study-turn");
  try {
    const { id } = await studio.conversations.create();
    const copilot = await studio.conversations.conversation(id);
    await studio.conversations.send(id, "Research momentum");
    await until(async () => held.length === 1, "the study agent's first turn");
    const study = async () => (await studio.engine.study((await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u1!.studyId!)).state;
    assert.equal(await study(), "running");
    await studio.extensions.work.stop(studio.harness, copilot, "u1", "pause", BG);
    await studio.harness.waitForIdle(BG);
    assert.equal(await unitStatus(studio, id, "u1"), "paused");
    assert.equal(await study(), "paused", "a pause keeps the study resumable");
    assert.equal((await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u1!.summary, "Paused on request; resuming continues it from where it stopped.");
    await studio.extensions.work.send(studio.harness, copilot, "u1", "Continue from where you stopped.", false, BG);
    await until(async () => held.length === 2, "the resumed turn");
    assert.equal(await study(), "running");
  } finally {
    for (const turn of held) turn.release();
    await studio.close();
  }
});

test("a study start the unit layer refuses leaves no study running", async () => {
  // A refusal after admission would leave a study running that no unit drives (found 10-20: work_start with skills).
  const running = () => {
    const database = new DatabaseSync(join(fixture.root, "research.sqlite"), { readOnly: true });
    try {
      return (database.prepare("SELECT count(*) AS n FROM tasks WHERE state='running'").get() as { n: number }).n;
    } finally {
      database.close();
    }
  };
  const before = running();
  const models = scriptedModels(
    byActor({
      copilot: ({ last, text }) => {
        if (last.role === "user") return call("data_prepare_example", { professional: true });
        if (last.role === "toolResult" && text.includes("synthetic-pit-research-market") && !text.includes('"request"'))
          return call("study_draft", { objective: "Momentum IC.", dataset: json(last).id, auto_fields: [], budget: { experiments: 2 } });
        if (last.role === "toolResult" && text.includes('"prepared_by_agent"'))
          return call("work_start", { title: "Momentum", research: true, objective: "Measure momentum IC.", study_draft: json(last).draft_id, skills: ["skill-anything"] });
        return say("Refused.");
      },
      study: () => say("unused"),
      task: () => say("unused"),
    }),
  );
  const studio = await openStudio(fixture, models, "refused-start");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Measure momentum");
    await studio.harness.waitForIdle(BG);
    const messages = await copilotMessages(studio, id);
    const refusal = messages.find((message) => message.role === "toolResult" && message.toolName === "work_start");
    assert.match(JSON.stringify(refusal?.content), /Skills are handed along with work that is not a study/, transcript(messages));
    assert.deepEqual((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {}, {}, "no unit started");
    assert.equal(running(), before, "no study left running");
  } finally {
    await studio.close();
  }
});

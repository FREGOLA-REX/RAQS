// Work units end to end: a copilot drafts and starts a study, the study unit plans, computes on the real
// engine, delivers with evidence and finishes; the supervisor reports back exactly once.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Task } from "@earendil-works/pi-durable";
import { conversationId } from "../src/agent/documents.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { turnOutcomes } from "../src/agent/guard.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { call, calls, type Fixture, openStudio, say, scriptedModels, startEngine, transcript } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("an older Supervisor cannot claim the same answer before the current Supervisor settles", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Read the result.")), "supervisor-order");
  try {
    const owner = conversationId((await studio.conversations.create("Owner")).id)!;
    const child = await studio.conversations.create("Assigned work");
    const definition = studio.extensions.copilot.flatMap(extension => extension.tasks ?? [])
      .find(task => task.definition.name === "raqs.work-supervisor")?.definition;
    assert.ok(definition);
    const input = { unit: "u1", conversation: child.id, message: "Read the report.", steer: true };
    const opts = { ownership: { kind: "conversation" as const }, conversationId: owner };
    const answer = 123;
    const checkpoint = { phase: "decide", status: "done", summary: "The adopted report is readable.", answer };
    const atDecision = { definition: { ...definition, initial: () => checkpoint } } as Task<typeof input, typeof checkpoint, null, object>;

    // Recreate the order in which two already scheduled Supervisors can reach the same answer.
    const first = await studio.harness.commit(async tx => {
      (await tx.doc(WorkDoc, owner)).units.u1 = {
        title: "Read the report", status: "running", mode: "general", origin: "fixture",
        conversation: child.id, anchor: 0, created: studio.clock.now(), supervisor: 0, reported: [],
      };
      return tx.createTask(atDecision, input, opts);
    }, BG);
    await studio.harness.waitForTask(first, BG);
    const old = (await studio.harness.snapshot(WorkDoc, owner, BG))?.units.u1;
    assert.equal(old?.status, "running");
    assert.equal(old?.publications?.length, 1, "the old attempt is archived");
    assert.deepEqual(old?.reported, []);

    const second = await studio.harness.commit(async tx => {
      const current = await tx.createTask(atDecision, input, opts);
      (await tx.doc(WorkDoc, owner)).units.u1!.supervisor = Number(current);
      return current;
    }, BG);
    await studio.harness.waitForTask(second, BG);
    const result = (await studio.harness.snapshot(WorkDoc, owner, BG))?.units.u1;
    assert.equal(result?.status, "done");
    assert.deepEqual(result?.reported, [answer]);
    assert.deepEqual(result?.answerRef, { entry: answer });
    assert.equal(result?.publications?.length, 2);
    assert.equal(result?.resultRef?.entry, result?.publications?.at(-1));
  } finally {
    await studio.close();
  }
});

const systemText = (messages: readonly Message[]) =>
  messages
    .flatMap((message) =>
      message.role !== "system"
        ? []
        : [
            typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""),
            ...Object.values(message.sections ?? {}).filter((value): value is string => typeof value === "string"),
          ],
    )
    .join("\n");

function lastToolJson(messages: readonly Message[]): Record<string, any> {
  const result = messages.findLast((message) => message.role === "toolResult");
  const text = result && result.role === "toolResult" ? (result.content[0] as { text: string }).text : "{}";
  return JSON.parse(text.startsWith("{") ? text : "{}");
}

test("a study unit plans, computes, finishes and reports back once", async () => {
  const reads: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const unit = systemText(messages).includes("You run one admitted quantitative study");
    if (!unit) {
      // The copilot reads the unit's result as a reader: the overview first, then one section.
      if (last.role === "user" && text.includes("[Work unit u1")) return call("work_result", { unit: "u1" });
      if (last.role === "toolResult" && last.toolName === "work_result" && !text.includes('"section"')) {
        reads.push(text);
        return call("work_result", { unit: "u1", section: "deliveries" });
      }
      if (last.role === "toolResult" && last.toolName === "work_result") {
        reads.push(text);
        return say("The study is done; see the results.");
      }
      if (last.role === "user" && text.includes("momentum")) return call("data_prepare_example", { professional: true });
      if (last.role === "toolResult" && text.includes("synthetic-pit-research-market") && !text.includes('"request"')) {
        const dataset = lastToolJson(messages).id;
        return call("study_draft", { objective: "Test 20-day momentum IC.", dataset, auto_fields: [], budget: { experiments: 2 } });
      }
      if (last.role === "toolResult" && text.includes('"prepared_by_agent"')) {
        return call("work_start", {
          title: "Momentum factor",
          research: true,
          objective: "Measure the IC of 20-day momentum.",
          study_draft: lastToolJson(messages).draft_id,
        });
      }
      if (last.role === "toolResult" && text.includes("Started u1")) return say("Started study u1.");
      return say("copilot: unexpected");
    }
    if (last.role === "user" && text.includes("Work: Momentum factor")) {
      return call("plan_set", { goal: "Measure momentum IC", steps: [{ id: "analyze", title: "Factor diagnostics" }] });
    }
    if (last.role === "toolResult" && text.includes("[Plan p1, revision 1]") && !text.includes("delivered")) {
      return call("tool_search", { query: "deflated Sharpe probability of backtest overfitting audit" });
    }
    if (last.role === "toolResult" && text.includes("selection_audit")) {
      return call("factor_analyze", { candidate: { name: "mom20", expression: "$close/Ref($close,20)-1" } });
    }
    if (last.role === "toolResult" && text.includes('"purpose":"factor"')) {
      const artifact = lastToolJson(messages).artifact_id;
      return call("plan_deliver", { step: "analyze", status: "delivered", summary: "IC measured", evidence: [artifact] });
    }
    if (last.role === "toolResult" && text.includes("[delivered] analyze")) {
      const artifact = /art-[0-9a-f]{24}/.exec(JSON.stringify(messages))![0];
      return call("study_finish", { summary: "20-day momentum IC is weak on simulated data.", evidence: [artifact], report: { verdict: "20-day momentum is weak on this data.", findings: ["IC is close to zero."], limitations: ["Simulated data."], next_steps: [] } });
    }
    if (last.role === "toolResult" && text.includes('"state":"completed"')) return say("Momentum IC is weak; simulated data only.");
    return say("unit: unexpected");
  });
  // The engine's own on-demand tools and tool_search, as tool_loading=full keeps them; tiered loading is tiers.test.ts's.
  const studio = await openStudio(fixture, models, "work-study", { switches: { tool_loading: "full" } });
  try {
    const created = await studio.conversations.create("Momentum study");
    await studio.conversations.send(created.id, "Help me research a momentum factor");
    const copilot = await studio.conversations.conversation(created.id);
    // The copilot answers first; the unit reports back later and the copilot answers again.
    const reported = async () => {
      const units = (await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units ?? {};
      return units.u1?.status === "done";
    };
    // Real engine computation: allow for a loaded machine.
    for (let tries = 0; tries < 2400 && !(await reported()); tries++) await delay(50);
    await studio.harness.waitForIdle(BG);

    // The unit commits "done" before its supervisor posts the receipt. Wait for the parent to consume that report
    // and answer; idle in the gap before the post is not delivery or downstream consumption.
    const parentAnswered = async () => {
      const { messages } = await copilot.context(BG);
      const at = messages.findLastIndex((message) => message.role === "user" && JSON.stringify(message.content).includes("[Work unit u1"));
      return at >= 0 && messages.slice(at + 1).some((message) => message.role === "assistant" && message.content.some((block) => block.type === "text" && block.text.trim()) && !message.content.some((block) => block.type === "toolCall")) && !(await studio.conversations.busy(created.id));
    };
    for (let tries = 0; tries < 400 && !(await parentAnswered()); tries++) await delay(25);
    assert.ok(await parentAnswered(), "the report reached its parent, which consumed it and answered");

    const work = (await studio.harness.snapshot(WorkDoc, copilot.id, BG))!;
    const unit = work.units.u1!;
    const unitView = await studio.harness.conversation(conversationId(unit.conversation)!, BG);
    const unitMessages = (await unitView!.context(BG)).messages;
    assert.equal(unit.status, "done", transcript(unitMessages));
    assert.ok((await studio.harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, BG))!.execution!.extensions.includes("memory-recall"), "a research study reads the user's lasting entries");
    // Specialist tools are listed by purpose, loaded on demand, and then offered like any other tool.
    assert.match(systemText(unitMessages), /load on demand[\s\S]*- selection_audit: /);
    const added = unitMessages.flatMap((message) => (message.role === "system" ? (message.toolsAdded ?? []).map((tool) => tool.name) : []));
    assert.ok(added.includes("backtest_run") && !added.slice(0, added.indexOf("tool_search") + 1).includes("selection_audit"));
    assert.ok(added.includes("selection_audit"), "tool_search loaded selection_audit");
    assert.match(unit.studyId!, /^study-[0-9a-f]{20}$/);
    const study = await studio.engine.study(unit.studyId!);
    assert.equal(study.state, "completed");
    assert.equal(study.experiments, 1);
    assert.deepEqual((study.answer as any).deliveries.map((item: any) => [item.step, item.status]), [["analyze", "delivered"]]);

    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(unit.conversation)!, BG))?.plans.p1;
    assert.equal(plan?.steps[0]?.status, "delivered");

    const { messages } = await copilot.context(BG);
    const reports = messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes("[Work unit u1"));
    assert.equal(reports.length, 1, "the unit reports exactly once");
    assert.match(JSON.stringify(reports[0]!.content), /Momentum IC is weak/, "the report carries the unit's answer");
    const reportAt = messages.findLastIndex((message) => message === reports[0]);
    const answer = messages.slice(reportAt + 1).findLast((message) => message.role === "assistant" && !message.content.some((block) => block.type === "toolCall"))!;
    assert.equal(answer.role, "assistant");
    assert.match(JSON.stringify(answer.content), /The study is done/, transcript(messages));
    const [overview, deliveries] = reads.map((text) => JSON.parse(text));
    assert.deepEqual(overview.steps.map((step: { id: string; status: string }) => [step.id, step.status]), [["analyze", "delivered"]]);
    assert.ok(overview.sections.deliveries && !("study" in overview && typeof overview.study === "object"), "the overview indexes the result instead of carrying it");
    assert.equal(deliveries.total, 1);
    // The records its work produced come from the platform, not from its answer (round 9, item 7).
    assert.ok(overview.records.some((item: string) => /^art-[0-9a-f]{24} \(factor_analyze\)$/.test(item)), JSON.stringify(overview.records));

    // Learning runs the study's step again as a replay (platform design §43): the same request, its own study tools,
    // its report as the answer; it counts nowhere and is listed nowhere.
    const info = (await studio.harness.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, BG))!;
    const runner = studio as unknown as { sandboxRun(execution: NonNullable<typeof info.execution>, task: string): Promise<{ answer: string; limited: boolean; replay?: string } | undefined> };
    const replayed = await runner.sandboxRun(info.execution!, "Work: Momentum factor\n\nMeasure the IC of 20-day momentum.");
    assert.ok(replayed && !replayed.limited && replayed.replay, JSON.stringify(replayed));
    assert.match(replayed.answer, /20-day momentum is weak on this data/, "the replay answers with its report");
    const again = await studio.engine.study(replayed.replay!);
    assert.equal(again.state, "completed");
    assert.equal(again.experiments, 1, "the replay measured afresh");
    assert.equal((await studio.engine.study(unit.studyId!)).experiments, 1, "the study it replays is unchanged");
    const listed = (await studio.engine.call("study.list", { limit: 50 }, { kind: "workspace" }, "test-list-replays", {})) as { studies: { study_id: string }[] };
    assert.ok(!listed.studies.some((item) => item.study_id === replayed.replay), "a replay is listed nowhere");
    assert.ok(!(await studio.engine.outputs({ limit: 100 })).outputs.some((item) => item.attachments.some((attachment) => attachment.ref === `study:${replayed.replay}`)), "and attached to no output");
    assert.equal(deliveries.items[0].step, "analyze");
  } finally {
    await studio.close();
  }
});

test("a request starts at most 60 work units anywhere below it, and the start past that is refused with its reason", async () => {
  // A guard against runaway work (platform design §43), counted in the user's conversation per request.
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("You complete one piece of work handed to you")) return say("Checked.");
    if (last.role === "user" && text === "Start two checks") return call("work_start", { title: "Check one", objective: "Check the first cost figure." });
    if (last.role === "toolResult" && last.toolName === "work_start" && !last.isError) return call("work_start", { title: "Check two", objective: "Check the second cost figure." });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "request-units");
  try {
    const { id } = await studio.conversations.create();
    const root = `${id}/many-units`;
    await studio.harness.commit(async (tx) => {
      (await tx.doc(WorkDoc, conversationId(id)!)).started = [{ root, units: 59 }];
    }, BG);
    await studio.conversations.send(id, "Start two checks", { requestId: "many-units" });
    await studio.harness.waitForIdle(BG);
    const work = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!;
    assert.deepEqual(Object.values(work.units).map((unit) => unit.title), ["Check one"]);
    assert.deepEqual(work.started, [{ root, units: 60 }]);
    // The refusal reaches the agent as the tool's error, with its reason.
    const results = (await (await studio.conversations.conversation(id)).context(BG)).messages.filter((message) => message.role === "toolResult" && message.toolName === "work_start");
    assert.deepEqual(results.map((message) => message.role === "toolResult" && message.isError), [false, true]);
    assert.match(transcript(results), /started 60 work units, a guard against runaway work/);
  } finally {
    await studio.close();
  }
});

test("a long unit answer arrives as a bounded receipt and its parent reads omitted evidence from the exact original", async () => {
  const original = '# Review\n' + 'Source notes "quoted"\\\n'.repeat(4000) + '# Risk limits\nThe decisive late limit is 17 units.\n';
  let receipt = '', rebuilt = '', found = '', reread = '';
  let published = 0, replaying = false, rejecting = false, rejected = false;
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("You complete one piece of work handed to you")) return { ...say(original), content: [{ type: "text", text: original.slice(0, 40000) }, { type: "text", text: original.slice(40000) }] };
    if (last.role === "user" && text === "Read the long review") return call("work_start", { title: "Source review", objective: "Read and return the supplied synthetic source notes and risk limit." });
    if (last.role === "user" && text.includes('[Work unit u1')) { receipt = text; return call('work_result', { unit: 'u1', section: 'answer', keyword: 'decisive late limit', context: 1 }); }
    if (last.role === "user" && text === "Read the published original again") { replaying = true; return call("work_result", { unit: "u1", section: "answer", answer_entry: published, keyword: "decisive late limit", context: 1 }); }
    if (last.role === "user" && text === "Read an unpublished entry") { rejecting = true; return call("work_result", { unit: "u1", section: "answer", answer_entry: published - 1 }); }
    if (last.role === 'toolResult' && last.toolName === 'work_result') {
      if (rejecting) { rejected = last.isError === true; rejecting = false; return say("The unpublished reference was refused."); }
      assert.equal(last.isError, false, text.slice(0, 400));
      if (replaying) { const page = JSON.parse(text); reread = page.hits[0].text; replaying = false; return say(reread.trim()); }
      assert.ok(text.length <= 16000);
      const page = JSON.parse(text);
      if (page.mode === 'search') { found = page.hits[0].text; return call('work_result', { unit: 'u1', section: 'answer', offset: 0 }); }
      rebuilt += page.text;
      return page.next_offset === null ? say(found.trim()) : call('work_result', { unit: 'u1', section: 'answer', offset: page.next_offset });
    }
    return say('The review has started.');
  });
  const studio = await openStudio(fixture, models, 'work-long-receipt');
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, 'Read the long review');
    for (let tries = 0; tries < 800 && (!receipt || await studio.conversations.busy(id)); tries++) await delay(25);
    await studio.harness.waitForIdle(BG);
    assert.ok(receipt.length > 0 && receipt.length <= 16000, `completion receipt uses ${receipt.length} characters`);
    assert.match(receipt, /work_result/); assert.match(receipt, /Risk limits/);
    assert.ok(!receipt.includes('The decisive late limit is 17 units.'));
    assert.ok(rebuilt === original, `parent recovered ${rebuilt.length} of ${original.length} original characters`);
    assert.match(found, /The decisive late limit is 17 units/);
    const work = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!;
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, conversationId(work.units.u1!.conversation)!, BG))?.answer, original);
    const entries = (await (await studio.conversations.conversation(id)).entries({ order: 'ascending' }, 500, undefined, BG)).items;
    const reports = entries.filter(entry => entry.kind === 'raqs.work-report');
    assert.equal(reports.length, 1);
    published = work.units.u1!.answerRef!.entry;
    assert.ok(published > 1 && work.units.u1!.reported.includes(published));
    assert.deepEqual((reports[0]!.data as { answerRef?: unknown }).answerRef, { conversation: work.units.u1!.conversation, entry: published });
    await studio.harness.commit(async (tx) => { (await tx.doc(UnitInfoDoc, conversationId(work.units.u1!.conversation)!)).answer = "A later mutable cache value, not the published source."; }, BG);
    await studio.conversations.send(id, "Read the published original again");
    await studio.harness.waitForIdle(BG);
    assert.match(reread, /The decisive late limit is 17 units/, "the versioned read uses its native original, not the later cache");
    assert.ok(!work.units.u1!.reported.includes(published - 1));
    await studio.conversations.send(id, "Read an unpublished entry");
    await studio.harness.waitForIdle(BG);
    assert.equal(rejected, true, "a caller cannot turn a work-unit reader into an arbitrary native-entry reader");
  } finally { await studio.close(); }
});

test("work done again names the finished unit it replaces, which must exist and have ended", async () => {
  // Platform design §43.9: the agent that starts the work says what it replaces; the platform records it.
  const models = scriptedModels(async ({ messages, last, text }) => {
    // The unit takes a moment, so the second start finds it still under way.
    if (systemText(messages).includes("You complete one piece of work handed to you")) return (await delay(1500), say("Checked."));
    if (last.role === "user" && text === "Check it") return call("work_start", { title: "Check", objective: "Check the cost figure." });
    if (last.role === "toolResult" && last.toolName === "work_start" && !last.isError && text.includes("Started u1")) return call("work_start", { title: "Check again", objective: "Check the cost figure again.", replaces: "u1" });
    if (last.role === "toolResult" && last.toolName === "work_start" && last.isError && text.includes("still under way")) return call("work_start", { title: "Check other", objective: "Check another figure.", replaces: "u7" });
    if (last.role === "user" && text === "Redo it") return call("work_start", { title: "Check again", objective: "Check the cost figure again.", replaces: "u1" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "work-replaces");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check it");
    await studio.harness.waitForIdle(BG);
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await new Promise((done) => setTimeout(done, 25));
    await studio.harness.waitForIdle(BG);
    const refused = (await (await studio.conversations.conversation(id)).context(BG)).messages.filter((message) => message.role === "toolResult" && message.toolName === "work_start" && message.isError);
    assert.match(transcript(refused), /u1 is still under way; stop it or let it finish/);
    assert.match(transcript(refused), /No unit u7 in this conversation to replace/);
    await studio.conversations.send(id, "Redo it");
    await studio.harness.waitForIdle(BG);
    const work = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!;
    assert.deepEqual(Object.entries(work.units).map(([name, unit]) => [name, unit.replaces ?? null]), [["u1", null], ["u2", "u1"]]);
  } finally {
    await studio.close();
  }
});

test("a unit whose answer says what it will do next and ends is reminded once, and its result is what it did then (C1 on r49)", async () => {
  const judged: string[] = [];
  const inputs: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("ended its turn in a research conversation")) {
      judged.push(text);
      return call("record_turn_end", { ended: text.includes("I'm checking") ? "stopped_early" : "comes_back_to_the_user", why: "it said it is checking the sections and ended" });
    }
    if (systemText(messages).includes("You complete one piece of work handed to you")) {
      if (last.role === "user") inputs.push(text);
      return say(inputs.length === 1 ? "I'm checking the report's sections now." : "Synthesis: the report's nine sections make 15 testable claims.");
    }
    if (last.role === "user" && text === "Summarize the report") return call("work_start", { title: "Summarize", objective: "Summarize the report's nine sections." });
    return say("Noted.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "work-stalled-unit");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Summarize the report");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(25);
    await studio.harness.waitForIdle(BG);
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    assert.equal(unit.status, "done");
    // The conversation's own waiting turns are read too (§60, C1 on r50 #5); the unit's reading is the one about its answer.
    assert.match(judged.find((text) => text.includes("I'm checking the report's sections now.")) ?? "", /^The user's request:\n[\s\S]*Summarize the report's nine sections\.[\s\S]*The message:\nI'm checking the report's sections now\./, "read against what the unit was asked");
    assert.match(inputs[1]!, /^\[The platform's turn guard, not the user or the coordinating agent: this unit ended its turn saying what it would do next, or that it could not go on, without doing it: it said it is checking the sections and ended\.\] Do it now/);
    assert.equal(inputs.length, 2, "reminded once; its second answer came back to its starter");
    const reported = (await (await studio.conversations.conversation(id)).context(BG)).messages.filter((message) => message.role === "user").map((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => ("text" in part ? part.text : "")).join(""))).join("\n");
    assert.match(reported, /Synthesis: the report's nine sections make 15 testable claims/);
    assert.doesNotMatch(reported, /I'm checking the report's sections now/, "the progress note is not reported as the result");
  } finally {
    await studio.close();
  }
});

test("a plan hands along only what its doer reads by that route; a source, a dataset or an unknown id is refused with where it belongs (C1 on r44 and r50)", async () => {
  const refusals: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    const step = (inputs: JsonObject) => call("plan_set", { goal: "Read the momentum report", steps: [{ id: "read", title: "Read the report", assignee: { kind: "general" }, inputs }] });
    if (last.role === "user" && text === "Plan the reading") return step({ memories: ["res-1dbda67d22c0fee334e0", "data-620d0000000000000000"] });
    if (last.role === "toolResult" && last.toolName === "plan_set" && last.isError) {
      refusals.push(text);
      if (refusals.length === 1) return step({ memories: ["memory-made-up"], outputs: ["output-0000000000000000"] });
      // A topology written as a description is refused here, not later at team_start (C1 r52, finding 127).
      if (refusals.length === 2) return call("plan_set", { goal: "Read the momentum report", steps: [{ id: "read", title: "Read the report", assignee: { kind: "team", topology: "Independent attempts with cross-review" } }] });
      return step({});
    }
    return say("Planned.");
  });
  const studio = await openStudio(fixture, models, "plan-inputs");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Plan the reading");
    await studio.harness.waitForIdle(BG);
    assert.equal(refusals.length, 3);
    assert.match(refusals[0]!, /res-1dbda67d22c0fee334e0 is a Library source, which every unit reads with resource_outline and resource_read: name it in the work instead/);
    assert.match(refusals[0]!, /data-620d0000000000000000 is a dataset, which every unit reads with data_describe/);
    assert.match(refusals[1]!, /memory-made-up is no remembered entry you can read/);
    assert.match(refusals[1]!, /output-0000000000000000 is no output/);
    assert.match(refusals[2]!, /step read: Independent attempts with cross-review is no team topology; the topologies are diverge, /);
    assert.equal((await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))?.plans.p1?.steps[0]?.inputs, undefined, "the plan set has nothing false to hand along");
  } finally {
    await studio.close();
  }
});

test("a unit that says it cannot go on for lack of a tool it holds is read as stopped early, and told what it holds (C1 on r50)", async () => {
  const judged: string[] = [];
  const inputs: string[] = [];
  let purposeRead = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("ended its turn in a research conversation")) {
      const original = messages.find(message => message.role === "user");
      const inspected = typeof original?.content === "string" ? original.content : "";
      const claims = inspected.includes("I can't access the report") && /Tools it holds or can load: [^\n]*resource_read/.test(inspected);
      if (last.role === "user") judged.push(text);
      // The reading is shown each tool's registered purpose (§138.1).
      if (claims) purposeRead = inspected.split("\n").find((line) => line.startsWith("- resource_read: ")) ?? "";
      return call("record_turn_end", { ended: claims ? "stopped_early" : "comes_back_to_the_user", why: claims ? "it said it cannot access the report although it holds resource_read" : "answered" });
    }
    if (systemText(messages).includes("You complete one piece of work handed to you")) {
      if (last.role === "user") inputs.push(text);
      return say(inputs.length === 1 ? "I can't access the report or delegate its reading in this run." : "The report's nine sections, summarized.");
    }
    if (last.role === "user" && text === "Read the report") return call("work_start", { title: "Read", objective: "Read the momentum report section by section." });
    return say("Noted.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "work-claims-access");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Read the report");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(25);
    await studio.harness.waitForIdle(BG);
    assert.match(judged[0]!, /Tools it holds or can load: [^\n]*resource_read/, "the reading sees what the unit holds");
    assert.match(purposeRead, /Read a source in the Library/, "the supervisor is shown the same scoped registered purpose");
    assert.match(inputs[1]!, /without doing it: it said it cannot access the report although it holds resource_read\.\] Do it now[\s\S]*Your tools now: /, "reminded with its tools");
    assert.equal(inputs.length, 2);
  } finally {
    await studio.close();
  }
});

test("a turn that says it paused work is read beside the calls it made for the request, also while that work runs (C1 on r50)", async () => {
  let captured = 0;
  const judged: string[] = [];
  const reminders: string[] = [];
  const models = scriptedModels(async ({ messages, last, text }) => {
    if (systemText(messages).includes("ended its turn in a research conversation")) {
      if (process.env.RAQS_GUARD_CAPTURE_OUT) {
        const out = process.env.RAQS_GUARD_CAPTURE_OUT;
        await mkdir(out, { recursive: true });
        await writeFile(join(out, `pause-inspection-${++captured}.json`), JSON.stringify({ system: systemText(messages), prompt: text, scope: "Existing real engine/unit lifecycle with a scripted supervisor; native inspector replays receive no scripted verdict", snapshot: process.cwd() }, null, 2), { flag: "wx" });
      }
      judged.push(text);
      const claimed = /Calls it made for this request: none/.test(text) && text.includes("is paused");
      return call("record_turn_end", { ended: "comes_back_to_the_user", why: claimed ? "it says the check is paused, and no call paused it" : "read", ...(claimed ? { unbacked: { quote: "The check is paused.", reason: "it says the check is paused, and no call paused it" } } : {}) });
    }
    if (systemText(messages).includes("You complete one piece of work handed to you")) return (await delay(3000), say("Checked."));
    if (last.role === "user" && text === "Check the cost figure") return call("work_start", { title: "Check", objective: "Check the cost figure." });
    if (last.role === "user" && text === "Hold the check for now") return say("The check is paused.");
    if (last.role === "user" && text.includes("you told the user you did something")) {
      reminders.push(text);
      return call("work_stop", { unit: "u1", mode: "pause" });
    }
    if (turnOutcomes(messages).items.some((item) => item.call === "work_stop(u1, pause)" && item.outcome === "succeeded")) return say("The check is paused now.");
    return say("Started.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "work-claimed-pause");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check the cost figure");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Hold the check for now");
    for (let tries = 0; tries < 400 && !judged.some((text) => text.includes("work_stop(u1, pause)")); tries++) await delay(25);
    await studio.harness.waitForIdle(BG);
    const claimed = judged.find((text) => text.includes("The check is paused."))!;
    assert.match(claimed, /Calls it made for this request: none\n/, "the claim meets the same request's call inventory");
    assert.match(claimed, /The message:\nThe check is paused\./, "the actual authored statement is retained beside the evidence inventory");
    assert.match(reminders[0]!, /The original claim is "The check is paused\."/);
    assert.match(reminders[0]!, /within your current scope and authorization/);
    assert.ok(judged.some((text) => /Calls it made for this request: work_stop\(u1, pause\)/.test(text)), "the call that did it is named with what it did (finding 156)");
    assert.ok(judged.some((text) => text.includes("work_stop(u1, pause)") && text.includes("The check is paused now.")), "the synthetic supervisor reports the real successful effect");
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!.status, "paused");
  } finally {
    await studio.close();
  }
});

test("taking back a turn that stopped earlier work says that work stays stopped, to the page and to the model (C1 on r50)", async () => {
  const seen: string[] = [];
  const models = scriptedModels(async ({ messages, last, text }) => {
    if (systemText(messages).includes("You complete one piece of work handed to you")) return (await delay(5000), say("Checked."));
    if (last.role === "user" && text === "Check the cost figure") return call("work_start", { title: "Check", objective: "Check the cost figure." });
    if (last.role === "user" && text === "Stop the check") return call("work_stop", { unit: "u1", mode: "cancel" });
    if (last.role === "user" && text === "Where are we?") seen.push(messages.filter((message) => message.role === "system" && typeof message.content === "string").map((message) => message.content as string).join("\n"));
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "work-revert-stays");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check the cost figure");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(id, "Stop the check");
    await studio.harness.waitForIdle(BG);
    const reverted = await studio.conversations.revert(id);
    assert.deepEqual(reverted.units, [], "the taken-back turn started nothing");
    assert.deepEqual(reverted.stays.map((item) => [item.unit, item.status]), [["u1", "stopped"]], "the stop it made is not undone, and says so");
    await studio.conversations.send(id, "Where are we?");
    await studio.harness.waitForIdle(BG);
    assert.match(seen[0]!, /Earlier, the user took back a request, and the platform undid what that request did, except this: u1 "Check" was stopped by it and stays so, with its studies/);
  } finally {
    await studio.close();
  }
});

test("a unit of a taken-back request stays discarded and reports nothing, however its run settles (94 on C1 r50)", async () => {
  const models = scriptedModels(async ({ messages, last, text }) => {
    if (systemText(messages).includes("You complete one piece of work handed to you")) return (await delay(1500), say("Checked after all."));
    if (last.role === "user" && text === "Check the cost figure") return call("work_start", { title: "Check", objective: "Check the cost figure." });
    return say("Started.");
  });
  const studio = await openStudio(fixture, models, "work-revert-silent");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check the cost figure");
    for (let tries = 0; tries < 200 && !(await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1; tries++) await delay(25);
    const reverted = await studio.conversations.revert(id);
    assert.deepEqual(reverted.units, ["u1"]);
    await delay(2500);
    await studio.harness.waitForIdle(BG);
    const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    assert.equal(unit.status, "discarded", "it stays discarded");
    const entries = (await (await studio.conversations.conversation(id)).context(BG)).entries;
    const after = entries.slice(entries.findIndex((entry) => entry.kind === "raqs.revert") + 1);
    assert.ok(!after.some((entry) => entry.kind === "raqs.work-report"), "no report of the taken-back work arrives");
    // Taking the same turn back again is how a take-back cut short completes: it changes nothing done already.
    const again = await studio.conversations.revert(id);
    assert.equal(again.reverted, reverted.reverted);
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!.status, "discarded");
    const later = (await (await studio.conversations.conversation(id)).context(BG)).entries;
    assert.ok(!later.slice(later.findIndex((entry) => entry.kind === "raqs.revert") + 1).some((entry) => entry.kind === "raqs.work-report"));
  } finally {
    await studio.close();
  }
});


test("a plan set and work started on it in the same message run in order: the plan is there for the start (S1 on r56 and r60, finding 143)", async () => {
  const results: { tool: string; error: boolean; text: string }[] = [];
  const models = scriptedModels(({ last, text, messages }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");
    if (system.includes("You complete one piece of work handed to you")) return say("Coverage checked: no gaps.");
    if (last.role === "user" && text === "Check the data first") {
      return calls(
        ["plan_set", { goal: "Check the data, then compare", steps: [{ id: "check", title: "Check the data coverage", assignee: { kind: "general" } }, { id: "compare", title: "Compare the signals", depends_on: ["check"] }] }],
        ["work_start", { title: "Check the data coverage", objective: "Check the SSE 50 data's coverage.", plan: "p1", step: "check" }],
      );
    }
    if (last.role === "toolResult") {
      for (const message of messages.slice(messages.findLastIndex((item) => item.role === "assistant") + 1)) {
        if (message.role === "toolResult") results.push({ tool: message.toolName, error: Boolean(message.isError), text: JSON.stringify(message.content).slice(0, 200) });
      }
      return say("Started the check.");
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "plan-batch");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check the data first");
    await studio.harness.waitForIdle(BG);
    const start = results.find((result) => result.tool === "work_start");
    assert.ok(start && !start.error, `the start found its plan: ${JSON.stringify(results)}`);
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.step, "check");
  } finally {
    await studio.close();
  }
});

test("every agent is told today's date: the conversation and the unit it starts (S1 on r77, finding 167)", async () => {
  const { todayLine } = await import("../src/shared/today.ts");
  assert.equal(todayLine(Date.UTC(2026, 9, 25, 20, 0), "Asia/Shanghai"), "Today is 2026-10-26 (Asia/Shanghai).", "the date where the machine is");
  const seen: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You complete one piece of work handed to you")) return (seen.push(`unit:${system}`), say("Checked."));
    if (last.role === "user" && text === "Check the cost figure") return (seen.push(`conversation:${system}`), call("work_start", { title: "Check", objective: "Check the cost figure." }));
    return say("Started.");
  });
  const studio = await openStudio(fixture, models, "work-today");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Check the cost figure");
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status !== "done"; tries++) await delay(25);
    await studio.harness.waitForIdle(BG);
    const today = todayLine();
    assert.ok(seen.find((item) => item.startsWith("conversation:"))?.includes(today), "the conversation's agent");
    assert.ok(seen.find((item) => item.startsWith("unit:"))?.includes(today), "the unit's agent");
  } finally {
    await studio.close();
  }
});

test("with the conversation deciding with the recommendation, a choice put to the user is read as no ending and the turn takes its recommendation (§72)", async () => {
  for (const mode of ["auto", "approve"] as const) {
    const judged: string[] = [];
    const inputs: string[] = [];
    const models = scriptedModels(({ messages, last, text }) => {
      if (systemText(messages).includes("ended its turn in a research conversation")) {
        judged.push(text);
        const decides = text.includes("The user decides with the recommendation in this conversation.") && text.includes("I recommend the 20-day window");
        return call("record_turn_end", decides ? { ended: "stopped_early", why: "it asked whether to use the 20-day or the 60-day window, recommending 20 days", decided: { choice: "Should I use the 20-day or the 60-day window? I recommend the 20-day window, since the data starts in 2023." } } : { ended: "comes_back_to_the_user", why: "it asks the user to choose" });
      }
      if (last.role === "user") inputs.push(text);
      if (last.role === "user" && text === "Compare momentum windows") return say("Should I use the 20-day or the 60-day window? I recommend the 20-day window, since the data starts in 2023.");
      return say("Using the 20-day window, since the data starts in 2023.");
    }, { readsTurnEnds: true });
    const studio = await openStudio(fixture, models, `work-decides-${mode}`);
    try {
      const { id } = await studio.conversations.create();
      await studio.conversations.update(id, { decisions: mode });
      await studio.conversations.send(id, "Compare momentum windows");
      for (let tries = 0; tries < 200 && judged.length < (mode === "auto" ? 2 : 1); tries++) await delay(25);
      await studio.harness.waitForIdle(BG);
      if (mode === "approve") {
        assert.ok(!judged[0]!.includes("decides with the recommendation"), "asking is an ending when the user decides");
        assert.equal(inputs.length, 1, "no reminder");
        continue;
      }
      assert.match(inputs[1] ?? "", /the user decides with your recommendation in this conversation, and you put a choice to them: it asked whether to use the 20-day or the 60-day window, recommending 20 days\.\] Take the option you recommended, say in a line what you chose and why, and go on\. Only a choice the user alone makes waits for them: /);
    } finally {
      await studio.close();
    }
  }
});

test("a recommended choice read into a message that puts none is no verdict, and nothing is taken on it (QA 8904, 10-30)", async () => {
  const judged: string[] = [];
  const inputs: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("ended its turn in a research conversation")) {
      judged.push(text);
      return call("record_turn_end", { ended: "stopped_early", why: "it asked whether to evaluate the holdout, recommending it", decided: { choice: "Should I evaluate the holdout now? I recommend it." } });
    }
    if (last.role === "user") inputs.push(text);
    return say("After costs the baseline returned 43.6% with a 23.0% drawdown. The holdout was not evaluated.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "work-decides-unquoted");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.update(id, { decisions: "auto" });
    await studio.conversations.send(id, "Test momentum after costs");
    for (let tries = 0; tries < 200 && judged.length < 1; tries++) await delay(25);
    await studio.harness.waitForIdle(BG);
    await delay(500);
    assert.equal(judged.length, 1, "read once");
    assert.equal(inputs.length, 1, "no reminder: the quoted choice is not in the message");
  } finally {
    await studio.close();
  }
});

test("a studio opened without resume leaves a turn that was cut off where it stopped: nothing runs but what is called (D6 on r76)", async () => {
  let calls = 0;
  const models = scriptedModels(async ({ last, text }) => {
    if (last.role === "user" && text === "Compare momentum windows") {
      calls += 1;
      await delay(4_000);
      return say("Compared.");
    }
    return say("Noted.");
  });
  const first = await openStudio(fixture, models, "work-no-resume");
  const { id } = await first.conversations.create();
  await first.conversations.send(id, "Compare momentum windows");
  for (let tries = 0; tries < 200 && calls === 0; tries++) await delay(10);
  await first.close();
  assert.equal(calls, 1, "the turn was under way when Studio stopped");
  const again = await openStudio(fixture, models, "work-no-resume", { resume: false });
  try {
    await delay(1_000);
    assert.equal(calls, 1, "the cut-off turn did not run again");
  } finally {
    await again.close();
  }
  const resumed = await openStudio(fixture, models, "work-no-resume");
  try {
    for (let tries = 0; tries < 300 && calls === 1; tries++) await delay(10);
    assert.equal(calls, 2, "opened as usual, it goes on");
  } finally {
    await resumed.close();
  }
});

// Research teams end to end: a copilot starts a team, the lead briefs members, the platform runs the stages, shows each
// member only what the topology allows, assigns reviews, selects by an independent judge or by the engine's cohort
// comparison with one sealed evaluation, and the team reports back once.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { BindingDoc, conversationId } from "../src/agent/documents.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { startGateway } from "../src/http/server.ts";
import { RequestError } from "../src/shared/errors.ts";
import type { Studio } from "../src/studio.ts";
import { verifyCandidate } from "../src/team/adjudication.ts";
import { stageBudget, TeamDoc, teamRecord, type TeamState } from "../src/team/team.ts";
import { call, calls, type Fixture, openStudio, proposeBuild, say, scopeOf, scriptedModels, startEngine, transcript } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values(message.sections ?? {})].join("\n"))
    .join("\n");

const json = (message: Message): Record<string, any> => {
  if (message.role !== "toolResult") return {};
  const text = (message.content[0] as { text: string }).text;
  return text.startsWith("{") ? JSON.parse(text) : {};
};

/** The lead's side: brief two members, advance on every report or nudge, select, finish and answer. */
function lead(last: Message, text: string, members: JsonObject[]) {
  if (last.role === "user" && text.startsWith("Work:") && text.includes("Team question")) return call("team_stage", { members });
  if (last.role === "user") return call("team_stage", {});
  if (last.role === "toolResult" && last.toolName === "team_stage") {
    if (text.includes("call team_select")) return call("team_select", {});
    return say(text.includes("started") ? "Stage started; waiting for the members." : "Waiting for the other members.");
  }
  if (last.role === "toolResult" && last.toolName === "team_select") return call("team_finish", { summary: `Selected ${json(last).winner ?? "nothing"} by ${json(last).method}.` });
  if (last.role === "toolResult" && last.toolName === "team_finish") return say("Final: the momentum reading is better supported (see board).");
  return say("lead: unexpected");
}

async function teamOf(studio: Studio, copilot: string): Promise<{ state: TeamState; lead: NonNullable<ReturnType<typeof conversationId>> }> {
  const unit = (await studio.harness.snapshot(WorkDoc, conversationId(copilot)!, BG))!.units.u1!;
  const id = conversationId(unit.conversation)!;
  return { state: (await studio.harness.snapshot(TeamDoc, id, BG))!, lead: id! };
}

async function assertMemberRecordLinks(studio: Studio, parent: string) {
  const gateway = await startGateway(studio, { port: 0 });
  const base = `http://127.0.0.1:${gateway.port}`;
  const { lead: id } = await teamOf(studio, parent);
  const own = (await studio.harness.snapshot(WorkDoc, id, BG))!.units;
  try {
    const view = await fetch(base + `/api/conversations/${parent}/work`).then(r => r.json()) as { units: { team?: { stages: { members: { name: string; conversation?: string }[] }[] } }[] };
    const members = view.units.find(unit => unit.team)!.team!.stages.flatMap(stage => stage.members);
    assert(members.length > 0);
    for (const member of members) {
      assert.equal(member.conversation, own[member.name]!.conversation, "the host supplies the actual same-lead work identity");
      const response = await fetch(base + `/api/units/${member.conversation}/events?poll=`);
      assert.equal(response.status, 200);
      const events = await response.json() as { events: { type: string; entries?: unknown[] }[] };
      assert(events.events.some(event => event.type === "snapshot" && event.entries?.length), "the existing reader returns the original record");
    }
    await studio.harness.commit(async tx => {
      const team = await tx.doc(TeamDoc, id);
      team.stages[0]!.members.push("missing-record-fixture");
    }, BG);
    const missing = await fetch(base + `/api/conversations/${parent}/work`).then(r => r.json()) as typeof view;
    const orphan = missing.units.find(unit => unit.team)!.team!.stages[0]!.members.find(member => member.name === "missing-record-fixture")!;
    assert(!Object.hasOwn(orphan, "conversation"), "a legacy/missing unit never gets a guessed private id");
  } finally {
    await studio.harness.commit(async tx => {
      const team = await tx.doc(TeamDoc, id);
      team.stages[0]!.members = team.stages[0]!.members.filter(name => name !== "missing-record-fixture");
    }, BG);
    await gateway.close();
  }
}

async function until(check: () => Promise<boolean>, what: string, ms = 120_000, explain?: () => Promise<string>) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}${explain ? `\n${await explain()}` : ""}`);
    await delay(50);
  }
}

/** What a stuck team test shows: the copilot's transcript and the team's state. */
async function explain(studio: Studio, copilot: string): Promise<string> {
  const messages = (await (await studio.conversations.conversation(copilot)).context(BG)).messages;
  const unit = (await studio.harness.snapshot(WorkDoc, conversationId(copilot)!, BG))?.units.u1;
  const lead = unit ? conversationId(unit.conversation)! : undefined;
  const team = lead ? await studio.harness.snapshot(TeamDoc, lead, BG) : undefined;
  const leadMessages = lead ? (await (await studio.harness.conversation(lead, BG))!.context(BG)).messages : [];
  return [transcript(messages), JSON.stringify(unit), JSON.stringify(team?.stages), transcript(leadMessages)].join("\n---\n").slice(0, 8000);
}

test("a diverge team of task members explores alone, reviews one peer each, and an independent judge selects", async () => {
  const reads: { unit: string; stage: string; entries: string[] }[] = [];
  let judged = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You are the independent judge of a research team")) {
      judged = system;
      const momentum = /=== (e\d+) by (u\d+) \(result\) ===\nMomentum/.exec(text)?.[1];
      return call("record_ranking", { ranking: [{ entry: momentum ?? "", rank: 1, supported: "cites pages", problems: "none" }], winner: momentum ?? null, reasons: "Better supported by cited evidence." });
    }
    if (system.includes("You lead a research team")) {
      return lead(last, text, [
        { title: "Momentum reading", brief: "Read the material as a momentum hypothesis and test what supports it." },
        { title: "Reversal reading", brief: "Read the material as a short-term reversal hypothesis and test what supports it." },
      ]);
    }
    if (system.includes("You complete one piece of work handed to you")) {
      const unit = /You are work unit (u\d+)/.exec(system)?.[1] ?? "?";
      const momentum = system.includes('"Momentum reading"');
      if (last.role === "user" && text.includes("Your brief")) return call("board_read", {});
      if (last.role === "user" && text.includes("Team review stage")) return call("board_read", { entries: [...text.matchAll(/e\d+/g)].map((match) => match[0]) });
      if (last.role === "toolResult" && last.toolName === "board_read") {
        const entries = (json(last).entries ?? []).map((entry: { id: string }) => entry.id);
        const reviewing = messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("Team review stage"));
        reads.push({ unit, stage: reviewing ? "review" : "explore", entries });
        if (!reviewing) return say(momentum ? "Momentum result: 20-day returns persist (p. 4, res@r:p4)." : "Reversal result: 5-day returns revert (p. 7, res@r:p7).");
        return say(`Review of ${entries.join(", ")}: the cited page supports the direction; horizon is unstated.`);
      }
      return say("member: unexpected");
    }
    // The copilot.
    if (last.role === "user" && text.startsWith("Compare two readings")) {
      return call("team_start", { title: "Two readings", question: "Which reading of the report does the evidence support better: momentum or reversal?", topology: "diverge", kind: "work" });
    }
    if (last.role === "toolResult" && last.toolName === "team_start") return say("Team started.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-task");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare two readings of the report with a team");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the team to report");
    await studio.harness.waitForIdle(BG);
    const { state, lead: leadId } = await teamOf(studio, id);
    await assertMemberRecordLinks(studio, id);

    assert.deepEqual(state.stages.filter(stage => !stage.skipped).map((stage) => [stage.name, stage.settled, stage.members.length]), [["explore", true, 2], ["review", true, 2]]);
    assert.match(teamRecord(state, {}), /^- Stage 3 revise: skipped$/m);
    const results = state.board.filter((entry) => entry.kind === "result");
    const reviews = state.board.filter((entry) => entry.kind === "review");
    assert.equal(results.length, 2);
    for (const review of reviews) {
      const target = results.find((entry) => entry.id === review.informed_by[0])!;
      assert.notEqual(target.by, review.by, "nobody reviews their own result");
    }
    assert.deepEqual(new Set(reviews.map((review) => review.informed_by[0])), new Set(results.map((entry) => entry.id)), "every result is reviewed once");
    assert.ok(reads.filter((read) => read.stage === "explore").every((read) => read.entries.length === 0), "exploring members see no peer's work");
    for (const read of reads.filter((item) => item.stage === "review")) {
      assert.deepEqual(read.entries, [reviews.find((review) => review.by === read.unit)!.informed_by[0]], "a reviewer sees exactly the result it reviews");
    }
    const momentum = results.find((entry) => entry.text.startsWith("Momentum"))!;
    assert.equal(state.selection?.method, "judge");
    assert.equal(state.selection?.winner, momentum.by);
    assert.match(judged, /Write the reasons in English/, "the user reads the judge's reasons beside the selection");
    assert.equal(state.board.at(-1)?.kind, "selection");
    assert.ok(state.finished);
    const plan = (await studio.harness.snapshot(PlanDoc, leadId, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.map((step) => [step.id, step.status]), [["explore", "delivered"], ["review", "delivered"], ["revise", "delivered"], ["select", "delivered"], ["synthesize", "delivered"]]);

    const record = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!;
    assert.equal(record.mode, "team");
    assert.equal(record.summary, "Final: the momentum reading is better supported (see board).");
    const memberUnit = (await studio.harness.snapshot(WorkDoc, leadId, BG))!.units.u1!;
    const member = await (await studio.harness.conversation(conversationId(memberUnit.conversation)!, BG))!.agent(BG);
    const tools = scopeOf(member);
    // A general member may hand work to its starter's direct reports, never ask the user (platform design §43).
    assert.ok(tools.includes("board_read") && !tools.includes("ask_user") && tools.includes("work_start"), tools.join(", "));
    const leadAgent = await (await studio.harness.conversation(leadId, BG))!.agent(BG);
    assert.ok([leadAgent, member].every((agent) => agent.extensions.some((extension) => extension.name === "memory-recall")), "the lead and its members read the user's lasting entries");
    // A finished member's answers would reach nobody: more work is a new round (platform design §43.8).
    const leadConversation = (await studio.harness.conversation(leadId, BG))!;
    await assert.rejects(studio.extensions.work.send(studio.harness, leadConversation, "u1", "Run more research on momentum.", false, BG), /team member whose stage has settled.*team_stage/);
    const usage = await studio.conversations.usage(id);
    assert.ok(["u1", "u1/u1", "u1/u2"].every((path) => path in usage.units), `usage counts the team and its members: ${Object.keys(usage.units).join(", ")}`);
    const leadExtensions = leadAgent.extensions.map((extension) => extension.name);
    assert.ok(leadExtensions.includes("agent-platform-prompt") && leadExtensions.includes("agent-writing-prompt"), `the lead writes under the platform's evidence and writing rules: ${leadExtensions.join(", ")}`);
  } finally {
    await studio.close();
  }
});

test("a member whose model declined its prompt ends with why on the board, not with what it meant to do next (finding 120)", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) return call("team_stage", { members: [{ title: "Momentum reading", brief: "Read the material as a momentum hypothesis." }, { title: "Reversal reading", brief: "Read the material as a reversal hypothesis." }] });
      return say("Waiting for the members.");
    }
    if (system.includes("You complete one piece of work handed to you")) {
      const reversal = system.includes('"Reversal reading"');
      if (last.role === "user" && text.includes("Your brief")) {
        return reversal ? fauxAssistantMessage([fauxText("I'll use the costs and the one-experiment budget, then read the board."), fauxToolCall("board_read", {})], { stopReason: "toolUse" }) : call("board_read", {});
      }
      if (last.role === "toolResult" && last.toolName === "board_read") {
        if (reversal) return fauxAssistantMessage([], { stopReason: "error", errorMessage: 'Codex CLI: {"type":"turn.failed","error":{"message":"Invalid prompt: your prompt was flagged as potentially violating our usage policy."}}' });
        return say("Momentum result: 20-day returns persist (p. 4).");
      }
      return say("member: unexpected");
    }
    if (last.role === "user" && text.startsWith("Compare two readings")) return call("team_start", { title: "Two readings", question: "Momentum or reversal?", topology: "diverge", kind: "work" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-member-declined");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare two readings of the report with a team");
    await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1;
      return Boolean(unit && (await studio.harness.snapshot(TeamDoc, conversationId(unit.conversation)!, BG))?.stages[0]?.settled);
    }, "the explore stage to settle", 120_000, () => explain(studio, id));
    const { state } = await teamOf(studio, id);
    const failed = state.board.find((entry) => entry.status === "failed")!;
    assert.match(failed.text, /^The unit's work ended: its model did not answer: the model service declined the request as possibly against its usage policy\n\nIts last message before then, not a result: I'll use the costs/);
    assert.match(state.board.find((entry) => entry.status === "done")!.text, /^Momentum result/, "a finished member's entry is its answer");
  } finally {
    await studio.close();
  }
});

test("a team paused in a stage and resumed still settles that stage, and its lead goes on (S1 on r57, finding 151)", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You are the independent judge of a research team")) {
      const first = /=== (e\d+) by/.exec(text)?.[1];
      return call("record_ranking", { ranking: [{ entry: first ?? "", rank: 1, supported: "cites pages", problems: "none" }], winner: first ?? null, reasons: "Better supported." });
    }
    if (system.includes("You lead a research team")) {
      // Resumed, the lead waits for its members' reports, as S1's did; the stage's report is the platform's to bring.
      if (last.role === "user" && (text.includes("continue from where you stopped") || text.includes("Continue from where you stopped"))) return say("Waiting for the members' results.");
      return lead(last, text, [
        { title: "Momentum reading", brief: "Read the material as a momentum hypothesis and test what supports it." },
        { title: "Reversal reading", brief: "Read the material as a short-term reversal hypothesis and test what supports it." },
      ]);
    }
    if (system.includes("You complete one piece of work handed to you")) {
      if (last.role === "user" && text.includes("Team review stage")) return say("Review: the cited page supports it.");
      // Explore runs a slow tool, which the pause lands in, as S1's members were mid-study; resumed, they answer.
      if (last.role === "user" && text.includes("Your brief")) return call("data_prepare_example", { professional: true });
      return say(system.includes('"Momentum reading"') ? "Momentum result: 20-day returns persist (p. 4)." : "Reversal result: 5-day returns revert (p. 7).");
    }
    if (last.role === "user" && text.startsWith("Compare two readings")) return call("team_start", { title: "Two readings", question: "Which reading of the report does the evidence support better: momentum or reversal?", topology: "diverge", kind: "work" });
    if (last.role === "toolResult" && last.toolName === "team_start") return say("Team started.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-paused");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare two readings of the report with a team");
    const copilot = await studio.conversations.conversation(id);
    // Paused with both members at work, as S1 was (the stage started, its members running).
    await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1;
      const lead = unit ? conversationId(unit.conversation)! : undefined;
      const members = lead ? Object.values((await studio.harness.snapshot(WorkDoc, lead, BG))?.units ?? {}) : [];
      if (members.length !== 2 || !members.every((member) => member.status === "running")) return false;
      const calls = await Promise.all(members.map(async (member) => (await (await studio.harness.conversation(conversationId(member.conversation)!, BG))!.context(BG)).messages.some((message) => message.role === "assistant")));
      return calls.every(Boolean);
    }, "both members to be at work", 120_000, () => explain(studio, id));
    await studio.extensions.work.stop(studio.harness, copilot, "u1", "pause", BG);
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units.u1!.status, "paused");
    await studio.extensions.work.send(studio.harness, copilot, "u1", "Continue from where you stopped.", false, BG);
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the resumed team to report", 120_000, () => explain(studio, id));
    const { state } = await teamOf(studio, id);
    assert.deepEqual(state.stages.filter(stage => !stage.skipped).map((stage) => [stage.name, stage.settled]), [["explore", true], ["review", true]], "the stage paused mid-way settled after the resume");
    assert.ok(state.finished && state.selection?.winner, "the lead went on to select and finish");
  } finally {
    await studio.close();
  }
});

test("a study team's members share one measurement; the cohort comparison selects and the winner is evaluated once", async () => {
  const refused: string[] = [];
  const reminders: string[] = [];
  const ran: Record<string, { artifact: string; run: string }> = {};
  let narrowed = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You lead a research team")) {
      // A member set to measure less than the others is refused (C1 on r46: factor members on an after-cost question).
      if (!narrowed && last.role === "user" && text.startsWith("Work:") && text.includes("Team question")) {
        return call("team_stage", { members: [{ title: "Short momentum", brief: "Test five-day momentum as the signal.", research_mode: "factor" }, { title: "Short reversal", brief: "Test five-day reversal as the signal." }] });
      }
      if (!narrowed && last.role === "toolResult" && last.toolName === "team_stage" && last.isError) {
        narrowed = text;
        return call("team_stage", { members: [
          { title: "Short momentum", brief: "Test five-day momentum as the signal.", initial_candidate: { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 } },
          { title: "Short reversal", brief: "Test five-day reversal as the signal.", initial_candidate: { name: "rev5", expression: "Ref($close,5)/$close-1", top_k: 2 } },
        ] });
      }
      if (last.role === "user" && text.includes("Run another round")) return call("team_stage", { members: [{ title: "Long momentum", brief: "Test twenty-day momentum as the signal." }, { title: "Long reversal", brief: "Test twenty-day reversal as the signal." }] });
      if (last.role === "toolResult" && last.toolName === "team_stage" && last.isError && text.includes("team is final")) {
        refused.push(text);
        return say("The team is final: its winner was evaluated on the sealed window.");
      }
      return lead(last, text, [
        { title: "Short momentum", brief: "Test five-day momentum as the signal.", initial_candidate: { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 } },
        { title: "Short reversal", brief: "Test five-day reversal as the signal.", initial_candidate: { name: "rev5", expression: "Ref($close,5)/$close-1", top_k: 2 } },
      ]);
    }
    if (system.includes("You run one admitted quantitative study")) {
      const expression = system.includes('"Short momentum"') ? "$close/Ref($close,5)-1" : "Ref($close,5)/$close-1";
      if (last.role === "user" && text.includes("Team review stage")) return say("Review: the other member's candidate is costed; the window is short.");
      if (last.role === "user") return call("backtest_run", { candidate: { name: expression.startsWith("$close") ? "mom5" : "rev5", expression, top_k: 2 } });
      const finish = (nominate: boolean) => call("study_finish", { summary: "Measured one costed candidate on the search split.", evidence: [ran[expression]!.artifact], ...(nominate ? { candidate_run: ran[expression]!.run } : {}), report: { verdict: "One costed candidate measured.", findings: ["Search net return recorded."], limitations: ["Simulated data."], next_steps: [] } });
      if (last.role === "toolResult" && last.toolName === "backtest_run") {
        const result = json(last);
        ran[expression] = { artifact: result.artifact_id, run: result.run_id };
        // The reversal member first leaves its run out, "it is not established over the other" (C1 on r47).
        return finish(!expression.startsWith("Ref"));
      }
      if (last.role === "toolResult" && last.toolName === "study_finish" && last.isError && text.includes("one member of a research team")) {
        reminders.push(text);
        return finish(true);
      }
      if (last.role === "toolResult" && last.toolName === "study_finish") return say(`Finished: nominated ${expression}.`);
      return say("study: unexpected");
    }
    if (last.role === "user" && text.startsWith("Run a study team")) return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") return call("study_draft", { objective: "Short-horizon price signals.", dataset: json(last).id, auto_fields: [], budget: { experiments: 3 } });
    if (last.role === "toolResult" && last.toolName === "study_draft") {
      return call("team_start", { title: "Short signals", question: "Which short-horizon price signal holds up on this data: momentum or reversal?", topology: "diverge", kind: "research", study_draft: json(last).draft_id });
    }
    if (last.role === "toolResult" && last.toolName === "team_start") return say("Team started.");
    if (last.role === "user" && text.includes('[Work unit u1 "Short signals" done]') && !messages.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("work_send"))) {
      return call("work_send", { unit: "u1", message: "Run another round with twenty-day signals." });
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-study");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Run a study team on short signals");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the study team to report", 300_000);
    await studio.harness.waitForIdle(BG);
    assert.match(narrowed, /research_mode adaptive, with costed accounts: "Short momentum" as factor would not measure what the others do/);
    assert.equal(reminders.length, 1, "a member that left its run out is told once");
    assert.match(reminders[0]!, /nominate in candidate_run the completed run that measured your brief, whether or not it beats anything/);
    const { state } = await teamOf(studio, id);
    const results = state.board.filter((entry) => entry.kind === "result");
    assert.equal(results.length, 2);
    assert.ok(results.every((entry) => entry.study && entry.run), `every member nominated a candidate: ${JSON.stringify(results.map((entry) => [entry.by, entry.status, entry.study, entry.run, entry.text.slice(0, 300)]))}`);
    // A member's study belongs to the user's conversation, the one the user sees, not to the team's own.
    for (const entry of results) assert.equal((await studio.engine.study(entry.study!)).conversation, id);
    // A record made elsewhere is corrected from the work records once; repeating it changes nothing.
    await studio.engine.recordStarts({ [results[0]!.study!]: "unit-conversation" });
    assert.equal(await studio.recordStudyStarts(), 1);
    assert.equal((await studio.engine.study(results[0]!.study!)).conversation, id);
    assert.equal(await studio.recordStudyStarts(), 0);
    const briefs = await Promise.all(results.map(async (entry) => (await studio.engine.brief(entry.study!)) as Record<string, any>));
    const [first, second] = briefs.map((brief) => brief.request as Record<string, any>);
    assert.ok(typeof first!.dataset === "string" && first!.protocol?.search_start, "the brief carries the measurement");
    assert.deepEqual([second!.dataset, second!.protocol, second!.metric], [first!.dataset, first!.protocol, first!.metric], "both studies share the measurement");
    assert.notEqual(first!.objective, second!.objective, "each member works on its own brief");
    assert.equal(state.selection?.method, "cohort");
    assert.ok(state.selection?.comparison?.startsWith("art-"));
    assert.ok(results.some((entry) => entry.by === state.selection?.winner));
    const winner = results.find((entry) => entry.by === state.selection!.winner)!;
    assert.equal(state.selection?.acceptance?.source_run, winner.run, "the winner's nomination is the one evaluated");
    const inspected = (await studio.engine.call("study.inspect", { study_id: winner.study! }, { kind: "workspace" }, "test-inspect", {})) as Record<string, any>;
    assert.ok(inspected.acceptance?.artifact_id, "the winner has its sealed evaluation");
    const loser = results.find((entry) => entry.by !== winner.by)!;
    const other = (await studio.engine.call("study.inspect", { study_id: loser.study! }, { kind: "workspace" }, "test-inspect-2", {})) as Record<string, any>;
    assert.ok(!other.acceptance, "only the winner touches the sealed window");
    assert.match(state.selection?.reasons ?? "", /over \d+ trials/);
    // The team's answer is its output; the members' reports and the team's ranking are attached to it, and they make it
    // backtested (platform design §46).
    await studio.extensions.outputs.flush(conversationId(id)!);
    const listed = (await studio.engine.outputs({ conversation: id })).outputs;
    assert.deepEqual(listed.map((item) => item.source.unit), ["u1"], "one output for the team's work, none for its members");
    const result = listed[0]!;
    const refs = result.attachments.map((item) => item.ref);
    assert.deepEqual(new Set(refs.filter((ref) => ref.startsWith("study:"))), new Set(results.map((entry) => `study:${entry.study}`)));
    assert.deepEqual(refs.filter((ref) => ref.startsWith("comparison:")), [`comparison:${state.selection!.comparison}`]);
    assert.ok(result.labels.includes("backtested"), "what its reports measured labels it");
    assert.deepEqual((await studio.engine.outputs({ conversation: id, label: "backtested" })).outputs.map((item) => item.id), [result.id]);
    await assertMemberRecordLinks(studio, id);
    // Its page shows what was selected and how first, and every checkpoint under it, each opening its own page.
    const gateway = await startGateway(studio, { port: 0 });
    try {
      const page = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/outputs/${result.id}`)).json()) as Record<string, any>;
      const selection = page.process.team.selection;
      const { lead: leadId } = await teamOf(studio, id);
      const titles = (await studio.harness.snapshot(WorkDoc, leadId, BG))!.units;
      assert.equal(selection.method, "cohort");
      assert.equal(selection.winner, titles[winner.by]!.title);
      assert.equal(selection.study, winner.study);
      assert.equal(selection.comparison, state.selection!.comparison);
      assert.ok("holdout" in selection, "the winner's holdout check is shown with the result");
      assert.deepEqual(page.process.team.stages.map((stage: { name: string }) => stage.name), ["explore", "review"]);
      assert.ok(page.process.team.stages[0].entries.filter((entry: { kind: string }) => entry.kind === "result").every((entry: { study?: string; text: string }) => entry.study && entry.text), "each member's result previews and opens its report");
      assert.ok(typeof page.locate === "number", "it is located where the team was started");
    } finally {
      await gateway.close();
    }
    await until(async () => refused.length > 0 && (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the second request to settle", 120_000, () => explain(studio, id));
    assert.equal((await teamOf(studio, id)).state.stages.filter(stage => !stage.skipped).length, 2, "an evaluated team starts no new round");
  } finally {
    await studio.close();
  }
});

test("a stage that cannot start is withdrawn with its reason, and the team's starter reads the platform's record beside the lead's account", async () => {
  const errors: string[] = [];
  let drafted: JsonObject | undefined;
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) return call("team_stage", { members: [{ title: "Momentum", brief: "Test five-day momentum." }, { title: "Reversal", brief: "Test five-day reversal." }] });
      if (last.role === "toolResult" && last.toolName === "team_stage" && last.isError) {
        errors.push(text);
        // A lead that claims more than happened: the starter must still see what the platform knows.
        return say("The three approaches are under way.");
      }
      return say("The team cannot run until its measurement is corrected.");
    }
    if (last.role === "user" && text.startsWith("Run a study team")) return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") return call("study_draft", { objective: "Short-horizon price signals.", dataset: json(last).id, auto_fields: [], budget: { experiments: 3 } });
    if (last.role === "toolResult" && last.toolName === "study_draft") {
      drafted = json(last).request as JsonObject;
      return say("Drafted; start it from its card.");
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-failed-start");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Run a study team on short signals");
    await until(async () => drafted !== undefined, "the measurement to be drafted");
    await studio.harness.waitForIdle(BG);
    // Started from its card with a measurement that can no longer be admitted: it binds an asset the workspace does
    // not have (one removed after the draft).
    const parent = await studio.conversations.conversation(id);
    await studio.extensions.teams.start(studio.harness, parent, "card-start", { team: { title: "Short signals", question: "Momentum or reversal?", topology: "diverge" }, request: { ...drafted!, asset_ids: ["skill-not-in-this-workspace"] } }, BG);
    await until(async () => errors.length > 0, "the stage to fail to start", 120_000, () => explain(studio, id));
    const { state } = await teamOf(studio, id);
    assert.deepEqual(state.stages, [], "no member started, so the stage was withdrawn");
    assert.equal(state.failure?.name, "explore");
    assert.equal(state.failure?.started, 0);
    assert.match(errors[0]!, /could not start: .*No member started, so the stage was withdrawn and its tool calls returned\..*call team_stage again with corrected members.*shared measurement, which is fixed/s);
    const pool = state.pool.toolCalls;
    assert.ok(pool > 0 && pool === (await teamOf(studio, id)).state.pool.toolCalls, "the stage's tool calls were returned to the pool");
    await until(async () => ["done", "blocked", "partial"].includes((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status ?? ""), "the team to report", 120_000, () => explain(studio, id));
    await studio.harness.waitForIdle(BG);
    const copilot = (await (await studio.conversations.conversation(id)).context(BG)).messages;
    const report = copilot.map((message) => (message.role === "user" && typeof message.content !== "string" ? message.content.map((part) => ("text" in part ? part.text : "")).join("") : typeof message.content === "string" ? message.content : "")).find((text) => text.startsWith("[Work unit u1"));
    assert.ok(report, "the starter read the team's report");
    const platform = report!.split("[The platform's record of this team]")[1] ?? "";
    assert.match(platform, /- Shared team wall time remaining at this read: \d+ seconds; parallel member intervals overlap\./);
    assert.match(platform, /- Measurement every member ran under: [^\n]+\n- No stage started\n- Stage 1 explore could not start: /, "the platform's record goes beside the lead's account, with the measurement and failed-stage facts it held");
  } finally {
    await studio.close();
  }
});

test("study teams need a fixed measurement, and topologies keep their member kinds", async () => {
  const errors: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "toolResult" && last.toolName === "team_start") {
      errors.push(text);
      return say("noted");
    }
    if (last.role === "user" && text === "debate studies") return call("team_start", { title: "x", question: "A question long enough to be a question.", topology: "debate", kind: "research" });
    if (last.role === "user" && text === "study without measurement") return call("team_start", { title: "x", question: "A question long enough to be a question.", topology: "diverge", kind: "research" });
    // A draft that leaves a research choice to each study agent.
    if (last.role === "user" && text === "open choices") return call("data_prepare_example", {});
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") return call("study_draft", { objective: "Short-horizon price signals.", dataset: json(last).id, budget: { experiments: 3 } });
    if (last.role === "toolResult" && last.toolName === "study_draft") return call("team_start", { title: "x", question: "A question long enough to be a question.", topology: "diverge", kind: "research", study_draft: json(last).draft_id });
    return say("noted");
  });
  const studio = await openStudio(fixture, models, "team-refusals");
  try {
    const { id } = await studio.conversations.create();
    for (const message of ["debate studies", "study without measurement", "open choices"]) {
      await studio.conversations.send(id, message);
      await studio.harness.waitForIdle(BG);
    }
    assert.match(errors[0]!, /debate team takes work members/);
    assert.match(errors[1]!, /needs study_draft/);
    assert.match(errors[2]!, /auto_fields: \[\]/);
    assert.equal(Object.keys((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units ?? {}).length, 0, "nothing started");
  } finally {
    await studio.close();
  }
});

test("a coordinator named as a team member hands work to its own report, and one inside a unit starts a team of its reports", async () => {
  // Platform design §43: a team takes no level, and any agent that may delegate starts teams wherever it runs.
  const seen: Record<string, string[]> = {};
  const models = scriptedModels(({ messages, last, text, scope: tools }) => {
    const system = systemText(messages);
    const all = JSON.stringify(messages);
    if (system.includes("You are the independent judge of a research team")) {
      const first = /=== (e\d+) by (u\d+) \(result\) ===/.exec(text)?.[1];
      return call("record_ranking", { ranking: [{ entry: first ?? "", rank: 1, supported: "cites pages", problems: "none" }], winner: first ?? null, reasons: "Better supported by cited evidence." });
    }
    if (system.includes("You lead a research team")) {
      return lead(
        last,
        text,
        all.includes("20-day momentum horizon")
          ? [
              { title: "Reader pages", brief: "Find the page that supports the 20-day horizon.", agent: "agent-reader" },
              { title: "Second look", brief: "Check whether another page supports a 5-day horizon instead." },
            ]
          : [
              { title: "Lead reading", brief: "Read the material as momentum; your reader can find the pages.", agent: "agent-lead" },
              { title: "Reversal reading", brief: "Read the material as short-term reversal." },
            ],
      );
    }
    if (system.includes("L-ROLE")) {
      if (last.role === "user" && text.includes("Your brief")) {
        seen.member = tools;
        return call("work_start", { agent: "agent-reader", title: "Pages for the lead", objective: "Find the page that supports momentum." });
      }
      if (last.role === "user" && text.includes('"Pages for the lead"')) return say("Momentum result: 20-day returns persist (p. 4, found by the reader).");
      if (last.role === "user" && text.includes("Organize the page check")) {
        seen.unit = tools;
        return call("team_start", { title: "Page check", question: "Which page of the report supports the 20-day momentum horizon best?", topology: "diverge", kind: "work" });
      }
      if (last.role === "user" && text.includes('"Page check"')) return say("Lead final: page 4 supports the 20-day horizon best.");
      if (last.role === "user" && text.includes("Team review stage")) return say("Review: the cited page supports the direction.");
      return say("Waiting for the work I started.");
    }
    if (system.includes("A-ROLE")) {
      if (last.role === "user" && text.includes("Team review stage")) return say("Review: the horizon is stated on the cited page.");
      return say("Reader: page 4 shows 20-day persistence (res@r:p4).");
    }
    if (system.includes("You complete one piece of work handed to you")) {
      if (last.role === "user" && text.includes("Team review stage")) return say("Review: the horizon is unstated.");
      return say("Result: page 7 points to 5-day reversal (res@r:p7).");
    }
    // The copilot.
    if (last.role === "user" && text.startsWith("Team with the lead")) {
      return call("team_start", { title: "Two readings", question: "Which reading of the report does the evidence support better: momentum or reversal?", topology: "diverge", kind: "work" });
    }
    if (last.role === "user" && text.startsWith("Hand the page check")) {
      return call("work_start", { agent: "agent-lead", title: "Organize the page check", objective: "Organize a check of which page supports the 20-day momentum horizon." });
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-anywhere");
  const adopt = async (id: string, name: string, capabilities: string[], marker: string) => {
    const asset = { kind: "agent", name, scope: "Read research reports", content: { role: { owns: ["Read research reports"], notOwns: ["Trading"] }, instructions: `${marker}: Read research reports and cite pages for every claim.`, capabilities, card: { summary: "Read research reports", tags: ["reading"] }, samples: ["Read one report", "Find a cited page"] } };
    const p = await proposeBuild(studio.engine, { build_id: `build-${id}`, asset_id: id, asset, record: { fixture: true }, rationale: "Exercise delegation along the organization", parent_version: null });
    const reviewed = await studio.engine.reviewProposal(p.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture" }] });
    await studio.engine.decideProposal(p.proposal_id, reviewed, true);
  };
  const unitsOf = async (conversation: string) => (await studio.harness.snapshot(WorkDoc, conversationId(conversation)!, BG))?.units ?? {};
  try {
    await adopt("agent-lead", "Factor Lead", ["read_research", "delegate"], "L-ROLE");
    await adopt("agent-reader", "Report Reader", ["read_research"], "A-ROLE");
    const organization = await studio.engine.organization();
    await studio.engine.editOrganization({ nodes: { ...organization.tree.nodes, "agent-reader": { ...organization.tree.nodes["agent-reader"]!, parent: "agent-lead" } } }, organization.version, "The reader works for the lead");
    const { id } = await studio.conversations.create();

    // The Research Assistant's team names the lead, a direct report; as a member the lead hands work to its own reader.
    await studio.conversations.send(id, "Team with the lead on the two readings");
    await until(async () => (await unitsOf(id)).u1?.status === "done", "the first team to report", 120_000, () => explain(studio, id));
    const team = (await unitsOf(id)).u1!;
    const members = await unitsOf(team.conversation);
    const leadMember = Object.values(members).find((unit) => unit.agent?.id === "agent-lead")!;
    assert.ok(leadMember.member);
    assert.ok(seen.member!.includes("work_start") && seen.member!.includes("team_start"), seen.member!.join(", "));
    const handed = Object.values(await unitsOf(leadMember.conversation));
    assert.deepEqual(handed.map((unit) => [unit.agent?.id, unit.status]), [["agent-reader", "done"]]);
    assert.equal((await studio.harness.snapshot(UnitInfoDoc, conversationId(handed[0]!.conversation)!, BG))?.depth, 3, "the team, its member and the member's own unit nest");
    const state = (await studio.harness.snapshot(TeamDoc, conversationId(team.conversation)!, BG))!;
    assert.ok(state.board.some((entry) => entry.kind === "result" && entry.text.includes("found by the reader")));

    // Handed work by the Research Assistant, the lead starts a team of its own: the named member is its reader, and
    // the general member works for the lead.
    await studio.conversations.send(id, "Hand the page check to the lead");
    await until(async () => (await unitsOf(id)).u2?.status === "done", "the lead to report", 120_000, () => explain(studio, id));
    const leadUnit = (await unitsOf(id)).u2!;
    assert.equal(leadUnit.agent?.id, "agent-lead");
    assert.match(leadUnit.summary ?? "", /Lead final/);
    assert.ok(seen.unit!.includes("team_start"), seen.unit!.join(", "));
    const own = (await unitsOf(leadUnit.conversation)).u1!;
    assert.equal(own.mode, "team");
    assert.equal(own.status, "done");
    const ownMembers = Object.values(await unitsOf(own.conversation));
    assert.ok(ownMembers.some((unit) => unit.agent?.id === "agent-reader"));
    const general = ownMembers.find((unit) => !unit.agent)!;
    assert.equal((await studio.harness.snapshot(BindingDoc, conversationId(general.conversation)!, BG))?.node, "agent-lead", "a general member works for the team's starter");
    const ranked = (await studio.harness.snapshot(TeamDoc, conversationId(own.conversation)!, BG))!;
    assert.equal(ranked.selection?.method, "judge");
    // The lead coordinates for the lead agent, so it runs with that agent's Playbook, and the facts say it was loaded.
    const leadInfo = (await studio.harness.snapshot(UnitInfoDoc, conversationId(own.conversation)!, BG))!;
    assert.match(leadInfo.execution!.instructions, /The Playbook of Factor Lead, who started this team[\s\S]*L-ROLE/);
    await studio.extensions.facts.flush();
    const matrix = (await studio.engine.workFactsMatrix([own.conversation])) as { assets: { asset: string; loaded: number }[] };
    assert.ok(matrix.assets.some((row) => row.asset === "playbook-agent-lead" && row.loaded > 0), JSON.stringify(matrix.assets));
  } finally {
    await studio.close();
  }
});

test("a team serves a plan step: it starts from what the step's dependencies delivered, and the next step receives its answer", async () => {
  const heard: Record<string, string> = {};
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    const delivered = messages.filter((message) => message.role === "toolResult" && message.toolName === "plan_deliver").length;
    if (system.includes("You are the independent judge of a research team")) {
      const first = /=== (e\d+) by (u\d+) \(result\) ===/.exec(text)?.[1];
      return call("record_ranking", { ranking: [{ entry: first ?? "", rank: 1, supported: "cites pages", problems: "none" }], winner: first ?? null, reasons: "Better supported by cited evidence." });
    }
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) heard.lead = text;
      return lead(last, text, [
        { title: "Momentum reading", brief: "Argue the momentum reading from the cited pages." },
        { title: "Reversal reading", brief: "Argue the reversal reading from the cited pages." },
      ]);
    }
    if (system.includes("You complete one piece of work handed to you")) {
      if (last.role === "user" && text.includes("Team review stage")) return say("Review: the cited page supports it.");
      if (last.role === "user" && text.includes("Your brief")) {
        heard.member = text;
        return say("Result: page 4 supports momentum (res@r:p4).");
      }
      if (last.role === "user" && text.startsWith("Work: Write the memo")) heard.memo = text;
      return say(text.startsWith("Work: Gather") ? "Pages 4 and 7 carry the claims (res@r:p4, res@r:p7)." : "Memo written.");
    }
    // The copilot: a plan of three steps, the middle one a team, which the plan lists skills for as a Planner's plan may:
    // a team reads what its request binds, so the step's skills do not stop it starting (finding 115).
    if (last.role === "user" && text === "Plan the readings") {
      return call("plan_set", { goal: "Settle which reading holds", steps: [{ id: "pages", title: "Gather the cited pages" }, { id: "debate", title: "Debate the readings", depends_on: ["pages"], assignee: { kind: "team", topology: "diverge" }, inputs: { skills: ["skill-page-citations"] } }, { id: "memo", title: "Write the memo", depends_on: ["debate"] }] });
    }
    if (last.role === "toolResult" && last.toolName === "plan_set") return call("work_start", { title: "Gather the cited pages", objective: "Find the pages the claims rest on.", plan: "p1", step: "pages" });
    if (last.role === "user" && text.includes('"Gather the cited pages"')) return call("plan_deliver", { step: "pages", status: "delivered", summary: "Pages 4 and 7 carry the claims.", evidence: ["res@r:p4", "res@r:p7"] });
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && delivered === 1) {
      return call("team_start", { title: "Debate the readings", question: "Which reading of the cited pages is better supported: momentum or reversal?", topology: "diverge", kind: "work", plan: "p1", step: "debate" });
    }
    if (last.role === "user" && text.includes('"Debate the readings"')) return call("plan_deliver", { step: "debate", status: "delivered", summary: "Momentum is better supported.", evidence: ["res@r:p4"] });
    if (last.role === "toolResult" && last.toolName === "plan_deliver" && delivered === 2) return call("work_start", { title: "Write the memo", objective: "Write the memo on the reading that holds.", plan: "p1", step: "memo" });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-plan");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Plan the readings");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u3?.status === "done", "the memo after the team", 120_000, () => explain(studio, id));
    await studio.harness.waitForIdle(BG);
    const units = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units;
    assert.deepEqual([units.u2!.mode, units.u2!.plan, units.u2!.step], ["team", "p1", "debate"]);
    // The lead and each member start from what the step it serves depends on.
    assert.match(heard.lead!, /What the steps this work depends on delivered[\s\S]*Gather the cited pages \(pages\): Pages 4 and 7 carry the claims\./);
    assert.match(heard.member!, /Gather the cited pages \(pages\): Pages 4 and 7 carry the claims\. \[evidence: res@r:p4, res@r:p7\]/);
    // The next step receives the team's delivery as its input.
    assert.match(heard.memo!, /Debate the readings \(debate\): Momentum is better supported\./);
    const plan = (await studio.harness.snapshot(PlanDoc, conversationId(id)!, BG))!.plans.p1!;
    assert.deepEqual(plan.steps.filter((step) => step.id !== "memo").map((step) => [step.id, step.status]), [["pages", "delivered"], ["debate", "delivered"]]);
  } finally {
    await studio.close();
  }
});

/** A study member's script: one costed backtest of its candidate, then finish nominating it. */
function studyMember(messages: readonly Message[], last: Message, text: string, expression: string) {
  if (last.role === "user" && text.includes("Team review stage")) return say("Review: costed, short window.");
  if (last.role === "user") return call("backtest_run", { candidate: { name: expression.replace(/[^a-z0-9]/gi, "").slice(0, 30) || "c", expression, top_k: 2 } });
  if (last.role === "toolResult" && last.toolName === "backtest_run") {
    const result = json(last);
    return call("study_finish", { summary: "Measured one costed candidate on the search split.", evidence: [result.artifact_id], candidate_run: result.run_id, report: { verdict: "One costed candidate measured.", findings: ["Search net return recorded."], limitations: ["Simulated data."], next_steps: [] } });
  }
  if (last.role === "toolResult" && last.toolName === "study_finish") return say(`Finished: nominated ${expression}.`);
  void messages;
  return say("study: unexpected");
}

/** The copilot of a study team: example data, a fixed measurement, then the team. */
function studyCopilot(last: Message, text: string, start: string, team: JsonObject) {
  if (last.role === "user" && text.startsWith(start)) return call("data_prepare_example", { professional: true });
  if (last.role === "toolResult" && last.toolName === "data_prepare_example") return call("study_draft", { objective: "Short-horizon price signals.", dataset: json(last).id, auto_fields: [], budget: { experiments: 3 } });
  if (last.role === "toolResult" && last.toolName === "study_draft") return call("team_start", { ...team, study_draft: json(last).draft_id });
  return say("Noted.");
}

test("cancelling a team stops its members, their studies and their records, and only the stop is reported", async () => {
  const models = scriptedModels(async ({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) return call("team_stage", { members: [{ title: "Slow A", brief: "Work slowly on idea A." }, { title: "Slow B", brief: "Work slowly on idea B." }] });
      return say("Waiting for the members.");
    }
    if (system.includes("You run one admitted quantitative study")) {
      await delay(1500);
      return studyMember(messages, last, text, system.includes('"Slow A"') ? "$close/Ref($close,5)-1" : "Ref($close,5)/$close-1");
    }
    return studyCopilot(last, text, "Start a slow team", { title: "Slow", question: "A slow question about short-horizon signals on this data.", topology: "diverge", kind: "research" });
  });
  const studio = await openStudio(fixture, models, "team-stop");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Start a slow team");
    const copilot = await studio.conversations.conversation(id);
    await until(async () => {
      const unit = (await studio.harness.snapshot(WorkDoc, copilot.id, BG))?.units.u1;
      const team = unit ? await studio.harness.snapshot(TeamDoc, conversationId(unit.conversation)!, BG) : undefined;
      return (team?.stages[0]?.members.length ?? 0) === 2;
    }, "both members to start", 120_000, () => explain(studio, id));
    await studio.extensions.work.stop(studio.harness, copilot, "u1", "cancel", BG);
    await studio.harness.waitForIdle(BG);
    const { state, lead: leadId } = await teamOf(studio, id);
    const members = (await studio.harness.snapshot(WorkDoc, leadId, BG))!.units;
    assert.deepEqual(Object.values(members).map((unit) => unit.status), ["stopped", "stopped"]);
    for (const unit of Object.values(members)) assert.equal((await studio.engine.study(unit.studyId!)).state, "cancelled");
    assert.equal((await studio.harness.snapshot(WorkDoc, copilot.id, BG))!.units.u1!.status, "stopped");
    assert.equal(state.selection, undefined);
    await delay(1800);
    const reports = (await copilot.context(BG)).messages.filter((message) => message.role === "user" && JSON.stringify(message.content).includes("[Work unit"));
    assert.equal(reports.length, 1, "the copilot hears once that the team stopped, and no member result arrives later");
    const report = reports[0]!;
    const reportText = typeof report.content === "string" ? report.content : report.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    assert.ok(reportText.startsWith('[Work unit u1 "Slow" stopped]'), reportText);
  } finally {
    await studio.close();
  }
});

test("a team whose selection found nothing runs another round on request, and the plan carries both rounds", async () => {
  let earlierReview = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You are the independent judge of a research team")) {
      const volume = /=== (e\d+) by (u\d+) \(result\) ===\nVolume/.exec(text)?.[1];
      return call("record_ranking", { ranking: volume ? [{ entry: volume, rank: 1, supported: "Read the volume evidence.", problems: "" }] : [], winner: volume ?? null, reasons: volume ? "The volume reading cites its evidence." : "Neither reading cites evidence." });
    }
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.includes("another round")) {
        return call("team_stage", { members: [{ title: "Volume reading", brief: "Read the material as a volume-confirmation hypothesis. Resolve the earlier review first.", board_inputs: ["e1"] }, { title: "Liquidity reading", brief: "Read the material as a liquidity-premium hypothesis." }] });
      }
      return lead(last, text, [
        { title: "Momentum reading", brief: "Read the material as a momentum hypothesis and test what supports it." },
        { title: "Reversal reading", brief: "Read the material as a short-term reversal hypothesis and test what supports it." },
      ]);
    }
    if (system.includes("You complete one piece of work handed to you")) {
      const title = /"([A-Z][a-z]+) reading"/.exec(system)?.[1] ?? "Some";
      if (last.role === "user" && text.includes("Team review stage")) return say("Review: the result is plausible but thin.");
      if (title === "Volume" && last.role === "user") return call("board_read", { entry: "e1" });
      if (title === "Volume" && last.role === "toolResult" && last.toolName === "board_read" && !last.isError) earlierReview = text;
      return say(title === "Volume" ? "Volume result: volume confirms the move (p. 9, res@r:p9)." : `${title} result: unsupported impression.`);
    }
    if (last.role === "user" && text.startsWith("Compare readings over rounds")) {
      return call("team_start", { title: "Readings", question: "Which reading of the report does the evidence support best?", topology: "diverge", kind: "work" });
    }
    if (last.role === "user" && text.includes('[Work unit u1 "Readings" done]') && !messages.some((message) => message.role === "assistant" && JSON.stringify(message.content).includes("work_send"))) {
      return call("work_send", { unit: "u1", message: "Nothing was selected; run another round with volume and liquidity readings." });
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-rounds");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare readings over rounds with a team");
    await until(async () => {
      const { state } = await teamOf(studio, id).catch(() => ({ state: undefined as TeamState | undefined }));
      const unit = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1;
      return unit?.status === "done" && state?.round === 2 && Boolean(state.finished);
    }, "the second round to finish", 180_000, () => explain(studio, id));
    await studio.harness.waitForIdle(BG);
    const { state, lead: leadId } = await teamOf(studio, id);
    assert.equal(state.rounds.length, 1);
    assert.equal(state.rounds[0]!.winner, undefined, "round one selected nothing");
    assert.deepEqual(state.stages.filter(stage => !stage.skipped).map((stage) => stage.name), ["explore", "review", "explore", "review"]);
    assert.equal(state.roundStart, 3);
    const volume = state.board.find((entry) => entry.kind === "result" && entry.text.startsWith("Volume"))!;
    assert.deepEqual(volume.informed_by, ["e1"]);
    assert.match(earlierReview, /unsupported impression/);
    assert.equal(state.selection?.winner, volume.by, "round two selects among all results");
    const plan = (await studio.harness.snapshot(PlanDoc, leadId, BG))!.plans.p1!;
    assert.deepEqual(
      plan.steps.map((step) => [step.id, step.status]),
      [["explore", "delivered"], ["review", "delivered"], ["revise", "delivered"], ["select", "delivered"], ["synthesize", "delivered"], ["explore-r2", "delivered"], ["review-r2", "delivered"], ["revise-r2", "delivered"], ["select-r2", "delivered"], ["synthesize-r2", "delivered"]],
    );
  } finally {
    await studio.close();
  }
});

test("a draft's starting candidate goes to the lead to assign, and one nomination of two spends no sealed evaluation", async () => {
  let leadTask = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) leadTask = text;
      return lead(last, text, [
        { title: "Momentum", brief: "Test five-day momentum as the signal." },
        { title: "Reversal", brief: "Test five-day reversal as the signal." },
      ]);
    }
    if (system.includes("You run one admitted quantitative study")) {
      const momentum = system.includes('"Momentum"');
      if (last.role === "user" && text.includes("Team review stage")) return say("Review noted.");
      if (last.role === "toolResult" && last.isError) return say(`Failed: ${text.slice(0, 300)}`);
      if (last.role === "user" && momentum) return call("backtest_run", { candidate: { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 } });
      if (last.role === "user") return call("data_describe", {});
      if (last.role === "toolResult" && last.toolName === "data_describe") {
        return call("study_finish", { summary: "Read the data; no costed candidate.", evidence: [json(last).evidence_ref], report: { verdict: "No result.", findings: ["No costed candidate was measured."], limitations: [], next_steps: [] } });
      }
      if (last.role === "toolResult" && last.toolName === "backtest_run") {
        const result = json(last);
        return call("study_finish", { summary: "Measured one costed candidate.", evidence: [result.artifact_id], candidate_run: result.run_id, report: { verdict: "Measured.", findings: ["Search net return recorded."], limitations: [], next_steps: [] } });
      }
      return say("Finished.");
    }
    if (last.role === "user" && text.startsWith("Compare signals")) return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") {
      return call("study_draft", { objective: "Compare short signals.", dataset: json(last).id, auto_fields: [], budget: { experiments: 3 }, initial_candidate: { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 } });
    }
    if (last.role === "toolResult" && last.toolName === "study_draft") return call("team_start", { title: "Signals", question: "Which short-horizon signal holds up on this data: momentum or reversal?", topology: "diverge", kind: "research", study_draft: json(last).draft_id });
    if (last.role === "toolResult" && last.toolName === "team_start") return say("Team started.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-seed");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare signals with a team");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the team to report", 300_000, () => explain(studio, id));
    await studio.harness.waitForIdle(BG);
    const { state } = await teamOf(studio, id);
    assert.ok(!("initial_candidate" in (state.measurement ?? {})), "the shared measurement carries no candidate");
    assert.match(leadTask, /starting candidate/, "the lead is told about the draft's candidate");
    const results = state.board.filter((entry) => entry.kind === "result");
    const briefs = await Promise.all(results.map(async (entry) => ((await studio.engine.brief(entry.study!)) as Record<string, any>).request));
    assert.ok(briefs.every((request) => !request.initial_candidate), "no member is bound to the draft's candidate");
    assert.ok(state.selection, `selection ran: ${JSON.stringify({ selection: state.selection, stages: state.stages.filter(stage => !stage.skipped).map((stage) => [stage.name, stage.settled]), board: state.board.map((entry) => [entry.kind, entry.by, entry.run, entry.text.slice(0, 120)]) })}`);
    assert.equal(state.selection?.winner, undefined);
    assert.match(state.selection?.reasons ?? "", /Only 1 of 2 members/, JSON.stringify(state.board.map((entry) => [entry.kind, entry.by, entry.run, entry.text.slice(0, 200)])));
    const nominated = results.find((entry) => entry.run)!;
    const inspected = (await studio.engine.call("study.inspect", { study_id: nominated.study! }, { kind: "workspace" }, "test-seed-inspect", {})) as Record<string, any>;
    assert.ok(!inspected.acceptance, "the sealed window stays unused");
  } finally {
    await studio.close();
  }
});

test("rules the caller fixed each go to their own member, who runs exactly its rule, under one measurement", async () => {
  const drafts: string[] = [];
  const memberTasks: string[] = [];
  let leadTask = "";
  let stageRefusal = "";
  const members = [
    { title: "Momentum", brief: "Measure the fixed five-day momentum rule.", rule: "rule-1" },
    { title: "Reversal", brief: "Measure the fixed five-day reversal rule.", rule: "rule-2" },
  ];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages);
    if (system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) {
        leadTask = text;
        return call("team_stage", { members: members.map(({ rule: _rule, ...member }) => member) });
      }
      if (last.role === "toolResult" && last.toolName === "team_stage" && last.isError && !stageRefusal) {
        stageRefusal = text;
        return call("team_stage", { members });
      }
      return lead(last, text, members);
    }
    if (system.includes("You run one admitted quantitative study")) {
      if (last.role === "user" && text.includes("Team review stage")) return say("Review noted.");
      if (last.role === "toolResult" && last.isError) return say(`Failed: ${text.slice(0, 300)}`);
      if (last.role === "user") {
        memberTasks.push(text);
        const candidate = system.includes('"Momentum"') ? { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 } : { name: "rev5", expression: "Ref($close,5)/$close-1", top_k: 2 };
        return call("backtest_run", { candidate });
      }
      if (last.role === "toolResult" && last.toolName === "backtest_run") {
        const result = json(last);
        return call("study_finish", { summary: "Measured the fixed rule.", evidence: [result.artifact_id], candidate_run: result.run_id, report: { verdict: "Measured.", findings: ["Search net return recorded."], limitations: [], next_steps: [] } });
      }
      return say("Finished.");
    }
    const draft = (dataset: string, candidate: JsonObject, experiments = 3) => call("study_draft", { objective: `Measure ${candidate.name} as fixed.`, dataset, auto_fields: [], budget: { experiments }, initial_candidate: candidate });
    if (last.role === "user" && text.startsWith("Compare the fixed rules")) return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") return draft(json(last).id, { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 });
    if (last.role === "toolResult" && last.toolName === "study_draft") {
      drafts.push(json(last).draft_id);
      const dataset = json(last).request.dataset;
      if (drafts.length === 1) return draft(dataset, { name: "rev5", expression: "Ref($close,5)/$close-1", top_k: 2 });
      if (drafts.length === 2) return draft(dataset, { name: "rev5", expression: "Ref($close,5)/$close-1", top_k: 2 }, 4);
      return call("team_start", { title: "Fixed rules", question: "Which of the two fixed short-horizon rules holds up on this data?", topology: "diverge", kind: "research", rule_drafts: [drafts[0]!, drafts[2]!] });
    }
    if (last.role === "toolResult" && last.toolName === "team_start" && last.isError) return call("team_start", { title: "Fixed rules", question: "Which of the two fixed short-horizon rules holds up on this data?", topology: "diverge", kind: "research", rule_drafts: [drafts[0]!, drafts[1]!] });
    if (last.role === "toolResult" && last.toolName === "team_start") return say("Team started.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-rules");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Compare the fixed rules with a team");
    await until(async () => (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1?.status === "done", "the team to report", 300_000, () => explain(studio, id));
    await studio.harness.waitForIdle(BG);
    const messages = (await (await studio.conversations.conversation(id)).context(BG)).messages;
    const refused = messages.find((message) => message.role === "toolResult" && message.toolName === "team_start" && message.isError) as Extract<Message, { role: "toolResult" }>;
    assert.match((refused.content[0] as { text: string }).text, /rule drafts differ in budget/, "drafts on different measurements are no comparison");
    const { state } = await teamOf(studio, id);
    assert.deepEqual(state.rules?.map((rule) => [rule.id, rule.name, rule.candidate.expression]), [["rule-1", "mom5", "$close/Ref($close,5)-1"], ["rule-2", "rev5", "Ref($close,5)/$close-1"]]);
    assert.ok(!("initial_candidate" in (state.measurement ?? {})), "the shared measurement carries no candidate");
    assert.match(leadTask, /rule-1 "mom5", rule-2 "rev5"/, "the lead is told the rules by id");
    assert.match(stageRefusal, /exactly one member[\s\S]*rule-1 "mom5" has 0 members/, "a first stage that leaves a rule out is refused");
    const results = state.board.filter((entry) => entry.kind === "result");
    const briefs = await Promise.all(results.map(async (entry) => ((await studio.engine.brief(entry.study!)) as Record<string, any>).request));
    assert.deepEqual(briefs.map((request) => [request.initial_candidate.name, request.candidate_policy]).sort(), [["mom5", "fixed"], ["rev5", "fixed"]], "each member runs exactly its rule");
    assert.ok(results.every((entry) => entry.run), "both rules were measured and nominated");
    assert.equal(state.selection?.method, "cohort");
    assert.ok(memberTasks.some((task) => task.includes("This stage is your own work: finish it here.")), "a member is told a review is a later stage's");
    // The question is the comparison: both rules on their common sessions, on the search and the sealed window.
    assert.match(state.selection!.compared ?? "", /^On the search window "[^"]+" -?\d+\.\d% net, "[^"]+" -?\d+\.\d% net; "[^"]+" leads "[^"]+" by [+-]\d+\.\d points of net return over \d+ common sessions/);
    assert.match(state.selection!.compared ?? "", /Each fixed rule was evaluated once on the sealed window\. On the sealed window "[^"]+" -?\d+\.\d% net, "[^"]+" -?\d+\.\d% net; "[^"]+" leads "[^"]+" by/);
    assert.ok(state.selection!.reasons.includes(state.selection!.compared!), "the selection's reasons carry the comparison");
    assert.equal(state.selection!.sealed?.members.length, 2);
    for (const entry of results) {
      const inspected = (await studio.engine.call("study.inspect", { study_id: entry.study! }, { kind: "workspace" }, `test-rules-inspect:${entry.study}`, {})) as Record<string, any>;
      assert.ok(inspected.acceptance, "every fixed rule was evaluated on the sealed window");
    }
    assert.match(teamRecord(state, {}), /every fixed rule evaluated once on the sealed window\n- Comparison: On the search window [^\n]*sealed window[^\n]*$/m, "the starter reads the comparison as the platform measured it");
    // And the measurement every result was taken under, from the platform (C1 r52, finding 137).
    assert.match(teamRecord(state, {}), /^\[The platform's record of this team\]\n- Measurement every member ran under: commission per side [\d.]+ bps[^;]*; cash slippage per side [^;]+; [^;]+; in-sample \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d, holdout \d{4}-\d\d-\d\d to \d{4}-\d\d-\d\d; returns over \d+ sessions?/);
  } finally {
    await studio.close();
  }
});

test("a research team drafted for the user starts from its card on the measurement it drafted, as drafted", async () => {
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("You lead a research team")) return say("Waiting for the stage.");
    if (last.role === "user" && text === "Propose a study team") return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") {
      return call("team_draft", { title: "Short signals", question: "Which short-horizon price signal holds up on this data: momentum or reversal?", topology: "diverge", measurement: { objective: "Short-horizon price signals.", dataset: json(last).id, budget: { experiments: 3 } } });
    }
    if (last.role === "toolResult" && last.toolName === "team_draft") return say("Here is the team to confirm.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-draft");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Propose a study team");
    await studio.harness.waitForIdle(BG);
    const conversation = await studio.conversations.conversation(id);
    const result = (await conversation.context(BG)).messages.find((message) => message.role === "toolResult" && message.toolName === "team_draft") as Extract<Message, { role: "toolResult" }> & { details?: Record<string, any> };
    assert.ok(result && !result.isError, JSON.stringify(result?.content));
    // The page starts what was drafted, whole, whatever the model's shortened view of it shows.
    const draft = result.details?.result as { request: JsonObject; windows: unknown; team: { title: string; question: string; topology: string } };
    assert.ok(draft?.request && draft.windows, "the whole draft is kept for the card");
    assert.deepEqual(draft.request.auto_fields, [], "every research choice is fixed, so members compare");
    assert.deepEqual(draft.team, { title: "Short signals", question: "Which short-horizon price signal holds up on this data: momentum or reversal?", topology: "diverge" });
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))?.units.u1, undefined, "a draft starts nothing");

    const started = await studio.extensions.teams.start(studio.harness, conversation, "card-1", { team: draft.team, request: draft.request }, BG);
    const record = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units[started.name]!;
    assert.equal(record.mode, "team");
    assert.ok(record.origin.endsWith("/ui:card-1"), "found again from its card");
    const team = (await studio.harness.snapshot(TeamDoc, conversationId(record.conversation)!, BG))!;
    assert.deepEqual([team.kind, team.topology, team.question], ["research", "diverge", draft.team.question]);
    // A starting candidate (and the policy fixing it) goes to the lead to assign, not to every member.
    const { initial_candidate: _seed, candidate_policy: _policy, ...shared } = draft.request;
    assert.deepEqual(team.measurement, shared, "every member runs under the drafted measurement");
    const again = await studio.extensions.teams.start(studio.harness, conversation, "card-1", { team: draft.team, request: draft.request }, BG);
    assert.equal(again.name, started.name, "pressing the card again starts nothing new");
    await studio.extensions.work.stop(studio.harness, conversation, started.name, "cancel", BG);
  } finally {
    await studio.close();
  }
});

test("a team drafted with fixed rules checks each against the measurement and its card starts them", async () => {
  const mom5 = { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("You lead a research team")) return say("Waiting for the stage.");
    if (last.role === "user" && text === "Propose a team for the fixed rules") return call("data_prepare_example", { professional: true });
    const draft = (dataset: string, second: JsonObject) => call("team_draft", { title: "Fixed rules", question: "Which of the two fixed short-horizon rules holds up on this data?", topology: "diverge", measurement: { objective: "Short-horizon price signals.", dataset, budget: { experiments: 3 } }, rules: [mom5, second] });
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") return draft(json(last).id, { name: "too few", expression: "Ref($close,5)/$close-1", top_k: 0 });
    if (last.role === "toolResult" && last.toolName === "team_draft" && last.isError) {
      const dataset = (messages.find((message) => message.role === "toolResult" && message.toolName === "data_prepare_example") as Message & { role: "toolResult" });
      return draft(json(dataset).id, { name: "rev5", expression: "Ref($close,5)/$close-1", top_k: 2 });
    }
    if (last.role === "toolResult" && last.toolName === "team_draft") return say("Here is the team to confirm.");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "team-draft-rules");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Propose a team for the fixed rules");
    await studio.harness.waitForIdle(BG);
    const conversation = await studio.conversations.conversation(id);
    const results = (await conversation.context(BG)).messages.filter((message) => message.role === "toolResult" && message.toolName === "team_draft") as (Extract<Message, { role: "toolResult" }> & { details?: Record<string, any> })[];
    assert.equal(results.length, 2);
    assert.ok(results[0]!.isError && /Rule 2 "too few"/.test((results[0]!.content[0] as { text: string }).text), "a rule the measurement refuses is named before the card exists");
    const draft = results[1]!.details?.result as { request: JsonObject; team: { title: string; question: string; topology: string; rules: JsonObject[] } };
    assert.deepEqual(draft.team.rules.map((rule) => [rule.name, rule.expression]), [["mom5", mom5.expression], ["rev5", "Ref($close,5)/$close-1"]], "kept as the engine read them");
    const started = await studio.extensions.teams.start(studio.harness, conversation, "card-rules", { team: draft.team, request: draft.request }, BG);
    const record = (await studio.harness.snapshot(WorkDoc, conversationId(id)!, BG))!.units[started.name]!;
    const team = (await studio.harness.snapshot(TeamDoc, conversationId(record.conversation)!, BG))!;
    assert.deepEqual(team.rules?.map((rule) => [rule.id, rule.name]), [["rule-1", "mom5"], ["rule-2", "rev5"]]);
    await studio.extensions.work.stop(studio.harness, conversation, started.name, "cancel", BG);
  } finally {
    await studio.close();
  }
});

test("a team's first round leaves room for one more of the same size", () => {
  // Platform design §43.9: three members took 120 calls each of 400, and the continuation q5 needed was refused.
  const first = stageBudget(400, 3, 1);
  assert.equal(first, 88);
  const second = stageBudget(400 - 3 * first, 3, 2);
  assert.ok(second >= 20, `a second round of three still runs (${second} calls each)`);
  assert.equal(stageBudget(1600, 3, 1), 120, "no member gets more than a member uses");
});

test("Board reopens exact engine fields and row pages without widening the candidate's evidence", async () => {
  const original = await fixture.engine.client.call("data.prepare_example", { seed: 721 }, { kind: "workspace" }, "team-original-dataset", {}) as JsonObject;
  const dataset = String(original.id), ref = dataset + ":/start";
  const rows = dataset + ":/instruments[1:3]";
  const policy = "Use only the observed start of this saved dataset.";
  const installed = await fixture.engine.client.packages("POST", "skills", {
    filename: "board-policy.md",
    data: Buffer.from(`---\nname: Board manifest policy\ndescription: When auditing a manifest start\n---\n\n${policy}\n`).toString("base64"),
  });
  const skill = String(installed.asset_id);
  const skillRef = (await fixture.engine.client.skillCards([skill]))[0]!.ref;
  const skillSource = `skill:${skillRef}:SKILL.md:0`;
  const admitted: string[] = [], denied: string[] = [];
  const models = scriptedModels(({ messages, last, text, tools }) => {
    const system = systemText(messages);
    if (tools.includes("record_verification")) {
      const first = messages.find(message => message.role === "user");
      const question = first?.role === "user" && typeof first.content === "string" ? first.content : "";
      const required = JSON.parse(/^Required originals: (\[.*\])$/m.exec(question)?.[1] ?? "[]") as string[];
      const originalGranted = required.includes(ref);
      assert.equal(question.includes("structured content read retained with the candidate's published result"), originalGranted);
      if (last.role === "user") return calls(
        ["read_team_evidence", { entry: ref, section: originalGranted ? "/end" : "/start" }],
        ...(originalGranted ? [["read_team_evidence", { entry: rows, section: "/instruments/0" }], ["read_team_evidence", { entry: skillSource }]] as [string, JsonObject][] : []),
        ...required.map((entry): [string, JsonObject] => ["read_team_evidence", { entry }]),
      );
      const pages = messages.filter(message => message.role === "toolResult" && message.toolName === "read_team_evidence");
      const refusals = pages.filter(page => page.role === "toolResult" && page.isError);
      assert.equal(refusals.length, originalGranted ? 2 : 1);
      denied.push(originalGranted ? "sibling" : "unopened");
      if (!originalGranted) return call("record_verification", { status: "inconclusive", gap: "input", reason: "The candidate cited a section it did not read." });
      const opened = pages.map(json).find(page => page.id === ref);
      assert.equal(opened?.section, "/start");
      assert.equal(JSON.parse(opened!.content), original.start);
      assert.equal(opened?.material_read, undefined, "verifier pages do not imply how the candidate read the source");
      const rowPage = pages.map(json).find(page => page.id === rows);
      assert.deepEqual(JSON.parse(rowPage!.content), (original.instruments as string[]).slice(1, 3));
      assert.deepEqual(rowPage!.rows, { offset: 1, limit: 2 });
      const policyPage = pages.map(json).find(page => page.id === skillSource);
      assert.equal(policyPage?.kind, "candidate_skill_read");
      assert.equal(policyPage?.text, policy);
      admitted.push(ref);
      return call("record_verification", { status: "verified", reason: "The frozen dataset's start field supports the candidate." });
    }
    if (system.includes("You lead a research team")) return lead(last, text, [
      { title: "Read original", brief: "Read the actual start field before returning the finding." },
      { title: "Discovery citation", brief: "Return the date with a discovery-view citation." },
    ]);
    if (system.includes("You complete one piece of work handed to you")) {
      if (text.includes("Team review stage") || text.includes("Team revise stage")) return say("Review the stated scope.");
      if (last.role === "user" && system.includes('"Read original"')) return call("skill_read", { skill });
      if (last.role === "user" && system.includes('"Discovery citation"')) return call("artifact_read", { artifact_id: dataset, section: "/start", representation: "json_text" });
      if (last.role === "toolResult" && last.toolName === "skill_read") {
        assert.ok(!last.isError, text);
        return call("artifact_read", { artifact_id: dataset, section: "/start" });
      }
      if (last.role === "toolResult" && last.toolName === "artifact_read") {
        assert.ok(!last.isError, text);
        if (system.includes('"Read original"') && json(last).evidence_ref === ref) return call("artifact_read", { artifact_id: dataset, section: "/instruments", offset: 1, limit: 2 });
        if (system.includes('"Read original"')) return say("The manifest starts on " + original.start + ". [Manifest](" + ref + ") and the sampled instruments are from [" + rows + "].");
      }
      return say("The frozen manifest starts on " + original.start + ". [Manifest](" + ref + ")");
    }
    if (last.role === "user" && text === "Audit the manifest testimony") return call("team_start", { title: "Manifest source audit", question: "Independently verify whether the findings agree with the frozen dataset's start.", topology: "diverge", kind: "work" });
    return say("The manifest testimony is under review.");
  }, { reviewsTeams: true });
  const studio = await openStudio(fixture, models, "team-engine-original");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Audit the manifest testimony");
    await until(async () => ((await teamOf(studio, id).catch(() => undefined))?.state.board.filter(entry => entry.verification?.target).length ?? 0) >= 2, "the first two Board verifications", 45_000, () => explain(studio, id));
    const { state } = await teamOf(studio, id);
    const [read, cited] = state.board.filter(entry => entry.kind === "result");
    assert.deepEqual(read?.refs, [ref, rows]);
    assert.deepEqual(cited?.refs, []);
    assert.equal(state.board.find(entry => entry.verification?.target === read?.id)?.verification?.status, "verified");
    assert.equal(state.board.find(entry => entry.verification?.target === cited?.id)?.verification?.status, "inconclusive");
    assert.deepEqual(admitted, [ref]);
    assert.deepEqual(denied.sort(), ["sibling", "unopened"]);
  } finally {
    await studio.close();
  }
});

test("the team's selection opens only qualified candidate versions after an original author has one repair", async () => {
  const audits: string[] = [];
  let judgeIndex = "";
  const models = scriptedModels(({ messages, last, text, tools }) => {
    const system = systemText(messages);
    const first = messages.find(message => message.role === "user");
    const question = first?.role === "user" && typeof first.content === "string" ? first.content : "";
    const required = () => JSON.parse(/^Required originals[^:]*: (\[.*\])$/m.exec(question)?.[1] ?? "[]") as string[];
    if (tools.includes("record_verification")) {
      assert.match(system, /Later stage receipts are outside the candidate's obligations/);
      assert.match(question, /Candidate assignment at this stage:\n\S/);
      const target = /^Candidate version: (e\d+)/m.exec(question)?.[1]!;
      if (last.role === "user") return calls(...required().map((entry): [string, JsonObject] => ["read_team_evidence", { entry }]));
      const received = messages.find(message => message.role === "toolResult" && message.toolName === "read_team_evidence" && json(message).id === target)!;
      const claim = json(received).text as string;
      audits.push(claim);
      if (claim.includes("redacted")) return call("record_verification", { status: "inconclusive", gap: "evidence", reason: "The amended fee is redacted." });
      if (claim.includes("12 bps")) return call("record_verification", { status: "verified", reason: "The fee matches the approved original." });
      return call("record_verification", { status: "still_defective", reason: "The fee differs from the approved 12 bps per side." });
    }
    if (tools.includes("record_disagreements")) {
      assert.match(system, /team_finish is a later action of the lead/);
      judgeIndex = question;
      const eligible = JSON.parse(/^Eligible candidate entries: (\[.*\])$/m.exec(question)?.[1] ?? "[]") as string[];
      return call("record_disagreements", { points: [{ question: "Does the surviving original match the approved notice?", entries: eligible, sources: eligible }] });
    }
    if (tools.includes("record_ranking")) {
      if (!messages.some(message => message.role === "toolResult" && message.toolName === "read_team_evidence")) {
        return calls(...required().map((entry): [string, JsonObject] => ["read_team_evidence", { entry }]));
      }
      const winner = required()[0]!;
      return call("record_ranking", { ranking: [{ entry: winner, rank: 1, supported: "The exact original matches the approved 12 bps.", problems: "" }], winner, reasons: "Only the current record supports the production fee." });
    }
    if (system.includes("You lead a research team")) return lead(last, text, [
      { title: "Current notice", brief: "Audit the current approved production notice." },
      { title: "Superseded draft", brief: "Return the original wording of the superseded fee draft." },
      { title: "Redacted draft", brief: "Return the original wording of the archived fee draft." },
    ]);
    if (system.includes("You complete one piece of work handed to you")) {
      const second = system.includes('"Superseded draft"');
      const third = system.includes('"Redacted draft"');
      if (last.role === "user" && text.includes("Team review stage")) return say("Compare all charges against the approved notice.");
      if (last.role === "user" && text.includes("Team revise stage")) return say(second ? "The revised draft charges 11 bps per side." : "The amended fee is redacted.");
      return say(second ? "The superseded draft charges 10 bps per side." : third ? "The archived draft charges 8 bps per side." : "The approved notice charges 12 bps per side.");
    }
    if (last.role === "user" && text === "Audit three archived readings.") return call("team_start", { title: "Audit archived fees", question: "The approved notice states 12 bps per side. Audit the candidates against the notice.", topology: "diverge", kind: "work" });
    return say("The team is checking the exact versions.");
  }, { reviewsTeams: true });
  const studio = await openStudio(fixture, models, "team-bound-verification");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Audit three archived readings.");
    await until(async () => Boolean((await teamOf(studio, id).catch(() => undefined))?.state.finished), "the revised versions and the decision to settle", 45_000, () => explain(studio, id));
    const { state } = await teamOf(studio, id);
    const revisions = state.board.filter(entry => entry.kind === "revision");
    assert.equal(revisions.length, 2, JSON.stringify(state.board));
    assert.equal(state.stages.filter(stage => stage.mode === "revise" && !stage.skipped).length, 1);
    for (const entry of revisions) {
      assert.equal(entry.version, 2);
      const original = state.board.find(item => item.id === entry.revises)!;
      assert.equal(original.by, entry.by);
      assert.notEqual(original.publication, entry.publication);
      const retained = state.board.find(item => item.verification?.target === entry.id)!;
      assert.equal(retained.verification!.status, entry.text.includes("redacted") ? "inconclusive" : "still_defective");
      assert.ok(retained.verification!.reads.some(read => read.source === entry.id));
      assert.ok(state.selection?.excluded?.some(item => item.entry === entry.id && item.verification === retained.id));
      assert.ok(!judgeIndex.includes(entry.text), "excluded evidence never enters the Judge's private context");
    }
    assert.equal(audits.length, 5);
    assert.equal(state.selection?.winner, "u1");
    assert.ok(state.selection?.disagreements?.length && state.selection.reads?.length);
  } finally {
    await studio.close();
  }
});

test("verifyCandidate scales read allowance with granted originals, handles ceiling gracefully, and surfaces RequestError paging guidance", async () => {
  const originals = [
    { id: "e1", text: "Candidate summary supported by 25 distinct engine slices." },
    {
      id: "art-engine",
      text: "{}",
      page: async ({ keyword, section }: { keyword?: string; section?: string }) => {
        if (keyword !== undefined) throw new RequestError("Read an engine content section or all using offset and limit");
        return { section: section ?? "all", content: `{"ok":true,"section":"${section ?? "all"}"}` };
      },
    },
    ...Array.from({ length: 24 }, (_, index) => ({ id: `orig-${index}`, text: `Original slice ${index} content` })),
  ];
  const required = ["e1", "art-engine", ...Array.from({ length: 24 }, (_, index) => `orig-${index}`)];
  let sawPagingError = false;
  let sawAllowanceError = false;
  let step = 0;
  const models = scriptedModels(({ messages }) => {
    const errors = messages
      .filter((message) => message.role === "toolResult" && message.isError)
      .map((message) => (typeof message.content[0] === "object" && message.content[0] !== null && "text" in message.content[0] ? message.content[0].text : ""));
    if (errors.some((text) => text.includes("Read an engine content section or all using offset and limit"))) sawPagingError = true;
    if (errors.some((text) => text.includes("Evidence read allowance reached"))) sawAllowanceError = true;

    step++;
    if (step === 1) {
      // Trigger a RequestError on art-engine (keyword not supported on engine JSON) plus first 12 originals.
      return calls(
        ["read_team_evidence", { entry: "art-engine", keyword: "daily" }],
        ["read_team_evidence", { entry: "e1" }],
        ...Array.from({ length: 12 }, (_, index): [string, JsonObject] => ["read_team_evidence", { entry: `orig-${index}` }]),
      );
    }
    if (step === 2) {
      // Retry art-engine properly + remaining 12 originals + second-pass re-reads pushing past old 32-read cliff (total > 35 reads).
      return calls(
        ["read_team_evidence", { entry: "art-engine", section: "/daily/242" }],
        ...Array.from({ length: 12 }, (_, index): [string, JsonObject] => ["read_team_evidence", { entry: `orig-${index + 12}` }]),
        ...Array.from({ length: 12 }, (_, index): [string, JsonObject] => ["read_team_evidence", { entry: `orig-${index}` }]),
      );
    }
    return call("record_verification", { status: "verified", reason: "All 26 required originals opened across >32 reads." });
  }, { reviewsTeams: true });

  const choice = { provider: "faux", modelId: "faux-1", thinking: "off" as const };
  const verified = await verifyCandidate(models, choice, { question: "Audit 26 slices" }, "e1", originals, required);
  assert.equal(verified.status, "verified", verified.reason);
  assert.ok(verified.reads.length >= 36, `expected >32 reads, got ${verified.reads.length}`);
  assert.equal(sawPagingError, true, "RequestError paging guidance should reach verifier");

  // Separate check: exhausting the allowance (32 reads on a 2-original grant) returns a tool error instead of throwing.
  let smallStep = 0;
  const smallModels = scriptedModels(({ messages }) => {
    const errors = messages
      .filter((message) => message.role === "toolResult" && message.isError)
      .map((message) => (typeof message.content[0] === "object" && message.content[0] !== null && "text" in message.content[0] ? message.content[0].text : ""));
    if (errors.some((text) => text.includes("Evidence read allowance reached"))) sawAllowanceError = true;
    smallStep++;
    if (smallStep === 1) {
      return calls(...Array.from({ length: 34 }, (): [string, JsonObject] => ["read_team_evidence", { entry: "e1" }]));
    }
    return call("record_verification", { status: "verified", reason: "Submitted cleanly after hitting read allowance." });
  }, { reviewsTeams: true });
  const bounded = await verifyCandidate(smallModels, choice, { question: "Bounded check" }, "e1", [{ id: "e1", text: "Supported." }], ["e1"]);
  assert.equal(bounded.status, "verified", bounded.reason);
  assert.equal(bounded.reads.length, 32);
  assert.equal(sawAllowanceError, true, "hitting read allowance must return tool error instead of crashing");
});

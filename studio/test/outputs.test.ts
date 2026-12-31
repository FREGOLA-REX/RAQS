// Outputs (platform design §46, §58): the platform keeps what it measured, the agent submits what it wrote, the user can
// keep a reply. They are kept as the conversation's records say they are now. Another conversation of the same project
// finds them in its catalog and reads them on demand; one outside the project does not see them listed, but reads one
// when asked to (a project decides what is shown, not what may be read), and the read names the project it came from.
// Taking back the request that produced an output voids it.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Tx } from "@earendil-works/pi-durable";
import { BindingDoc, ConversationsDoc, conversationId } from "../src/agent/documents.ts";
import type { WorkFact } from "../src/agent/facts.ts";
import { campaignText, finishedCampaigns, type Lookups, outputIdOf, outputsOf, replyText, SavedDoc } from "../src/agent/outputs.ts";
import { bodyPath } from "../src/shared/file-version.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { type UnitRecord, UnitInfoDoc, WorkDoc } from "../src/agent/work.ts";
import { TeamDoc } from "../src/team/team.ts";
import type { ImprovementCampaign, JsonObject } from "../src/engine/client.ts";
import { wholeRecord } from "../src/studio.ts";
import { RESEARCHER } from "../src/strategies/researcher.ts";
import { FileHistoryDoc, WorkspaceFiles } from "../src/workspace/files.ts";

test("a campaign output keeps every named test control and prior exposure beside the candidate", () => {
  const campaign = { strategy: "line-controlled", number: 2, earlier_looks: 3, used: { rounds: 2, experiments: 9 }, outcome: {
    result: "not_confirmed", test: { window: ["2026-01-02", "2026-10-23"], baseline: "Momentum alone", in_use: { net_return: -0.174 }, candidate: { net_return: -0.128 }, controls: [{ name: "Low volatility alone", figures: { net_return: 0.049 } }, { name: "Unmeasured control", figures: { net_return: Number.NaN } }] },
  } } as unknown as ImprovementCampaign;
  const text = campaignText("Controlled comparison", campaign);
  // Separators are presentation; the named values, their order and missing-data marker are the contract.
  assert.match(text, /best configuration -12\.80%[,;] Momentum alone -17\.40%; Low volatility alone 4\.90%; Unmeasured control —/);
  assert.match(text, /3 recorded looks/);
  assert.match(text, /not a fresh independent validation/);
  assert.ok(!text.includes("NaN"));
});
import { call, calls, type Fixture, inspectionEvidence, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

const catalogOf = (messages: readonly Message[]) =>
  messages.filter((message) => message.role === "system" && typeof message.content === "string" && message.content.startsWith("[Project ")).map((message) => message.content as string).at(-1) ?? "";

const unitText = "All three brokers expect medium-term momentum; one warns about crowding (report 2, p. 4).";

const lookups = (overrides: Partial<Lookups> = {}): Lookups => ({ evidence: async () => [], studyRoot: async (study) => study, report: async (study) => ({ text: `Conclusion: the report of ${study}.`, content: { study } }), campaigns: async () => [], ...overrides });

test("a project's conversations build on each other's outputs, read on demand, and a conversation elsewhere reads them by reference", async () => {
  const seen: { catalog: string; reads: string[]; finds: string[] } = { catalog: "", reads: [], finds: [] };
  let target = "";
  const models = scriptedModels(({ messages, last, text }) => {
    if (last.role === "user" && text.includes("Work: Broker views")) return say(unitText);
    if (last.role === "user" && text.includes("Read the three broker reports")) return call("work_start", { title: "Broker views", objective: "Summarize what the three broker reports say about momentum." });
    if (last.role === "toolResult" && text.includes("Started u1")) return say("Started a reader.");
    // The receipt is what it delivers: it submits it.
    if (last.role === "user" && text.includes("[Work unit u1")) return call("output_submit", { title: "Broker views", unit: "u1" });
    if (last.role === "toolResult" && last.toolName === "output_submit") return say("The brokers mostly expect momentum; one warns about crowding.");
    if (last.role === "user" && text.includes("moat")) return say("Company X's moat is switching costs: its contracts run five years.");
    if (last.role === "user" && text.includes("Browse")) return call("output_find", { project: "momentum" });
    if (last.role === "user" && text.includes("Look up")) return call("output_find", { project: "No such line" });
    if (last.role === "toolResult" && last.toolName === "output_find") {
      seen.finds.push(text);
      return say("Listed.");
    }
    if (last.role === "user" && text.includes("Build on")) {
      seen.catalog = catalogOf(messages);
      return call("output_read", { id: target, section: "overview" });
    }
    if (last.role === "toolResult" && last.toolName === "output_read") {
      seen.reads.push(text);
      if (!text.includes('"offset"') && !last.isError) return call("output_read", { id: target, offset: 0 });
      return say(last.isError ? "Refused." : "Built on the earlier reading.");
    }
    return say("Hello.");
  });
  const studio = await openStudio(fixture, models, "outputs");
  try {
    const project = await studio.engine.createProject({ name: "Momentum line" });
    const reading = await studio.conversations.create("Broker reading", { project: project.id });
    await studio.conversations.send(reading.id, "Read the three broker reports");
    const parent = conversationId(reading.id)!;
    for (let tries = 0; tries < 400 && (await studio.harness.snapshot(WorkDoc, parent, BG))?.units.u1?.status !== "done"; tries++) await new Promise((done) => setTimeout(done, 25));
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(reading.id, "What is company X's moat?");
    await studio.harness.waitForIdle(BG);

    // The submitted receipt is an output; a reply is kept only when the user saves it.
    const unitOutput = outputIdOf(reading.id, "unit:u1");
    await studio.extensions.outputs.flush(parent);
    assert.deepEqual((await studio.engine.outputs({ project: project.id })).outputs.map((item) => item.id), [unitOutput]);
    const entries = (await (await studio.conversations.conversation(reading.id)).context(BG)).entries;
    const moat = entries.findLast((entry) => replyText(entry).includes("switching costs"))!;
    const saved = await studio.conversations.save(reading.id, Number(moat.id), true);
    assert.equal(saved.output, outputIdOf(reading.id, `reply:${moat.id}`));
    await studio.extensions.outputs.flush(parent);
    const listed = await studio.engine.outputs({ project: project.id });
    assert.deepEqual(listed.outputs.map((item) => item.id).sort(), [saved.output, unitOutput].sort());
    const kept = listed.outputs.find((item) => item.id === unitOutput)!;
    assert.equal(kept.title, "Broker views");
    assert.match(kept.summary, /All three brokers expect medium-term momentum/);
    assert.equal((kept.source.agent as unknown) ?? null, null, "a general unit names no agent");
    assert.deepEqual(kept.attachments, [], "it made nothing that stands by itself");
    assert.equal(listed.outputs.find((item) => item.id === saved.output)!.title, "What is company X's moat?", "a saved reply is titled by what was asked");

    // Its body is a file the platform wrote, recorded as the agent's, never the user's note.
    assert.equal(kept.body, bodyPath(reading.id, unitOutput));
    assert.equal(studio.files.read(kept.body!), unitText, "the body is the unit's whole answer");
    const written = (await studio.harness.snapshot(FileHistoryDoc, BG))!.files[kept.body!]!;
    assert.deepEqual([written.length, written[0]!.by, written[0]!.tool, written[0]!.conversation], [1, "agent", "output", reading.id]);

    // Another conversation of the project finds both in its catalog, and reads one on demand.
    const recorded: WorkFact[] = [];
    const facts = studio.extensions.facts;
    const record = facts.record.bind(facts);
    facts.record = (...items: WorkFact[]) => {
      recorded.push(...items);
      record(...items);
    };
    target = unitOutput;
    const building = await studio.conversations.create("Strategy design", { project: project.id });
    await studio.conversations.send(building.id, "Build on the broker reading");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.catalog, /Outputs, what this project's agents produced in any of its conversations \(2\):/);
    assert.match(seen.catalog, new RegExp(`- Broker views — All three brokers expect medium-term momentum.*\\(${unitOutput}\\)`));
    assert.match(seen.catalog, new RegExp(`- What is company X's moat\\? — Company X's moat is switching costs.*\\(${saved.output}\\)`));
    assert.doesNotMatch(seen.catalog, /measured by the platform/, "written answers are not called measured");
    const [overview, body] = seen.reads.map((item) => JSON.parse(item));
    assert.equal(overview.title, "Broker views");
    assert.match(overview.numbers, /as written: follow its evidence/, "the reader knows the numbers are a writer's");
    assert.equal(overview.kind, undefined, "no kinds to learn");
    assert.deepEqual(overview.carries, []);
    assert.equal(overview.body_path, kept.body, "the agent may edit the body file when the work calls for it");
    assert.equal(overview.from.conversation, "Broker reading", "it says which conversation it came from, by its name");
    assert.equal(overview.length, unitText.length);
    assert.equal(body.text, unitText);
    const read = recorded.find((fact) => fact.kind === "read" && fact.detail?.output === unitOutput);
    assert.ok(read, "the read is a work fact");
    assert.equal(read!.user_conversation, building.id);
    assert.equal(read!.detail!.from_conversation, reading.id);
    assert.ok(String(read!.detail!.from_request).startsWith(`${reading.id}/`), "and names the request that produced it");

    // A conversation outside the project sees no catalog of it, but reads it when it refers to it, knowing where it is from.
    seen.reads = [];
    seen.catalog = "";
    const loose = await studio.conversations.create("Elsewhere");
    await studio.conversations.send(loose.id, "Build on that reading");
    await studio.harness.waitForIdle(BG);
    assert.equal(seen.catalog, "", "outside projects, no project catalog");
    const elsewhere = JSON.parse(seen.reads[0]!);
    assert.equal(elsewhere.project, "Momentum line");
    assert.equal(elsewhere.in_this_project, false);
    const across = recorded.find((fact) => fact.kind === "read" && fact.user_conversation === loose.id);
    assert.equal(across?.detail?.from_project, project.id, "the read names the project it came from");

    // Outside the project, a conversation browses a project's outputs by its name when words do not find them.
    await studio.conversations.send(loose.id, "Browse the momentum line's work");
    await studio.harness.waitForIdle(BG);
    const browsed = JSON.parse(seen.finds[0]!);
    assert.deepEqual(browsed.outputs.map((item: { id: string }) => item.id).sort(), [saved.output, unitOutput].sort(), "a project named in part lists its outputs");
    assert.equal(browsed.outputs[0].project, "Momentum line");
    await studio.conversations.send(loose.id, "Look up another line");
    await studio.harness.waitForIdle(BG);
    assert.match(seen.finds[1]!, /No project named No such line; projects: Momentum line/);

    // Taking back the request that produced the reply keeps it, labelled and out of browsing (§58.11); the submitted
    // receipt stays.
    await studio.conversations.save(reading.id, Number(moat.id), false);
    await studio.conversations.save(reading.id, Number(moat.id), true);
    await studio.conversations.revert(reading.id);
    await studio.extensions.outputs.flush(parent);
    assert.deepEqual((await studio.engine.outputs({ project: project.id })).outputs.map((item) => item.id), [unitOutput]);
    const takenBack = await studio.engine.output(saved.output!, { current: true });
    assert.equal(takenBack.state, "taken_back");
    assert.match(takenBack.not_current ?? "", /its request was taken back/);
  } finally {
    await studio.close();
  }
});

test("what the platform measured is kept without a submission: a research unit's report and a research team's result, never an answer, a delivery or a member's work", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Hello.")), "outputs-derived");
  try {
    const created = await studio.conversations.create("Records");
    const id = conversationId(created.id)!;
    // u1's, u7's and u13's own conversations hold their answers, bindings and team; the others are left out before theirs is read.
    const own = await studio.conversations.create("u1's own conversation");
    const learner = await studio.conversations.create("u7's own conversation");
    const team = await studio.conversations.create("u13's own conversation");
    const conversations: Record<string, string> = { u1: own.id, u7: learner.id, u13: team.id };
    const unit = (name: string, extra: Partial<UnitRecord>): [string, UnitRecord] => [name, { title: `Unit ${name}`, mode: "general", conversation: conversations[name] ?? String(900 + Number(name.slice(1))), anchor: 0, status: "done", created: 1_000, origin: `test/${name}`, summary: `${name} answered.`, reported: [], ...extra }];
    await studio.harness.commit(async (tx) => {
      const work = await tx.doc(WorkDoc, id);
      for (const [name, record] of [
        unit("u1", { plan: "p1", step: "read" }),
        unit("u2", { mode: "research", studyId: "study-x2" }),
        unit("u8", { mode: "research", studyId: "study-x1", created: 500 }),
        unit("u3", { member: true, mode: "research", studyId: "study-m" }),
        unit("u4", { silent: true, mode: "research", studyId: "study-s" }),
        unit("u5", { status: "failed", mode: "research", studyId: "study-f" }),
        unit("u6", { status: "discarded" }),
        unit("u7", { mode: "research", studyId: "study-learn" }),
        unit("u13", { mode: "team" }),
      ]) work.units[name] = record;
      const plans = await tx.doc(PlanDoc, id);
      plans.plans.p1 = {
        id: "p1",
        goal: "Momentum and reversal",
        revision: 1,
        state: "active",
        steps: [{ id: "combine", title: "Combine the views", dependsOn: [], status: "delivered", revision: 1, delivery: { summary: "Momentum holds after costs.", evidence: ["study-y"], revision: 1, at: 3_000 } }],
      } as never;
      plans.order = ["p1"];
      (await tx.doc(UnitInfoDoc, conversationId(own.id)!)).answer = "The whole answer of u1.";
      (await tx.doc(BindingDoc, conversationId(learner.id)!)).studyKind = "learning";
      (await tx.doc(UnitInfoDoc, conversationId(team.id)!)).answer = "The team's selection: momentum ranks first over 4 trials.";
      Object.assign(await tx.doc(TeamDoc, conversationId(team.id)!), { kind: "research", selection: { comparison: "art-selection" } });
    }, BG);
    const records = { snapshot: studio.harness.snapshot.bind(studio.harness), snapshotAsOf: studio.harness.snapshotAsOf.bind(studio.harness), history: (conversation: typeof id) => wholeRecord(studio.harness, conversation, BG) };
    // study-x2 revises study-x1: one report in two versions, so one output.
    const roots = lookups({ studyRoot: async (study) => (study.startsWith("study-x") ? "study-x1" : study) });
    const outputs = await outputsOf(records, studio.files, id, BG, roots);
    assert.deepEqual(outputs.map((item) => [item.key, item.title, item.attachments]), [
      ["study:study-x1", "Unit u2", ["study:study-x2"]],
      ["unit:u13", "Unit u13", ["comparison:art-selection"]],
    ], "a unit's answer and a step's delivery are process; members, the platform's own work, failed work and learning keep nothing; a revision is the same output's next version");
    assert.equal(outputs[0]!.text, "Conclusion: the report of study-x2.", "research delivers its report: the newest version, as text");
    assert.match(outputs[1]!.text, /momentum ranks first/, "a research team keeps its account, with its ranking attached");

    // A saved entry that is no reply of the agent is not kept.
    await studio.harness.commit(async (tx) => {
      (await tx.doc(SavedDoc, id)).entries["999999"] = { at: 6_000 };
    }, BG);
    assert.equal((await outputsOf(records, studio.files, id, BG, roots)).length, 2);
  } finally {
    await studio.close();
  }
});

test("the Strategy Researcher's conversation keeps each finished campaign, with the researcher's last conclusion and what it proposed", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Hello.")), "outputs-campaigns");
  try {
    const created = await studio.conversations.create("Automatic research: Momentum 20");
    const id = conversationId(created.id)!;
    const round = await studio.conversations.create("Round 2's own conversation");
    await studio.harness.commit(async (tx) => {
      (await tx.doc(ConversationsDoc)).items[created.id]!.agent = RESEARCHER;
      (await tx.doc(WorkDoc, id)).units.u2 = { title: "Round 2", mode: "research", conversation: round.id, anchor: 0, status: "done", created: 1_000, origin: "test/u2", studyId: "study-r2", reported: [] };
      (await tx.doc(UnitInfoDoc, conversationId(round.id)!)).answer = "Shorter lookbacks gain in trending blocks only.";
    }, BG);
    const figures = (net: number) => ({ net_return: net, gross_return: net, sharpe: 1, max_drawdown: -0.1, turnover: 1, trading_days: 120, total_execution_cost: 0.001 });
    const campaign = {
      id: "campaign-1",
      number: 1,
      rounds: [
        { number: 1, study_id: "study-r1" },
        { number: 2, study_id: "study-r2" },
      ],
      used: { experiments: 9, seconds: 60, rounds: 2 },
      started: 100,
      ended: 200,
      outcome: { result: "proposed", why: "It beat the version in use in 5 of 6 blocks.", test: { window: ["2025-01-02", "2025-06-30"], in_use: figures(0.02), candidate: figures(0.05) }, proposal_id: "proposal-1", diagnostics: { trials: 9, pbo: 0.2, deflated_sharpe: 0.7, configurations: 4 } },
    } as unknown as ImprovementCampaign;
    const records = { snapshot: studio.harness.snapshot.bind(studio.harness), snapshotAsOf: studio.harness.snapshotAsOf.bind(studio.harness), history: (conversation: typeof id) => wholeRecord(studio.harness, conversation, BG) };
    const [output, ...rest] = await outputsOf(records, studio.files, id, BG, lookups({ campaigns: async (key) => (key === created.id ? [{ strategy: "strategy-m20", name: "Momentum 20", campaign }] : []) }));
    assert.equal(rest.length, 0, "its round units are the campaign's process, not outputs");
    assert.equal(output!.key, "campaign:campaign-1");
    assert.equal(output!.title, "Automatic research on Momentum 20, campaign 1");
    assert.deepEqual(output!.attachments, ["strategy:strategy-m20"], "the version it proposed is attached through its strategy");
    assert.match(output!.text, /It found a better version, which waits for your decision/);
    assert.match(output!.text, /the best configuration 5\.00%[,;] the version in use 2\.00%/);
    assert.match(output!.text, /2 rounds and 9 backtests; 9 trials counted, overfitting probability 20\.00%/);
    assert.match(output!.text, /The researcher's conclusion in round 2:\n\nShorter lookbacks gain in trending blocks only\./);
  } finally {
    await studio.close();
  }
});

test("a submitted receipt's body is rewritten only when the unit's answer changes; an agent's edit of it is a new version the platform keeps", async () => {
  let output = "";
  let body = "";
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.includes("Work: Momentum reading")) return say("Momentum holds before costs.");
    if (last.role === "user" && text === "Read the momentum note") return call("work_start", { title: "Momentum reading", objective: "Read the momentum note." });
    if (last.role === "user" && text.includes("[Work unit u1")) return call("output_submit", { title: "Momentum reading", unit: "u1" });
    // The agent revises the output it kept by the body_path output_read gives, from its own conversation's folder (C03
    // on B07a: that path was read relative to the folder, not found, and a second output was submitted instead).
    if (last.role === "user" && text === "Add what costs do") return call("output_read", { id: output });
    if (last.role === "toolResult" && last.toolName === "output_read") return call("read", { path: (body = JSON.parse(text).body_path) });
    if (last.role === "toolResult" && last.toolName === "read" && !last.isError) return call("edit", { path: body, edits: [{ oldText: "Momentum holds before costs.", newText: "Momentum holds before costs; after costs it is flat." }] });
    return say("Done.");
  });
  // Its own engine: conversation ids repeat across this file's Studios, so its unit's output id would be another test's.
  const engine = await startEngine();
  const studio = await openStudio(engine, models, "outputs-versions");
  try {
    const created = await studio.conversations.create("Versions");
    const id = conversationId(created.id)!;
    await studio.conversations.send(created.id, "Read the momentum note");
    const submitted = async () => (await (await studio.conversations.conversation(created.id)).context(BG)).messages.some((message) => message.role === "toolResult" && message.toolName === "output_submit");
    for (let tries = 0; tries < 400 && !(await submitted()); tries++) await new Promise((done) => setTimeout(done, 25));
    await studio.harness.waitForIdle(BG);
    await studio.extensions.outputs.flush(id);
    output = outputIdOf(created.id, "unit:u1");
    const path = bodyPath(created.id, output);
    assert.equal(studio.files.read(path), "Momentum holds before costs.");
    assert.equal((await studio.engine.output(output)).versions, 1);

    // The agent edits the body in place: a new version, and the next derivation does not overwrite it.
    await studio.conversations.send(created.id, "Add what costs do");
    await studio.harness.waitForIdle(BG);
    const results = (await (await studio.conversations.conversation(created.id)).context(BG)).messages.filter((message): message is Extract<Message, { role: "toolResult" }> => message.role === "toolResult" && ["read", "edit"].includes(message.toolName));
    assert.deepEqual(results.map((message) => [message.toolName, message.isError]), [["read", false], ["edit", false]], "read and edited where output_read said it is");
    assert.equal((await studio.harness.snapshot(FileHistoryDoc, BG))!.files[path]!.at(-1)!.tool, "edit", "the body itself, not a copy in the conversation's folder");
    const reminded = (await (await studio.conversations.conversation(created.id)).context(BG)).messages.some((message) => message.role === "user" && JSON.stringify(message.content).includes("did not submit it"));
    assert.equal(reminded, false, "an edited body is that output in its next version, not a file left to submit");
    await studio.extensions.outputs.sync(id);
    assert.equal(studio.files.read(path), "Momentum holds before costs; after costs it is flat.");
    const after = await studio.engine.output(output);
    assert.equal(after.versions, 2);
    assert.match(after.summary, /after costs it is flat/);

    // The unit answers again (more work sent to it): the platform writes the new answer as the next version.
    const unit = conversationId((await studio.harness.snapshot(WorkDoc, id, BG))!.units.u1!.conversation)!;
    await studio.harness.commit(async (tx) => void ((await tx.doc(UnitInfoDoc, unit)).answer = "Momentum is flat after costs over 2018-2024."), BG);
    await studio.extensions.outputs.sync(id);
    assert.equal(studio.files.read(path), "Momentum is flat after costs over 2018-2024.");
    assert.equal((await studio.engine.output(output)).versions, 3);
    assert.equal((await studio.harness.snapshot(FileHistoryDoc, BG))!.files[path]!.filter((version) => version.tool === "output").length, 2, "unchanged derivations write nothing");
  } finally {
    await studio.close();
    await engine.close();
  }
});

test("a file the agent submits is the output itself: resubmitting retitles it, an edit is its next version, taking back a resubmission restores the earlier one, and deleting the conversation keeps what it delivered", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Keep a note of it") return call("write", { path: "notes/moat.md", content: "# Moat\n\nSwitching costs.\n" });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Company X moat", file: "notes/moat.md" });
    // A section of a record in attach is set aside, said so, and the submission goes through (finding 154).
    if (last.role === "user" && text === "Retitle it") return call("output_submit", { title: "Company X: switching costs", file: "notes/moat.md", attach: ["art-0123456789abcdef01234567:/coverage/instruments[0:25]"] });
    if (last.role === "user" && text === "Add the contract length") return call("edit", { path: "notes/moat.md", edits: [{ oldText: "Switching costs.", newText: "Switching costs; contracts run five years." }] });
    if (last.role === "toolResult") return say("Done.");
    return say("Switching costs are the moat.");
  });
  const studio = await openStudio(fixture, models, "outputs-files");
  try {
    const project = await studio.engine.createProject({ name: "Moat line" });
    const created = await studio.conversations.create("Moat", { project: project.id });
    const id = conversationId(created.id)!;
    const send = async (text: string) => {
      await studio.conversations.send(created.id, text);
      await studio.harness.waitForIdle(BG);
      await studio.extensions.outputs.flush(id);
    };
    await send("What is the moat?");
    await send("Keep a note of it");
    const note = `projects/${project.id}/notes/moat.md`;
    const output = outputIdOf(created.id, `file:${note}`);
    const first = await studio.engine.output(output);
    assert.deepEqual([first.title, first.body, first.versions, first.attachments], ["Company X moat", note, 1, []], "the agent's file is the main file, never a copy");
    assert.match(first.summary, /Moat Switching costs/);
    assert.equal((await studio.engine.outputs({ conversation: created.id })).outputs.length, 1, "a reply nobody saved is no output");

    await send("Retitle it");
    const retitled = await studio.engine.output(output);
    assert.deepEqual([retitled.title, retitled.versions], ["Company X: switching costs", 1], "the same main file is the same output; a title is no new version");
    const said = (await (await studio.conversations.conversation(created.id)).context(BG)).messages.findLast((message) => message.role === "toolResult" && message.toolName === "output_submit");
    assert.match(JSON.stringify(said?.role === "toolResult" ? said.content : ""), /not_attached.*art-0123456789abcdef01234567:\/coverage\/instruments\[0:25\].*cited in the text/);
    await studio.conversations.revert(created.id);
    await studio.extensions.outputs.flush(id);
    assert.equal((await studio.engine.output(output)).title, "Company X moat", "taking back the resubmission brings the earlier one back as it was");

    await send("Add the contract length");
    const edited = await studio.engine.output(output);
    assert.equal(edited.versions, 2, "an edit of the main file is its next version");
    assert.match(edited.summary, /contracts run five years/);

    // The user keeps a reply too; deleting the conversation keeps everything it delivered (§58.7).
    const entries = (await (await studio.conversations.conversation(created.id)).context(BG)).entries;
    const reply = entries.find((entry) => replyText(entry).includes("Switching costs are the moat"))!;
    const saved = await studio.conversations.save(created.id, Number(reply.id), true);
    await studio.conversations.update(created.id, { pinned: true, title: "Company X moat" });
    assert.equal((await studio.conversations.list()).find((item) => item.id === created.id)!.pinned, true);
    await studio.conversations.update(created.id, { pinned: false });
    assert.equal((await studio.conversations.list()).find((item) => item.id === created.id)!.pinned, undefined, "unpinned, the flag goes");
    await studio.conversations.remove(created.id);
    assert.equal((await studio.conversations.list()).some((item) => item.id === created.id), false, "it leaves the list");
    const left = (await studio.engine.outputs({ project: project.id })).outputs;
    assert.deepEqual(left.map((item) => item.id).sort(), [output, saved.output].sort(), "the submitted file and the saved reply both stay");
    assert.ok(left.every((item) => item.source.conversation_removed === true), "marked as from a removed conversation");
    assert.equal(studio.files.read(note), "# Moat\n\nSwitching costs; contracts run five years.\n", "its file stays");
    await assert.rejects(studio.conversations.conversation(created.id), /Unknown conversation/);
  } finally {
    await studio.close();
  }
});

test("a conversation's finished campaigns include the latest, which the engine's status carries whole beside the earlier ones' outlines", async () => {
  const done = (id: string, number: number) => ({ id, number, state: "done", ended: 2, outcome: { result: "not_confirmed" } }) as unknown as ImprovementCampaign;
  const engine = {
    improvementLoops: async () => [{ strategy: "line-1", conversation: "c9" }],
    improvementStatus: async () => ({ name: "Does combining beat both alone?", campaign: done("campaign-2", 2), campaigns: [{ id: "campaign-1", number: 1, state: "done", reason: null, started: 1, ended: 1, result: "nothing_qualified", rounds: 3 }] }),
    improvementCampaign: async (_strategy: string, id: string) => done(id, 1),
  } as unknown as Parameters<typeof finishedCampaigns>[0];
  const found = await finishedCampaigns(engine, "c9", new Map());
  assert.deepEqual(found.map((item) => item.campaign.id), ["campaign-2", "campaign-1"], "the latest finished campaign is kept as an output too");
  const running = { ...engine, improvementStatus: async () => ({ name: "x", campaign: { id: "campaign-3", state: "running", ended: null, outcome: null }, campaigns: [] }) } as unknown as Parameters<typeof finishedCampaigns>[0];
  assert.deepEqual(await finishedCampaigns(running, "c9", new Map()), [], "one still running is not an output yet");
  assert.deepEqual(await finishedCampaigns(engine, "c1", new Map()), [], "a conversation that runs no automatic research has none");
});


test("a reply the user saves is named by what it answers, not by a go-ahead", async () => {
  const asked: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    if (system.includes("Name this result for the list of the user's research outputs")) {
      asked.push(text);
      return say("Company X Moat.");
    }
    if (last.role === "user" && text.includes("Go ahead")) return say("Company X's moat is its switching costs: its contracts run five years.");
    return say("Shall I look into company X's moat?");
  });
  const studio = await openStudio(fixture, models, "outputs-named", { switches: { background_summaries: "on" } });
  try {
    const project = await studio.engine.createProject({ name: "Named line" });
    const created = await studio.conversations.create("Moat", { project: project.id });
    await studio.conversations.send(created.id, "What is company X's moat?");
    await studio.harness.waitForIdle(BG);
    await studio.conversations.send(created.id, "Go ahead");
    await studio.harness.waitForIdle(BG);
    const id = conversationId(created.id)!;
    const entries = (await (await studio.conversations.conversation(created.id)).context(BG)).entries;
    const reply = entries.findLast((entry) => replyText(entry).includes("switching costs"))!;
    await studio.conversations.save(created.id, Number(reply.id), true);
    let titles: string[] = [];
    for (let tries = 0; tries < 100 && !titles.includes("Company X Moat"); tries++) {
      await studio.extensions.outputs.flush(id);
      titles = (await studio.engine.outputs({ project: project.id })).outputs.map((item) => item.title);
      await new Promise((done) => setTimeout(done, 50));
    }
    assert.deepEqual(titles, ["Company X Moat"], "named by what it answers, without quotes or a final period");
    assert.match(asked[0] ?? "", /The user's message:\nGo ahead[\s\S]*The reply's opening:\nCompany X's moat is its switching costs/);
    assert.equal(asked.length, 1, "named once");
  } finally {
    await studio.close();
  }
});

test("a reply that saved a strategy, brought data in or made a factor, a unit's answer and a plan step's delivery keep nothing; a ranking the agent recorded is kept as measured", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Hello.")), "outputs-status");
  try {
    const created = await studio.conversations.create("Status");
    const id = conversationId(created.id)!;
    const ranking = { artifact_id: "art-0123456789abcdef", ranking: [{ candidate: "mom20", study_id: "study-a", run_id: "run-a", metrics: { net_return: 0.12, sharpe: 1.1, max_drawdown: -0.08 } }, { candidate: "rev5", study_id: "study-b", run_id: "run-b", metrics: { net_return: 0.04, sharpe: 0.5, max_drawdown: -0.12 } }], trials: 6, diagnostics: { status: "not_measured", detail: "two candidates" }, limitations: ["Search split only."] };
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    const turn = (root: string, text: string, tool: string, result: unknown, reply: string) => async (tx: Tx) => {
      const at = Date.now();
      await tx.appendEntry(id, { kind: "raqs.user", data: { text, root }, model: [{ role: "user", content: text, timestamp: at }] });
      await tx.appendEntry(id, {
        kind: "test.turn",
        model: [
          { role: "assistant", content: [{ type: "toolCall", id: `call-${tool}`, name: tool, arguments: {} }], api: "faux", provider: "faux", model: "faux-1", usage, stopReason: "toolUse", timestamp: at + 1 },
          { role: "toolResult", toolCallId: `call-${tool}`, toolName: tool, content: [{ type: "text", text: JSON.stringify(result) }], isError: false, timestamp: at + 2 },
          { role: "assistant", content: [{ type: "text", text: reply }], api: "faux", provider: "faux", model: "faux-1", usage, stopReason: "stop", timestamp: at + 3 },
        ] as never,
      });
    };
    await studio.harness.commit(turn(`${created.id}/r1`, "Save the 20-day momentum strategy", "strategy_save", { asset_id: "strategy-m20" }, "SSE 50 20-Day Momentum Strategy saved."), BG);
    await studio.harness.commit(turn(`${created.id}/r2`, "Refresh the SSE 50 data", "data_refresh", { id: "data-2" }, "Data refreshed through 23 October."), BG);
    await studio.harness.commit(turn(`${created.id}/r3`, "Make a 20-day momentum factor", "factor_custom", { factor: "factor-1" }, "The factor is made and will be rebuilt on new data."), BG);
    await studio.harness.commit(turn(`${created.id}/r4`, "Rank the two signals", "study_compare", ranking, "Momentum ranks first."), BG);
    await studio.harness.commit(async (tx) => {
      (await tx.doc(WorkDoc, id)).units.u1 = { title: "Read the note", mode: "general", conversation: "990", anchor: 0, status: "done", created: 1_000, origin: "test/u1", summary: "The note says momentum holds.", reported: [] };
      Object.assign(await tx.doc(PlanDoc, id), { plans: { p1: { id: "p1", goal: "Read", revision: 1, state: "active", steps: [{ id: "s1", title: "Read", dependsOn: [], status: "delivered", revision: 1, delivery: { summary: "Read.", evidence: [], revision: 1, at: 2_000 } }] } }, order: ["p1"] });
    }, BG);
    const records = { snapshot: studio.harness.snapshot.bind(studio.harness), snapshotAsOf: studio.harness.snapshotAsOf.bind(studio.harness), history: (conversation: typeof id) => wholeRecord(studio.harness, conversation, BG) };
    const outputs = await outputsOf(records, studio.files, id, BG, lookups());
    assert.deepEqual(outputs.map((item) => [item.key, item.title, item.attachments]), [["comparison:art-0123456789abcdef", "Rank the two signals", ["comparison:art-0123456789abcdef"]]]);
    assert.match(outputs[0]!.text, /^Ranking on the shared objective \(search split\):\n1\. mom20 \(study study-a, run run-a\): net return 0\.1200/);
    assert.deepEqual(outputs[0]!.source, { request: `${created.id}/r4`, ranking: "art-0123456789abcdef" });
  } finally {
    await studio.close();
  }
});

test("the migration is the startup sync: keys the records no longer hold are voided, pins with them", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("Hello.")), "outputs-migration");
  try {
    const created = await studio.conversations.create("Earlier outputs");
    await studio.engine.syncOutputs(created.id, null, [
      { key: "unit:u1", title: "An answer nobody submitted", summary: "Read.", body: null, body_digest: null, attachments: [], source: {}, evidence: [], at: 1 },
      { key: "step:p1/s1", title: "A step's delivery", summary: "Done.", body: null, body_digest: null, attachments: [], source: {}, evidence: [], at: 1 },
      { key: "reply:3", title: "A reply kept because its turn made something", summary: "Saved.", body: null, body_digest: null, attachments: ["strategy:strategy-m20"], source: {}, evidence: [], at: 1 },
    ]);
    await studio.engine.pinOutput(outputIdOf(created.id, "unit:u1"), true);
    assert.equal((await studio.engine.outputs({ conversation: created.id })).outputs.length, 3);
    await studio.extensions.outputs.backfill();
    assert.deepEqual((await studio.engine.outputs({ conversation: created.id })).outputs, []);
    assert.deepEqual((await studio.engine.outputs({ pinned: true })).outputs, []);
  } finally {
    await studio.close();
  }
});

test("output_submit refuses what is not the agent's to deliver, each with its reason (§58.3)", async () => {
  const report = "study-1111111111111111";
  const ownedStudy = "study-3333333333333333";
  const engine = fixture.engine.client;
  const data = await engine.call("data.prepare_example", {}, { kind: "workspace" }, "output-refusals-data", {}) as JsonObject;
  const draft = await engine.call("study.draft", { objective: "Report source availability.", dataset: data.id!, auto_fields: [] }, { kind: "workspace" }, "output-refusals-draft", {}) as JsonObject;
  for (const study of [report, ownedStudy]) {
    await engine.createStudy(draft.request as JsonObject, {}, study, "Source availability");
    await engine.begin(study, {});
    await engine.finish(study, "The source snapshot is available.", [String(data.id)], [], undefined,
      { verdict: "Source snapshot is available", findings: ["No experiment was requested."], limitations: [], next_steps: [] });
  }
  const results: { text: string; error: boolean }[] = [];
  const asks: Record<string, Parameters<typeof call>[1]> = {
    "Submit nothing there": { title: "Missing", file: "notes/none.md" },
    "Submit my notes": { title: "Mine", file: "notes/mine.md" },
    "Submit both": { title: "Both", file: "notes/ok.md", unit: "u1" },
    "Submit the running unit": { title: "Running", unit: "u1" },
    "Submit the member": { title: "Member", unit: "u2" },
    "Submit the study": { title: "Study", unit: "u3" },
    "Submit with a stranger's report": { title: "Stranger", file: "notes/ok.md", attach: ["study-0000000000000000"] },
    "Submit a report it could not read": { title: "Unavailable", file: "notes/ok.md", attach: ["study-2222222222222222"] },
    // C03 on B07a: an output it built on, given as evidence, was refused as unread although it had been read.
    "Submit citing an output": { title: "Cites", file: "notes/ok.md", evidence: ["output-0123456789abcdef"] },
    // An output's own body, edited, submitted again as a new output (R5 rerun on B07b).
    "Submit an output's body": { title: "Body", file: "outputs/2/output-0123456789abcdef.md" },
    "Submit with the report it read": { title: "Read", file: "notes/ok.md", attach: [report, "notes/ok.md"] },
  };
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Write and look") return call("write", { path: "notes/ok.md", content: "# Fine\n" });
    if (last.role === "toolResult" && last.toolName === "write") return calls(["study_inspect", { study_id: report }], ["study_inspect", { study_id: "study-2222222222222222" }]);
    if (last.role === "user" && asks[text]) return call("output_submit", asks[text]!);
    if (last.role === "toolResult" && last.toolName === "output_submit") results.push({ text, error: last.isError });
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "outputs-refusals");
  try {
    const project = await studio.engine.createProject({ name: "Refusals" });
    const created = await studio.conversations.create("Refusals", { project: project.id });
    const id = conversationId(created.id)!;
    const mine = `projects/${project.id}/notes/mine.md`;
    const sha = studio.files.store("The user's own note.");
    studio.files.put(mine, sha);
    await studio.harness.commit(async (tx) => {
      await WorkspaceFiles.record(tx, mine, { sha, before: null, at: Date.now(), by: "user" });
      const work = await tx.doc(WorkDoc, id);
      const base = { mode: "general" as const, anchor: 0, created: 1_000, reported: [] };
      work.units.u1 = { ...base, title: "Running", conversation: "991", status: "running", origin: "test/u1" };
      work.units.u2 = { ...base, title: "Member", conversation: "992", status: "done", origin: "test/u2", member: true };
      work.units.u3 = { ...base, title: "Study", mode: "research", conversation: "993", status: "done", origin: "test/u3", studyId: ownedStudy };
    }, BG);
    for (const text of ["Write and look", ...Object.keys(asks)]) {
      await studio.conversations.send(created.id, text);
      await studio.harness.waitForIdle(BG);
    }
    const [missing, theirs, both, running, member, study, stranger, unavailable, cites, body, read] = results;
    assert.deepEqual(results.map((item) => item.error), [true, true, true, true, true, true, true, true, true, true, false]);
    assert.match(missing!.text, /notes\/none\.md does not exist/);
    assert.match(theirs!.text, /notes\/mine\.md is the user's file: what the user brought is never an agent's output/);
    assert.match(both!.text, /Name its main file or a finished unit, one of them/);
    assert.match(running!.text, /u1 has not finished \(running\)/);
    assert.match(member!.text, /u2 is a team member/);
    assert.match(study!.text, new RegExp(`u3 is a research unit: its report is kept already as ${outputIdOf(created.id, `study:${ownedStudy}`)}`));
    assert.match(stranger!.text, /study-0000000000000000 is not this conversation's/);
    assert.match(unavailable!.text, /study-2222222222222222 is not this conversation's/);
    assert.match(cites!.text, /output-0123456789abcdef names an output, not evidence: cite what it rests on/);
    assert.match(body!.text, /outputs\/2\/output-0123456789abcdef\.md is the body of output-0123456789abcdef: your edit is already its next version/);
    const accepted = JSON.parse(read!.text);
    assert.equal(accepted.output, outputIdOf(created.id, `file:projects/${project.id}/notes/ok.md`));
    assert.deepEqual(accepted.carries, ["study:study-1111111111111111", `file:projects/${project.id}/notes/ok.md`], "a report a tool call here read may go along");
    assert.match(accepted.link, /artifact/);
  } finally {
    await studio.close();
  }
});

test("unsubmitted files get a platform reminder; submitted or intentionally retained files do not, and a stall shares one reminder (§58.5)", async () => {
  const reminders: string[] = [];
  const read: string[] = [];
  const observed: string[] = [];
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    if (system.includes("ended its turn in a research conversation")) {
      const inspection = inspectionEvidence(messages);
      if (inspection.pending) return inspection.pending;
      const text = inspection.original;
      read.push(text);
      observed.push(inspection.observed);
      return call("record_turn_end", { ended: text.includes("I'll tidy") ? "stopped_early" : "comes_back_to_the_user", why: "read", files: text.includes("kept it back as you asked") ? "accounted" : "unsubmitted" });
    }
    if (last.role === "user" && text.startsWith("[The platform's turn guard")) {
      reminders.push(text);
      // It submits by the path the reminder names: the file's workspace path (seen on gpt-5-nano, r30).
      const named = /you wrote (\S+\.md) in this request/.exec(text)?.[1];
      return named && !text.includes("tidy") ? call("output_submit", { title: "Momentum draft", file: named }) : say("It is a draft; I'll keep working on it.");
    }
    if (last.role === "user" && text === "Draft a note") return call("write", { path: "notes/draft.md", content: "# Draft\n" });
    // Written and submitted in one round of calls: the submission runs after the write (seen on gpt-5-nano, r30).
    if (last.role === "user" && text === "Write and deliver the summary") return calls(["write", { path: "notes/summary.md", content: "# Summary\n" }], ["output_submit", { title: "Summary", file: "notes/summary.md" }]);
    if (last.role === "user" && text === "Draft a plan and keep it until I ask") return call("write", { path: "notes/plan.md", content: "# Plan\n" });
    if (last.role === "toolResult" && last.toolName === "write" && text.includes("plan.md")) return say("The plan is in notes/plan.md; I kept it back as you asked.");
    if (last.role === "user" && text === "Start the table") return call("write", { path: "notes/table.csv", content: "a,b\n1,2\n" });
    if (last.role === "toolResult" && last.toolName === "write" && text.includes("table.csv")) return say("I'll tidy the table next.");
    if (last.role === "toolResult" && last.toolName === "write") return say("Wrote the draft.");
    return say("Done.");
  }, { readsTurnEnds: true });
  const studio = await openStudio(fixture, models, "outputs-reminder");
  const settled = async (count: number) => {
    for (let tries = 0; tries < 200 && reminders.length < count; tries++) await new Promise((done) => setTimeout(done, 25));
    await new Promise((done) => setTimeout(done, 300));
    await studio.harness.waitForIdle(BG);
  };
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Draft a note");
    await settled(1);
    assert.equal(reminders.length, 1);
    assert.match(reminders[0]!, /^\[The platform's turn guard, not the user or the coordinating agent: you wrote conversations\/[^ ]+\/notes\/draft\.md in this request and did not submit it\.\] If it is what you deliver to the user, submit it with output_submit; a draft you are still working on can wait\.$/);
    await studio.extensions.outputs.flush(conversationId(id)!);
    assert.deepEqual((await studio.engine.outputs({ conversation: id })).outputs.map((item) => item.title), ["Momentum draft"], "the submission clears the pending file; checking its final answer needs no further reminder");

    await studio.conversations.send(id, "Write and deliver the summary");
    await settled(2);
    assert.equal(reminders.length, 1, "a file submitted in its request is not reminded");
    await studio.extensions.outputs.flush(conversationId(id)!);
    assert.deepEqual((await studio.engine.outputs({ conversation: id })).outputs.map((item) => item.title).sort(), ["Momentum draft", "Summary"]);

    // An answer that says the file is kept back, as the user asked, accounts for it: the reading says so, and nothing is sent.
    await studio.conversations.send(id, "Draft a plan and keep it until I ask");
    await settled(2);
    assert.equal(reminders.length, 1, "a file kept back as the user asked is not reminded");
    const retained = read.find((text) => text.includes("The user's request:\nDraft a plan and keep it until I ask"));
    assert.ok(retained);
    assert.match(retained, /Files it wrote in this request and did not submit: conversations\/[^ ]+\/notes\/plan\.md/);
    const retainedEvidence = observed.find(text => text.includes("The user's request:\nDraft a plan and keep it until I ask"));
    assert.ok(retainedEvidence);
    assert.match(retainedEvidence, /"call":"write[^"]*","outcome":"succeeded"/, "the actual successful outcome is shown to the reading");
    assert.match(retained, /The message:\nThe plan is in notes\/plan\.md; I kept it back as you asked\.$/);

    await studio.conversations.send(id, "Start the table");
    await settled(2);
    assert.equal(reminders.length, 2);
    assert.match(reminders[1]!, /^\[The platform's turn guard, not the user or the coordinating agent: this request still has unfinished work: read\./);
    assert.match(reminders[1]!, /and you wrote conversations\/[^ ]+\/notes\/table\.csv in this request and did not submit it/);
    assert.match(reminders[1]!, /submit it with output_submit; a draft you are still working on can wait\.$/, "one message for both");
  } finally {
    await studio.close();
  }
});

test("a submitted file's line in Artifacts reads as what it is: a table by its rows and columns, a note by its words", async () => {
  const { fileSummary, markdownSummary } = await import("../src/agent/outputs.ts");
  assert.equal(fileSummary("reports/missing.csv", "code,missing bars\nSH600150,14\nSH600438,10\n"), "A table of 2 rows: code, missing bars");
  assert.equal(fileSummary("notes/moat.md", "# Moat\n\nSwitching **costs**.\n"), "Moat Switching costs.");
  assert.equal(fileSummary("tools/weights.py", "def weights(features):\n    return features"), "def weights(features): return features");
  // A Markdown body that opens with a table, alone or under a heading, reads as the CSV does; with words after it, by them.
  const table = "| Dataset | Date range | Instruments |\n|---|---|---|\n| synthetic-pit | 2022-01-03–2022-09-09 | 40 |\n| SSE 50 | 2023-01-03–2026-10-23 | 79 |";
  assert.equal(markdownSummary(`## Workspace datasets\n\n${table}\n`), "Workspace datasets: a table of 2 rows: Dataset, Date range, Instruments");
  assert.equal(markdownSummary(table), "A table of 2 rows: Dataset, Date range, Instruments");
  assert.equal(markdownSummary(`## Workspace datasets\n\n${table}\n\nThe SSE 50 set is real; the other is simulated.`), "Workspace datasets The SSE 50 set is real; the other is simulated.");
  assert.equal(markdownSummary(`Two datasets are ready.\n\n${table}`), "Two datasets are ready. Dataset · Date range · Instruments synthetic-pit · 2022-01-03–2022-09-09 · 40 SSE 50 · 2023-01-03–2026-10-23 · 79", "a table later in the body is left as it was");
  assert.equal(fileSummary("notes/sets.md", table), "A table of 2 rows: Dataset, Date range, Instruments");
});

test("an output of a taken-back request is kept, readable and labelled; browsing leaves it out and a search finds it (§58.11)", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Summarize the momentum views") return say("Momentum views: the 60-day rule leads the 20-day rule by 1.8 points a year after costs.");
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "outputs-kept");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Summarize the momentum views");
    await studio.harness.waitForIdle(BG);
    const reply = (await (await studio.conversations.conversation(id)).context(BG)).entries.findLast((entry) => entry.kind === "pi.assistant" || (entry.model ?? []).some((message) => message.role === "assistant"))!;
    const saved = await studio.conversations.save(id, Number(reply.id), true);
    await studio.extensions.outputs.sync(conversationId(id)!);
    assert.ok(saved.output, "the saved reply is an output");
    assert.equal((await studio.engine.output(saved.output!)).state, "current");
    await studio.conversations.revert(id);
    await studio.extensions.outputs.sync(conversationId(id)!);
    const read = await studio.engine.output(saved.output!, { current: true });
    assert.equal(read.state, "taken_back", "its request was taken back, and it is kept");
    assert.match(read.not_current ?? "", /its request was taken back\. It is kept as it was; build on it only when the user asks for it/);
    assert.ok(!(await studio.engine.outputs({ conversation: id })).outputs.some((output) => output.id === saved.output), "browsing lists what is current");
    const found = await studio.engine.outputs({ query: "momentum views", kept: true });
    assert.ok(found.outputs.some((output) => output.id === saved.output && output.state === "taken_back"), "a search finds it, labelled");
  } finally {
    await studio.close();
  }
});

test("compaction preserves a current Output and the exact answer eligible for root acceptance", async () => {
  const answerText = "The audited note has been delivered.";
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text === "Deliver a note") return call("write", { path: "notes/compaction.md", content: "# Note\nA complete result." });
    if (last.role === "toolResult" && last.toolName === "write") return call("output_submit", { title: "Compaction note", file: "notes/compaction.md" });
    return say(answerText);
  });
  const studio = await openStudio(fixture, models, "delivery-compaction");
  try {
    const task = await studio.conversations.create("Compaction and delivery");
    const id = conversationId(task.id)!;
    await studio.conversations.send(task.id, "Deliver a note");
    await studio.harness.waitForIdle(BG);
    await studio.extensions.outputs.flush(id);
    const items = (await studio.engine.outputs({ conversation: task.id })).outputs;
    const output = items.find(item => item.title === "Compaction note")!;
    assert.equal(output.state, "current");
    const conversation = await studio.conversations.conversation(task.id);
    const answer = (await conversation.context(BG)).entries.findLast(it => replyText(it) === answerText)!;
    const delivery = { kind: "answer", entry: Number(answer.id), sha256: createHash("sha256").update(answerText).digest("hex") } as const;
    assert.ok(await studio.extensions.outputs.rootDeliveryReadable(id, delivery, BG));
    await studio.harness.commit(async tx => {
      await tx.appendEntry(id, { kind: "pi.compaction", head: "self", model: [{ role: "user", content: "Compacted context.", timestamp: Date.now() }] });
    }, BG);
    assert.ok(!(await conversation.context(BG)).entries.some(it => it.id === answer.id));
    assert.ok(await studio.extensions.outputs.rootDeliveryReadable(id, delivery, BG));
    await studio.extensions.outputs.sync(id);
    assert.equal((await studio.engine.output(output.id)).state, "current");
    assert.equal((await studio.extensions.outputs.publication(output.id, output.publication!)).body_available, true);
  } finally {
    await studio.close();
  }
});

test("work settlement projects outputs immediately before owner reply, keeps delivered outputs across follow-up runs, and stays restart/revert consistent (CX-RA-12)", async () => {
  const { startGateway } = await import("../src/http/server.ts");
  const { OutputKeeper } = await import("../src/agent/outputs.ts");
  const ownerHeld = Promise.withResolvers<void>();
  const ownerRelease = Promise.withResolvers<void>();
  let followUpRunning = Promise.withResolvers<void>();
  let followUpRelease = Promise.withResolvers<void>();
  let unitRound = 0;
  const models = scriptedModels(async ({ messages, last, text }) => {
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    if (typeof system === "string" && system.includes("You lead a research team")) {
      if (last.role === "user" && text.startsWith("Work:")) {
        return call("team_stage", { members: [{ title: "Momentum", brief: "Test 5-day momentum." }] });
      }
      return say("Team verdict: 5-day momentum delivers consistent positive spread after costs.");
    }
    if (typeof system === "string" && system.includes("You are a member of a research team")) {
      return say("Member study verified 5-day momentum.");
    }
    if (last.role === "user" && text === "Run a quick unit check") {
      return call("work_start", { title: "Quick check", objective: "Summarize the signal check." });
    }
    if (last.role === "user" && text.includes("Work: Quick check")) {
      unitRound += 1;
      return say("Round 1 verified conclusion: momentum holds net of costs.");
    }
    if (last.role === "user" && text.includes("Check window 2 as well.")) {
      unitRound += 1;
      followUpRunning.resolve();
      await followUpRelease.promise;
      return say("Round 2 updated conclusion: momentum holds across both windows.");
    }
    if (last.role === "toolResult" && last.toolName === "work_start") return say("Started quick check.");
    if (last.role === "user" && text.includes('[Work unit u1 "Quick check" done]') && unitRound === 1) {
      ownerHeld.resolve();
      await ownerRelease.promise;
      return call("output_submit", { title: "Quick check receipt", unit: "u1" });
    }
    if (last.role === "toolResult" && last.toolName === "output_submit") return say("Submitted.");
    return say("Done.");
  });
  const studio = await openStudio(fixture, models, "outputs-work-visibility");
  const gateway = await startGateway(studio, { port: 0 });
  try {
    const created = await studio.conversations.create("Work visibility");
    const id = conversationId(created.id)!;
    // Also attach a research team record directly via a unit whose settlement bumps outputsRevision before owner responds.
    await studio.conversations.send(created.id, "Run a quick unit check");
    await Promise.race([
      ownerHeld.promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for owner hold")), 30_000)),
    ]);
    // u1 is done and committed outputsRevision >= 1, while owner LLM is still completely blocked!
    const snap = await studio.harness.snapshot(WorkDoc, id, BG);
    assert.equal(snap?.units.u1?.status, "done");
    assert.ok((snap?.outputsRevision ?? 0) >= 1, "Work settlement atomically increments outputsRevision");
    assert.ok(snap?.units.u1?.deliveredRef?.entry, "done settlement pins deliveredRef");

    // Promote u1 to a research team in-place for this conversation's WorkDoc so outputsOf derives unit:u1 directly without output_submit,
    // verifying read-after-write before owner responds AND zero redundant syncs on repeat GETs.
    const unitConv = conversationId(snap!.units.u1!.conversation)!;
    await studio.harness.commit(async (tx) => {
      const work = await tx.doc(WorkDoc, id);
      work.units.u1!.mode = "team";
      work.outputsRevision = (work.outputsRevision ?? 0) + 1;
      Object.assign(await tx.doc(TeamDoc, unitConv), { kind: "research", selection: { comparison: "art-cxra12" } });
    }, BG);

    let syncCalls = 0;
    const origSync = studio.engine.syncOutputs.bind(studio.engine);
    studio.engine.syncOutputs = async (...args) => {
      syncCalls += 1;
      return origSync(...args);
    };
    try {
      const res1 = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${created.id}/outputs`);
      assert.equal(res1.status, 200);
      const body1 = (await res1.json()) as { outputs: { source: { unit?: string }; text: string }[] };
      assert.deepEqual(body1.outputs.map((o) => o.source.unit), ["u1"], "visible immediately while owner LLM is held");
      assert.match(body1.outputs[0]!.text, /Round 1 verified conclusion/);
      const callsAfterFirst = syncCalls;
      assert.ok(callsAfterFirst >= 1);

      // Second GET with no WorkDoc changes must NOT trigger redundant engine.syncOutputs recomputation.
      const res2 = await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${created.id}/outputs`);
      assert.equal(res2.status, 200);
      assert.equal(syncCalls, callsAfterFirst, "unchanged outputsRevision performs zero redundant engine syncs");

      // Cold-restart simulation: a fresh OutputKeeper with empty in-memory maps still syncs once on flush and then caches.
      const freshKeeper = new OutputKeeper(
        studio.engine,
        () => ({ snapshot: studio.harness.snapshot.bind(studio.harness), snapshotAsOf: studio.harness.snapshotAsOf.bind(studio.harness), history: (c) => wholeRecord(studio.harness, c, BG) }),
        studio.files,
        studio.harness.commit.bind(studio.harness),
      );
      const beforeRestart = syncCalls;
      await freshKeeper.flush(id);
      assert.equal(syncCalls, beforeRestart + 1, "cold-restart OutputKeeper flushes durable WorkDoc once");
      await freshKeeper.flush(id);
      assert.equal(syncCalls, beforeRestart + 1, "subsequent flush after cold-restart sync is a no-op");
      await freshKeeper.stop();

      // Reopen u1 via work_send while round 2 is running: previously delivered output stays visible (never flipped to replaced).
      ownerRelease.resolve();
      await studio.harness.waitForIdle(BG);
      await studio.extensions.work.send(studio.harness, await studio.conversations.conversation(created.id), "u1", "Check window 2 as well.", false, BG);
      await Promise.race([
        followUpRunning.promise,
        new Promise((_, reject) => setTimeout(() => reject(new Error("timed out waiting for round 2")), 30_000)),
      ]);
      assert.equal((await studio.harness.snapshot(WorkDoc, id, BG))?.units.u1?.status, "running");
      await studio.extensions.outputs.sync(id);
      const whileRunning = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${created.id}/outputs`)).json()) as { outputs: { source: { unit?: string }; text: string }[] };
      assert.deepEqual(whileRunning.outputs.map((o) => o.source.unit), ["u1"], "delivered team output stays visible while follow-up runs");
      assert.match(whileRunning.outputs[0]!.text, /Round 1 verified conclusion/);

      // Let round 2 settle -> output updates cleanly to Round 2 without duplicates.
      followUpRelease.resolve();
      for (let i = 0; i < 200 && (await studio.harness.snapshot(WorkDoc, id, BG))?.units.u1?.status !== "done"; i++) await new Promise((r) => setTimeout(r, 25));
      const afterSecond = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${created.id}/outputs`)).json()) as { outputs: { source: { unit?: string }; text: string }[] };
      assert.deepEqual(afterSecond.outputs.map((o) => o.source.unit), ["u1"], "still exactly one team output after round 2");
      assert.match(afterSecond.outputs[0]!.text, /Round 2 updated conclusion/);

      // Revert takes back the turn and immediately removes u1 from current outputs on flush.
      await studio.conversations.revert(created.id);
      const afterRevert = (await (await fetch(`http://127.0.0.1:${gateway.port}/api/conversations/${created.id}/outputs`)).json()) as { outputs: { source: { unit?: string } }[] };
      assert.deepEqual(afterRevert.outputs, [], "reverted unit output is removed from current catalog immediately");
    } finally {
      studio.engine.syncOutputs = origSync;
    }
  } finally {
    ownerRelease.resolve();
    followUpRelease.resolve();
    await gateway.close();
    await studio.close();
  }
});

test("RAQS-U06-R1 & RAQS-U12: conversations.save() rejects replies with unrecovered per-target web_read failure or STILL_STOPPED notice, and allows recovered replies", async () => {
  const { STILL_STOPPED } = await import("../src/agent/guard.ts");
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "save-gate-u06-u12");
  try {
    const conv = await studio.conversations.create("Save Gate Test");
    const handle = await studio.conversations.conversation(conv.id, BG);

    // Turn 1: web_read(A) fails, web_read(B) succeeds -> A is STILL unrecovered, so save() MUST reject!
    await handle.submit({ type: "write", entry: { kind: "raqs.user", data: { text: "Verify filing A and filing B" } } }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.assistant",
        model: [{
          role: "assistant",
          content: [
            { type: "toolCall", id: "web_a_fail", name: "web_read", arguments: { url: "https://example.com/filing-A" } },
            { type: "toolCall", id: "web_b_ok", name: "web_read", arguments: { url: "https://example.com/filing-B" } },
          ],
          api: "faux", provider: "faux", model: "faux-1",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse", timestamp: Date.now(),
        }],
      },
    }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.toolResult",
        model: [{ role: "toolResult", toolCallId: "web_a_fail", toolName: "web_read", content: [{ type: "text", text: "error" }], isError: true, timestamp: Date.now() }],
      },
    }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.toolResult",
        model: [{ role: "toolResult", toolCallId: "web_b_ok", toolName: "web_read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: Date.now() }],
      },
    }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.assistant",
        model: [{
          role: "assistant",
          content: [{ type: "text", text: "Partial summary with filing A unverified." }],
          api: "faux", provider: "faux", model: "faux-1",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", timestamp: Date.now(),
        }],
      },
    }, BG);
    const entries1 = (await handle.context(BG)).entries;
    const unverifiedReplyId = Number(entries1.at(-1)!.id);
    await assert.rejects(
      studio.conversations.save(conv.id, unverifiedReplyId, true, BG),
      /web verification failed.*filing-A/,
      "save() MUST reject when filing A failed even though unrelated filing B succeeded",
    );

    // Turn 2: Assistant promises work and turn-guard appends STILL_STOPPED -> save() MUST reject!
    await handle.submit({ type: "write", entry: { kind: "raqs.user", data: { text: "请列出数据源三态" } } }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.assistant",
        model: [{
          role: "assistant",
          content: [{ type: "text", text: "我先核对工作区数据源。" }],
          api: "faux", provider: "faux", model: "faux-1",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", timestamp: Date.now(),
        }],
      },
    }, BG);
    const unfinishedReplyId = Number((await handle.context(BG)).entries.at(-1)!.id);
    await handle.submit({ type: "write", entry: { kind: "raqs.notice", data: { text: STILL_STOPPED } } }, BG);
    await assert.rejects(
      studio.conversations.save(conv.id, unfinishedReplyId, true, BG),
      /not executed in this turn/,
      "save() MUST reject a reply followed by turn-guard STILL_STOPPED notice",
    );

    // Turn 3: Same-target recovery web_read(A) fail -> web_read(A) ok -> save() SUCCEEDS!
    await handle.submit({ type: "write", entry: { kind: "raqs.user", data: { text: "Retry filing A" } } }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.assistant",
        model: [{
          role: "assistant",
          content: [
            { type: "toolCall", id: "web_a_fail_2", name: "web_read", arguments: { url: "https://example.com/filing-A" } },
            { type: "toolCall", id: "web_a_ok_2", name: "web_read", arguments: { url: "https://example.com/filing-A" } },
          ],
          api: "faux", provider: "faux", model: "faux-1",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "toolUse", timestamp: Date.now(),
        }],
      },
    }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.toolResult",
        model: [{ role: "toolResult", toolCallId: "web_a_fail_2", toolName: "web_read", content: [{ type: "text", text: "error" }], isError: true, timestamp: Date.now() }],
      },
    }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.toolResult",
        model: [{ role: "toolResult", toolCallId: "web_a_ok_2", toolName: "web_read", content: [{ type: "text", text: "ok" }], isError: false, timestamp: Date.now() }],
      },
    }, BG);
    await handle.submit({
      type: "write",
      entry: {
        kind: "pi.assistant",
        model: [{
          role: "assistant",
          content: [{ type: "text", text: "Verified filing A conclusion." }],
          api: "faux", provider: "faux", model: "faux-1",
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
          stopReason: "stop", timestamp: Date.now(),
        }],
      },
    }, BG);
    const verifiedReplyId = Number((await handle.context(BG)).entries.at(-1)!.id);
    const saved = await studio.conversations.save(conv.id, verifiedReplyId, true, BG);
    assert.ok(saved.output, "save() succeeds once filing A is legitimately re-read and verified");
  } finally {
    await studio.close();
  }
});

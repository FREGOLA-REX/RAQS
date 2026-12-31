// A coordinator's answer combined from its members' reports runs again from the moment the last report arrived
// (platform design §217): the real Studio and engine forks the recorded conversation there, submits that report again
// as it arrived, and reads a candidate's instructions where the conversation's stand. Model replies are local Faux
// messages.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Conversation } from "@earendil-works/pi-durable";
import type { Message, SystemMessage } from "@earendil-works/pi-ai";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { ROOT } from "../src/agents/organization.ts";
import { playbookId, playbookText } from "../src/agents/roster.ts";
import { call, openStudio, say, scriptedModels, startEngine, type Fixture } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture?.close(); });

const REQUEST = "Check A-share trading costs and tell me the round trip.";
const PLAYBOOK = "Keep every source reference a member hands back.";

test("a replay forks where the report arrived, submits it again exactly, and reads the candidate's instructions from the start (§217)", async () => {
  // What the model was given each time it answered a report: in the original, the baseline arm and the candidate arm.
  const seen: Record<string, Message[]> = {};
  let phase = "original";
  const models = scriptedModels(({ messages, last, text }) => {
    const first = messages.find((message) => message.role === "user");
    if (typeof first?.content === "string" && first.content.startsWith("Work: Check the costs")) return say("Commission 0.01% per side, stamp duty 0.05% on sells [res-costs:p1].");
    if (last.role === "user" && text.startsWith(REQUEST)) return call("work_start", { title: "Check the costs", objective: "List each A-share trading cost with its source." });
    if (last.role === "toolResult" && last.toolName === "work_start") return say("The cost check is running; I will combine its report.");
    if (last.role === "user" && text.includes("[Work unit u1")) {
      seen[phase] = [...messages];
      return call("work_result", { unit: /Published result: (work:\S+?)\.\n/.exec(text)![1]!, section: "answer" });
    }
    if (last.role === "toolResult" && last.toolName === "work_result") return say(last.isError ? `Not read: ${JSON.stringify(last.content).slice(0, 200)}` : `Round trip: ${/stamp duty 0\.05% on sells \[res-costs:p1\]/.test(JSON.stringify(last.content)) ? "0.07% with stamp duty 0.05% on sells [res-costs:p1]" : "unknown"}.`);
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "synthesis-fork");
  const forks: Conversation[] = [];
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, REQUEST);
    const conversation = await studio.conversations.conversation(id);
    for (const deadline = Date.now() + 30_000; !JSON.stringify((await conversation.context(BG)).messages).includes("Round trip:"); await delay(50)) if (Date.now() > deadline) throw new Error("The original synthesis did not finish");
    await studio.harness.waitForIdle(BG);
    const view = await conversation.context(BG);
    const index = view.entries.findIndex((entry) => entry.kind === "raqs.work-report");
    const report = view.entries[index]!, before = view.entries[index - 1]!;
    const turn = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!;
    const execution = { ...turn.execution!, context: { conversation: id, at: Number(before.id) } };

    // Each fork the sandbox makes, to read what it was given.
    const open = studio.harness.conversation.bind(studio.harness);
    (studio.harness as { conversation: typeof open }).conversation = async (...args) => {
      const found = await open(...args);
      if (found) {
        const fork = found.fork.bind(found);
        (found as { fork: typeof fork }).fork = async (...forked) => { const made = await fork(...forked); forks.push(made); return made; };
      }
      return found;
    };
    const asset_id = playbookId(ROOT);
    const proposal = await studio.engine.proposeBuild({ build_id: "build-sources-replay", asset_id, parent_version: null, asset: { kind: "playbook", name: "Research Assistant", scope: "Working instructions of Research Assistant", content: { instructions: PLAYBOOK } }, record: { title: "Verify sources after a Work hand-back" }, rationale: "Keep the original source citations." });
    const candidate = (await studio.engine.proposals("draft")).find(item => item.id === proposal.proposal_id)!;
    const replays = studio.replays(undefined, false);
    phase = "baseline";
    const baseline = await replays.sandbox(execution, { again: Number(report.id) });
    phase = "candidate";
    const changed = await replays.sandbox(execution, { again: Number(report.id) }, candidate);

    // Both arms read the member's published result through the history they inherited, and answer.
    for (const run of [baseline, changed]) {
      assert.equal(run?.answer, "Round trip: 0.07% with stamp duty 0.05% on sells [res-costs:p1].", run?.process);
      assert.equal(run?.asked, REQUEST, "the judge reads what the user asked");
    }
    // The report is submitted again as it arrived: its kind, data and words (only the time it arrived is new).
    assert.equal(forks.length, 2);
    const words = (messages: readonly Message[] | undefined) => (messages ?? []).map(({ role, content }) => ({ role, content }));
    for (const fork of forks) {
      const own = (await fork.context(BG)).entries.filter((entry) => entry.conversationId === fork.id);
      const again = own.find((entry) => entry.kind === "raqs.work-report")!;
      assert.deepEqual([again.data, words(again.model)], [report.data, words(report.model)]);
    }
    // L1: what each arm was given up to the report is what the original was given, except the candidate's instructions.
    const lead = (messages: Message[]) => messages[0] as SystemMessage;
    const rest = (messages: Message[]) => JSON.stringify(messages.slice(1).filter((message) => message.role !== "system").map(({ role, content }) => ({ role, content })));
    for (const arm of ["baseline", "candidate"]) assert.equal(rest(seen[arm]!), rest(seen.original!), `${arm}: the turn up to the report is the recorded one`);
    assert.deepEqual(lead(seen.baseline!).sections, lead(seen.original!).sections, "the baseline reads the original's prompt");
    const { instructions, ...others } = lead(seen.candidate!).sections ?? {};
    assert.equal(instructions, `<instructions>\n${playbookText(PLAYBOOK)}\n</instructions>`, "the candidate stands where the conversation's instructions do");
    assert.deepEqual(others, lead(seen.original!).sections, "and nothing else in the prompt changed");
    const later = (messages: Message[]) => messages.slice(1).filter((message): message is SystemMessage => message.role === "system");
    assert.ok(later(seen.candidate!).every((message) => !message.sections || !("instructions" in message.sections)), "not as an update just before the report");
    // The platform's notes of a request (the reports an agent has) follow the report as they did in the original.
    const reminder = "\n\nTask acceptance pending for ";
    const rootNote = later(seen.original!).find(message => typeof message.content === "string" && message.content.includes(reminder));
    assert.ok(rootNote, "the live root is asked to record acceptance");
    const order = (messages: Message[]) => messages.map((message) => (message.role === "system" ? JSON.stringify({
      content: message === rootNote ? (message.content as string).split(reminder)[0] : message.content,
      patch: message === messages[0] ? undefined : message.sections,
      tools: message.toolsAdded?.map((tool) => tool.name),
    }) : message.role));
    for (const arm of ["baseline", "candidate"]) assert.deepEqual(order(seen[arm]!), order(seen.original!), `${arm}: the same plan and messages without the live root acceptance prompt`);
  } finally { await studio.close(); }
});

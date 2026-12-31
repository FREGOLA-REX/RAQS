import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { TeamDoc, type Entry, type TeamState } from "../src/team/team.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

async function until(check: () => Promise<boolean>, label: string) {
  const deadline = Date.now() + 20000;
  while (!await check()) { assert.ok(Date.now() < deadline, label); await delay(20); }
}
const entry = (id: string, text: string, by = "u9"): Entry => ({ id, text, by, stage: 0, kind: "result", refs: [], informed_by: [], status: "done" });
const state = (board: Entry[]): TeamState => ({ origin: "reader-fixture", topology: "diverge", kind: "work", question: "Exercise exact original recovery without changing the stored evidence", stages: [], board, next: board.length + 1, pool: { toolCalls: 300, deadline: Date.now() + 120000 }, round: 1, roundStart: 0, rounds: [] });

test("the registered board reader reconstructs granted originals and pages only the member's visible index", async () => {
  const fixture = await startEngine();
  const question = "Synthetic team question: " + "quoted \" context 中文 😀 ".repeat(240);
  const original = '# Original\n' + ('Synthetic \\" \t 中文 😀 evidence.\n'.repeat(2400)) + '# Late source\nLATE-BOARD-READER synthetic evidence.\n';
  const visible = Array.from({ length: 73 }, (_, i) => entry(`e${i + 1}`, i ? `Synthetic visible source ${i}.` : original));
  visible[0]!.refs = ["study-reader-original", "run-reader-original"];
  visible[0]!.study = "study-reader-original";
  visible[0]!.run = "run-reader-original";
  const privateEntry = entry("e-private", "PRIVATE-BOARD-SOURCE");
  const received: string[] = [], ids: string[] = [];
  let phase = "question", questionText = "", complete = false, failure: unknown;
  const models = scriptedModels(({ messages, last, signal }) => {
    const system = JSON.stringify(messages.filter(message => message.role === "system"));
    if (system.includes("You lead a research team")) return new Promise(resolve => signal?.addEventListener("abort", () => resolve(say("Fixture stopped.")), { once: true }));
    if (!system.includes("You complete one piece of work handed to you")) return say("Fixture receipt retained.");
    if (last.role !== "toolResult" || last.toolName !== "board_read") return call("board_read", { section: "question", limit: 1000 });
    try {
      const text = last.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
      assert.ok(text.length <= 16000, "the actual tool text is bounded");
      const body = last.isError ? undefined : JSON.parse(text);
      if (phase === "question") {
        assert.ok(body && typeof body.text === "string", "the original question must remain exactly recoverable");
        questionText += body.text;
        if (body.next_offset !== null) return call("board_read", { section: "question", offset: body.next_offset, limit: 1000 });
        assert.equal(questionText, question); phase = "index";
        return call("board_read", { offset: 0, limit: 7 });
      }
      if (phase === "index") {
        assert.ok(body, text);
        assert.ok(typeof body.question === "string" && body.question.length > 0, "the index retains the existing question context");
        assert.equal(body.question_reader.section, "question"); assert.ok(Object.hasOwn(body, "next_offset"), "a board index must provide an exact continuation cursor"); ids.push(...body.entries.map((item: { id: string }) => item.id));
        assert.ok(!text.includes("e-private") && !text.includes("PRIVATE-BOARD-SOURCE"));
        if (body.next_offset !== null) return call("board_read", { offset: body.next_offset, limit: 7 });
        assert.deepEqual(ids, visible.map(item => item.id)); phase = "text";
        return call("board_read", { entry: "e1", limit: 12000 });
      }
      if (phase === "text") {
        assert.ok(body && typeof body.text === "string", "singular entry must return exact original text");
        assert.deepEqual(body.refs, ["study-reader-original", "run-reader-original"], "exact original paging must retain its already recorded evidence handles");
        assert.equal(body.study, "study-reader-original");
        assert.equal(body.run, "run-reader-original");
        assert.equal(body.stage, 1);
        assert.equal(body.stage_name, "explore", "exact original reads retain their producing stage, separately from the reader's current stage");
        received.push(body.text);
        if (body.next_offset !== null) return call("board_read", { entry: "e1", offset: body.next_offset, limit: 12000 });
        assert.equal(received.join(""), original); phase = "keyword";
        return call("board_read", { entry: "e1", keyword: "LATE-BOARD-READER", context: 0 });
      }
      if (phase === "keyword") {
        assert.match(body.hits[0].text, /LATE-BOARD-READER/); phase = "lines";
        return call("board_read", { entry: "e1", from_line: 2402, to_line: 2403 });
      }
      if (phase === "lines") {
        assert.equal(body.text, '# Late source\nLATE-BOARD-READER synthetic evidence.\n'); phase = "denied";
        return call("board_read", { entry: "e-private", keyword: "PRIVATE-BOARD-SOURCE" });
      }
      assert.ok(last.isError, "a known ungranted entry must not be readable");
      assert.ok(!text.includes("PRIVATE-BOARD-SOURCE")); complete = true;
    } catch (error) { failure = error; complete = true; }
    return say("Reader fixture completed.");
  });
  const studio = await openStudio(fixture, models, "board-exact-reader");
  try {
    const parent = await studio.conversations.create();
    const lead = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "board-fixture", { title: "Board fixture", objective: "Retain original synthetic entries.", mode: "team", topology: "diverge", budget: { tool_calls: 50, wall_seconds: 120 } }, BG, async (tx, id) => {
      const record = state([...visible, privateEntry]); record.question = question;
      record.stages = [
        { name: "explore", mode: "work", specs: [], members: ["u9"], grants: {}, sent: [], budget: 50, settled: true },
        { name: "review", mode: "review", specs: [], members: ["u1"], grants: { u1: visible.map(item => item.id) }, sent: [], budget: 100, settled: false },
      ];
      Object.assign(await tx.doc(TeamDoc, id), record);
    });
    const leadConversation = (await studio.harness.conversation(conversationId(lead.conversation)!, BG))!;
    await studio.extensions.work.start(studio.harness, leadConversation, "member-reader-fixture", { title: "Granted member reader", member: true, objective: "Read only the granted synthetic board entries.", budget: { tool_calls: 100, wall_seconds: 100 } }, BG);
    await until(async () => complete, "the actual board reads must settle");
    if (failure) throw failure;
    assert.equal((await studio.harness.snapshot(TeamDoc, conversationId(lead.conversation)!, BG))!.board[0]!.text, original);
  } finally { await studio.close(); await fixture.close(); }
});

test("a starter can recover the selected original and full recorded reasons after the lead times out", async () => {
  const fixture = await startEngine();
  const original = '# Selected original\n' + 'Synthetic source evidence.\n'.repeat(4000) + '# Late evidence\nLATE-SELECTED-SOURCE remains a proposal, not completed verification.\n';
  const reasons = 'Synthetic independent recorded reasons.\n'.repeat(300) + 'LATE-JUDGMENT-REASON';
  const board = [entry("e1", original, "u1"), entry("e2", "Other synthetic proposal.", "u2"),
    { ...entry("e3", "LATER-REVIEW-OF-SELECTED", "u2"), kind: "review" as const, stage: 1, informed_by: ["e1"] },
    { ...entry("e4", "SELECTED-AUTHOR-LATER-REVIEW", "u1"), kind: "review" as const, stage: 1, informed_by: ["e2"] }];
  let complete = false, phase = 0, failure: unknown, unit = "";
  const studio = await openStudio(fixture, scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.includes('[Work unit ')) return call("work_result", { unit, section: "team", keyword: "LATE-SELECTED-SOURCE", context: 0 });
    if (last.role === "toolResult" && last.toolName === "work_result") {
      try {
        const body = JSON.parse(text);
        assert.ok(!last.isError, text);
        const needles = ["LATE-SELECTED-SOURCE", "LATE-JUDGMENT-REASON", "LATER-REVIEW-OF-SELECTED", "SELECTED-AUTHOR-LATER-REVIEW"];
        assert.ok(body.hits[0]?.text.includes(needles[phase]!), "all original stage evidence stays recoverable");
        if (++phase < needles.length) return call("work_result", { unit, section: "team", keyword: needles[phase]!, context: 0 });
        complete = true;
      } catch (error) { failure = error; complete = true; }
    }
    return say("Retained selected proposal read; the bounded assignment timed out.");
  }), "selected-timeout-reader");
  try {
    const parent = await studio.conversations.create();
    const started = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(parent.id), "selected-timeout-fixture", { title: "Selected retained fixture", objective: "Preserve the existing selected evidence.", mode: "team", topology: "diverge", budget: { tool_calls: 20, wall_seconds: 60 } }, BG, async (tx, id) => {
      const record = state(board); record.pool.deadline = Date.now() - 1000;
      record.stages = [
        { name: "explore", mode: "work", specs: [], members: ["u1", "u2"], grants: {}, sent: [], budget: 50, settled: true },
        { name: "review", mode: "review", specs: [], members: ["u1", "u2"], grants: { u1: ["e2"], u2: ["e1"] }, sent: ["u1", "u2"], budget: 0, settled: true },
      ];
      record.selection = { method: "judge", winner: "u1", entry: "e1", reasons };
      Object.assign(await tx.doc(TeamDoc, id), record);
    });
    unit = started.name;
    await until(async () => complete, "the starter must read the retained selected source");
    if (failure) throw failure;
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))!.units[unit]!.status, "timed_out");
    assert.equal((await studio.engine.outputs({ conversation: parent.id, limit: 10 })).outputs.length, 0, "a reader must not manufacture an Artifact");
  } finally { await studio.close(); await fixture.close(); }
});

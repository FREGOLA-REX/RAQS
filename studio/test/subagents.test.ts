// Platform helpers: an agent hands focused reading to a helper that works in its own conversation with only its own
// reading tools and returns a bounded answer as the call's result; two calls in one message both come back; each run
// is recorded on the caller, and captured experience carries it so learning can go down into the step.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { HELPERS, HelpersDoc } from "../src/agent/subagents.ts";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import { conversationsOf, experience } from "../src/learning/experience.ts";
import { call, calls, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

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
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");

test("a helper's omitted topics are discoverable and its original answer supports keyword recovery", async () => {
  const original = '# Opening\n' + 'source text\n'.repeat(3000) + '# Risk limits\nThe late original limit is 23 units.\n';
  let preview = '', recovered = '', run = '';
  const models = scriptedModels(({ messages, last, text }) => {
    if (systemText(messages).includes("You read originals in the user's library")) return say(original);
    if (last.role === 'user' && text === 'Read the long original') return call('subagent', { helper: 'document_reader', task: 'Read the synthetic original in full.' });
    if (last.role === 'toolResult' && last.toolName === 'subagent') {
      preview = text; run = /subagent_result run=(\d+)/.exec(text)![1]!;
      return call('subagent_result', { run, keyword: 'late original limit', context: 1 });
    }
    if (last.role === 'toolResult' && last.toolName === 'subagent_result') {
      assert.equal(last.isError, false, text.slice(0, 400)); recovered = text; return say(JSON.parse(text).hits[0].text);
    }
    return say('Noted.');
  });
  const studio = await openStudio(fixture, models, 'helper-recovery');
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, 'Read the long original'); await studio.harness.waitForIdle(BG);
    assert.ok(preview.length <= 16000 && !preview.includes('The late original limit is 23 units.'));
    assert.match(preview, /Risk limits/);
    assert.match(recovered, /The late original limit is 23 units/);
  } finally { await studio.close(); }
});

test("a helper reads in its own context with its own tools and its answer is the call's result", async () => {
  const offered: Record<string, string[]> = {};
  const results: string[] = [];
  const models = scriptedModels(({ messages, last, text, tools }) => {
    const system = systemText(messages);
    // The helpers.
    if (system.includes("You find what already exists")) {
      offered.finder = tools;
      if (last.role === "user") return call("workspace_overview", {});
      return say("Nothing relevant: the workspace holds no momentum study yet.");
    }
    if (system.includes("You read originals in the user's library")) {
      offered.reader = tools;
      return say(text.includes("in full") ? `Long reading: ${"momentum evidence ".repeat(500)}END-OF-ANSWER` : "The library holds no document on momentum.");
    }
    // The Research Assistant.
    if (last.role === "user" && text.includes("before")) return call("subagent", { helper: "workspace_finder", task: "Find any earlier momentum study and its verdict." });
    if (last.role === "user" && text.includes("both")) {
      return calls(["subagent", { helper: "workspace_finder", task: "Find earlier reversal work." }], ["subagent", { helper: "document_reader", task: "Find what the library says about momentum." }]);
    }
    if (last.role === "user" && text.includes("long")) return call("subagent", { helper: "document_reader", task: "Read the momentum section in full." });
    if (last.role === "toolResult" && last.toolName === "subagent" && /subagent_result run=(\d+) offset=(\d+)/.test(text)) {
      const [, run, offset] = /subagent_result run=(\d+) offset=(\d+)/.exec(text)!;
      return call("subagent_result", { run: run!, offset: Number(offset) });
    }
    if (last.role === "toolResult") {
      results.push(text);
      return say("Done.");
    }
    return say("Hello.");
  });
  const studio = await openStudio(fixture, models, "subagents");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Have we tested momentum before?");
    await studio.harness.waitForIdle(BG);
    const firstRoot = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root!;
    assert.match(results[0] ?? "", /Nothing relevant: the workspace holds no momentum study yet\./, "the helper's answer is the call's result");
    assert.deepEqual([...offered.finder!].sort(), [...HELPERS.workspace_finder.tools].sort(), "the finder is offered exactly its reading tools");
    assert.ok(!offered.finder!.includes("subagent") && !offered.finder!.includes("study_draft") && !offered.finder!.includes("write"), "no helpers, no drafting, no writing");

    await studio.conversations.send(id, "Check both the workspace and the library");
    await studio.harness.waitForIdle(BG);
    const secondRoot = (await studio.harness.snapshot(TurnDoc, conversationId(id)!, BG))!.root!;
    assert.notEqual(secondRoot, firstRoot);
    const transcript = (await (await studio.conversations.conversation(id)).context(BG)).messages;
    const answered = transcript.filter((message) => message.role === "toolResult" && message.toolName === "subagent" && !message.isError);
    assert.equal(answered.length, 3, "both calls of one message came back");
    assert.deepEqual([...offered.reader!].sort(), [...HELPERS.document_reader.tools].sort());

    const runs = (await studio.harness.snapshot(HelpersDoc, conversationId(id)!, BG))!.runs;
    assert.deepEqual(runs.map((run) => run.helper).sort(), ["document_reader", "workspace_finder", "workspace_finder"]);
    assert.ok(runs.every((run) => typeof run.root === "string" && run.root.length > 0), "each helper run records its request root");
    assert.equal(runs.filter((run) => run.root === firstRoot).length, 1);
    assert.equal(runs.filter((run) => run.root === secondRoot).length, 2);
    const helper = await (await studio.harness.conversation(conversationId(runs[0]!.conversation)!, BG))!.agent(BG);
    assert.ok(!helper.extensions.some((extension) => extension.name.startsWith("memory")), "a helper works from its task alone; its caller has the memory");
    const reader = { snapshot: studio.harness.snapshot.bind(studio.harness), snapshotAsOf: studio.harness.snapshotAsOf.bind(studio.harness), context: async (key: Parameters<typeof studio.harness.conversation>[0], context: typeof BG) => (await studio.harness.conversation(key, context))!.context(context) };
    const captured = await experience(reader, conversationId(id)!, "conversation", BG);
    const capturedHelpers = captured.helpers as { helper: string; task: string; process: string; answer: string; _original?: { conversation?: string } }[];
    assert.equal(capturedHelpers?.length, 3, "learning reads the helper runs with the caller's work");
    assert.ok(capturedHelpers!.some((run) => run.task.includes("earlier momentum") && /workspace_overview/.test(run.process) && run.answer.includes("Nothing relevant")), "and can go down into how a helper read");
    assert.deepEqual(
      conversationsOf(captured, id).sort(),
      [id, ...runs.map((run) => run.conversation)].sort(),
      "conversationsOf includes helper conversations for work-facts attribution",
    );
    // T1-09: slicing experience at turn 1 isolates turn 1's helper and excludes turn 2's helpers.
    const slicedTurn1 = await experience(reader, conversationId(id)!, "conversation", BG, firstRoot);
    const turn1Helpers = slicedTurn1.helpers as { task: string; _original?: { conversation?: string } }[];
    assert.equal(turn1Helpers?.length, 1, "turn 2 helpers must not leak into turn 1's request slice");
    assert.match(turn1Helpers[0]!.task, /earlier momentum/);
    assert.deepEqual(
      conversationsOf(slicedTurn1, id).sort(),
      [id, runs.find((run) => run.root === firstRoot)!.conversation].sort(),
    );
    // A long answer comes as a first page; the rest is read from the run, not lost.
    await studio.conversations.send(id, "Give me the long reading");
    await studio.harness.waitForIdle(BG);
    const page = JSON.parse(results.at(-1)!) as { text: string; next_offset: number | null; total: number };
    assert.ok(page.text.endsWith("END-OF-ANSWER") && page.next_offset === null, "the rest of the answer is read from the run");
    const listed = await studio.conversations.list();
    assert.equal(listed.length, 1, "helper conversations are not the user's conversations");
  } finally {
    await studio.close();
  }
});

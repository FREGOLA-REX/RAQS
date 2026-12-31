// A user conversation reaches real engine capabilities through the adapted catalog.

import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ConversationsDoc } from "../src/agent/documents.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

/** The work's tool results, without the loads of tool_loading=tiered (§63). */
function toolResults(messages: readonly { role: string }[]): ToolResultMessage[] {
  return messages.filter((message): message is ToolResultMessage => message.role === "toolResult" && (message as ToolResultMessage).toolName !== "find");
}

test("a conversation prepares data, reads the workspace and answers from the tool results", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user" && text.includes("example data")) return call("data_prepare_example", { professional: true });
    if (last.role === "toolResult" && text.includes("synthetic-pit-research-market") && !text.includes("datasets"))
      return call("workspace_overview", {});
    if (last.role === "toolResult" && text.includes('"datasets"')) return say("The workspace has one simulated dataset.");
    return say("unexpected");
  });
  const studio = await openStudio(fixture, models);
  try {
    const created = await studio.conversations.create("Example");
    assert.deepEqual((await studio.conversations.list()).map((item) => item.id), [created.id]);
    await studio.conversations.send(created.id, "Prepare the example data, then show me the workspace");
    const conversation = await studio.conversations.conversation(created.id);
    await conversation.waitForIdle(BG);
    const { messages } = await conversation.context(BG);
    const results = toolResults(messages);
    assert.equal(results.length, 2);
    assert.equal(results[0]!.toolName, "data_prepare_example");
    assert.equal(results[0]!.isError, false);
    const overview = JSON.parse((results[1]!.content[0] as { text: string }).text);
    assert.equal(overview.datasets.length, 1);
    assert.equal(overview.datasets[0].instruments, 40);
    const answer = messages.at(-1)!;
    assert.equal(answer.role, "assistant");
  } finally {
    await studio.close();
  }
});

test("schema violations are rejected before the engine, engine refusals reach the model", async () => {
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") return call("data_describe", { dataset: 42 });
    if (last.role === "toolResult" && !text.includes("resource_unavailable") && !text.includes("unknown"))
      return call("resource_outline", { resource_id: "res-missing" });
    return say("done");
  });
  const studio = await openStudio(fixture, models, "studio-refusals");
  try {
    const created = await studio.conversations.create();
    await studio.conversations.send(created.id, "describe");
    const conversation = await studio.conversations.conversation(created.id);
    await conversation.waitForIdle(BG);
    const results = toolResults((await conversation.context(BG)).messages);
    assert.equal(results.length, 2);
    assert.equal(results[0]!.isError, true, "an integer dataset id fails schema validation");
    assert.equal(results[1]!.isError, true);
    assert.match((results[1]!.content[0] as { text: string }).text, /resource_unavailable/);
  } finally {
    await studio.close();
  }
});

test("a copilot spinning on one identical call is told so in its next request and answers", async () => {
  const notes: string[] = [];
  const models = scriptedModels(({ messages, last }) => {
    // The guard's note, not the other request-only notes (such as the reports the copilot may hand work to).
    const tail = messages.at(-1)!;
    const note = tail.role === "system" && typeof tail.content === "string" && tail.content.includes("identical arguments") ? tail.content : "";
    if (note) {
      notes.push(note);
      return say("The units are still running; I will report when they finish.");
    }
    return last.role === "user" || last.role === "toolResult" ? call("work_status", {}) : say("unexpected");
  });
  const studio = await openStudio(fixture, models, "guard");
  try {
    const created = await studio.conversations.create("guard");
    await studio.conversations.send(created.id, "Are my studies done?");
    await studio.harness.waitForIdle(BG);
    const view = await studio.conversations.conversation(created.id);
    const messages = (await view.context(BG)).messages;
    const calls = messages.flatMap((message) => (message.role === "assistant" ? message.content.filter((block) => block.type === "toolCall") : []));
    assert.equal(calls.length, 3, "the copilot stopped polling after the note");
    assert.match(notes[0] ?? "", /last 3 calls to work_status used identical arguments/);
    assert.ok(!messages.some((message) => message.role === "system" && String(message.content).includes("identical arguments")), "notes are request-only");
  } finally {
    await studio.close();
  }
});

test("archiving hides a conversation, the archived list keeps it, and restoring brings it back on top", async () => {
  const studio = await openStudio(fixture, scriptedModels(() => say("ok")), "archive");
  try {
    const first = await studio.conversations.create("First");
    const second = await studio.conversations.create("Second");
    await studio.conversations.update(first.id, { archived: true });
    assert.deepEqual((await studio.conversations.list()).map((item) => item.id), [second.id], "an archived conversation leaves the list");
    assert.deepEqual((await studio.conversations.list(BG, true)).map((item) => item.id), [first.id]);
    assert.ok(await studio.conversations.conversation(first.id), "an archived conversation still opens");
    await studio.conversations.update(first.id, { archived: false });
    assert.deepEqual((await studio.conversations.list()).map((item) => item.id), [first.id, second.id], "restored on top of the recent list");
    assert.deepEqual(await studio.conversations.list(BG, true), []);
  } finally {
    await studio.close();
  }
});

test("an answer that shows its deliverable ends the turn there; a card shown before the answer lets the answer follow", async () => {
  const asked: string[] = [];
  let dataset = "";
  const models = scriptedModels(({ last, text }) => {
    asked.push(last.role === "toolResult" ? `result:${last.toolName}` : `user:${text.slice(0, 20)}`);
    if (last.role === "user" && text.includes("example data")) return call("data_prepare_example", {});
    if (last.role === "toolResult" && last.toolName === "data_prepare_example") {
      dataset = JSON.parse(text).id;
      return fauxAssistantMessage([fauxText("The example data is ready: 40 simulated instruments."), fauxToolCall("present", { kind: "dataset", id: dataset })], { stopReason: "toolUse" });
    }
    if (last.role === "user" && text.includes("card first")) return call("present", { kind: "dataset", id: dataset });
    if (last.role === "toolResult" && last.toolName === "present") return say("That is the dataset.");
    return say("unexpected");
  });
  const studio = await openStudio(fixture, models, "present");
  try {
    const { id } = await studio.conversations.create();
    await studio.conversations.send(id, "Prepare some example data");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(asked, ["user:Prepare some example", "result:data_prepare_example"], "the answer and its card end the turn: the model is not asked to speak again");
    await studio.conversations.send(id, "Show me the card first");
    await studio.harness.waitForIdle(BG);
    assert.deepEqual(asked.slice(2), ["user:Show me the card fir", "result:present"], "a card shown before the answer: the answer follows");
    const messages = (await (await studio.conversations.conversation(id)).context(BG)).messages;
    assert.equal(messages.at(-1)?.role, "assistant");
  } finally {
    await studio.close();
  }
});

test("a conversation the user starts is named from its first message, and a rename by the user is kept", async () => {
  const models = scriptedModels(({ messages }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    if (system.includes("Name this research conversation")) return say("“SSE 50 Momentum Rebalancing Test.”");
    return say("Drafting it.");
  });
  const studio = await openStudio(fixture, models, "titles", { switches: { background_summaries: "on" } });
  try {
    const waitFor = async (id: string, title: string) => {
      for (let tries = 0; tries < 200 && (await studio.conversations.list()).find((item) => item.id === id)?.title !== title; tries++) await new Promise((resolve) => setTimeout(resolve, 20));
      return (await studio.conversations.list()).find((item) => item.id === id)?.title;
    };
    const named = await studio.conversations.create("上证50的20日动量策略，帮我看看改成每15个交易日调仓会不会更好…", { autoTitle: true });
    await studio.conversations.send(named.id, "上证50的20日动量策略，帮我看看改成每15个交易日调仓会不会更好。先起草研究给我看，不要运行。");
    await studio.harness.waitForIdle(BG);
    assert.equal(await waitFor(named.id, "SSE 50 Momentum Rebalancing Test"), "SSE 50 Momentum Rebalancing Test", "named once, quotes and final period removed");
    await studio.conversations.send(named.id, "Now run it.");
    await studio.harness.waitForIdle(BG);
    assert.equal(await waitFor(named.id, "SSE 50 Momentum Rebalancing Test"), "SSE 50 Momentum Rebalancing Test", "a later message does not rename it");

    const renamed = await studio.conversations.create("Draft a reversal study", { autoTitle: true });
    await studio.conversations.update(renamed.id, { title: "My reversal notes" });
    await studio.conversations.send(renamed.id, "Draft a reversal study on the example data.");
    await studio.harness.waitForIdle(BG);
    assert.equal(await waitFor(renamed.id, "My reversal notes"), "My reversal notes", "the user's own title is kept");

    const platform = await studio.conversations.create("Improving SSE 50 20-day momentum");
    await studio.conversations.send(platform.id, "Round 1 brief.");
    await studio.harness.waitForIdle(BG);
    assert.equal((await studio.conversations.list()).find((item) => item.id === platform.id)?.title, "Improving SSE 50 20-day momentum", "a conversation the platform named keeps its name");
  } finally {
    await studio.close();
  }
});

test("conversations started before titles are named once from their first message; titles the user gave stay", async () => {
  const models = scriptedModels(({ messages }) => {
    const system = messages.filter((message) => message.role === "system").map((message) => (typeof message.content === "string" ? message.content : "")).join("\n");
    if (system.includes("Name this research conversation")) return say("Reversal After Costs");
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "earlier-titles", { switches: { background_summaries: "on" } });
  try {
    const message = "Does five-day reversal still work after trading costs on the example data?";
    const earlier = await studio.conversations.create(message.slice(0, 40));
    await studio.conversations.send(earlier.id, message);
    const named = await studio.conversations.create("My own name");
    await studio.conversations.send(named.id, message);
    // Reproduce the durable legacy schema explicitly; new fixed names have a known owner.
    await studio.harness.commit(async tx => {
      const items = (await tx.doc(ConversationsDoc)).items;
      delete items[earlier.id]!.titled;
      delete items[named.id]!.titled;
    }, BG);
    await studio.harness.waitForIdle(BG);
    assert.equal(await studio.conversations.titleEarlier(), 1, "only the one whose title is its message's opening");
    const titles = new Map((await studio.conversations.list()).map((item) => [item.id, item.title]));
    assert.equal(titles.get(earlier.id), "Reversal After Costs");
    assert.equal(titles.get(named.id), "My own name");
    assert.equal(await studio.conversations.titleEarlier(), 0, "once");
  } finally {
    await studio.close();
  }
});

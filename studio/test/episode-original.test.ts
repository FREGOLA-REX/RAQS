import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { EpisodeDoc, handoff, partsAfter, requestsOf, type Request } from "../src/agent/episodes.ts";
import { RESULT_BUDGET } from "../src/agent/budget.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

const words = "Recorded request paragraph.\n".repeat(110) + "USER_TAIL_MUST_REMAIN";
const answer = "Recorded source paragraph with its original scope.\n".repeat(1500) + "ANSWER_TAIL_MUST_REMAIN";
const rejected = "REJECTED_ASSISTANT_REASONING";

test("selecting a final answer preserves original leading indentation and trailing newlines", () => {
  const original = "    indented source\n\n";
  const entries = [{ kind: "raqs.user", data: { root: "one", text: " user words " }, model: [] }, { kind: "pi.assistant", model: [say(original)] }] as unknown as Parameters<typeof requestsOf>[0];
  const found = requestsOf(entries, new Set());
  assert.equal(found[0]!.said, " user words ");
  assert.equal(found[0]!.answer, original);
});

test("Episode source retains complete selected text while its injected restart preview remains bounded", () => {
  const requests: Request[] = [{ root: "a", said: words, answer, plan: false, entry: "1", at: 0 }, { root: "b", said: words, answer: rejected, plan: false, entry: "3", at: 0 }];
  const parts = partsAfter([], requests, [{ start: 0, end: 0, topic: "Retained source" }, { start: 1, end: 1, topic: "Left behind" }]);
  assert.equal(parts[0]!.text, `User: ${words}\nAnswer: ${answer}`);
  assert.equal(parts[1]!.text, `User: ${words}`);
  const note = handoff(parts, []);
  assert(note.length < 20000, "complete originals must not expand the bounded restart injection");
  assert(!note.includes(rejected));
});

test("a normal restarted conversation pages the complete Episode source without borrowing another owner's part", async () => {
  const fixture = await startEngine();
  let received = "", wrong = "", pages: Record<string, unknown>[] = [], selections: Record<string, unknown>[] = [], mode = "";
  const models = scriptedModels(({ messages, last, text }) => {
    const system = messages.filter(m => m.role === "system").map(m => String(m.content)).join("\n");
    if (system.includes("say where its topics change")) return say('{"starts":[1],"topics":{"0":"Retained source","1":"Left behind"}}');
    if (last.role === "user") {
      if (text === words) return say(answer);
      if (text === "Leave this last direction behind") return say(rejected);
      if (text === "Read the earlier retained source") { mode = "retained"; return call("episode_read", { id: "e1", limit: 20000 }); }
      if (text === "Read the part left behind") { mode = "wrong"; return call("episode_read", { id: "e2", limit: 20000 }); }
      if (text === "Find the original tail") { mode = "selection"; return call("episode_read", { id: "e1", keyword: "ANSWER_TAIL_MUST_REMAIN", context: 0 }); }
      if (text === "Read the final original line") { mode = "selection"; const line = `User: ${words}\nAnswer: ${answer}`.split("\n").length; return call("episode_read", { id: "e1", from_line: line, to_line: line }); }
      if (text === "No original hit") { mode = "selection"; return call("episode_read", { id: "e1", keyword: "THIS_LITERAL_DOES_NOT_OCCUR" }); }
      if (text === "Invalid original selector") { mode = "selection"; return call("episode_read", { id: "e1", keyword: "original", from_line: 1 }); }
      if (text === "Read a foreign part") return call("episode_read", { id: "e1" });
    }
    if (last.role === "toolResult" && last.toolName === "episode_read") {
      if (last.isError) return say("The unrelated original is unavailable here.");
      const page = JSON.parse(text);
      if (mode === "selection") { selections.push(page); return say("Read the selected source span."); }
      pages.push(page);
      if (mode === "wrong") wrong += page.text;
      else received += page.text;
      return page.next_offset !== null ? call("episode_read", { id: mode === "wrong" ? "e2" : "e1", offset: page.next_offset, limit: 20000 }) : say("Read the exact original.");
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "episode-original");
  try {
    const producer = await studio.conversations.create("Complete restart original");
    await studio.conversations.send(producer.id, words); await studio.harness.waitForIdle(BG);
    await studio.conversations.send(producer.id, "Leave this last direction behind"); await studio.harness.waitForIdle(BG);
    await studio.conversations.restart(producer.id);
    const parts = (await studio.harness.snapshot(EpisodeDoc, conversationId(producer.id)!, BG))!.parts;
    const original = `User: ${words}\nAnswer: ${answer}`;
    assert.equal(parts[0]!.text, original);
    assert.equal((await studio.engine.readEpisode(producer.id, "e1", undefined, producer.uid)).text, original, "the canonical engine projection must not clip a source beyond60000characters");
    await studio.conversations.send(producer.id, "Read the earlier retained source"); await studio.harness.waitForIdle(BG);
    assert.equal(received, original);
    assert(pages.length > 1); assert(pages.every(page => JSON.stringify(page).length <= RESULT_BUDGET));
    assert(pages.every(page => page.complete === true && page.representation === "complete_user_answer_text"));
    await studio.conversations.send(producer.id, "Read the part left behind"); await studio.harness.waitForIdle(BG);
    assert.equal(wrong, "User: Leave this last direction behind"); assert(!wrong.includes(rejected));
    for (const prompt of ["Find the original tail", "Read the final original line", "No original hit", "Invalid original selector"]) {
      await studio.conversations.send(producer.id, prompt); await studio.harness.waitForIdle(BG);
    }
    assert.equal((selections[0]!.hits as { text: string }[])[0]!.text, "ANSWER_TAIL_MUST_REMAIN");
    assert.equal(selections[1]!.text, "ANSWER_TAIL_MUST_REMAIN");
    assert.deepEqual(selections[2]!.hits, []);
    const selectedView = await (await studio.conversations.conversation(producer.id)).context(BG);
    assert(selectedView.messages.some(m => m.role === "toolResult" && m.toolName === "episode_read" && m.isError), "conflicting selectors are refused");
    await studio.conversations.restart(producer.id);
    assert.equal((await studio.engine.readEpisode(producer.id, "e1", undefined, producer.uid)).text, original, "a later restart retains the existing original and identity");
    const stranger = await studio.conversations.create("Unrelated owner");
    await studio.conversations.send(stranger.id, "Read a foreign part"); await studio.harness.waitForIdle(BG);
    const view = await (await studio.conversations.conversation(stranger.id)).context(BG);
    assert(view.messages.some(m => m.role === "toolResult" && m.toolName === "episode_read" && m.isError));
  } finally { await studio.close(); await fixture.close(); }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

test("work_send reports its actual paused-unit resumption and distinguishes an already-running target", async () => {
  const fixture = await startEngine();
  const receipts: string[] = [];
  let receiptError: unknown;
  let name = "", workerRequests = 0;
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text, signal }) => {
    if (JSON.stringify(messages.filter(message => message.role === "system")).includes("You complete one piece of work handed to you")) {
      workerRequests++;
      return new Promise(resolve => signal?.addEventListener("abort", () => resolve(say("Fixture interrupted.")), { once: true }));
    }
    if (last.role === "user" && text.includes("resume-fixture")) return call("work_send", { unit: name, message: "Continue the retained fixture." });
    if (last.role === "user" && text.includes("clarify-fixture")) return call("work_send", { unit: name, message: "Retain the same bounded assignment." });
    if (last.role === "toolResult" && last.toolName === "work_send") {
      try {
        const identity = last.details as { title?: string; mode?: string };
        assert.equal(identity.title, "Retained control fixture");
        assert.equal(identity.mode, "general");
        assert.ok(text.includes(identity.title) && text.includes(identity.mode), "the model-facing receipt identifies its actual target");
      } catch (error) { receiptError = error; }
      receipts.push(text);
    }
    return say("Fixture control receipt read.");
  }), "work-send-effects");
  const until = async (check: () => Promise<boolean>) => {
    const end = Date.now() + 10000;
    while (!await check()) { assert.ok(Date.now() < end, "fixture control did not settle"); await delay(20); }
  };
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    const started = await studio.extensions.work.start(studio.harness, parent, "send-effect-fixture", { title: "Retained control fixture", objective: "Wait for source-owner controls.", budget: { tool_calls: 10, wall_seconds: 60 } }, BG);
    name = started.name;
    await until(async () => workerRequests > 0);
    await studio.extensions.work.stop(studio.harness, parent, name, "pause", BG);
    assert.equal((await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[name]?.status, "paused");
    await studio.conversations.send(created.id, "resume-fixture");
    await until(async () => receipts.length === 1 && workerRequests >= 2);
    if (receiptError) throw receiptError;
    assert.match(receipts[0]!, /Resumed .* from pause/);
    await studio.conversations.send(created.id, "clarify-fixture");
    await until(async () => receipts.length === 2);
    if (receiptError) throw receiptError;
    assert.match(receipts[1]!, /Queued instructions/);
    assert.doesNotMatch(receipts[1]!, /Resumed/);
  } finally { await studio.close(); await fixture.close(); }
});

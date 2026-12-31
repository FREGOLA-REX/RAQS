// A persisted control request must remain retryable when its actual stop operation fails.
import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { openStudio, say, scriptedModels, startEngine } from "./support.ts";

test("a cancellation retries its original stop after a failure without allowing a pause downgrade", { timeout: 30_000 }, async () => {
  const fixture = await startEngine();
  let entered = false;
  let release: (() => void) | undefined;
  const studio = await openStudio(fixture, scriptedModels(({ signal }) => new Promise<AssistantMessage>(resolve => {
    entered = true;
    release = () => resolve(say("Controlled work ended."));
    signal?.addEventListener("abort", release, { once: true });
  })), "cancel-retry");
  const conversation = studio.harness.conversation.bind(studio.harness);
  try {
    const made = await studio.conversations.create("Cancellation recovery");
    const parent = await studio.conversations.conversation(made.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "cancel-retry", { title: "Held work", objective: "Wait for the control boundary.", budget: { tool_calls: 5, wall_seconds: 60 } }, BG);
    for (const deadline = Date.now() + 10_000; !entered; ) {
      assert.ok(Date.now() < deadline, "the controlled worker did not enter");
      await delay(10);
    }
    let aborts = 0;
    studio.harness.conversation = async (id, context) => {
      const handle = await conversation(id, context);
      if (!handle || String(id) !== unit.conversation) return handle;
      return new Proxy(handle, { get(target, property, receiver) {
        if (property === "abort") return async (...args: Parameters<typeof handle.abort>) => {
          if (++aborts === 1) throw new Error("Controlled interruption before abort");
          return await handle.abort(...args);
        };
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
    const record = async () => (await studio.harness.snapshot(WorkDoc, conversationId(made.id)!, BG))!.units[unit.name]!;
    await assert.rejects(studio.extensions.work.stop(studio.harness, parent, unit.name, "cancel", BG), /Controlled interruption before abort/);
    assert.equal((await record()).control, "cancel", "the durable request survived the interruption");
    await assert.rejects(studio.extensions.work.stop(studio.harness, parent, unit.name, "pause", BG), /cancel/i);
    assert.equal((await record()).control, "cancel", "a later pause cannot weaken cancellation");
    await studio.extensions.work.stop(studio.harness, parent, unit.name, "cancel", BG);
    assert.equal(aborts, 2, "retry reaches the original execution's actual stop");
    assert.equal((await record()).status, "stopped");
    assert.equal((await record()).conversation, unit.conversation, "no replacement work was created");
    assert.equal(await studio.extensions.work.stop(studio.harness, parent, unit.name, "pause", BG), "stopped", "the no-op returns the actual terminal state");
    assert.equal(aborts, 2, "an already stopped unit is not interrupted again");
  } finally {
    studio.harness.conversation = conversation;
    release?.();
    await studio.close();
    await fixture.close();
  }
});

test("a superseded pause cannot acknowledge success after cancellation wins", { timeout: 30_000 }, async () => {
  const fixture = await startEngine();
  const modelEntered = Promise.withResolvers<void>();
  const pauseEntered = Promise.withResolvers<void>();
  const releasePause = Promise.withResolvers<void>();
  let releaseModel: (() => void) | undefined;
  const studio = await openStudio(fixture, scriptedModels(({ signal }) => new Promise<AssistantMessage>(resolve => {
    releaseModel = () => resolve(say("Controlled work ended."));
    signal?.addEventListener("abort", releaseModel, { once: true });
    modelEntered.resolve();
  })), "stop-receipt-race");
  const conversation = studio.harness.conversation.bind(studio.harness);
  try {
    const made = await studio.conversations.create("Control receipt race");
    const parent = await studio.conversations.conversation(made.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "stop-receipt-race", { title: "Held work", objective: "Wait for the control boundary.", budget: { tool_calls: 5, wall_seconds: 60 } }, BG);
    await modelEntered.promise;
    let aborts = 0;
    studio.harness.conversation = async (id, context) => {
      const handle = await conversation(id, context);
      if (!handle || String(id) !== unit.conversation) return handle;
      return new Proxy(handle, { get(target, property, receiver) {
        if (property === "abort") return async (...args: Parameters<typeof handle.abort>) => {
          if (++aborts === 1) { pauseEntered.resolve(); await releasePause.promise; }
          return await handle.abort(...args);
        };
        const value = Reflect.get(target, property, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      } });
    };
    const pausing = studio.extensions.work.stop(studio.harness, parent, unit.name, "pause", BG);
    // Attach the rejection observer immediately; the original request may lose before the check resumes.
    const outcome = pausing.then(() => ({ ok: true as const }), error => ({ ok: false as const, error }));
    await pauseEntered.promise;
    await studio.extensions.work.stop(studio.harness, parent, unit.name, "cancel", BG);
    releasePause.resolve();
    const observed = await outcome;
    assert.equal(observed.ok, false, "a stale pause must not produce a successful tool acknowledgement");
    if (!observed.ok) assert.match(String(observed.error), /cancel|changed|supersed/i);
    const record = (await studio.harness.snapshot(WorkDoc, conversationId(made.id)!, BG))!.units[unit.name]!;
    assert.equal(record.control, "cancel");
    assert.equal(record.status, "stopped");
  } finally {
    releasePause.resolve();
    studio.harness.conversation = conversation;
    releaseModel?.();
    await studio.close();
    await fixture.close();
  }
});

// An engine call says when no person asked for the work now (platform design §222): a schedule's request or an
// automatic round sends `background`, which the engine's rules read, such as automatic research's fresh-test start.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

test("work a schedule started tells the engine it is background; work a person asked for does not", async () => {
  const models = scriptedModels(({ last }) => (last.role === "user" ? call("study_list", { limit: 1 }) : say("Listed.")));
  const studio = await openStudio(fixture, models, "engine-origin");
  const original = fixture.engine.client.call.bind(fixture.engine.client);
  const origins: JsonObject[] = [];
  fixture.engine.client.call = async (name, args, scope, id, origin, signal) => {
    if (name === "study.list") origins.push(origin as JsonObject);
    return original(name, args, scope, id, origin, signal);
  };
  try {
    const settle = async (parent: { id: string }, name: string) => {
      for (let tries = 0; tries < 400; tries += 1) {
        if ((await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))?.units[name]?.status === "done") return;
        await delay(25);
      }
      assert.fail("the unit did not finish");
    };
    const asked = await studio.conversations.create();
    const person = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(asked.id), "asked-now", { title: "List", objective: "List the studies." }, BG);
    await settle(asked, person.name);
    const scheduled = await studio.conversations.create();
    const timed = await studio.extensions.work.start(studio.harness, await studio.conversations.conversation(scheduled.id), "scheduled", { title: "List", objective: "List the studies." }, BG, undefined, "schedule:daily-list");
    await settle(scheduled, timed.name);
    const unitOf = async (parent: { id: string }, name: string) => (await studio.harness.snapshot(WorkDoc, conversationId(parent.id)!, BG))!.units[name]!.conversation;
    const from = async (parent: { id: string }, name: string) => { const unit = await unitOf(parent, name); return origins.filter((origin) => String(origin.conversation) === String(unit)); };
    const personal = await from(asked, person.name), unattended = await from(scheduled, timed.name);
    assert.ok(personal.length && unattended.length, JSON.stringify(origins));
    assert.ok(personal.every((origin) => origin.background === undefined), "a person asked for this work");
    assert.ok(unattended.every((origin) => origin.background === true), "a schedule asked for this work");
  } finally {
    fixture.engine.client.call = original;
    await studio.close();
  }
});

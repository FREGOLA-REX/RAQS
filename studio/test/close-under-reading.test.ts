// Closing Studio while a turn's final answer is being read: the reading's reminder finds the session closed, and the
// close still ends (the recall check on gpt-5-nano, 10-25, hung after "turn-end reminder not sent: Session is closed").
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

const system = (messages: readonly Message[]) => messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n");

test("Studio closes while a turn-end reading is in flight", async () => {
  let reading = false;
  const models = scriptedModels(
    async ({ messages }) => {
      if (system(messages).includes("ended its turn in a research conversation")) {
        reading = true;
        await delay(1_500);
        return call("record_turn_end", { ended: "stopped_early", why: "read" });
      }
      return say("I'll check the adopted strategy next.");
    },
    { readsTurnEnds: true },
  );
  const studio = await openStudio(fixture, models, "close-under-reading", { switches: { turn_end_reading: "on" } });
  const { id } = await studio.conversations.create();
  await studio.conversations.send(id, "Check my adopted strategy");
  for (let tries = 0; tries < 100 && !reading; tries++) await delay(50);
  assert.ok(reading, "the reading started");
  const started = Date.now();
  await Promise.race([studio.close(), delay(20_000).then(() => assert.fail("close did not end within 20 s"))]);
  assert.ok(Date.now() - started < 20_000);
  void BG;
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MemoryMaintainer } from "../src/agent/maintainer.ts";
import { TurnGuard } from "../src/agent/guard.ts";
import type { EngineClient } from "../src/engine/client.ts";
import type { Harness } from "@earendil-works/pi-durable";

test("a stopped maintenance loop drains its admitted read and cannot add a new idle wait or run", async () => {
  const began = Promise.withResolvers<void>();
  const result = Promise.withResolvers<{ events: [] }>();
  let calls = 0, settled = false;
  const maintainer = new MemoryMaintainer({
    engine: { memoryEvents: async () => { calls++; began.resolve(); return result.promise; } } as unknown as EngineClient,
    harness: () => ({} as Harness), agent: async () => ({ text: "Controlled empty-event lifecycle" }),
    model: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), guard: TurnGuard,
  });
  try {
    maintainer.start(); await began.promise;
    const stopping = Promise.resolve(maintainer.stop()).then(() => { settled = true; });
    await delay(10);
    assert.equal(settled, false, "stop must wait for its already admitted read");
    result.resolve({ events: [] }); await stopping;
    assert.equal(calls, 1);
    assert.equal(settled, true);
    await maintainer.stop();
    maintainer.start();
    assert.equal(await maintainer.once(), false, "shutdown cannot admit another run");
    assert.equal(calls, 1);
  } finally {
    result.resolve({ events: [] });
    await delay(0); // Allow old-source cleanup to install its late wait; then wake it without a5-minute hang.
    await maintainer.stop();
  }
});


test("concurrent maintenance requests share the existing run rather than consuming an event twice", async () => {
  const began = Promise.withResolvers<void>();
  const result = Promise.withResolvers<{ events: [] }>();
  let reads = 0;
  const maintainer = new MemoryMaintainer({
    engine: { memoryEvents: async () => { reads++; began.resolve(); return result.promise; } } as unknown as EngineClient,
    harness: () => ({} as Harness), agent: async () => ({ text: "Controlled empty-event lifecycle" }),
    model: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), guard: TurnGuard,
  });
  const first = maintainer.once(), second = maintainer.once();
  await began.promise;
  result.resolve({ events: [] });
  assert.deepEqual(await Promise.all([first, second]), [false, false]);
  assert.equal(reads, 1);
  await maintainer.stop();
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineClient, ImprovementLoop, ImprovementRound } from "../src/engine/client.ts";
import { StrategyImprovement } from "../src/strategies/improvement.ts";
import { StrategyTracking } from "../src/strategies/tracking.ts";
import { Studio } from "../src/studio.ts";
import { PROFILE, PROJECT, PYTHON, QUIET_SWITCHES, scriptedModels, say } from "./support.ts";

const pending = <T>() => Promise.withResolvers<T>();
async function began(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("controlled operation was not reached")), 5000);
    })]);
  } finally { clearTimeout(timer); }
}
const engine = (value: object) => value as unknown as EngineClient;
const studio = (conversations: object) => ({ conversations }) as unknown as Pick<Studio, "conversations">;
const loop = (extra: object = {}) => ({ strategy: "strategy-controlled", name: "Controlled", conversation: "10", agent: "agent-controlled", campaign: null, next: { due: true, why: "controlled" }, ...extra }) as unknown as ImprovementLoop;
const round = { id: "round-controlled", state: "open", number: 1 } as ImprovementRound;
const running = () => loop({ campaign: { id: "campaign-controlled", number: 1, state: "running", open_round: round } });

for (const kind of ["campaign", "tracking"] as const) {
  test(`${kind} close waits for an admitted list read and refuses later work`, async () => {
    const entered = pending<void>(), held = pending<void>();
    let reads = 0, started = 0, settled = false;
    const auto = new StrategyImprovement(studio({}), engine({
      improvementLoops: async () => { reads++; entered.resolve(); await held.promise; return [loop()]; },
      startImprovement: async () => { started++; },
    }));
    const tracking = new StrategyTracking(engine({
      factorsPending: async () => { reads++; entered.resolve(); await held.promise; return { recompute: ["factor-controlled"], track: [] }; },
      recomputeFactor: async () => { started++; },
    }));
    const owner = kind === "campaign" ? auto : tracking;
    const check = () => kind === "campaign" ? auto.stepOnce() : tracking.updateOnce();
    try {
      owner.start(); await began(entered.promise);
      const closing = Promise.resolve(owner.stop()).then(() => { settled = true; });
      await delay(10);
      const waited = !settled;
      held.resolve(); await closing; await delay(0);
      assert.equal(waited, true, "the admitted read must settle before dependencies close");
      assert.equal(started, 0, "a read returned during close cannot start new work");
      owner.start(); assert.equal(await check(), false); assert.equal(reads, 1);
    } finally { held.resolve(); await delay(0); await owner.stop(); }
  });
}

test("Studio.close retains the engine until both automatic producers drain", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-auto-close-"));
  const actual = await Studio.open({
    projectDir: PROJECT, root, python: PYTHON, profile: PROFILE,
    credentials: join(root, "credentials.json"), switches: QUIET_SWITCHES,
    model: { provider: "faux", modelId: "faux-1", thinking: "off" },
    models: scriptedModels(() => say("Not dispatched")),
  });
  const entered = pending<void>(), held = pending<void>(); let reads = 0, closed = false;
  const read = async () => { if (++reads === 2) entered.resolve(); await held.promise; };
  actual.engine.improvementLoops = async () => { await read(); return []; };
  actual.engine.factorsPending = async () => { await read(); return { recompute: [], track: [] }; };
  const a = actual.improvement.stepOnce(), b = actual.tracking.updateOnce();
  try {
    await began(entered.promise);
    const closing = actual.close().then(() => { closed = true; });
    await delay(30);
    const engineOpen = Boolean(await actual.engine.health().catch(() => undefined));
    const waited = !closed;
    held.resolve(); await closing; await Promise.all([a, b]);
    assert.equal(waited, true); assert.equal(engineOpen, true);
    assert.equal(await actual.improvement.stepOnce(), false);
    assert.equal(await actual.tracking.updateOnce(), false);
  } finally { held.resolve(); await Promise.allSettled([a, b]); if (!closed) await actual.close(); }
});

test("a claimed campaign round stays resumable when its brief returns after close", async () => {
  const entered = pending<void>(), held = pending<{ summary: string; handoff: string }>();
  let started = 0, marked = 0, failed = 0;
  const owner = new StrategyImprovement(studio({
    conversation: async () => ({}),
    startRound: async () => { started++; },
  }), engine({
    improvementLoops: async () => [running()],
    roundBrief: async () => { entered.resolve(); return held.promise; },
    roundDispatched: async () => { marked++; }, failRound: async () => { failed++; },
  }));
  const checking = owner.stepOnce();
  try {
    await began(entered.promise); const stopping = Promise.resolve(owner.stop());
    held.resolve({ summary: "Controlled", handoff: "Controlled" }); await stopping; await checking;
    assert.deepEqual({ started, marked, failed }, { started: 0, marked: 0, failed: 0 });
  } finally { held.resolve({ summary: "cleanup", handoff: "cleanup" }); await checking; await owner.stop(); }
});

test("an already admitted round handoff retains its dispatch receipt during close", async () => {
  const entered = pending<void>(), held = pending<void>();
  let marked = 0, failed = 0, settled = false;
  const owner = new StrategyImprovement(studio({
    conversation: async () => ({}),
    startRound: async () => { entered.resolve(); await held.promise; },
  }), engine({
    improvementLoops: async () => [running()],
    roundBrief: async () => ({ summary: "Controlled", handoff: "Controlled" }),
    roundDispatched: async () => { marked++; }, failRound: async () => { failed++; },
  }));
  const checking = owner.stepOnce();
  try {
    await began(entered.promise);
    const stopping = Promise.resolve(owner.stop()).then(() => { settled = true; });
    await delay(10); const waited = !settled; held.resolve(); await stopping; await checking;
    assert.equal(waited, true); assert.equal(marked, 1); assert.equal(failed, 0);
  } finally { held.resolve(); await checking; await owner.stop(); }
});

test("an admitted campaign conclusion is kept without posting into a closing conversation", async () => {
  const entered = pending<void>(), held = pending<object>();
  let noted = 0;
  const owner = new StrategyImprovement(studio({ noteRound: async () => { noted++; } }), engine({
    improvementLoops: async () => [loop({ campaign: { id: "campaign-controlled", number: 1, state: "finishing", open_round: null } })],
    concludeCampaign: async () => { entered.resolve(); return held.promise; },
  }));
  const checking = owner.stepOnce();
  try {
    await began(entered.promise); const stopping = Promise.resolve(owner.stop());
    held.resolve({ number: 1, state: "stopped", reason: "Controlled", used: { rounds: 0, experiments: 0 }, outcome: null });
    await stopping; await checking; assert.equal(noted, 0);
  } finally { held.resolve({}); await checking; await owner.stop(); }
});

test("tracking drains one admitted numerical measurement without claiming another", async () => {
  const entered = pending<void>(), held = pending<void>();
  let measured = 0, settled = false;
  const owner = new StrategyTracking(engine({
    factorsPending: async () => ({ recompute: ["factor-a", "factor-b"], track: [] }),
    recomputeFactor: async () => { entered.resolve(); await held.promise; measured++; },
  }));
  const checking = owner.updateOnce();
  try {
    await began(entered.promise); const stopping = Promise.resolve(owner.stop()).then(() => { settled = true; });
    await delay(10); const waited = !settled; held.resolve(); await stopping; await checking;
    assert.equal(waited, true); assert.equal(measured, 1); assert.equal(await owner.updateOnce(), false);
  } finally { held.resolve(); await checking; await owner.stop(); }
});

for (const kind of ["campaign", "tracking"] as const) {
  test(`${kind} simultaneous manual passes join one admitted read`, async () => {
    const entered = pending<void>(), held = pending<void>(); let reads = 0;
    const auto = new StrategyImprovement(studio({}), engine({ improvementLoops: async () => { reads++; entered.resolve(); await held.promise; return []; } }));
    const tracking = new StrategyTracking(engine({
      factorsPending: async () => { reads++; entered.resolve(); await held.promise; return { recompute: [], track: [] }; },
      strategiesTracking: async () => [], proposals: async () => [],
    }));
    const owner = kind === "campaign" ? auto : tracking;
    const check = () => kind === "campaign" ? auto.stepOnce() : tracking.updateOnce();
    const a = check(), b = check();
    try { await began(entered.promise); held.resolve(); assert.deepEqual(await Promise.all([a, b]), [false, false]); assert.equal(reads, 1); }
    finally { held.resolve(); await Promise.allSettled([a, b]); await owner.stop(); }
  });
}

import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Studio } from "../src/studio.ts";
import { CuratorDoc } from "../src/learning/curator.ts";
import { conversationId, TurnDoc } from "../src/agent/documents.ts";
import type { ReplayVerdict } from "../src/learning/replay.ts";
import type { EngineClient, ProposalItem } from "../src/engine/client.ts";
import { LearningCurator } from "../src/learning/curator.ts";
import { ProposalChecks } from "../src/learning/checks.ts";
import { call, PROFILE, PROJECT, PYTHON, QUIET_SWITCHES, say, scriptedModels } from "./support.ts";

async function begun(promise: Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { await Promise.race([promise, new Promise<never>((_resolve, reject) => { timer = setTimeout(() => reject(new Error("controlled operation was not reached")), 5000); })]); }
  finally { clearTimeout(timer); }
}

const choice = () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const });

test("learning shutdown waits for its already admitted engine read", async () => {
  const began = Promise.withResolvers<void>();
  const held = Promise.withResolvers<{ ok: boolean; source_version: string; features: string[] }>();
  let reads = 0, settled = false, dispatched = 0;
  const models = scriptedModels(() => { dispatched++; return say("No semantic generation belongs to this lifecycle test."); });
  const curator = new LearningCurator({
    models, evaluator: choice,
    engine: { health: async () => { reads++; began.resolve(); return held.promise; } } as unknown as EngineClient,
  } as unknown as ConstructorParameters<typeof LearningCurator>[0]);
  try {
    curator.start(); await begun(began.promise);
    const closing = Promise.resolve(curator.stop()).then(() => { settled = true; });
    await delay(10);
    assert.equal(settled, false, "the admitted read must finish before the ledger and engine may close");
    held.resolve({ ok: true, source_version: "controlled", features: [] }); await closing;
    assert.equal(reads, 1); assert.equal(dispatched, 0);
    curator.start(); assert.equal(await curator.checkOnce(), false); assert.equal(reads, 1);
  } finally {
    held.resolve({ ok: true, source_version: "controlled", features: [] });
    await delay(0); // Let old-source cleanup install its late idle wait, then wake it without waiting30seconds.
    await curator.stop();
  }
});

test("proposal-review shutdown waits for its already admitted proposal read", async () => {
  const began = Promise.withResolvers<void>(), held = Promise.withResolvers<[]>();
  let reads = 0, settled = false, dispatched = 0;
  const models = scriptedModels(() => { dispatched++; return say("No semantic generation belongs to this lifecycle test."); });
  const checker = new ProposalChecks(
    { proposals: async () => { reads++; began.resolve(); return held.promise; } } as unknown as EngineClient,
    models, choice, async () => false,
    async () => { throw new Error("A held empty proposal read cannot start a replay"); },
    async () => ({ sources: [], held: null, protect: [], grounded: false }),
    async () => null, async () => true, () => false,
  );
  try {
    checker.start(); await begun(began.promise);
    const closing = Promise.resolve(checker.stop()).then(() => { settled = true; });
    await delay(10);
    assert.equal(settled, false, "the proposal read must settle before its owner is released");
    held.resolve([]); await closing;
    assert.equal(reads, 1); assert.equal(dispatched, 0);
    checker.start(); assert.equal(await checker.checkOnce(), false); assert.equal(reads, 1);
  } finally { held.resolve([]); await delay(0); await checker.stop(); }
});

for (const kind of ["learning", "review"] as const) {
  test(`${kind} manual checks on an open owner join the admitted pass`, async () => {
    const began = Promise.withResolvers<void>(), held = Promise.withResolvers<[]>();let reads = 0;
    const models = scriptedModels(() => say("Not dispatched"));
    const owner = kind === "learning"
      ? new LearningCurator({ models, evaluator: choice, engine: { health: async () => { reads++; began.resolve(); await held.promise; return { features: [] }; } } } as unknown as ConstructorParameters<typeof LearningCurator>[0])
      : new ProposalChecks({ proposals: async () => { reads++; began.resolve(); return held.promise; } } as unknown as EngineClient, models, choice, async () => false, async () => { throw new Error("Not replayed"); }, async () => ({ sources: [], held: null, protect: [], grounded: false }), async () => null, async () => true, () => false);
    try {
      const a = owner.checkOnce(), b = owner.checkOnce();await begun(began.promise);held.resolve([]);
      assert.deepEqual(await Promise.all([a, b]), [false, false]);assert.equal(reads, 1);
    } finally { held.resolve([]); await owner.stop(); }
  });
}

const proposal = (kind: "strategy" | "playbook", reviews: ProposalItem["reviews"] = []): ProposalItem => ({ id: "proposal-controlled", asset_id: "asset-controlled", candidate_version: "candidate-controlled", parent_version: "parent-controlled", source: "study-controlled", rationale: "Controlled lifecycle input", asset: { kind, name: "Controlled", content: {} }, reviews, replays: [] } as unknown as ProposalItem);

test("closing a candidate review cancels and drains its model without writing a negative review or revision", async () => {
  const began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof call>>();let aborted = false, finished = false, reviewed = 0, revised = 0;
  const item = proposal("strategy"), models = scriptedModels(() => say("Not dispatched"));
  models.completeSimple = async (_model, _context, options) => {
    options?.signal?.addEventListener("abort", () => { aborted = true; void delay(30).then(() => { finished = true; held.resolve(call("record_review", { passed: false, findings: [{ aspect: "unscored", verdict: "cancelled", reasons: "No quality decision belongs to this lifecycle probe" }] })); }); }, { once: true });
    began.resolve();return held.promise;
  };
  const checker = new ProposalChecks({ proposals: async () => [item], proposalEvidence: async () => [], reviewProposal: async () => { reviewed++; return "review-unexpected"; } } as unknown as EngineClient, models, choice, async () => { revised++; return true; }, async () => { throw new Error("Not replayed"); }, async () => ({ sources: [], held: null, protect: [], grounded: false }), async () => null, async () => true, () => false);
  const checking = checker.checkOnce().catch(error => error);
  try {
    await begun(began.promise);await checker.stop();const result = await checking;
    assert.equal(aborted, true);assert.equal(finished, true);assert.equal(result.name, "AbortError");
    assert.equal(reviewed, 0);assert.equal(revised, 0);assert.deepEqual(item.reviews, []);
  } finally { held.resolve(call("record_review", { passed: false, findings: [] }));await checking;await checker.stop(); }
});

test("an admitted replay can finish and keep its receipt during close; later replays and final verdict wait", async () => {
  const began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReplayVerdict>();let settled = false, reviewed = 0;const dispatched: string[] = [], recorded: ReplayVerdict[] = [];
  const item = proposal("playbook", [{ reviewer: "independent reviewer", passed: true }] as ProposalItem["reviews"]), models = scriptedModels(() => say("Not dispatched"));
  const checker = new ProposalChecks({ proposals: async () => [item], assetHistory: async () => ({ active: item.parent_version }), recordReplay: async (_id: string, verdict: ReplayVerdict) => { recorded.push(verdict); }, reviewProposal: async () => { reviewed++; return "review-unexpected"; } } as unknown as EngineClient, models, choice, async () => { throw new Error("No revision after shutdown"); }, async (_item, capture) => { dispatched.push(capture);began.resolve();return held.promise; }, async () => ({ sources: ["capture-a", "capture-b"], held: null, protect: [], grounded: true }), async () => null, async () => true, () => false);
  const checking = checker.checkOnce().catch(error => error);
  try {
    await begun(began.promise);const stopping = checker.stop().then(() => { settled = true; });await delay(10);assert.equal(settled, false);
    const result = { capture: "capture-a", role: "source", status: "corrected", reasons: "Controlled receipt only, not a professional-quality sample" } as ReplayVerdict;
    held.resolve(result);await stopping;await checking;
    assert.deepEqual(dispatched, ["capture-a"]);assert.deepEqual(recorded, [result]);assert.equal(reviewed, 0);
  } finally { held.resolve({ capture: "capture-a", role: "source", status: "unavailable", reasons: "cleanup" } as ReplayVerdict);await checking;await checker.stop(); }
});

async function idle(studio: Studio, id: string) {
  await studio.harness.waitForIdle(BG);const until = Date.now() + 5000;
  while (studio.extensions.turnEnd.reading(conversationId(id)!)) { if (Date.now() > until) assert.fail("controlled inspection did not settle");await delay(10); }
}

test("closing during an admitted protection-task read preserves its finished verdict without starting a revision", async () => {
  const began = Promise.withResolvers<void>();
  const held = Promise.withResolvers<{ transcript: { input: string } }>();
  const item = proposal("playbook", [{ reviewer: "independent reviewer", passed: true }] as ProposalItem["reviews"]);
  let revised = 0, reviewed = 0;
  const checker = new ProposalChecks({
    proposals: async () => [item],
    assetHistory: async () => ({ active: item.parent_version }),
    recordReplay: async () => undefined,
    reviewProposal: async () => { reviewed++; return "completed-controlled-verdict"; },
    experience: async () => { began.resolve(); return held.promise; },
  } as unknown as EngineClient,
  scriptedModels(() => say("Unused")), choice,
  async () => { revised++; return true; },
  async (_proposal, capture, role) => ({ capture, role, status: role === "protection" ? "regressed" : "corrected", reasons: "Controlled lifecycle receipt" } as ReplayVerdict),
  async () => ({ sources: ["source"], held: null, protect: ["protection"], grounded: true }),
  async () => null, async () => true, () => false);
  const checking = checker.checkOnce().catch(error => error);
  try {
    await begun(began.promise);
    const stopping = checker.stop();
    assert.equal(reviewed, 1, "the completed pre-close verdict remains valid");
    held.resolve({ transcript: { input: "Controlled protection task" } });
    await stopping; await checking;
    assert.equal(revised, 0, "reading a protection task cannot admit a new revision after shutdown");
  } finally {
    held.resolve({ transcript: { input: "cleanup" } }); await checking; await checker.stop();
  }
});

test("a cancelled feedback read does not turn its last retry into a seen no-feedback result", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-feedback-close-")), began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof call>>();let feedbackCalls = 0, aborted = false;
  const models = scriptedModels(() => say("The controlled source note is retained.")), original = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (!context.systemPrompt?.includes("Say whether the message is feedback")) return original(model, context, options);
    if (++feedbackCalls < 3) return say("Controlled missing record");
    options?.signal?.addEventListener("abort", () => { aborted = true;held.resolve(call("record_feedback", { feedback: "none" })); }, { once: true });began.resolve();return held.promise;
  };
  const studio = await Studio.open({ projectDir: PROJECT, root, python: PYTHON, profile: PROFILE, credentials: join(root, "credentials.json"), models, model: choice(), switches: QUIET_SWITCHES });
  try {
    const c = await studio.conversations.create("Controlled feedback");await studio.conversations.send(c.id, "Read the controlled source note.");await idle(studio, c.id);assert.equal(await studio.curator.checkOnce(), true);await studio.conversations.send(c.id, "Please correct the source reading.");await idle(studio, c.id);
    assert.equal(await studio.curator.checkOnce(), false);assert.equal(await studio.curator.checkOnce(), false);assert.equal(feedbackCalls, 2);
    const before = await studio.harness.snapshot(CuratorDoc, BG);const checking = studio.curator.checkOnce().catch(error => error);await begun(began.promise);await studio.curator.stop();const result = await checking;
    assert.equal(aborted, true);assert.equal(result.name, "AbortError");assert.equal(feedbackCalls, 3);
    const after = await studio.harness.snapshot(CuratorDoc, BG);assert.deepEqual(after, before, "cancellation cannot consume feedback, create a loss or mark the request seen");
  } finally { held.resolve(call("record_feedback", { feedback: "none" }));await studio.close(); }
});

test("Studio.close drains a direct loss read while its accounting owner is still open", async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-loss-close-")), began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof say>>();let aborted = false, settled = false, accounting = false, studio: Studio;
  const models = scriptedModels(() => say("The controlled source note is retained.")), original = models.completeSimple.bind(models);
  models.completeSimple = async (model, context, options) => {
    if (!context.systemPrompt?.includes("You evaluate the loss of one request")) return original(model, context, options);
    options?.signal?.addEventListener("abort", () => { aborted = true;void delay(30).then(async () => { accounting = Boolean(await studio.engine.modelBudgetStatus());settled = true;held.resolve(say("Unscored cancelled result")); }); }, { once: true });began.resolve();return held.promise;
  };
  studio = await Studio.open({ projectDir: PROJECT, root, python: PYTHON, profile: PROFILE, credentials: join(root, "credentials.json"), models, model: choice(), switches: QUIET_SWITCHES });let closed = false;
  try {
    const c = await studio.conversations.create("Controlled loss read");await studio.conversations.send(c.id, "Read the controlled source note.");await idle(studio, c.id);const state = await studio.harness.snapshot(TurnDoc, conversationId(c.id)!, BG);
    const judging = studio.curator.judge(conversationId(c.id)!, c.id, state!.root, "Controlled loss read", "check").catch(error => error);await begun(began.promise);await studio.close();closed = true;const result = await judging;
    assert.equal(aborted, true);assert.equal(settled, true);assert.equal(accounting, true);assert.equal(result.name, "AbortError");
  } finally { held.resolve(say("Unscored cleanup"));if (!closed) await studio.close(); }
});

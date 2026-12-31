// The automatic research driver: a running campaign gets its next round in the strategy's research conversation, an
// ended study settles its round, an agent that stops without a study fails its round after a grace period, a round
// that cannot start fails with why, a finishing campaign is concluded once and says what its test showed, and the next
// campaign starts when the engine says one is due. The engine and conversations are stand-ins recording what the
// driver asks of them.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineClient, ImprovementCampaign, ImprovementLoop, ImprovementRound } from "../src/engine/client.ts";
import { ConversationBusy } from "../src/conversations.ts";
import { conclusion, StrategyImprovement, verdict } from "../src/strategies/improvement.ts";
import { ensureResearcher, RESEARCHER } from "../src/strategies/researcher.ts";
import { playbookId } from "../src/agents/roster.ts";
import { EngineError } from "../src/engine/client.ts";

function round(state: ImprovementRound["state"], extra: Partial<ImprovementRound> = {}): ImprovementRound {
  return { id: "round-1", strategy: "strategy-a", campaign: "campaign-1", index: 1, number: 7, direction: "holdings", parent: { kind: "in_use", summary: {}, direction: null, round: null, cv: null }, trigger: "campaign", dataset: "data-b", parent_version: "v1", state, study_id: null, study_state: null, outcome: null, windows: null, rules: "rules-1", created: 0, settled: null, ...extra };
}

function loop(extra: Partial<ImprovementLoop> = {}, campaign: Partial<NonNullable<ImprovementLoop["campaign"]>> | null = {}): ImprovementLoop {
  return {
    strategy: "strategy-a",
    name: "Momentum",
    state: "on",
    conversation: null,
    agent: RESEARCHER,
    project: "project-1",
    campaign: campaign && { id: "campaign-1", number: 1, state: "running", open_round: null, agent: RESEARCHER, ...campaign },
    next: { due: false, why: "A campaign is under way" },
    ...extra,
  };
}

function concluded(extra: Partial<ImprovementCampaign> = {}): ImprovementCampaign {
  return {
    id: "campaign-1",
    strategy: "strategy-a",
    number: 1,
    state: "done",
    reason: "No better configuration was found in the last 4 rounds",
    windows: {},
    settings: {},
    used: { experiments: 46, seconds: 3600, rounds: 6 },
    baseline: null,
    best: null,
    leaders: [],
    tried: 31,
    directions: [],
    rounds: [],
    rules: "rules-1",
    started: 0,
    ended: 1,
    outcome: { result: "not_confirmed", reasons: ["Its excess return is not higher than the version in use"], test: { window: ["2026-05-06", "2026-08-01"], in_use: {}, candidate: {} } },
    ...extra,
  } as ImprovementCampaign;
}

function harness(loops: ImprovementLoop[], options: { held?: boolean; busy?: boolean; stalled?: string; failed?: string; createFails?: boolean; graceMs?: number; reportMs?: number; briefFails?: string; claimRefused?: string; status?: ImprovementCampaign; report?: { delivered: boolean; busy: boolean }; onStop?: () => void; concluded?: ImprovementCampaign } = {}) {
  const calls: string[] = [];
  const createFails = Boolean(options.createFails);
  const engine = {
    improvementLoops: async () => loops,
    improvementStatus: async () => {
      const active = loops[0]?.campaign;
      return { campaign: options.status ?? (active ? concluded({ id: active.id, state: active.state, deadline: active.deadline, rounds: active.open_round ? [active.open_round] : [], outcome: null }) : null) };
    },
    startImprovement: async (strategy: string, body: { reason?: string }) => (calls.push(`start ${strategy}: ${body.reason}`), {}),
    concludeCampaign: async (id: string) => (calls.push(`conclude ${id}`), options.concluded ?? concluded()),
    claimRound: async (strategy: string) => {
      if (options.claimRefused) throw new EngineError(options.claimRefused, "Its budget of 120 experiments is spent", 422);
      calls.push(`claim ${strategy}`);
      return round("open");
    },
    attachImprovement: async (strategy: string, conversation: string) => (calls.push(`attach ${strategy} ${conversation}`), {}),
    roundBrief: async (id: string) => {
      if (options.briefFails === id) throw new Error("engine unavailable");
      return { summary: "Round 1 of automatic research on \"Momentum\".", handoff: "Round 1 of automatic research on \"Momentum\". Start with study_draft." };
    },
    stop: async (study: string, state: string) => (calls.push(`stop ${study} ${state}`), {}),
    roundDispatched: async (id: string) => (calls.push(`dispatched ${id}`), round("dispatched")),
    settleRound: async (id: string) => (calls.push(`settle ${id}`), round("settled", { outcome: { result: "no_gain", reasons: ["Its maximum drawdown is worse than the version in use"], tried: [] } })),
    failRound: async (id: string, reason: string) => (calls.push(`fail ${id}: ${reason}`), round("settled")),
  } as unknown as EngineClient;
  const conversations = {
    conversation: async () => ({}),
    create: async (title: string, created: { agent?: string; project?: string }) => {
      if (createFails) throw new Error(`No agent ${created.agent} on the roster`);
      calls.push(`create "${title}" ${created.agent} ${created.project}`);
      return { id: "c9" };
    },
    startRound: async (id: string, brief: { round: string; number: number; text: string; handoff: string; agent: string }) => {
      if (options.busy) throw new ConversationBusy(id);
      calls.push(`round ${id} ${brief.number} as ${brief.agent}: ${brief.text}`);
    },
    noteRound: async (id: string, note: { number: number; text: string }) => (calls.push(`note ${id}: ${note.text}`), undefined),
    busy: async () => Boolean(options.busy),
    state: async () => ({ working: Boolean(options.busy), ...(options.stalled ? { stalled: options.stalled } : {}), ...(options.failed ? { failed: options.failed } : {}) }),
    reportIn: async (_id: string, study: string) => (calls.push(`report? ${study}`), options.report ?? { delivered: true, busy: false }),
    studyHeld: async () => Boolean(options.held),
    stopRound: async (id: string, round: string) => { calls.push(`stop round ${id} ${round}`); options.onStop?.(); },
  };
  return { calls, options, driver: new StrategyImprovement({ conversations } as never, engine, { graceMs: options.graceMs ?? 0, reportMs: options.reportMs ?? 60_000 }) };
}

test("the campaign deadline interrupts preparation and an exhausted study before waiting for reports", async () => {
  const deadline = Date.now() / 1000 - 1;
  const pending = harness([loop({ conversation: "c9" }, { deadline, state: "finishing", open_round: round("dispatched") })], { busy: true });
  assert.equal(await pending.driver.stepOnce(), true);
  assert.deepEqual(pending.calls, ["stop round c9 round-1", "fail round-1: The campaign used its total time allowance before its study started"]);
  const running = harness([loop({ conversation: "c9" }, { deadline, state: "finishing", open_round: round("running", { study_id: "study-1", study_state: "budget_exhausted" }) })], { report: { delivered: false, busy: true } });
  assert.equal(await running.driver.stepOnce(), true);
  assert.deepEqual(running.calls, ["stop round c9 round-1", "settle round-1"]);
  assert.match(conclusion(concluded({ outcome: { result: "time_limit" } })), /Final validation was not completed.*no new version/);
});

test("the existing dispatcher wakes at the deadline instead of its minute polling interval", async () => {
  const waiting = harness([loop({ conversation: "c9" }, { deadline: Date.now() / 1000 + 0.08, open_round: round("dispatched") })], { busy: true });
  waiting.options.onStop = () => waiting.driver.stop();
  const began = Date.now();
  waiting.driver.start();
  try {
    while (!waiting.calls.includes("stop round c9 round-1")) {
      assert.ok(Date.now() - began < 2000, "deadline was missed by the polling interval");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  } finally { waiting.driver.stop(); }
});

test("an older deadline projection cannot cancel an allowance the user has already extended", async () => {
  const stale = harness([loop({ conversation: "c9" }, { deadline: Date.now() / 1000 - 1, open_round: round("dispatched") })], {
    status: concluded({ state: "running", deadline: Date.now() / 1000 + 300, outcome: null }),
  });
  assert.equal(await stale.driver.stepOnce(), false);
  assert.deepEqual(stale.calls, []);
});

test("a running campaign gets its next round in a conversation of its own, with the round's brief", async () => {
  const { calls, driver } = harness([loop()]);
  assert.equal(await driver.stepOnce(), true);
  assert.deepEqual(calls, [
    "claim strategy-a",
    `create "Improving Momentum" ${RESEARCHER} project-1`,
    "attach strategy-a c9",
    `round c9 1 as ${RESEARCHER}: Round 1 of automatic research on "Momentum".`,
    "dispatched round-1",
  ], "the round shows its place in the campaign, not its number across campaigns");
});

test("the next campaign starts when the engine says one is due, and not otherwise", async () => {
  const due = harness([loop({ next: { due: true, why: "Newer data gives a test nothing has looked at" } }, null)]);
  assert.equal(await due.driver.stepOnce(), true);
  assert.deepEqual(due.calls, ["start strategy-a: Newer data gives a test nothing has looked at"]);
  const waiting = harness([loop({ next: { due: false, why: "A better version waits for your decision" } }, null)]);
  assert.equal(await waiting.driver.stepOnce(), false);
  assert.deepEqual(waiting.calls, []);
  const paused = harness([loop({}, { state: "paused" })]);
  assert.equal(await paused.driver.stepOnce(), false, "a paused campaign holds its next round");
  assert.deepEqual(paused.calls, []);
});

test("a finishing campaign is concluded and what its test showed reaches the conversation", async () => {
  const { calls, driver } = harness([loop({ conversation: "c9" }, { state: "finishing" })]);
  assert.equal(await driver.stepOnce(), true);
  assert.deepEqual(calls, [
    "conclude campaign-1",
    "note c9: Automatic research finished — no better configuration was found in the last 4 rounds, after 6 rounds and 46 backtests. Its best configuration, chosen by cross-validation on the search period, did not meet the final acceptance requirements on the test, 2026-05-06 to 2026-08-01: its excess return is not higher than the version in use. Nothing is proposed.",
  ]);
});

test("a question's search runs in a research conversation of its own and answers where it was asked", async () => {
  // Platform design §43.9: one search, entered from a question; it proposes nothing.
  const asked = { strategy: "line-0a1b", kind: "question" as const, origin: "c3", name: "Does combining momentum and low volatility beat either one alone?" };
  const dispatching = harness([loop(asked)]);
  assert.equal(await dispatching.driver.stepOnce(), true);
  assert.ok(dispatching.calls.includes(`create "Researching: ${asked.name}" ${RESEARCHER} project-1`), dispatching.calls.join("\n"));
  const found = concluded({ strategy: "line-0a1b", outcome: { result: "found", study: "study-9", run: "run-9", note: "Chosen by cross-validation on the search period: better than the baseline (Low volatility) in 3 of 3 blocks.", test: { window: ["2025-07-01", "2025-12-31"], in_use: {}, candidate: {} } } as never });
  const finishing = harness([loop({ ...asked, conversation: "c9" }, { state: "finishing" })], { concluded: found });
  assert.equal(await finishing.driver.stepOnce(), true);
  const [, here, there] = finishing.calls;
  assert.equal(finishing.calls[0], "conclude campaign-1");
  assert.match(here ?? "", /^note c9: .*better than the baseline on the test, 2025-07-01 to 2025-12-31.*Chosen by cross-validation.*keeping it as a strategy is yours to decide\.$/);
  assert.equal(there, here!.replace("note c9:", "note c3:"), "the conversation that asked hears the same answer");
  assert.match(conclusion(concluded({ strategy: "line-0a1b", outcome: { result: "nothing_qualified" } })), /No configuration beat the baseline consistently/);
});

test("a question's search that did not hold up on its test answers with every control's figures, the earlier looks and the luck", () => {
  const text = conclusion(
    concluded({
      strategy: "line-0a1b",
      earlier_looks: 1,
      reason: "No better configuration was found in the last 2 rounds",
      outcome: {
        result: "not_confirmed",
        against: "each control (Momentum alone and Low volatility alone)",
        reasons: ["Its after-cost return is not higher than Low volatility alone"],
        diagnostics: { trials: 28, pbo: 0.84, deflated_sharpe: 0.92, configurations: 27 },
        test: { window: ["2026-01-12", "2026-10-16"], baseline: "Momentum alone", candidate: { net_return: -0.128, max_drawdown: -0.206 }, in_use: { net_return: -0.174, max_drawdown: -0.23 }, controls: [{ name: "Low volatility alone", figures: { net_return: 0.049, max_drawdown: -0.089 }, confidence: 0.16 }] },
      } as never,
    }),
  );
  assert.match(text, /did not hold up on the test, 2026-01-12 to 2026-10-16: its after-cost return is not higher than Low volatility alone\./);
  assert.match(text, /After costs on the test: its best −12\.8% \(maximum drawdown −20\.6%\); Momentum alone −17\.4% \(maximum drawdown −23\.0%\); Low volatility alone \+4\.9% \(maximum drawdown −8\.9%\)\./);
  assert.match(text, /not a fresh test\. The probability that the search's choice was overfit is 84%\. So the search does not show a configuration better than each control \(Momentum alone and Low volatility alone\)\.$/);
  assert.doesNotMatch(text, /Nothing is proposed|acceptance requirements/, "a question proposes nothing to begin with");
});

test("a campaign that ends as its round is asked for is concluded on the next look, and one the engine stopped says so", async () => {
  const finishing = harness([loop({ conversation: "c9" })], { claimRefused: "campaign_finishing" });
  assert.equal(await finishing.driver.stepOnce(), true, "not an error: the next look concludes it");
  assert.deepEqual(finishing.calls, []);
  const stopped = harness([loop({ conversation: "c9" })], { claimRefused: "campaign_stopped", status: concluded({ state: "stopped", reason: "The version in use changed, so the campaign's comparison no longer stands", outcome: { result: "stopped", reasons: ["The version in use changed before its test"] } }) });
  assert.equal(await stopped.driver.stepOnce(), true);
  assert.deepEqual(stopped.calls, ["note c9: Automatic research stopped — the version in use changed, so the campaign's comparison no longer stands, after 6 rounds and 46 backtests. Completed evidence is preserved; no new version is proposed."]);
});

test("a conversation still at work keeps its next round for later", async () => {
  const { calls, driver } = harness([loop({ conversation: "c9" }, { open_round: round("open") })], { busy: true });
  assert.equal(await driver.stepOnce(), false);
  assert.deepEqual(calls, [], "nothing interrupted, nothing failed");
});

test("one strategy's trouble does not hold the ones after it", async () => {
  const { calls, driver } = harness([loop({ conversation: "c9" }, { open_round: round("open", { id: "round-x" }) }), loop({ strategy: "strategy-b", conversation: "c8" }, { open_round: round("running", { strategy: "strategy-b", study_id: "study-2", study_state: "completed" }) })], { briefFails: "round-x" });
  assert.equal(await driver.stepOnce(), true);
  assert.ok(calls.includes("settle round-1"), "the second strategy still settles");
});

test("an ended study settles its round, and the next waits until its report and the agent's conclusion are in", async () => {
  const lines = [loop({ conversation: "c9" }, { open_round: round("running", { study_id: "study-1", study_state: "completed" }) })];
  const ended = harness(lines, { report: { delivered: false, busy: false } });
  assert.equal(await ended.driver.stepOnce(), true);
  assert.deepEqual(ended.calls, ["settle round-1"], "settled at once; the platform's word waits for the report");
  lines[0] = loop({ conversation: "c9" });
  ended.calls.length = 0;
  assert.equal(await ended.driver.stepOnce(), false);
  assert.deepEqual(ended.calls, ["report? study-1"], "no next round before the report reaches the conversation");
  ended.options.report = { delivered: true, busy: true };
  assert.equal(await ended.driver.stepOnce(), false, "nor while the agent writes its conclusion");
  ended.options.report = { delivered: true, busy: false };
  ended.calls.length = 0;
  assert.equal(await ended.driver.stepOnce(), true);
  assert.deepEqual(ended.calls.slice(0, 3), ["report? study-1", "note c9: Round 1 measured 0 new configurations; none beat the campaign's best so far: Its maximum drawdown is worse than the version in use.", "claim strategy-a"], "report, conclusion, the platform's word, then the next round");
  const stuck = harness([loop({ conversation: "c9" }, { open_round: round("running", { study_id: "study-1", study_state: "completed" }) })], { report: { delivered: false, busy: false }, reportMs: 0 });
  await stuck.driver.stepOnce();
  assert.equal(await stuck.driver.stepOnce(), true, "a report that never comes holds the campaign only so long");
  const paused = harness([loop({ conversation: "c9" }, { open_round: round("running", { study_id: "study-1", study_state: "paused" }) })]);
  assert.equal(await paused.driver.stepOnce(), true);
  assert.deepEqual(paused.calls, ["stop study-1 failed"], "a study its agent left unfinished ends, then settles");
  const held = harness([loop({ conversation: "c9" }, { open_round: round("running", { study_id: "study-1", study_state: "paused" }) })], { held: true });
  assert.equal(await held.driver.stepOnce(), false);
  assert.deepEqual(held.calls, [], "a round whose unit the user paused waits for them, and is not failed (§223)");
  const running = harness([loop({ conversation: "c9" }, { open_round: round("running", { study_id: "study-1", study_state: "running" }) })]);
  assert.equal(await running.driver.stepOnce(), false);
  assert.deepEqual(running.calls, []);
});

test("an agent that stops without starting the study fails its round after the grace period", async () => {
  const working = harness([loop({ conversation: "c9" }, { open_round: round("dispatched") })], { busy: true });
  assert.equal(await working.driver.stepOnce(), false, "an agent still at work keeps its round");
  const idle = harness([loop({ conversation: "c9" }, { open_round: round("dispatched") })], { graceMs: 50 });
  assert.equal(await idle.driver.stepOnce(), false, "the first idle look starts the grace period");
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(await idle.driver.stepOnce(), true);
  assert.deepEqual(idle.calls, ["fail round-1: The executing agent stopped without starting the round's study"]);
  await idle.driver.stepOnce();
  assert.ok(idle.calls.some((call) => call.startsWith("note c9: Round 1 did not finish")), "a failed round has no report to wait for");
});

test("a round whose agent's model stopped answering fails at once, for that reason", async () => {
  const stalled = harness([loop({ conversation: "c9" }, { open_round: round("dispatched") })], { graceMs: 60_000, stalled: 'Codex CLI: network error: {"type":"error","message":"Reconnecting... 2/5 (stream disconnected before completion: invalid peer certificate: UnknownIssuer)"}' });
  assert.equal(await stalled.driver.stepOnce(), true, "no grace period: nothing will pick the round up");
  assert.deepEqual(stalled.calls, ["fail round-1: The executing agent's model did not answer: the model service could not be reached"]);
  // With nothing left queued, a turn that ended unanswered says so too, rather than "stopped without starting".
  const unanswered = harness([loop({ conversation: "c9" }, { open_round: round("dispatched") })], { graceMs: 60_000, failed: 'Codex CLI: network error: {"type":"turn.failed","error":{"message":"workspace routing discovery failed"}}' });
  assert.equal(await unanswered.driver.stepOnce(), true);
  assert.deepEqual(unanswered.calls, ["fail round-1: The executing agent's model did not answer: the model service could not be reached"]);
});

test("a round that cannot start fails and says why", async () => {
  const { calls, driver } = harness([loop()], { createFails: true });
  assert.equal(await driver.stepOnce(), false);
  assert.deepEqual(calls, ["claim strategy-a", `fail round-1: The round could not start: No agent ${RESEARCHER} on the roster`]);
});

test("the platform's words on a round and a campaign say what counted, in plain terms", () => {
  const cv = { blocks: [{}, {}, {}, {}], mean: 0.01, wins: 0.75, lower: 0.004 } as never;
  const improved = round("settled", { outcome: { result: "improved", tried: [{ scores: { "rules-1": { cv, constraints: [], qualified: true } } }, { scores: { "rules-1": { cv: null, constraints: ["It breaks the portfolio limits"], qualified: false } } }] as never } });
  assert.equal(verdict(improved), "Round 1 measured 2 new configurations and found the best so far in this campaign. It beat the version in use in 3 of 4 blocks of the search period. The test is looked at once, when the campaign finishes.");
  assert.equal(verdict(round("settled", { outcome: { result: "failed", reasons: ["The agent could not start its study"] } })), "Round 1 did not finish: The agent could not start its study.");
  assert.match(conclusion(concluded({ number: 2, reason: "Its budget of 120 backtests is spent", outcome: { result: "proposed", test: { window: ["2026-05-06", "2026-08-01"], in_use: {}, candidate: {} } } as never })), /^Automatic research \(campaign 2\) finished — its budget of 120 backtests is spent, .* better than the version in use on the test, 2026-05-06 to 2026-08-01, which nothing in the campaign saw, and was ahead in at least 90% of paired block resamples of the test returns\. It waits for your decision on the strategy's page\.$/);
  assert.match(conclusion(concluded({ outcome: { result: "nothing_qualified" } })), /this campaign did not run its final validation test\.$/);
});

test("the platform installs its Strategy Researcher once and updates only the versions it installed", async () => {
  const installs: [string, string | null][] = [];
  // Each asset's versions, newest first: what lineage says about who wrote them.
  const versions: Record<string, { version: string; parent: string | null; active: boolean; origin: { kind: string } }[]> = {};
  const engine = {
    assetLineage: async (id: string) => {
      if (!versions[id]) throw new EngineError("asset_missing", id, 404);
      return { versions: versions[id] };
    },
    installAsset: async (id: string, _asset: unknown, parent: string | null) => (installs.push([id, parent]), { version: "v2" }),
    setRole: async (node: string, _role: unknown, _reason: string, source: string) => (roles.push(`${node}:${source}`), {}),
  } as unknown as EngineClient;
  const roles: string[] = [];
  const playbook = playbookId(RESEARCHER);
  // Nothing there: the definition and its Playbook are both installed.
  await ensureResearcher(engine);
  // The platform's own versions are brought up to date.
  versions[RESEARCHER] = [{ version: "v1", parent: null, active: true, origin: { kind: "platform" } }];
  versions[playbook] = [{ version: "p1", parent: null, active: true, origin: { kind: "platform" } }];
  await ensureResearcher(engine);
  // The user's own versions are left alone.
  versions[RESEARCHER] = [{ version: "v1", parent: null, active: true, origin: { kind: "user" } }];
  versions[playbook] = [{ version: "p1", parent: null, active: true, origin: { kind: "user" } }];
  await ensureResearcher(engine);
  // A migration's version is its author's: one the user had made stays theirs, and a Playbook the migration made from
  // that definition's instructions is theirs too.
  versions[RESEARCHER] = [{ version: "v3", parent: "v2", active: true, origin: { kind: "migration" } }, { version: "v2", parent: null, active: false, origin: { kind: "user" } }];
  versions[playbook] = [{ version: "p3", parent: null, active: true, origin: { kind: "migration" } }];
  await ensureResearcher(engine);
  // After a migration of the platform's own definition, both are the platform's and both are updated.
  versions[RESEARCHER] = [{ version: "v5", parent: "v4", active: true, origin: { kind: "migration" } }, { version: "v4", parent: null, active: false, origin: { kind: "platform" } }];
  await ensureResearcher(engine);
  assert.deepEqual(installs, [[RESEARCHER, null], [playbook, null], [RESEARCHER, "v1"], [playbook, "p1"], [RESEARCHER, "v5"], [playbook, "p3"]], "installed, updated, left to the user's versions, and to a migration of the user's");
  assert.deepEqual(new Set(roles), new Set([`${RESEARCHER}:platform`]), "its role is offered as the platform's every time; the engine keeps one someone else set");
});


test("a question with earlier looks publishes only this campaign's skipped validation to both conversations", async () => {
  const campaign = concluded({ strategy: "line-0a1b", earlier_looks: 1, outcome: { result: "nothing_qualified" } });
  const owner = harness([loop({ strategy: "line-0a1b", kind: "question", origin: "c3", conversation: "c9" }, { state: "finishing" })], { concluded: campaign });
  assert.equal(await owner.driver.stepOnce(), true);
  assert.equal(owner.calls[0], "conclude campaign-1");
  const notes = owner.calls.slice(1);
  assert.equal(notes.length, 2);
  assert.match(notes[0]!, /^note c9: .*this campaign did not run its final validation test\.$/);
  assert.equal(notes[1], notes[0]!.replace("note c9:", "note c3:"));
  assert(!owner.calls.some(call => /^(?:start |claim |round )/.test(call)), "the completion owner must not dispatch more work");
  assert.equal(campaign.earlier_looks, 1, "publishing the result does not discard recorded exposure");
  assert.doesNotMatch(notes.join("\n"), /stays unseen|untouched|fresh test/);
});

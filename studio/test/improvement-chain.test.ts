// Automatic research end to end on the real engine (review round row 3): a campaign on an adopted strategy is started,
// the Studio dispatches its round to the researcher, the researcher drafts and starts the round's study, the study
// measures its starting point and a variant, the round settles, the campaign concludes with one look at its test,
// proposes the variant, and the user's adoption puts it in use. The data is the engine tests' market with a known
// answer (tests/test_improvement.py `planted`), so the outcome is a fact of the data, not of a stand-in; the models are
// scripted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { EngineProcess } from "../src/engine/process.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, type Fixture, openStudio, PROFILE, PROJECT, PYTHON, say, scriptedModels } from "./support.ts";

// The engine tests' own helpers lay the workspace down before the engine opens it: an earlier 100-day download, the
// strategy researched and adopted on it, and the newer data a refresh brought (260 days, the newest 86 the test).
const SEED = `
import json, sys
from pathlib import Path
sys.path[:0] = [str(Path.cwd()), str(Path.cwd() / "tests")]
import pytest
from raqs.app import App
from raqs.contracts import Candidate, Settings
from test_improvement import adopted, planted
from test_tracking import downloaded, source_with
from test_workspace import call
app = App(Path(sys.argv[1]), Settings(enabled=frozenset({"research", "optimization", "evolution", "collaboration", "model_training", "sealed_evaluation"})))
patch = pytest.MonkeyPatch()
frame, dates = planted(spread=0.002)
old = app.datasets.register(frame[frame.date <= dates[99]], downloaded(dates[99]))
source_with(frame, patch)
data = {"old": old, "dates": dates, "refresh": lambda through=dates[-1]: call(app, "data.refresh", {"dataset": app.datasets.latest(old["id"]), "end": through})}
strategy = adopted(app, data, Candidate(name="daily-causal", expression="$close/Ref($close,5)-1", top_k=2), max_weight=0.5)
print(json.dumps({"strategy": strategy, "version": app.tracking.basis(strategy)["version"]}))
patch.undo()
app.close()
`;

let fixture: Fixture;
let seeded: { strategy: string; version: string };
before(async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-studio-test-"));
  seeded = JSON.parse(execFileSync(PYTHON, ["-B", "-c", SEED, root], { cwd: PROJECT, env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" }, encoding: "utf8" }).trim().split("\n").at(-1)!);
  const engine = new EngineProcess({ python: PYTHON, projectDir: PROJECT, root, profile: PROFILE });
  await engine.start();
  fixture = { root, engine, async close() { await engine.stop(); await rm(root, { recursive: true, force: true }); } };
});
after(async () => {
  await fixture.close();
});

const systemText = (messages: readonly { role: string; sections?: Record<string, string> }[]) =>
  messages.filter((message) => message.role === "system").flatMap((message) => Object.values(message.sections ?? {})).join("\n");
const report = { verdict: "The 20-day lookback was measured beside the starting point.", findings: ["Both configurations measured over the round's data."], limitations: ["Scripted round on simulated data."], next_steps: [] };
const TWENTY = "$close/Ref($close,20)-1";

test("a campaign's round is dispatched, studied, settled and concluded; its proposal adopted is the version in use", { timeout: 600_000 }, async () => {
  const steps: string[] = [];
  let starting: JsonObject | undefined;
  const models = scriptedModels(({ messages, last, text }) => {
    const system = systemText(messages as never);
    if (system.includes("You run one admitted quantitative study")) {
      steps.push(`study ${last.role === "toolResult" ? last.toolName : last.role}`);
      if (last.role === "user") {
        // The round's request names its starting point: the version in use, run first.
        starting = JSON.parse(text.match(/"initial_candidate":\s*(\{[^{}]*\})/)?.[1] ?? "null") ?? { name: "daily-causal", expression: "$close/Ref($close,5)-1", top_k: 2 };
        return call("backtest_run", { candidate: starting! });
      }
      if (last.role === "toolResult" && last.toolName === "backtest_run" && steps.filter((step) => step === "study backtest_run").length === 1) {
        return call("backtest_run", { candidate: { ...starting, name: "daily-causal-20", expression: TWENTY } });
      }
      if (last.role === "toolResult" && last.toolName === "backtest_run" && steps.filter((step) => step === "study backtest_run").length === 2) {
        return call("backtest_run", { candidate: { ...starting, name: "daily-causal-rev5", expression: "-($close/Ref($close,5)-1)" } });
      }
      if (last.role === "toolResult" && last.toolName === "backtest_run") return call("study_finish", { summary: "Starting point, 20-day lookback, and reversal control measured.", evidence: [JSON.parse(text).artifact_id], report });
      return say("The study is finished.");
    }
    if (system.includes("You run the rounds of automatic research")) {
      steps.push(`researcher ${last.role === "toolResult" ? last.toolName : last.role}`);
      const round = text.match(/study_draft round="([^"]+)"/)?.[1];
      if (last.role === "user" && round) return call("study_draft", { round, objective: "Try a 20-day lookback against the 5-day version in use." });
      if (last.role === "toolResult" && last.toolName === "study_draft") return call("work_start", { title: "Round 1: a slower lookback", objective: "Measure a 20-day lookback against the version in use.", research: true, study_draft: JSON.parse(text).draft_id });
      return say("Round 1: the 20-day lookback was measured beside the version in use.");
    }
    return say("Noted.");
  });
  const studio = await openStudio(fixture, models, "improvement-chain");
  const status = () => studio.engine.improvementStatus(seeded.strategy);
  const stepUntil = async (done: () => Promise<boolean>, what: string, ms = 240_000) => {
    const deadline = Date.now() + ms;
    while (!(await done())) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}; steps: ${steps.join(", ")}`);
      await studio.improvement.stepOnce();
      await delay(25);
    }
  };
  try {
    const started = await studio.engine.startImprovement(seeded.strategy, { settings: { experiments: 20, round_experiments: 4, patience: 2, directions: ["signal"] }, changes: { drawdown_not_worse: false } });
    assert.equal(started.campaign?.state, "running");
    // The Studio dispatches the round to the researcher's conversation, which drafts and starts its study.
    await stepUntil(async () => (await status()).conversation !== null, "the round's dispatch");
    await stepUntil(async () => (await status()).campaign?.rounds.some((round) => round.state === "settled") ?? false, "the round to settle");
    const settled = (await status()).campaign!;
    assert.ok(settled.leaders.some((leader) => leader.qualified), "the 20-day variant beats the version in use across the search period");
    // The user finishes the campaign; the Studio concludes it with its one look at the test.
    await studio.engine.finishImprovement(seeded.strategy);
    await stepUntil(async () => !(await status()).campaign || ["done", "stopped"].includes((await status()).campaign!.state), "the conclusion");
    // The finished campaign stays the strategy's current one, with its outcome.
    const concluded = (await status()).campaign!;
    assert.equal(concluded.state, "done");
    const outcome = concluded.outcome as JsonObject & { result: string; proposal_id: string; test: { confidence: number } };
    assert.equal(outcome.result, "proposed", JSON.stringify(outcome).slice(0, 600));
    assert.ok(outcome.test.confidence >= 0.9);
    assert.equal((await status()).next.why, "A better version waits for your decision");
    // The user adopts it: the version tracking follows is the 20-day one.
    const review = await studio.engine.reviewProposal(outcome.proposal_id, { reviewer: "the user", findings: [{ aspect: "evidence", verdict: "fits" }], passed: true });
    await studio.engine.decideProposal(outcome.proposal_id, review, true);
    const tracked = (await studio.engine.strategiesTracking()).find((item) => (item as JsonObject).strategy === seeded.strategy) as JsonObject & { version: string };
    assert.ok(tracked && tracked.version !== seeded.version, "a new version is in use");
    assert.notEqual((await status()).next.why, "A better version waits for your decision");
    assert.ok(steps.includes("researcher study_draft") && steps.includes("study study_finish"), steps.join(", "));
  } finally {
    await studio.close();
  }
});

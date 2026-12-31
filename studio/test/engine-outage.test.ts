// R5 (B07b): the engine dies while a study's backtest runs, and is restarted by its supervisor. What the study unit is
// told, whether its next model call goes through once the engine is back, and whether the study then carries on.
import assert from "node:assert/strict";
import type { ChildProcess } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

test("a study whose engine dies mid-backtest is told so, and carries on once the engine is back (R5)", async () => {
  const fixture = await startEngine();
  const candidate = { name: "causal baseline", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "outage-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 3 } }, { kind: "workspace" }, "outage-draft", {}) as JsonObject;
  const seen: { tool: string; error: boolean; text: string }[] = [];
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    if (!JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) return say("Report received.");
    if (last.role === "user") return call("backtest_run", { candidate });
    if (last.role === "toolResult" && last.toolName === "backtest_run") {
      seen.push({ tool: "backtest_run", error: Boolean(last.isError), text: text.slice(0, 400) });
      // Interrupted: run it again; measured: finish.
      if (last.isError) return call("backtest_run", { candidate });
      return call("study_finish", { summary: "One baseline measured.", evidence: [JSON.parse(text).artifact_id], report: { verdict: "Measured.", findings: ["Measured."], limitations: ["Simulated."], next_steps: [] } });
    }
    return say("Done.");
  }), "engine-outage");
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "outage-baseline", { title: "Baseline", mode: "research", objective: "Measure one baseline.", study_request: draft.request as JsonObject, budget: { wall_seconds: 600 } }, BG);
    // Kill the engine once the backtest is running; its supervisor starts it again.
    const runs = (status: string) => {
      const db = new DatabaseSync(join(fixture.root, "research.sqlite"), { readOnly: true });
      try { return (db.prepare("SELECT id FROM runs WHERE status=?").all(status) as { id: string }[]).map((row) => row.id); } finally { db.close(); }
    };
    for (let i = 0; i < 2400 && runs("running").length === 0; i++) await delay(25);
    const [interrupted] = runs("running");
    assert.ok(interrupted, "the backtest started");
    (fixture.engine as unknown as { child: ChildProcess }).child.kill("SIGKILL");
    const status = async () => (await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[unit.name]?.status;
    for (let i = 0; i < 2400 && (await status()) === "running"; i++) await delay(50);
    assert.equal(await status(), "done", "the unit carries on once the engine is back, instead of waiting for ever");
    assert.equal(seen.length, 2);
    assert.ok(seen[0]!.error && /engine_restarted: The engine stopped while this call ran and is starting again/.test(seen[0]!.text), "the interrupted call says what happened");
    assert.ok(!seen[1]!.error, "and the same call, made again, measures");
    assert.equal(JSON.parse(seen[1]!.text.slice(0, seen[1]!.text.indexOf(',"artifact_id"')) + "}").run_id, interrupted, "the repeated measurement is the same run");
    assert.deepEqual(runs("running"), [], "nothing is left running");
    assert.equal((await studio.engine.study(unit.studyId!)).state, "completed");
  } finally {
    await studio.close();
    await fixture.close();
  }
});

// Real Studio assembly, engine readers and helper execution; the scripted model makes the call edges explicit.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExecutionSnapshot } from "../src/agent/documents.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, openStudio, say, scriptedModels, startEngine } from "./support.ts";

test("a trial reads the candidate package and runs its helper through normal mounts without adopting it or recording real use", async () => {
  const fixture = await startEngine();
  const observed: string[] = [];
  const models = scriptedModels(({ last, text }) => {
    if (last.role === "user") return call("memory_list", { scope: "organization" });
    if (last.role === "toolResult") {
      observed.push(text);
      if (last.isError) return say(`ERROR: ${text}`);
      if (last.toolName === "memory_list") return call("skill_read", { skill: "skill-coverage" });
      const result = JSON.parse(text);
      if (last.toolName === "skill_read" && result.part === "SKILL.md") return call("skill_read", { skill: "skill-coverage", part: "references/coverage.txt" });
      if (last.toolName === "skill_read") return call("skill_run", { skill: "skill-coverage", script: "scripts/format.py", input: result.text });
      if (last.toolName === "skill_run") return say(result.output);
    }
    return say("No result.");
  });
  const studio = await openStudio(fixture, models, "replay-assembly");
  try {
    const asset = (coverage: string): JsonObject => ({ kind: "skill", name: "Report coverage", scope: "report reading coverage", content: { instructions: "Read references/coverage.txt and run scripts/format.py with its content. Preserve the coverage denominator.", references: [{ path: "coverage.txt", text: coverage }], scripts: [{ path: "format.py", text: "import sys\nprint('Coverage: ' + sys.stdin.read())\n" }] } });
    const auditScope = { scope: "organization", owner: "", kind: "fact", source: { conversation: "test" } };
    const originalScope = "Count ten selected positions for this audit.";
    await studio.engine.saveMemory({ ...auditScope, text: originalScope });
    const first = await studio.engine.proposeBuild({ build_id: "build-assembly", asset_id: "skill-coverage", asset: asset("10 of 10"), record: { fixture: true }, rationale: "Original package for assembly test", parent_version: null });
    const review = await studio.engine.reviewProposal(first.proposal_id, { reviewer: "test", passed: true, findings: [{ checked: "fixture package" }] });
    await studio.engine.decideProposal(first.proposal_id, review, true);
    const active = (await studio.engine.assets("skill")).find((item) => item.id === "skill-coverage")!;
    const changed = await studio.engine.proposeBuild({ build_id: "build-assembly-revision", asset_id: "skill-coverage", asset: asset("7 of 10; 3 unknown"), record: { fixture: true }, rationale: "Preserve uncovered claims", parent_version: active.version });
    const candidate = (await studio.engine.proposals("draft")).find((item) => item.id === changed.proposal_id)!;
    const catalog = await studio.engine.trial([], {});
    const preview = await studio.engine.trial([], { "skill-coverage": active.version }, catalog);
    await studio.engine.saveMemory({ ...auditScope, text: "Confirm all prices with the supplemental provider." });
    const execution: ExecutionSnapshot = { model: { provider: "faux", modelId: "faux-1" }, thinking: "off", instructions: "Use the mounted report coverage package and its audit scope.", extensions: studio.extensions.agent({ capabilities: ["research"] }, "unit", false).map((item) => item.name), binding: { kind: "workspace", node: "research-assistant", preview, mounts: [`skill-coverage@${active.version}`], toolsOff: [] } };
    const { sandbox } = studio.replays(undefined, false);
    const baseline = await sandbox(execution, "Read the report coverage.");
    const trial = await sandbox(execution, "Read the report coverage.", candidate);
    assert.ok(baseline && trial, `both arms complete using the frozen replay reader: ${JSON.stringify({ baseline: baseline?.answer, trial: trial?.answer, observed })}`);
    assert.match(baseline.answer, /Coverage: 10 of 10/);
    assert.match(trial.answer, /Coverage: 7 of 10; 3 unknown/);
    assert.ok(trial.reads.includes(`skill-coverage@${candidate.candidate_version}`));
    assert.match(baseline.process, /Count ten selected positions for this audit/);
    assert.match(trial.process, /Count ten selected positions for this audit/);
    assert.doesNotMatch(trial.process, /supplemental provider/);
    assert.ok(observed.some((text) => text.includes('"part":"references/coverage.txt"') && text.includes("7 of 10")));
    assert.equal(trial.limited, false);
    assert.equal((await studio.engine.assets("skill")).find((item) => item.id === "skill-coverage")!.version, active.version);
    await studio.extensions.facts.flush();
    assert.deepEqual((await studio.engine.workFactsOf("skill-coverage")).roots, { loaded: 0, listed: 0, read: 0 });
  } finally { await studio.close(); await fixture.close(); }
});

// A finished study can inspect its own evidence and revise the report; neither tool exposure nor execution reopens it.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { readWorkResultPublication, WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { call, calls, type Fixture, openStudio, say, scriptedModels, startEngine, transcript } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

test("a follow-up audits existing fills and updates a completed report without another experiment", async () => {
  const workSeconds = 300;
  const candidate = { name: "causal baseline", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "finished-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 1 } }, { kind: "workspace" }, "finished-draft", {}) as JsonObject;
  let artifact = "";
  let auditRef = "";
  let inspected = false;
  let revisedOnce = false;
  const report = (verdict: string) => ({ verdict, findings: [verdict], limitations: ["Simulated control test only."], next_steps: [] });
  // `scope` is what the study may use, offered or named in its catalog (§63): a tool kept from it is in neither.
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text, scope: tools }) => {
    if (!JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) return say("Report received.");
    if (last.role === "user" && text.includes("Inspect existing charges")) {
      assert.ok(tools.includes("account_audit") && tools.includes("artifact_read") && tools.includes("study_revise_report"));
      assert.ok(!tools.includes("backtest_run") && !tools.includes("assets_propose") && !tools.includes("study_finish"));
      return call("account_audit", { artifact_id: artifact });
    }
    if (last.role === "user") return call("backtest_run", { candidate });
    if (last.role === "toolResult" && last.toolName === "backtest_run") {
      artifact = JSON.parse(text).artifact_id;
      return call("study_finish", { summary: "One baseline measured.", evidence: [artifact], report: report("Baseline measured.") });
    }
    if (last.role === "toolResult" && last.toolName === "study_finish") {
      // The turn that finished it: the report is final, nothing invites a revision (finding 117).
      assert.ok(!last.isError, text);
      assert.ok(!tools.includes("study_revise_report") && !tools.includes("account_audit") && !tools.includes("study_finish"), tools.join(", "));
      assert.match(JSON.stringify(messages.filter((m) => m.role === "system")), /its report is final: answer in one or two lines and end your turn/);
      return say("One baseline measured; the report is filed.");
    }
    if (last.role === "toolResult" && last.toolName === "study_revise_report") {
      // Sent back once, revised once: the revision is not offered again for the same message.
      assert.ok(!last.isError, text);
      assert.ok(!tools.includes("study_revise_report") && tools.includes("account_audit"), tools.join(", "));
      revisedOnce = true;
      return say("Existing charges reconciled; the report is revised.");
    }
    if (last.role === "toolResult" && last.toolName === "account_audit") {
      assert.ok(!last.isError, text);
      const audit = JSON.parse(text);
      assert.ok(audit.numeric_checks_passed);
      assert.ok(audit.recomputed.cash_cost_components.commission > 0);
      auditRef = audit.evidence_ref;
      inspected = true;
      return call("study_revise_report", { reason: "Verified costs from the existing fills; no new experiment.", report: report("Existing charges reconciled."), evidence: [auditRef] });
    }
    return say("Existing evidence is retained.");
  }), "finished-study");
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "one-baseline", { title: "One baseline", mode: "research", objective: "Measure one baseline, then finish without a sealed nomination.", study_request: draft.request as JsonObject, budget: { wall_seconds: workSeconds } }, BG);
    const settled = async () => {
      // Await the declared assignment deadline, not an unrelated 60-second test timeout during a valid worker run.
      const until = Date.now() + (workSeconds + 10) * 1000;
      while ((await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[unit.name]?.status !== "done") {
        const current = (await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[unit.name];
        if (current?.status !== "running" || Date.now() >= until) {
          const worker = (await studio.harness.conversation(conversationId(unit.conversation)!, BG))!;
          assert.fail(`Study/follow-up did not finish: ${JSON.stringify(current)}\n${transcript((await worker.context(BG)).messages).slice(-6000)}`);
        }
        await delay(20);
      }
    };
    await settled();
    const first = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[unit.name]!;
    const firstEntry = first.resultRef!.entry;
    const firstPublication = await readWorkResultPublication(studio.harness, created.id, firstEntry, unit.name, BG);
    assert.equal(firstPublication.status, "done");
    assert.equal(firstPublication.text, "One baseline measured; the report is filed.");
    await studio.extensions.work.send(studio.harness, parent, unit.name, "Inspect existing charges and revise the report; run no new experiment.", false, BG);
    await settled();
    const revised = (await studio.harness.snapshot(WorkDoc, parent.id, BG))!.units[unit.name]!;
    assert.notEqual(revised.resultRef!.entry, firstEntry);
    assert.equal((await readWorkResultPublication(studio.harness, created.id, revised.resultRef!.entry, unit.name, BG)).text, "Existing charges reconciled; the report is revised.");
    assert.deepEqual(await readWorkResultPublication(studio.harness, created.id, firstEntry, unit.name, BG), firstPublication, "a later study report does not replace its previously published result");
    assert.ok(inspected && revisedOnce);
    const ended = await studio.engine.study(unit.studyId!);
    assert.equal(ended.state, "completed");
    assert.equal(ended.experiments, 1);
    assert.equal((ended.answer?.report as JsonObject)?.verdict, "Existing charges reconciled.");
    assert.ok(Array.isArray(ended.answer?.report_history) && ended.answer.report_history.length > 0);
    assert.deepEqual(ended.answer?.evidence_refs, [artifact, auditRef], "the original and new audit remain reachable from the report");
    await assert.rejects(studio.engine.call("backtest.run", { candidate }, { kind: "study", study_id: unit.studyId! }, "forbidden-new-run", {}), /Study is completed/);
  } finally { await studio.close(); }
});

test("a finished study that loads the revision in the turn that finished it is refused at the call (117 under tiered tools)", async () => {
  const candidate = { name: "causal baseline", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "finished-load-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline, then try to revise it at once.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 1 } }, { kind: "workspace" }, "finished-load-draft", {}) as JsonObject;
  let refused = "";
  const steps: string[] = [];
  const report = (verdict: string) => ({ verdict, findings: [verdict], limitations: ["Simulated control test only."], next_steps: [] });
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    if (!JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) return say("Report received.");
    steps.push(last.role === "toolResult" ? `${last.toolName}${last.isError ? "!" : ""}: ${text.slice(0, 80)}` : `${last.role}: ${text.slice(0, 60)}`);
    if (last.role === "user") return call("backtest_run", { candidate });
    if (last.role === "toolResult" && last.toolName === "backtest_run") return call("study_finish", { summary: "One baseline measured.", evidence: [JSON.parse(text).artifact_id], report: report("Baseline measured.") });
    // The model loads the revision anyway, then calls it.
    if (last.role === "toolResult" && last.toolName === "study_finish") return call("find", { query: "study_revise_report" });
    if (last.role === "toolResult" && last.toolName === "find") return call("study_revise_report", { reason: "Again.", report: report("Revised in the same turn.") });
    if (last.role === "toolResult" && last.toolName === "study_revise_report") {
      refused = last.isError ? text : "";
      return say("Done.");
    }
    return say("Done.");
  }), "finished-load");
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "revise-at-once", { title: "One baseline, revised at once", mode: "research", objective: "Measure one baseline, then try to revise it at once.", study_request: draft.request as JsonObject }, BG);
    for (let tries = 0; tries < 600 && (await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[unit.name]?.status !== "done"; tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    assert.match(refused, /its report is final: answer in one or two lines and end your turn/, steps.join("\n"));
    const ended = await studio.engine.study(unit.studyId!);
    assert.equal((ended.answer?.report as JsonObject)?.verdict, "Baseline measured.", "the report is as finished");
  } finally { await studio.close(); }
});

test("a study is not finished in a message where another call failed; the next message may finish it", async () => {
  // G2-direct on r43: a Playbook proposal refused for its arguments, with study_finish in the same message, so the study
  // ended having proposed nothing.
  const candidate = { name: "causal baseline", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "finish-beside-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline and finish beside a failed call.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 1 } }, { kind: "workspace" }, "finish-beside-draft", {}) as JsonObject;
  const finishes: string[] = [];
  let artifact = "";
  const report = (verdict: string) => ({ verdict, findings: [verdict], limitations: ["Simulated control test only."], next_steps: [] });
  const finish = (verdict: string) => ["study_finish", { summary: "One baseline measured.", evidence: [artifact], report: report(verdict) }] as [string, JsonObject];
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    if (!JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) return say("Report received.");
    if (last.role === "user") return call("backtest_run", { candidate });
    if (last.role === "toolResult" && last.toolName === "backtest_run") {
      artifact = JSON.parse(text).artifact_id;
      // A read of evidence that does not exist fails, and the finish beside it is held.
      return calls(["artifact_read", { artifact_id: "art-000000000000000000000000" }], finish("Finished beside a failed read."));
    }
    if (last.role === "toolResult" && last.toolName === "study_finish") {
      finishes.push(last.isError ? `refused: ${text}` : "finished");
      return finishes.length === 1 ? calls(finish("Finished on its own.")) : say("Done.");
    }
    return say("Done.");
  }), "finish-beside");
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "finish-beside", { title: "One baseline, finished beside a failed call", mode: "research", objective: "Measure one baseline and finish beside a failed call.", study_request: draft.request as JsonObject }, BG);
    for (let tries = 0; tries < 600 && (await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[unit.name]?.status !== "done"; tries++) await delay(50);
    await studio.harness.waitForIdle(BG);
    assert.match(finishes[0] ?? "", /refused: [\s\S]*artifact_read failed in this same message, so the study is not finished/, finishes.join("\n"));
    assert.equal(finishes[1], "finished");
    const ended = await studio.engine.study(unit.studyId!);
    assert.equal((ended.answer?.report as JsonObject)?.verdict, "Finished on its own.");
  } finally { await studio.close(); }
});

for (const ending of ["failed", "budget_exhausted"] as const) {
  test(`inspecting a ${ending} study does not trigger attempts to finish it again`, async () => {
    const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, `${ending}-data`, {}) as JsonObject;
    const draft = await fixture.engine.client.call("study.draft", { objective: "Inspect bounded data.", dataset: data.id!, auto_fields: [] }, { kind: "workspace" }, `${ending}-draft`, {}) as JsonObject;
    const started = Promise.withResolvers<string>();
    let followup = false;
    let requests = 0;
    const studio = await openStudio(fixture, scriptedModels(async ({ messages, last, text, tools }) => {
      if (!JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) return say("Failure retained.");
      requests += 1;
      const id = await started.promise;
      if (!followup) {
        await fixture.engine.client.stop(id, ending, "Controlled terminal outcome.");
        return say("The study ended without a completed result.");
      }
      assert.ok(tools.includes("data_describe"));
      assert.ok(!tools.includes("study_finish") && !tools.includes("study_revise_report") && !tools.includes("backtest_run"));
      if (last.role === "user") return call("data_describe", {});
      assert.equal(last.role, "toolResult");
      assert.ok(!("isError" in last) || !last.isError, text);
      return say("Frozen inputs remain readable; the original failure is unchanged.");
    }), `inspect-${ending}`);
    try {
      const parent = await studio.conversations.conversation((await studio.conversations.create()).id);
      const unit = await studio.extensions.work.start(studio.harness, parent, `inspect-${ending}`, { title: "Inspect retained evidence", mode: "research", objective: "Inspect bounded data.", study_request: draft.request as JsonObject }, BG);
      started.resolve(unit.studyId!);
      const settled = async () => {
        const until = Date.now() + 30_000;
        while ((await studio.harness.snapshot(WorkDoc, parent.id, BG))?.units[unit.name]?.status === "running") {
          assert.ok(Date.now() < until, "inspection did not settle");
          await delay(20);
        }
      };
      await settled();
      assert.equal(requests, 1, "terminal failure must not prompt another finish");
      followup = true;
      await studio.extensions.work.send(studio.harness, parent, unit.name, "Inspect the frozen inputs and explain the retained failure.", false, BG);
      await settled();
      assert.equal(requests, 3, "one inspection call and its answer, without a finish nudge");
      const record = await studio.engine.study(unit.studyId!);
      assert.equal(record.state, ending);
      assert.equal(record.experiments, 0);
    } finally { await studio.close(); }
  });
}

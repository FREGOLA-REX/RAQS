import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai/utils/transcript";
import { conversationId } from "../src/agent/documents.ts";
import { planAllows } from "../src/agent/modes.ts";
import { HELPERS } from "../src/agent/subagents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => {
  fixture = await startEngine();
});
after(async () => {
  await fixture.close();
});

test("analytical_query defaults to on for authorized roles, stays excluded from workspace-bound helpers, and leaves zero footprint when off", async () => {
  assert.equal(planAllows("analytical_query"), true);
  assert.equal(HELPERS.evidence_reader.tools.includes("analytical_query"), false);

  let defaultSeenTools: string[] = [];
  let helperSeenTools: string[] | undefined;
  const defaultModels = scriptedModels((req) => {
    const sys = getCurrentSystemPrompt(req.messages) ?? "";
    if (sys.includes("You read research evidence")) {
      helperSeenTools = req.tools;
      return say("Helper inspected existing evidence without analytical_query.");
    }
    defaultSeenTools = req.tools;
    if (req.last.role === "user") {
      return call("subagent", { helper: "evidence_reader", task: "Check available evidence reading tools." });
    }
    return say("Default analytical on and helper isolation verified.");
  });
  const defaultStudio = await openStudio(fixture, defaultModels, "analytical-default-on");
  try {
    assert.equal(defaultStudio.runtime.value("analytical_query"), "on");
    const { id } = await defaultStudio.conversations.create("Analytical Default On");
    await defaultStudio.conversations.send(id, "Verify default analytical_query and helper isolation");
    await defaultStudio.harness.waitForIdle(BG);
    assert.ok(defaultSeenTools.includes("analytical_query"), `Expected analytical_query resident by default; got: ${defaultSeenTools.join(",")}`);
    assert.ok(helperSeenTools, "Expected evidence_reader helper to run");
    assert.equal(helperSeenTools.includes("analytical_query"), false, `Helper must NOT receive analytical_query; got: ${helperSeenTools.join(",")}`);
  } finally {
    await defaultStudio.close();
  }

  let offSeenTools: string[] = [];
  const offModels = scriptedModels((req) => {
    offSeenTools = req.tools;
    return say("Explicit analytical off check.");
  });
  const offStudio = await openStudio(fixture, offModels, "analytical-explicit-off", {
    switches: { analytical_query: "off" },
  });
  try {
    assert.equal(offStudio.runtime.value("analytical_query"), "off");
    const { id } = await offStudio.conversations.create("Analytical Explicit Off");
    await offStudio.conversations.send(id, "Hello");
    await offStudio.harness.waitForIdle(BG);
    assert(!offSeenTools.includes("analytical_query"), `Expected 0 analytical_query when off; got: ${offSeenTools.join(",")}`);
    const conv = (await offStudio.harness.conversation(conversationId(id)!, BG))!;
    const view = await conv.context(BG);
    assert(!JSON.stringify(view.messages).includes("analytical_query"), "Deferred catalog must not mention analytical_query when off");
  } finally {
    await offStudio.close();
  }
});

test("default analytical_query=on runs read-only DuckDB SQL in Workspace and enforces BindingDoc Study ScopeFilter with clean study completion", async () => {
  let datasetId = "";
  let workspaceMaxDate = "";
  let studyQueryResult: Record<string, unknown> | undefined;
  let studyJoinResult: Record<string, unknown> | undefined;
  let studyDropError = "";
  let studyBacktestArt = "";
  let studyStep = 0;

  const onModels = scriptedModels((req) => {
    const isStudy = req.tools.includes("study_finish");

    if (isStudy) {
      if (req.last.role === "toolResult" && req.last.toolName === "analytical_query") {
        if (req.last.isError) {
          studyDropError = req.text;
        } else {
          const parsed = JSON.parse(req.text) as Record<string, unknown>;
          if (studyStep === 1) studyQueryResult = parsed;
          else if (studyStep === 4) studyJoinResult = parsed;
        }
      }
      if (req.last.role === "toolResult" && req.last.toolName === "backtest_run" && !req.last.isError) {
        studyBacktestArt = (JSON.parse(req.text) as { artifact_id: string }).artifact_id;
      }

      studyStep += 1;
      if (studyStep === 1) {
        // 1. Inside Study: query bars max date WITHOUT passing study_id (tool reads immutable BindingDoc!).
        return call("analytical_query", {
          sql: "SELECT MAX(date) AS max_d, COUNT(DISTINCT date) AS n_days FROM bars",
        });
      }
      if (studyStep === 2) {
        // 2. Verify mutating SQL is refused inside Study too.
        return call("analytical_query", { sql: "DROP TABLE bars" });
      }
      if (studyStep === 3) {
        // 3. Run a real search backtest inside Study.
        return call("backtest_run", {
          candidate: { name: "mom5", expression: "$close/Ref($close,5)-1", top_k: 2, rebalance_every: 5 },
        });
      }
      if (studyStep === 4) {
        // 4. Join Study's own search fills with pre-filtered bars via include_dataset=true.
        return call("analytical_query", {
          artifact_id: studyBacktestArt,
          include_dataset: true,
          sql: "SELECT COUNT(*) AS n_joined, MAX(b.date) AS max_bar_date, SUM(f.fee) AS total_fee FROM fills f JOIN bars b ON f.date = b.date AND f.instrument = b.instrument",
        });
      }
      if (studyStep === 5) {
        return call("study_finish", {
          summary: `Verified Study analytical SQL through ${String(studyQueryResult?.through ?? "")}.`,
          evidence: [studyBacktestArt],
          report: {
            verdict: `Analytical SQL stayed strictly inside the search window through ${String(studyQueryResult?.through ?? "")}.`,
            findings: [
              `Search-window bars terminated on or before ${String(studyQueryResult?.through ?? "")}, strictly prior to the full workspace snapshot.`,
              `Mutating SQL was rejected as read-only, and fills joined cleanly against search-window bars.`,
            ],
            limitations: ["Synthetic example dataset used for contract verification."],
            next_steps: [],
          },
        });
      }
      return say("Study complete.");
    }

    // Copilot (Workspace) flow: prepare dataset -> query full bars in Workspace -> draft study -> start research study.
    if (req.last.role === "user" && !req.text.includes("[Work unit")) {
      assert.ok(req.tools.includes("analytical_query"), `Expected analytical_query resident when on; got: ${req.tools.join(",")}`);
      return call("data_prepare_example", {});
    }
    if (req.last.role === "toolResult" && req.last.toolName === "data_prepare_example") {
      datasetId = (JSON.parse(req.text) as { id: string }).id;
      return call("analytical_query", {
        dataset_id: datasetId,
        sql: "SELECT MAX(date) AS max_d, COUNT(DISTINCT date) AS n_days FROM bars",
      });
    }
    if (req.last.role === "toolResult" && req.last.toolName === "analytical_query") {
      const parsed = JSON.parse(req.text) as { scope: string; rows: { max_d: string; n_days: number }[] };
      assert.equal(parsed.scope, "workspace");
      workspaceMaxDate = parsed.rows[0]!.max_d;
      return call("study_draft", {
        objective: "Verify analytical_query Study ScopeFilter isolation.",
        dataset: datasetId,
        auto_fields: [],
        budget: { experiments: 2 },
      });
    }
    if (req.last.role === "toolResult" && req.last.toolName === "study_draft") {
      const draftId = (JSON.parse(req.text) as { draft_id: string }).draft_id;
      return call("work_start", {
        title: "Analytical Scope Study",
        research: true,
        objective: "Check analytical_query under Study ScopeFilter.",
        study_draft: draftId,
      });
    }
    return say(`All verified: workspace max_d=${workspaceMaxDate}.`);
  });

  const onStudio = await openStudio(fixture, onModels, "analytical-on");
  try {
    assert.equal(onStudio.runtime.value("analytical_query"), "on");
    const { id } = await onStudio.conversations.create("Analytical On ScopeFilter");
    await onStudio.conversations.send(id, "Run workspace and study analytical checks");

    // Wait for spawned Research Study unit and copilot to settle.
    const deadline = Date.now() + 30_000;
    let settledUnits: { status: string }[] = [];
    while (Date.now() < deadline) {
      await onStudio.harness.waitForIdle(BG);
      const work = await onStudio.harness.snapshot(WorkDoc, conversationId(id)!, BG);
      settledUnits = Object.values(work?.units ?? {});
      if (settledUnits.length > 0 && settledUnits.every((u) => u.status === "done" || u.status === "failed")) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    await onStudio.harness.waitForIdle(BG);

    assert.equal(settledUnits.length, 1, "Expected exactly one spawned Research Study unit");
    assert.equal(settledUnits[0]!.status, "done", `Expected Research Study to complete cleanly as done; got: ${settledUnits[0]!.status}`);

    assert.ok(workspaceMaxDate, "Workspace analytical_query must return full dataset max date");
    assert.ok(studyQueryResult, "Study analytical_query must have executed");
    assert.equal(studyQueryResult.scope, "study_search");
    const through = String(studyQueryResult.through);
    const studyRow = (studyQueryResult.rows as { max_d: string; n_days: number }[])[0]!;
    assert.ok(studyRow.max_d <= through, `Study max_d (${studyRow.max_d}) must be <= search_end (${through})`);
    assert.ok(
      studyRow.max_d < workspaceMaxDate,
      `Study max_d (${studyRow.max_d}) must be strictly earlier than Workspace full max_d (${workspaceMaxDate}) — zero accept holdout leakage!`,
    );

    assert.match(studyDropError, /analytical_sql_readonly|Only SELECT or WITH/i);

    assert.ok(studyJoinResult, "Study fills JOIN bars analytical_query must succeed");
    assert.equal(studyJoinResult.scope, "study_search");
    const joinRow = (studyJoinResult.rows as { n_joined: number; max_bar_date: string; total_fee: number }[])[0]!;
    assert.ok(joinRow.n_joined > 0, "Expected non-empty joined fills");
    assert.ok(joinRow.max_bar_date <= through, `Joined bars max date (${joinRow.max_bar_date}) must be <= search_end (${through})`);
  } finally {
    await onStudio.close();
  }
});

// A run's records as a file the platform writes (platform design §62): the conversation's agent exports them and
// submits the file, and a Work exports them in its own folder and returns the file (§203.1); the rows are the engine's
// own either way. A study unit, which writes no files, is not offered the export.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { conversationId } from "../src/agent/documents.ts";
import { WorkDoc } from "../src/agent/work.ts";
import type { JsonObject } from "../src/engine/client.ts";
import { FileHistoryDoc } from "../src/workspace/files.ts";
import { call, type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

test("the daily account of a study's backtest is exported as the platform recorded it and delivered as the agent's file", async () => {
  const candidate = { name: "five-day momentum", expression: "$close/Ref($close,5)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "export-data", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 1 } }, { kind: "workspace" }, "export-draft", {}) as JsonObject;
  let run = "";
  let unitTools: string[] = [];
  let exported = "";
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text, tools }) => {
    if (JSON.stringify(messages.filter((m) => m.role === "system")).includes("You run one admitted quantitative study")) {
      unitTools = tools;
      if (last.role === "user") return call("backtest_run", { candidate });
      if (last.role === "toolResult" && last.toolName === "backtest_run") {
        run = JSON.parse(text).run_id;
        return call("study_finish", { summary: "One baseline measured.", evidence: [JSON.parse(text).artifact_id], report: { verdict: "Measured.", findings: ["Measured."], limitations: ["Simulated data."], next_steps: [] } });
      }
      return say("Done.");
    }
    if (last.role === "user" && text.startsWith("Export")) return call("records_export", { result: run, records: "equity" });
    if (last.role === "toolResult" && last.toolName === "records_export") {
      assert.ok(!last.isError, text);
      exported = /"workspace_path":"([^"]+)"/.exec(text)![1]!;
      return call("output_submit", { title: "Daily account", file: exported });
    }
    if (last.role === "toolResult" && last.toolName === "output_submit") return say("The daily account is in your Artifacts as a CSV.");
    return say("Noted.");
  }), "records-export");
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "baseline", { title: "One baseline", mode: "research", objective: "Measure one baseline.", study_request: draft.request as JsonObject }, BG);
    for (let tries = 0; tries < 600 && (await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[unit.name]?.status !== "done"; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    await studio.harness.waitForIdle(BG);
    assert.ok(run.startsWith("run-"), "the study ran its backtest");
    assert.ok(!unitTools.includes("records_export"), "a study unit writes no files, so it is not offered the export");

    await studio.conversations.send(created.id, "Export the daily account of that study as a CSV file I can keep.");
    await studio.harness.waitForIdle(BG);
    const engine = await fixture.engine.client.resultExport(run, { section: "equity" });
    assert.equal(studio.files.read(exported), engine.csv, "the file holds the engine's rows, byte for byte");
    assert.equal(engine.csv.trim().split("\n").length, engine.rows + 1, "a header and every row");
    const history = (await studio.harness.snapshot(FileHistoryDoc, BG))?.files[exported] ?? [];
    assert.equal(history.at(-1)?.tool, "records_export", "its version says the export wrote it");
    assert.equal(history.at(-1)?.by, "agent", "the agent's file in this conversation, delivered as any other");
    // Submitted, the file itself is the user's output: its main file, carrying the study it came from.
    const delivered = async () => (await studio.engine.outputs({ conversation: created.id, limit: 20 })).outputs.find((output) => output.body === exported);
    for (let tries = 0; tries < 100 && !(await delivered()); tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(await delivered(), JSON.stringify((await studio.engine.outputs({ conversation: created.id, limit: 20 })).outputs.map((output) => [output.title, output.body])));
  } finally {
    await studio.close();
  }
});

test("a Work exports a run's records in its own folder and returns the file; the parent reads the engine's rows (§203.1)", async () => {
  // Its own candidate, so this run is not the first test's cached one.
  const candidate = { name: "ten-day momentum", expression: "$close/Ref($close,10)-1", top_k: 2 };
  const data = await fixture.engine.client.call("data.prepare_example", {}, { kind: "workspace" }, "work-export-data-10d", {}) as JsonObject;
  const draft = await fixture.engine.client.call("study.draft", { objective: "Measure one baseline.", dataset: data.id!, auto_fields: [], initial_candidate: candidate, budget: { experiments: 1 } }, { kind: "workspace" }, "work-export-draft-10d", {}) as JsonObject;
  let run = "", exported = "", returned = "", parentRead = "", outside = "";
  const studio = await openStudio(fixture, scriptedModels(({ messages, last, text }) => {
    const system = JSON.stringify(messages.filter((m) => m.role === "system"));
    if (system.includes("You run one admitted quantitative study")) {
      if (last.role === "user") return call("backtest_run", { candidate });
      if (last.role === "toolResult" && last.toolName === "backtest_run") {
        run = JSON.parse(text).run_id;
        return call("study_finish", { summary: "One baseline measured.", evidence: [JSON.parse(text).artifact_id], report: { verdict: "Measured.", findings: ["Measured."], limitations: ["Simulated data."], next_steps: [] } });
      }
      return say("Done.");
    }
    if (system.includes("You complete one piece of work handed to you")) {
      if (last.role === "user") return call("records_export", { result: run, records: "equity", path: "../../conversations/elsewhere.csv" });
      if (last.role === "toolResult" && last.toolName === "records_export") {
        if (!outside) { outside = text; return call("records_export", { result: run, records: "equity" }); }
        assert.ok(!last.isError, text);
        exported = /"workspace_path":"([^"]+)"/.exec(text)![1]!;
        return call("read", { path: exported });
      }
      if (last.role === "toolResult" && last.toolName === "read") return call("work_return", { main: exported });
      if (last.role === "toolResult" && last.toolName === "work_return") { returned = text; return say("The daily account is returned as a CSV file."); }
      return say("Done.");
    }
    if (last.role === "user" && text.startsWith("Have a work")) return call("work_start", { title: "Daily account export", objective: `Export the daily account of ${run} as a CSV file and return it.` });
    if (last.role === "user" && text.includes("[Work unit u2")) {
      const ref = /(work:[0-9]+\/u2@[0-9]+#file=0)/.exec(text)?.[1];
      return ref ? call("work_result", { unit: ref, limit: 20000 }) : say("No file came back.");
    }
    if (last.role === "toolResult" && last.toolName === "work_result") { parentRead = JSON.parse(text).text ?? ""; return say("Read."); }
    return say("Noted.");
  }), "records-export-work");
  try {
    const created = await studio.conversations.create();
    const parent = await studio.conversations.conversation(created.id);
    const unit = await studio.extensions.work.start(studio.harness, parent, "baseline-10d", { title: "One baseline", mode: "research", objective: "Measure one baseline.", study_request: draft.request as JsonObject }, BG);
    for (let tries = 0; tries < 600 && (await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))?.units[unit.name]?.status !== "done"; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    await studio.harness.waitForIdle(BG);
    assert.ok(run.startsWith("run-"), "the study ran its backtest");

    await studio.conversations.send(created.id, "Have a work export the daily account of that study as a CSV file.");
    for (let tries = 0; tries < 600 && !parentRead; tries++) await new Promise((resolve) => setTimeout(resolve, 50));
    await studio.harness.waitForIdle(BG);
    assert.match(outside, /own folder/i, "the export writes only in the Work's own folder");
    assert.equal(studio.files.read("conversations/elsewhere.csv"), null);
    const record = (await studio.harness.snapshot(WorkDoc, conversationId(created.id)!, BG))!.units.u2!;
    assert.ok(exported.startsWith(".raqs-work/"), `the file is in the Work's folder: ${exported}`);
    assert.match(exported, new RegExp(`/exports/equity-${run}\\.csv$`));
    assert.match(returned, /equity-run-[^ ]+\.csv \(main, \d+ bytes\)/);
    const engine = await fixture.engine.client.resultExport(run, { section: "equity" });
    assert.equal(parentRead, engine.csv, "the parent reads the engine's rows, byte for byte, through the returned file");
    const history = (await studio.harness.snapshot(FileHistoryDoc, BG))?.files[exported] ?? [];
    assert.equal(history.at(-1)?.tool, "records_export");
    assert.equal(history.at(-1)?.conversation, record.conversation, "the Work wrote it");
  } finally {
    await studio.close();
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { processEntryKey, processSummary, roundReading, selectionReading, selectionMethod, type Process, type ProcessRound, type ProcessSelection } from "../web/src/ui/processReading.ts";
const round = (result: string): ProcessRound => ({ number: 1, direction: "Compare cost assumptions", result });

test("open, failed and inconclusive rounds are not presented as successful improvement", () => {
  for (const result of ["open", "dispatched", "running", "paused"]) assert.equal(roundReading(round(result)).icon, "clock");
  for (const result of ["failed", "rejected", "stopped", "no_gain", "settled", "unknown"]) assert.notEqual(roundReading(round(result)).tone, "good");
  assert.equal(roundReading(round("failed")).icon, "close");
  assert.equal(roundReading(round("rejected")).icon, "alert");
  assert.equal(roundReading(round("improved")).tone, "good");
});

test("a stopped campaign qualifies only its unfinished round; an actual round result is preserved", () => {
  const source = Object.freeze({ campaign: "campaign-exact", result: "stopped" });
  for (const result of ["open", "dispatched", "running"]) {
    assert.equal(roundReading(round(result), source).label, "Stopped before a round result");
    assert.equal(roundReading(round(result), source).icon, "close");
  }
  for (const result of ["failed", "improved", "no_gain", "rejected", "settled"]) assert.deepEqual(roundReading(round(result), source), roundReading(round(result)));
  for (const value of [{ result: "stopped" }, { campaign: "", result: "stopped" }, { campaign: "campaign-exact" }, { campaign: "campaign-exact", result: "" }]) assert.equal(roundReading(round("running"), value).label, "Working");
});

test("a selected result is a choice, independently of a negative or unavailable holdout", () => {
  assert.notEqual(selectionReading(null).label, selectionReading({ method: "judge" }).label);
  const selection: ProcessSelection = { method: "cohort", winner: "Candidate C", holdout: { net_return: -.07, sharpe: -3.5 } };
  const before = structuredClone(selection);
  assert.equal(selectionReading(selection).label, "Selected result");
  assert.notEqual(selectionReading(selection).tone, "good");
  assert.deepEqual(selection, before);
  assert.equal(selectionReading({ ...selection, holdout: null }).label, "Selected result");
  assert.equal(selectionMethod("judge"), "Independent review");
  assert.equal(selectionMethod("cohort"), "Measured comparison");
  assert.equal(selectionMethod("unrecognized historical method"), "Recorded selection");
});

test("process summaries count only recorded stages and preserve the absence of a selection decision", () => {
  const process: Process = { team: { topology: "diverge", kind: "work", question: "Compare the supplied notes", rounds: 1, stages: [{ name: "explore", entries: [] }], selection: null } };
  assert.match(processSummary(process), /^1 recorded stage/);
  assert.match(processSummary(process), /selection not recorded$/);
  assert.equal(processSummary({ rounds: [] }), "0 rounds");
  assert.equal(processSummary({ handed: [] }), "0 pieces of work handed on");
  assert.equal(processSummary(null), "");
});

test("a retained Artifact cannot transfer an expanded local entry into a different execution", () => {
  const old = { unit_conversation: "team-a", title: "First label" }, next = { unit_conversation: "team-b", title: "First label" };
  const open = new Set([processEntryKey("output-retained", old, "e1")]);
  assert(open.has(processEntryKey("output-retained", { ...old, title: "Renamed label" }, "e1")));
  assert(!open.has(processEntryKey("output-retained", next, "e1")));
  assert(!open.has(processEntryKey("output-other", old, "e1")));
  assert(!open.has(processEntryKey("output-retained", old, "e2")));
});

// The loss evaluator must see each part of the work, even when its traces exceed its review budget (171–172).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { JsonObject } from "../src/engine/client.ts";
import { selfLine, viewOf } from "../src/learning/curator.ts";

test("a long review keeps every unit's brief and answer, with the latest process of nested work", () => {
  const part = (unit: string): JsonObject => ({ unit, node: `agent-${unit}`, root: "old", brief: { objective: `Check ${unit}'s coverage`, deliverable: "Dates and gaps" }, process: `${"old trace ".repeat(7000)}latest ${unit}`, answer: `Coverage verdict ${unit}` });
  const record: JsonObject = { node: "research-assistant", process: "conversation trace ".repeat(5000), answer: "Combined coverage", units: [{ ...part("u1"), units: [part("u1-child")] }, { ...part("u2"), root: "current" }] };
  const original = structuredClone(record);
  const view = viewOf(record, "current", 40_000);
  assert.ok(JSON.stringify(view).length <= 40_000);
  const units = view.units as JsonObject[];
  for (const unit of [units[0]!, (units[0]!.units as JsonObject[])[0]!, units[1]!]) {
    assert.deepEqual(unit.brief, { objective: `Check ${unit.unit}'s coverage`, deliverable: "Dates and gaps" });
    assert.equal(unit.answer, `Coverage verdict ${unit.unit}`);
    assert.ok(String(unit.process).endsWith(`latest ${unit.unit}`));
  }
  assert.deepEqual(record, original, "the capture is immutable");
});

test("review budgets count JSON escaping and omission notices, including planner and helper traces", () => {
  const trace = '"quoted result"\n\t'.repeat(5000);
  const record: JsonObject = { node: "research-assistant", process: trace, answer: "Root verdict", units: [{ unit: "u1", brief: { objective: "Audit suspension days" }, process: trace, answer: "Audit verdict" }], planner: [{ process: trace, answer: "Planner verdict" }], helpers: [{ process: trace, answer: "Helper verdict" }] };
  const view = viewOf(record, "r1", 40_000);
  assert.ok(JSON.stringify(view).length <= 40_000, `serialized view uses ${JSON.stringify(view).length} characters`);
  assert.equal((view.units as JsonObject[])[0]!.answer, "Audit verdict");
  assert.equal((view.planner as JsonObject[])[0]!.answer, "Planner verdict");
  assert.equal((view.helpers as JsonObject[])[0]!.answer, "Helper verdict");
});

test("answers share the remaining space only after processes, retaining both ends", () => {
  const answer = `Opening verdict\n${'"body"\n'.repeat(8000)}\nFinal evidence handle`;
  const view = viewOf({ node: "research-assistant", process: "trace ".repeat(4000), answer, units: [{ unit: "u1", brief: { objective: "Check coverage" }, process: "audit ".repeat(4000), answer }] }, "r1", 40_000);
  assert.ok(JSON.stringify(view).length <= 40_000);
  for (const part of [view, (view.units as JsonObject[])[0]!]) {
    assert.ok(String(part.answer).startsWith("Opening verdict\n"));
    assert.ok(String(part.answer).endsWith("\nFinal evidence handle"));
    assert.match(String(part.answer), /middle omitted/);
  }
});

test("protected briefs and hand-backs survive even when they alone exceed the soft review budget", () => {
  const brief = { objective: "Coverage requirement ".repeat(3000) };
  const view = viewOf({ node: "research-assistant", process: "trace ".repeat(3000), answer: "Combined verdict", units: [{ unit: "u1", brief, returned: "The audit stopped awaiting data", process: "audit ".repeat(3000), answer: "Coverage not established" }] }, "r1", 40_000);
  assert.deepEqual((view.units as JsonObject[])[0]!.brief, brief);
  assert.equal((view.units as JsonObject[])[0]!.returned, "The audit stopped awaiting data");
  assert.equal((view.units as JsonObject[])[0]!.answer, "Coverage not established");
});

test("only a two-endpoint self-line collapses; a real handoff keeps its owner", () => {
  assert.equal(selfLine("research-assistant>research-assistant"), "research-assistant");
  assert.equal(selfLine("agent-auditor>agent-auditor"), "agent-auditor");
  assert.equal(selfLine("research-assistant>agent-auditor"), "research-assistant>agent-auditor");
  assert.equal(selfLine("research-assistant"), "research-assistant");
});


test("a review keeps exact capture originals recoverable without expanding them into model input", () => {
  const source = "Observed source. ".repeat(100000) + "EXACT_ORIGINAL_TAIL";
  const record: JsonObject = { node: "research-assistant", process: "Bounded root.", answer: "Qualified answer.", _original: { process: source, answer: "Qualified answer." }, units: [{ node: "agent-reader", process: "Bounded member.", answer: "Member answer.", _original: { process: source, answer: "Member answer." } }] };
  const view = viewOf(record, "root", 40000);
  assert.ok(JSON.stringify(view).length < 40000);
  assert.ok(!JSON.stringify(view).includes("EXACT_ORIGINAL_TAIL"));
  assert.match(JSON.stringify(view._original), /immutable capture/);
  assert.equal((record._original as JsonObject).process, source);
});

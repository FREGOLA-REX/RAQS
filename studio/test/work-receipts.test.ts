import { test } from "node:test";
import assert from "node:assert/strict";
import { conversationWorking, emptyTimeline, items, localWorkReceipts, reduce, type Entry } from "../web/src/chat/model.ts";
import { observeWorkChanges, workFigureCue, workReadingSnapshot, type WorkChange, type ArtifactReading } from "../web/src/chat/workChanges.ts";
import { collaborationStanding, collaborationStarter, type CollaborationScope } from "../web/src/chat/collaboration.ts";
import type { Unit } from "../web/src/api.ts";

const unit = (values: Partial<Unit> = {}): Unit => ({ name: "u1", title: "Review source", conversation: "20", mode: "general", status: "done", created: 1, origin: "1/ui:original", brief: null, handoff: null, question: null, plans: [], ...values });
const report = (id: number, conversationId?: number, name = "u1"): Entry => ({ id, conversationId, kind: "raqs.work-report", data: { unit: name, title: "Same title", status: "done", study: null } });
const receipts = (entries: Entry[]) => localWorkReceipts("1", entries, items({ ...emptyTimeline, entries }).items);

test("returned updates bind to visible local conversation receipts, not matching names in inherited or unknown sources", () => {
  assert.deepEqual(receipts([report(50, 1), report(99, 2), report(100)]), [{ conversation: "1", unit: "u1", entry: 50, status: "done" }]);
  assert.deepEqual(receipts([report(60, 1), report(50, 1)]).map(item => item.entry), [60]);
  const omitted: Entry = { id: 101, conversationId: 1, kind: "raqs.revert", edits: [{ target: 50, action: "omit" }] };
  assert.deepEqual(receipts([report(50, 1), omitted]), []);
});

test("a real local returned report announces once, without assuming a child answer entry or model consumption", () => {
  const before = observeWorkChanges(undefined, workReadingSnapshot([unit()], [], true, true, []));
  assert.deepEqual(before.changes, []);
  const next = workReadingSnapshot([unit()], [], true, true, receipts([report(50, 1)]));
  const arrived = observeWorkChanges(before.observed, next);
  assert.deepEqual(arrived.changes.map(change => change.kind), ["received"]);
  assert.deepEqual(arrived.changes[0]?.receipt, { conversation: "1", unit: "u1", entry: 50, status: "done" });
  assert.equal(arrived.changes[0]?.execution, "20");
  assert.equal(arrived.changes[0]?.key, "receipt:1/50");
  assert.deepEqual(observeWorkChanges(arrived.observed, next).changes, []);
  assert.deepEqual(observeWorkChanges(undefined, next).changes, []);
});

test("omitting and restoring an old report does not replay arrival; a newer canonical receipt still does", () => {
  const read = (entries: Entry[]) => workReadingSnapshot([unit()], [], true, true, receipts(entries));
  const initial = observeWorkChanges(undefined, read([report(50, 1)])).observed;
  const omitted = observeWorkChanges(initial, read([])).observed;
  assert.deepEqual(observeWorkChanges(omitted, read([report(50, 1)])).changes, []);
  const newer = observeWorkChanges(omitted, read([report(70, 1)]));
  assert.equal(newer.changes[0]?.receipt?.entry, 70);
  assert.equal(newer.observed.receiptHighWater, 70);
});

test("stopped coordination is ready to continue while genuinely running descendants remain in progress", () => {
  const scope: CollaborationScope = { id: "plan:p1", title: "Readiness audit", created: 1, units: [unit()], plan: { id: "p1", revision: 1, state: "active", goal: "Readiness audit", steps: [{ id: "review", title: "Review", status: "running", revision: 1, dependsOn: [] }] } };
  assert.deepEqual(collaborationStanding(scope, false), { label: "Ready to continue", continuation: true, running: false });
  assert.equal(collaborationStanding(scope, true).label, "Working");
  assert.equal(collaborationStanding(scope, false, true).label, "Last received status");
  const nested = { ...scope, units: [unit({ children: [{ name: "u1", title: "Nested review", conversation: "30", mode: "general", status: "running", children: [] }] })] };
  assert.equal(collaborationStanding(nested, false).label, "Working");
  const question = { ...scope, units: [unit({ status: "waiting_input", question: { id: 1, text: "Which source?", options: [] } })] };
  assert.equal(collaborationStanding(question, false).label, "Needs your answer");
  assert.equal(collaborationStanding({ ...question, plan: { ...scope.plan!, state: "paused" } }, false).label, "Paused · needs your answer");
});

test("a coordinator identity comes from an unambiguous recorded starter, never the worker's portrait", () => {
  const starter = { id: "root", name: "Research Assistant" };
  assert.deepEqual(collaborationStarter([unit({ startedBy: starter }), unit({ name: "u2", startedBy: starter })]), starter);
  assert.equal(collaborationStarter([unit()]), undefined);
  assert.equal(collaborationStarter([unit({ startedBy: starter }), unit({ name: "u2", startedBy: { id: "other", name: "Another agent" } })]), undefined);
});

test("finite figure cues require a new visible event for the exact execution; a local name or historical state is insufficient", () => {
  const change: WorkChange = { key: "work:20/u1:created", entity: "work:20/u1", kind: "work", label: "Work started", title: "Review source", unit: "u1", execution: "20" };
  assert.equal(workFigureCue(unit({ status: "running" }), [change], new Set()), undefined);
  assert.equal(workFigureCue(unit({ conversation: "another", status: "running" }), [change], new Set([change.key])), undefined);
  assert.deepEqual(workFigureCue(unit({ status: "running" }), [change], new Set([change.key])), { key: change.key, kind: "enter" });
  const question: WorkChange = { ...change, key: "question:1", kind: "question", label: "Needs your answer" };
  assert.deepEqual(workFigureCue(unit({ status: "waiting_input" }), [question], new Set([question.key])), { key: question.key, kind: "attention" });
  assert.deepEqual(workFigureCue(unit({ status: "failed" }), [change], new Set([change.key])), { key: change.key, kind: "settle" });
});

test("a recovered connection rebaselines independently delayed work and outputs instead of replaying hidden activity", () => {
  const read = (status: Unit["status"], outputs: ArtifactReading[], ready: boolean, epoch: number) => workReadingSnapshot([unit({ status })], outputs, ready, ready, receipts([report(50, 1)]), epoch);
  const before = observeWorkChanges(undefined, read("running", [], true, 1)).observed;
  const restored = observeWorkChanges(before, read("running", [], false, 2));
  assert.deepEqual(restored.changes, []);
  assert.equal(restored.observed.work, undefined);
  const output = { id: "saved-original", title: "Existing audit", state: "current", versions: 1, source: {} };
  const freshBaseline = observeWorkChanges(restored.observed, read("done", [output], true, 2));
  assert.deepEqual(freshBaseline.changes, []);
  const later = observeWorkChanges(freshBaseline.observed, workReadingSnapshot([unit({ status: "running" })], [output], true, true, receipts([report(70, 1)]), 2));
  assert(later.changes.some(change => change.kind === "work"));
  assert(later.changes.some(change => change.receipt?.entry === 70));
});

test("queued coordinator inputs use the original activity owner, including its stalled-model distinction", () => {
  let state = reduce(emptyTimeline, { type: "snapshot", entries: [], inbox: [{ input: 1 }] });
  assert.equal(state.busy, false);
  assert.equal(conversationWorking(state), true);
  state = reduce(state, { type: "inbox_update", items: [] });
  assert.equal(conversationWorking(state), false);
  const failed: Entry = { id: 1, kind: "pi.assistant", model: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "Controlled model failure" }] };
  state = reduce(emptyTimeline, { type: "snapshot", entries: [failed], inbox: [{ input: 2 }] });
  assert.equal(conversationWorking(state), false);
  state = reduce(state, { type: "run_start", inputs: [2] });
  assert.equal(conversationWorking(state), true);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  workReadingSnapshot,
  observeWorkChanges,
  recentWorkChanges,
  type ArtifactReading,
} from "../web/src/chat/workChanges.ts";
import {
  collaborationScopes,
  collaborationOutputRelation,
  handoffIdentity,
} from "../web/src/chat/collaboration.ts";
import type { Unit } from "../web/src/api.ts";
const unit = (name: string, values: Partial<Unit> = {}): Unit => ({
  name,
  title: name,
  conversation: name,
  mode: "general",
  status: "running",
  created: 1,
  origin: "root/ui:one",
  brief: null,
  handoff: null,
  question: null,
  plans: [],
  ...values,
});
const artifact = (
  id: string,
  values: Partial<ArtifactReading> = {},
): ArtifactReading => ({
  id,
  title: id,
  state: "current",
  versions: 1,
  source: {},
  ...values,
});
const snapshot = (
  units: Unit[],
  outputs: ArtifactReading[] = [],
  work = true,
  ready = true,
) => workReadingSnapshot(units, outputs, work, ready);

test("an explicit delivered-step reference reveals a file submission without attributing its author", () => {
  const output = artifact("audit", { source: { file: "notes/audit.md", submitted: 82 } });
  const plan: Unit["plans"][number] = { id: "p", goal: "Review", state: "active", revision: 1, steps: [{ id: "review", title: "Review", dependsOn: [], status: "delivered", revision: 1, delivery: { summary: "Saved", evidence: ["audit"], at: 120 } }] };
  const scope = collaborationScopes([plan], [])[0]!;
  assert.equal(collaborationOutputRelation(output, scope), "delivery");
  assert.equal(collaborationOutputRelation({ ...output, source: { unit_conversation: "another-author" } }, scope), "delivery");
  assert.equal(collaborationOutputRelation({ ...output, id: "audit-other" }, scope), undefined);
  for (const status of ["stale", "running", "dropped"] as const) {
    assert.equal(collaborationOutputRelation(output, { ...scope, plan: { ...plan, steps: [{ ...plan.steps[0]!, status }] } }), undefined);
  }
});

test("recorded delivery linkage has its own baseline and cannot replay on restoration or reading recovery", () => {
  const output = artifact("audit");
  const pending: Unit["plans"][number] = { id: "p", goal: "Review", state: "active", revision: 1, steps: [{ id: "review", title: "Review", dependsOn: [], status: "running", revision: 1 }] };
  const delivered = { ...pending, steps: [{ ...pending.steps[0]!, status: "delivered" as const, delivery: { summary: "Saved", evidence: ["audit"], at: 120, revision: 1 } }] };
  const read = (plans: Unit["plans"], epoch = 1) => workReadingSnapshot([], [output], true, true, [], epoch, plans);
  const first = observeWorkChanges(undefined, read([pending]));
  const arrived = observeWorkChanges(first.observed, read([delivered]));
  assert.deepEqual(arrived.changes.map(c => [c.kind, c.artifact, c.plan, c.fromStep]), [["delivery", "audit", "p", "review"]]);
  assert.equal(observeWorkChanges(undefined, read([delivered])).changes.length, 0);
  const omitted = observeWorkChanges(arrived.observed, read([]));
  assert.equal(observeWorkChanges(omitted.observed, read([delivered])).changes.length, 0);
  assert.equal(observeWorkChanges(arrived.observed, read([delivered], 2)).changes.length, 0);
  const unknownTime = { ...delivered, steps: [{ ...delivered.steps[0]!, delivery: { summary: "Saved", evidence: ["audit"] } }] };
  assert.equal(observeWorkChanges(first.observed, read([unknownTime])).changes.length, 0);
  const unrelated = { ...delivered, steps: [{ ...delivered.steps[0]!, delivery: { ...delivered.steps[0]!.delivery!, evidence: ["audit-other"] } }] };
  assert.equal(observeWorkChanges(first.observed, read([unrelated])).changes.length, 0);
});

test("each reader establishes a first baseline independently; late initial artifacts do not replay history", () => {
  const first = observeWorkChanges(
    undefined,
    snapshot([unit("old")], [], true, false),
  );
  assert.equal(first.changes.length, 0);
  const late = observeWorkChanges(
    first.observed,
    snapshot([unit("old")], [artifact("old-output")]),
  );
  assert.equal(late.changes.length, 0);
  const next = observeWorkChanges(
    late.observed,
    snapshot([unit("old")], [artifact("old-output"), artifact("new-output")]),
  );
  assert.deepEqual(
    next.changes.map((x) => [x.kind, x.artifact]),
    [["artifact", "new-output"]],
  );
  assert.equal(
    observeWorkChanges(
      undefined,
      snapshot([unit("other-conversation")], [artifact("other-history")]),
    ).changes.length,
    0,
    "a different conversation resets its own read baseline",
  );
});
test("finished work and saved artifacts have different transitions without inventing a returned answer", () => {
  const before = snapshot([unit("read")]);
  const finished = observeWorkChanges(
    before,
    snapshot([unit("read", { status: "done" })]),
  );
  assert.deepEqual(
    finished.changes.map((x) => x.kind),
    ["finished"],
  );
  assert.equal(finished.changes[0]?.label, "Work finished");
  assert.equal(
    finished.changes.some((x) => x.artifact),
    false,
  );
  assert.equal(
    observeWorkChanges(
      finished.observed,
      snapshot([unit("read", { status: "done" })]),
    ).changes.length,
    0,
  );
  const statusOnly = observeWorkChanges(
    before,
    snapshot([
      unit("read", {
        status: "done",
        summary: "A status-only update",
      }),
    ]),
  );
  assert.equal(statusOnly.changes[0]?.label, "Work finished");
  const fast = observeWorkChanges(
    snapshot([]),
    snapshot([unit("fast", { status: "done" })]),
  );
  assert.equal(
    recentWorkChanges([], fast.changes).at(-1)?.label,
    "Work added to this view",
  );
});

test("a done unit with partial work is not announced as complete, and no parent return is inferred", () => {
  const next = unit("partial", { status: "done", plans: [{ id: "p1", state: "active", revision: 1, goal: "Read source", steps: [{ id: "read", title: "Read source", status: "partial", revision: 1, dependsOn: [] }] }] });
  const result = observeWorkChanges(snapshot([unit("partial")]), snapshot([next]));
  assert.equal(result.changes[0]?.label, "Work ended");
  assert.equal(result.changes[0]?.kind, "finished");
  assert.equal(result.changes.some(change => change.receipt), false);
});
test("input identity uses exact receiver, plan and step; repeated snapshots and order do not create deliveries", () => {
  const a = {
    plan: "p1",
    step: "read",
    title: "Source",
    status: "delivered" as const,
    summary: "Recorded text",
    evidence: ["res-1@v1"],
  };
  const b = { ...a, plan: "p2" };
  const next = unit("receiver", {
    brief: { objective: "Compare", inputs: [a, b] },
  });
  const changes = observeWorkChanges(
    snapshot([unit("receiver")]),
    snapshot([next]),
  );
  assert.equal(changes.changes.filter((x) => x.kind === "input").length, 2);
  assert.notEqual(handoffIdentity(next, a), handoffIdentity(next, b));
  assert.equal(
    observeWorkChanges(
      changes.observed,
      snapshot([{ ...next, brief: { objective: "Compare", inputs: [b, a] } }]),
    ).changes.length,
    0,
  );
});
test("latest questions, pauses and failures replace older feedback for the same work", () => {
  const waiting = unit("read", {
    status: "waiting_input",
    question: { id: 1, text: "Which source?", options: [] },
  });
  const a = observeWorkChanges(snapshot([unit("read")]), snapshot([waiting]));
  assert.equal(a.changes[0]?.label, "Needs your answer");
  const b = observeWorkChanges(
    a.observed,
    snapshot([unit("read", { status: "paused" })]),
  );
  const c = observeWorkChanges(
    b.observed,
    snapshot([unit("read", { status: "failed" })]),
  );
  assert.equal(
    recentWorkChanges(recentWorkChanges([], a.changes), [
      ...b.changes,
      ...c.changes,
    ]).length,
    1,
  );
  assert.equal(recentWorkChanges([], c.changes)[0]?.label, "Work failed");
});
test("artifact metadata reads are not new versions and withdrawn artifacts cannot remain announced as available", () => {
  const old = snapshot([], [artifact("out")]);
  assert.equal(
    observeWorkChanges(
      old,
      snapshot([], [{ ...artifact("out"), title: "New title" }]),
    ).changes.length,
    0,
  );
  const next = observeWorkChanges(
    old,
    snapshot([], [artifact("out", { versions: 2 })]),
  );
  assert.equal(next.changes[0]?.label, "New artifact version");
  const withdrawn = observeWorkChanges(
    next.observed,
    snapshot([], [artifact("out", { versions: 2, state: "taken_back" })]),
  );
  assert.equal(withdrawn.changes[0]?.label, "Artifact taken back");
  assert(!withdrawn.changes[0]?.key.startsWith("output:"));
});
test("team stage completion is distinct from current member status", () => {
  const member = {
    name: "u1",
    title: "One approach",
    status: "running",
    studyId: null,
  };
  const team = unit("team", {
    mode: "team",
    team: {
      topology: "diverge",
      kind: "work",
      stages: [{ name: "explore", settled: false, members: [member] }],
      selection: null,
      summary: null,
    },
  });
  const next = structuredClone(team);
  next.team!.stages[0]!.settled = true;
  const result = observeWorkChanges(snapshot([team]), snapshot([next]));
  assert.equal(
    result.changes.find((x) => x.kind === "stage")?.label,
    "Team stage finished",
  );
  assert.equal(next.team?.stages[0]?.members[0]?.status, "running");
});
test("strong execution identity prevents unrelated nested local names from stealing an artifact", () => {
  const scopes = collaborationScopes(
    [
      {
        id: "p1",
        root: "root/ui:one",
        goal: "One question",
        state: "active",
        revision: 1,
        steps: [],
      },
    ],
    [unit("u1", { conversation: "root-worker", plan: "p1" })],
  );
  const scope = scopes[0]!;
  assert.equal(
    collaborationOutputRelation(
      { source: { unit: "u1", unit_conversation: "other-worker", plan: "p1" } },
      scope,
    ),
    undefined,
  );
  assert.equal(
    collaborationOutputRelation(
      { source: { unit: "u1", unit_conversation: "root-worker" } },
      scope,
    ),
    "work",
  );
  assert.equal(
    collaborationOutputRelation(
      { source: { unit_conversation: "other-worker", request: "root/ui:one" } },
      scope,
    ),
    "request",
  );
});

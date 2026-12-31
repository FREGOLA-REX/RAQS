// A project's overview from its records (platform design §131, §133): each finding keeps what bounds it, conclusions
// stand side by side, a missing next step adds none, only what waits or runs is listed, and the project's own automatic
// research appears while it is not stopped.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { NeedsYou } from "../src/shared/needs-you.ts";
import { findingOf, overviewOf } from "../src/shared/project-overview.ts";

const study = (id: string, title: string, created: number) => ({ study_id: id, title, objective: `Objective of ${title}`, verdict: null, created });
const none: NeedsYou = { items: [], counts: { decide: 0, answer: 0, reply: 0, failed: 0, new: 0 }, by_project: {} };
const loop = (strategy: string, extra: Record<string, unknown>) => ({ strategy, name: `Loop ${strategy}`, state: "on" as const, conversation: "40", project: "project-a", campaign: null, next: { due: false, why: "Next round on Monday" }, ...extra });

test("a finding keeps its version, windows, data kind and holdout; an unreadable report names the study only", () => {
  const read = findingOf(study("study-1", "Five-day reversal", 10), {
    setup: { windows: { search: ["2022-06-02", "2022-07-21"], acceptance: ["2022-07-22", "2022-09-09"] }, data: { simulated: true } },
    thread: { position: 2, versions: [{}, {}] },
    acceptance: null,
    narrative: { verdict: "Reversal loses after costs.", next_steps: ["Test on real data."] },
  });
  assert.deepEqual(read, {
    study: "study-1", title: "Five-day reversal", verdict: "Reversal loses after costs.", version: { position: 2, of: 2 },
    windows: { search: ["2022-06-02", "2022-07-21"], acceptance: ["2022-07-22", "2022-09-09"] }, simulated: true, holdout: "not evaluated",
    created: 10, next_steps: ["Test on real data."], readable: true,
  });
  const single = findingOf(study("study-2", "Momentum", 11), { thread: { position: 1, versions: [{}] }, acceptance: { verdict: "kept" } });
  assert.equal(single.version, null, "a study with one version names none");
  assert.equal(single.holdout, "evaluated");
  assert.equal(single.simulated, false);
  const unread = findingOf({ ...study("study-3", "", 12), title: null }, undefined);
  assert.deepEqual([unread.title, unread.verdict, unread.readable, unread.next_steps], ["Objective of ", null, false, []], "nothing is said of a result that could not be read");
});

test("conclusions stand side by side, next steps come with their source, and only what waits or runs is listed", () => {
  const waiting: NeedsYou = { items: [{ kind: "reply", conversation: "1", title: "Compare", project: "project-a", plan: null, goal: "Compare", at: 1 }], counts: { decide: 0, answer: 0, reply: 1, failed: 0, new: 0 }, by_project: { "project-a": 1 } };
  const findings = [
    findingOf(study("study-1", "Reversal on simulated data", 10), { narrative: { verdict: "It loses after costs.", next_steps: ["Test on real data."] } }),
    findingOf(study("study-2", "Reversal on real data", 11), { narrative: { verdict: "It earns after costs." } }),
  ];
  const overview = overviewOf({
    project: "project-a",
    description: "",
    findings,
    waiting,
    work: [{ conversation: "1", goal: "Compare", state: "needs_you" }, { conversation: "2", goal: "Backtest", state: "running" }, { conversation: "3", goal: "Read", state: "paused" }, { conversation: "4", goal: "Old", state: "done" }],
    schedules: [{ id: "sch-1", name: "Weekly refresh" }],
    loops: [],
  });
  assert.equal(overview.goal, null, "no description, no goal written for it");
  assert.deepEqual(overview.findings.map((item) => item.verdict), ["It loses after costs.", "It earns after costs."], "conflicting conclusions are both shown, never merged");
  assert.deepEqual(overview.next_steps, [{ text: "Test on real data.", study: "study-1", title: "Reversal on simulated data" }], "a finding without a recorded next step adds none");
  assert.equal(overview.waiting, waiting, "what waits is the shared derivation at project scope, not a filter of its own");
  assert.deepEqual(overview.running.map((item) => [item.goal, item.state]), [["Backtest", "running"], ["Read", "paused"]]);
  assert.deepEqual(overview.schedules, [{ id: "sch-1", name: "Weekly refresh" }]);
});

test("the project's own automatic research is listed while it is not stopped", () => {
  const overview = overviewOf({
    project: "project-a",
    description: "Reversal after costs",
    findings: [],
    waiting: none,
    work: [],
    schedules: [],
    loops: [
      loop("s-running", { campaign: { state: "running" } }),
      loop("s-waiting", {}),
      loop("s-paused", { state: "paused" }),
      loop("s-stopped", { state: "stopped" }),
      loop("s-elsewhere", { project: "project-b" }),
      loop("q-1", { kind: "question", origin: "17", next: { due: true, why: "Due now" } }),
    ],
  });
  assert.equal(overview.goal, "Reversal after costs");
  assert.deepEqual(overview.research.map((item) => [item.strategy, item.kind, item.state, item.next]), [
    ["s-running", "strategy", "running", "Next round on Monday"],
    ["s-waiting", "strategy", "on", "Next round on Monday"],
    ["s-paused", "strategy", "paused", "Next round on Monday"],
    ["q-1", "question", "on", null],
  ], "stopped loops and other projects' loops are not listed; a due round says no wait");
  assert.equal(overview.research.at(-1)!.origin, "17", "a question's research leads back to where it was asked");
});

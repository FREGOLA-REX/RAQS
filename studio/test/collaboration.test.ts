import { test } from "node:test";
import assert from "node:assert/strict";
import {
  collaborationActivity,
  collaborationInputs,
  collaborationJobs,
  collaborationMembers,
  returnedUpdateReading,
  collaborationStage,
  teamStagePurpose,
  teamStageStanding,
  teamPurpose,
  teamWorkflow,
  teamSelectionReading,
  collaborationStatus,
  collaborationScopes,
  collaborationScopeTitle,
  defaultCollaboration,
  collaborationStanding,
} from "../web/src/chat/collaboration.ts";
import type { Unit } from "../web/src/api.ts";
import { roundActivity } from "../web/src/strategies/roundActivity.ts";

const unit = (name: string, values: Partial<Unit> = {}): Unit => ({
  name,
  title: name,
  mode: "agent",
  conversation: name,
  status: "done",
  created: 1,
  origin: "c/ui:one",
  brief: null,
  handoff: null,
  plans: [],
  question: null,
  ...values,
});

test("a running follow-up preserves but qualifies its previous handback instead of calling it current progress", () => {
  const previous = "Stopped after exceeding the unit's wall-clock budget";
  const running = unit("u4", { status: "running", summary: previous });
  assert.equal(returnedUpdateReading(running)!.title, "Previous returned update");
  assert.match(returnedUpdateReading(running)!.note, /new answer has not been returned/);
  assert.equal(running.summary, previous);
  assert.equal(returnedUpdateReading(unit("new", { status: "running" })), undefined);
  for (const status of ["done", "timed_out", "failed", "paused", "waiting_input"] as const)
    assert.equal(returnedUpdateReading(unit("u4", { status, summary: previous }))!.title, "Last returned update");
});

test("team purpose and workflow stay independent without reclassifying unknown or retired records", () => {
  assert.notEqual(teamPurpose("work").label, teamPurpose("research").label);
  assert.notEqual(teamWorkflow("diverge").label, teamWorkflow("debate").label);
  assert.deepEqual(teamPurpose(undefined), teamPurpose("unknown"));
  assert.equal(teamPurpose("unknown").label, "Team");
  for (const old of ["evolve", "pipeline", "unrecognized"])
    assert.equal(teamWorkflow(old).label, "Recorded workflow", "retained topology must not be recast as a current workflow");
});

test("selection reading separates an absent receipt, no-winner judgment and actual held-out receipt", () => {
  assert.equal(teamSelectionReading(null), undefined, "a missing selection must not become a no-winner verdict");
  const noWinner = { method: "judge", winner: null, evaluated: false };
  const judged = teamSelectionReading(noWinner)!;
  assert.equal(judged.label, "Independent judging");
  assert.equal(judged.evaluation, undefined);
  assert.equal(teamSelectionReading({ ...noWinner, evaluated: true })!.evaluation, undefined, "an unrelated flag cannot imply a judge checked sources or ran held-out validation");
  const measured = { ...noWinner, method: "cohort" };
  assert.equal(teamSelectionReading(measured)!.evaluation, "No held-out evaluation recorded");
  assert.equal(teamSelectionReading({ ...measured, evaluated: true })!.evaluation, "Held-out evaluation recorded");
  assert.equal(teamSelectionReading({ ...measured, method: "historical", evaluated: true })!.evaluation, undefined);
  assert.equal(noWinner.winner, null, "presentation does not supply an adequate winner");
});

test("attempt names preserve explicit lineage without turning retries or matching titles into completed results", () => {
  const original = unit("u1", { status: "timed_out", title: "Review memo", origin: "r/first", replacedBy: { name: "u2", title: "Review memo" } });
  const retry = unit("u2", { status: "stopped", title: "Review memo", origin: "r/second", replaces: "u1" });
  const scopes = collaborationScopes([], [original, retry]);
  assert.equal(collaborationScopeTitle(scopes.find(s => s.units[0] === original)!), "Earlier attempt · Timed out — Review memo");
  assert.equal(collaborationScopeTitle(scopes.find(s => s.units[0] === retry)!), "Later attempt · Stopped — Review memo");
  const unrelated = unit("u3", { title: "Review memo" });
  assert.equal(collaborationScopeTitle(collaborationScopes([], [unrelated])[0]!), "Review memo");
  const shared = collaborationScopes([], [{ ...original, origin: "shared" }, { ...retry, origin: "shared" }])[0]!;
  assert.equal(collaborationScopeTitle(shared), "Review memo", "a group is not mislabeled with one member's attempt state");
  assert.deepEqual([original.status, retry.status], ["timed_out", "stopped"]);
});

test("a paused plan retains closed stages and ended attempts without making their unfinished review look resumable", () => {
  assert.equal(teamStageStanding(true, "stopped", true), "Finished");
  for (const status of ["timed_out", "stopped", "failed", "discarded", "blocked", "done"])
    assert.equal(teamStageStanding(false, status, true), "Ended unfinished");
  assert.equal(teamStageStanding(false, "running", true), "Paused");
  assert.equal(teamStageStanding(false, "paused"), "Paused");
  assert.equal(teamStageStanding(false, "running"), "Not finished");
});

test("independent executions keep independent work positions, including the same roster identity or starter", () => {
  const agent = { id: "reader", name: "Reader", version: "v1" };
  const jobs = collaborationJobs([
    unit("a", { agent }),
    unit("b", { agent, status: "waiting_input" }),
  ]);
  assert.equal(jobs.length, 2);
  assert.equal(jobs[0]!.identity, jobs[1]!.identity);
  assert.notEqual(jobs[0]!.id, jobs[1]!.id);
  assert.equal(jobs[1]!.state, "needs_you");
  const starter = { id: "root", name: "Research Assistant" };
  const studies = collaborationJobs([
    unit("u1", { mode: "research", conversation: "one", startedBy: starter }),
    unit("u1", { mode: "research", conversation: "two", startedBy: starter }),
  ]);
  assert.equal(studies.length, 2);
  assert.notEqual(studies[0]!.identity, studies[1]!.identity);
  const partial = unit("p", {
    agent,
    plans: [
      {
        id: "sub",
        state: "active",
        goal: "Partial work",
        revision: 1,
        steps: [
          {
            id: "s",
            title: "Part",
            status: "partial",
            dependsOn: [],
            revision: 1,
          },
        ],
      },
    ],
  });
  assert.equal(collaborationJobs([partial])[0]!.state, "partial");
  assert.equal(
    collaborationJobs([unit("r", { agent, status: "running" })], true)[0]!
      .state,
    "paused",
  );
  assert.equal(
    collaborationJobs(
      [
        unit("q", {
          agent,
          status: "paused",
          question: { id: 1, text: "Which scope?", options: [] },
        }),
      ],
      true,
    )[0]!.state,
    "needs_you",
  );
});

test("team stages preserve one execution per member and do not invent a roster identity", () => {
  const member = {
    name: "u1",
    title: "First approach",
    status: "running",
    studyId: null,
  };
  const team = unit("team", {
    conversation: "team-conversation",
    mode: "team",
    team: {
      topology: "debate",
      kind: "work",
      stages: [
        { name: "propose", settled: true, members: [member] },
        { name: "critique", settled: false, members: [member] },
      ],
      selection: null,
      summary: null,
    },
  });
  const members = collaborationMembers(team);
  assert.equal(members.length, 1);
  assert.equal(members[0]!.id, "team-conversation/u1");
  assert.deepEqual(members[0]!.stages, ["propose", "critique"]);
  assert.equal(collaborationStatus("failed"), "Failed");
  assert.equal(collaborationStatus("timed_out"), "Timed out");
  assert.equal(collaborationStatus("discarded"), "Taken back");
});

test("a selected team stage scopes participants without turning their latest status into historical evidence", () => {
  const first = { name: "u1", title: "First approach", status: "done", studyId: "original" };
  const second = { name: "u2", title: "Second approach", status: "done", studyId: null };
  const team = unit("team", { conversation: "crew", mode: "team", team: { topology: "debate", kind: "work", stages: [
    { name: "propose", settled: true, members: [first, second] },
    { name: "critique", settled: true, members: [first] },
    { name: "revise", settled: false, members: [{ ...first, status: "running", studyId: "latest" }] },
  ], selection: null, summary: null } });
  const latest = collaborationStage(team);
  assert.equal(latest.stage?.name, "revise");
  assert.deepEqual(latest.members.map(member => member.id), ["crew/u1"]);
  assert.deepEqual(latest.others.map(member => member.id), ["crew/u2"]);
  const previous = collaborationStage(team, 0);
  assert.equal(previous.stage?.name, "propose");
  assert.deepEqual(previous.members.map(member => member.id), ["crew/u1", "crew/u2"]);
  assert.equal(previous.members[0]!.status, "running");
  assert.equal(previous.members[0]!.studyId, "latest");
  assert.deepEqual(previous.others, []);
  assert.equal(collaborationStage(team, 99).stage?.name, "revise");
  assert.equal(collaborationStage(unit("empty")).stage, undefined);
  assert.deepEqual(collaborationStage(unit("empty")).members, []);
  assert.equal(teamStagePurpose("unrecorded-mode"), undefined);
});

test("request scopes and plans keep their own identities; active work can be older than the latest record", () => {
  const plans = [
    { id: "p", state: "active" as const, revision: 1, goal: "Plan", steps: [] },
  ];
  const scopes = collaborationScopes(plans, [
    unit("a", { plan: "p", created: 1, status: "running" }),
    unit("b", { created: 2, origin: "c/ui:two" }),
    unit("c", { created: 3, origin: "c/ui:three" }),
  ]);
  assert.equal(scopes.length, 3);
  assert.equal(defaultCollaboration(scopes)?.id, "plan:p");
  assert.deepEqual(
    scopes.find((s) => s.id === "request:c/ui:two")?.units.map((u) => u.name),
    ["b"],
  );
  assert.equal(
    collaborationJobs([unit("anonymous")])[0]?.unit.agent,
    undefined,
  );
  assert.equal(
    collaborationJobs([unit("anonymous")])[0]?.id,
    "anonymous/anonymous",
  );
  assert.deepEqual(collaborationActivity([], [{ status: "blocked" }]), {
    running: false,
    waiting: true,
  });
});

test("handed inputs require an actual brief; plan dependencies and successful calls do not fabricate consumption", () => {
  const input = {
    step: "earlier",
    title: "Source findings",
    status: "partial" as const,
    summary: "Only two pages were available.",
    evidence: ["res-source@revision#p1"],
  };
  const receiver = unit("next", {
    brief: { objective: "Compare", inputs: [input] },
  });
  assert.deepEqual(
    collaborationInputs([unit("planned"), receiver]).map((x) => ({
      receiver: x.unit.name,
      input: x.input,
    })),
    [{ receiver: "next", input }],
  );
  assert.equal(collaborationInputs([unit("done")]).length, 0);
});

test("a paused or stopped campaign never presents its old unclosed round as still working", () => {
  const round = { state: "running", outcome: null };
  assert.equal(roundActivity(round, "running"), "Working");
  assert.equal(roundActivity(round, "paused"), "Paused with campaign");
  assert.equal(
    roundActivity(round, "stopped"),
    "Ended without a settled outcome",
  );
  assert.equal(roundActivity(round, "done"), "Ended without a settled outcome");
  assert.equal(
    roundActivity(
      { state: "settled", outcome: { result: "improved" } },
      "done",
    ),
    "Improved in search",
  );
  assert.equal(
    roundActivity({ state: "settled", outcome: null }, "done"),
    "Outcome not recorded",
  );
});

test("nested work can need an answer after its coordinator's own work is done", () => {
  const work = unit("parent", {
    children: [
      {
        name: "child",
        title: "Child",
        mode: "general",
        conversation: "child",
        status: "waiting_input",
        children: [],
      },
    ],
  });
  assert.deepEqual(collaborationActivity([work]), {
    running: false,
    waiting: true,
  });
  assert.equal(collaborationJobs([work])[0]!.state, "done");
  assert.equal(
    defaultCollaboration(
      collaborationScopes(
        [],
        [
          work,
          unit("newer", { created: 2, origin: "c/ui:new", status: "running" }),
        ],
      ),
    )?.id,
    "request:c/ui:one",
  );
});

test("a cancelled plan keeps its work grouped under it, reads as stopped, and is never chosen as the work waiting for the user (§228)", () => {
  const plans = [
    { id: "old", state: "cancelled" as const, revision: 1, goal: "Cancelled", steps: [{ id: "a", title: "A", dependsOn: [], status: "blocked" as const, revision: 1 }] },
    { id: "now", state: "active" as const, revision: 1, goal: "Current", steps: [{ id: "c", title: "C", dependsOn: [], status: "running" as const, revision: 1 }] },
  ];
  const scopes = collaborationScopes(plans, [
    unit("a", { plan: "old", created: 3, status: "stopped", origin: "c/ui:a" }),
    unit("b", { plan: "old", created: 4, status: "stopped", origin: "c/ui:b" }),
    unit("c", { plan: "now", created: 1, status: "running", origin: "c/ui:c" }),
  ]);
  const cancelled = scopes.find((scope) => scope.id === "plan:old")!;
  assert.deepEqual(cancelled.units.map((item) => item.name), ["a", "b"], "both stopped units stay under the cancelled plan");
  assert.deepEqual(collaborationStanding(cancelled, false), { label: "Stopped", continuation: false, running: false });
  assert.equal(defaultCollaboration(scopes)?.id, "plan:now", "its blocked step does not make it the scope waiting for the user; the running plan is shown");
});

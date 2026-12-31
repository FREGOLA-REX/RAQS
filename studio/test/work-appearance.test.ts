import assert from "node:assert/strict";
import { test } from "node:test";
import { conversationActor, figurePose, figureVariant, generalWorkLabel, liveActivityLabel, workAppearance, workFaceGroups } from "../web/src/chat/workAppearance.ts";

test("conversation portraits use actual speakers and never treat a subject or unresolved custom agent as the default", () => {
  assert.equal(conversationActor(undefined), undefined);
  assert.deepEqual(conversationActor({}), { id: "research-assistant", name: "Research Assistant" });
  assert.deepEqual(conversationActor({ agent: "copilot" }), { id: "research-assistant", name: "Research Assistant" });
  assert.deepEqual(conversationActor({ agent: "forge" }), { id: "agent-builder", name: "Agent Builder" });
  assert.deepEqual(conversationActor({ agent: "reader-7", agentName: "My Report Reader" }), { id: "reader-7", name: "My Report Reader" });
  assert.equal(conversationActor({ agent: "reader-7" }), undefined);
  assert.equal(conversationActor({ agent: "reader-7", agentName: "" }), undefined);
  assert.equal(figureVariant(conversationActor({ agent: "reader-7", agentName: "Renamed" })!.id), figureVariant("reader-7"));
});

test("live work uses the shared activity categories without exposing raw internal tool identifiers", () => {
  assert.equal(liveActivityLabel("skill_read"), liveActivityLabel("resource_read"));
  assert.equal(liveActivityLabel("output_read"), liveActivityLabel("resource_read"));
  assert.equal(liveActivityLabel("plan_set"), "Planning the work…");
  assert.equal(liveActivityLabel("ask_user"), "Waiting for your answer…");
  assert.equal(liveActivityLabel("unpublished_internal_maintenance_tool"), "Working…");
});

test("only an explicit general work mode is named as a temporary helper; unknown modes stay neutral", () => {
  assert.equal(generalWorkLabel("general"), "Temporary helper");
  for (const mode of ["", "future-mode"]) assert.equal(generalWorkLabel(mode), "Work");
});
import { workState } from "../src/shared/work-view.ts";

test("expressions follow actual work standing without presenting incomplete or stopped work as finished", () => {
  assert.equal(figurePose(workState({ status: "waiting_input" })), "attentive");
  assert.equal(figurePose(workState({ status: "running" })), "reading");
  assert.equal(figurePose(workState({ status: "done" })), "finished");
  assert.equal(figurePose(workState({ status: "done", plans: [{ steps: [{ status: "blocked" }] }] })), "ready");
  for (const status of ["paused", "blocked", "failed", "stopped", "timed_out"]) assert.equal(figurePose(workState({ status })), "ready");
  for (const status of ["waiting_input", "running", "done", "failed"]) assert.equal(figurePose(workState({ status }), true), "ready");
});

test("a work source and its live unit share a visual default without arrival-order state", () => {
  const unit = { name: "u3", conversation: "637", mode: "research" };
  const source = { unit: "u3", unit_conversation: "637", mode: "research" };
  assert.equal(workAppearance("2", unit), workAppearance("2", { name: source.unit, conversation: source.unit_conversation, mode: source.mode }));
  const others = [unit, { name: "u4", conversation: "651", mode: "research" }];
  const before = others.map(value => workAppearance("2", value));
  assert.deepEqual([...others].reverse().map(value => workAppearance("2", value)), before.reverse());
  for (const value of others) assert.equal(workAppearance("2", { ...value, title: "Renamed display label" } as typeof value), workAppearance("2", value));
});

test("a roster member's portrait remains its own across parent conversations and work modes", () => {
  const agent = { id: "report-reader" };
  assert.equal(workAppearance("first", { name: "u1", mode: "agent", agent }), figureVariant(agent.id));
  assert.equal(workAppearance("second", { name: "u8", mode: "general", agent }), figureVariant(agent.id));
});

test("temporary executions do not collapse into their shared kind, while repeated roster identity retains its count", () => {
  const temporary = [
    { name: "u1", conversation: "a", mode: "research" },
    { name: "u1", conversation: "b", mode: "research" },
    { name: "u2", conversation: "c", mode: "research" },
  ];
  assert.equal(workFaceGroups(temporary).length, 3);
  const agent = { id: "reader" };
  const groups = workFaceGroups([...temporary, { name: "u3", conversation: "d", mode: "agent", agent }, { name: "u4", conversation: "e", mode: "agent", agent }]);
  assert.equal(groups.length, 4);
  assert.equal(groups.find(value => value.key === "agent:reader")?.count, 2);
  assert.equal(groups.reduce((sum, group) => sum + group.count, 0), 5);
});

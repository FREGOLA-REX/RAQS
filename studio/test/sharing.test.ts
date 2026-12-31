// Private and shared learned assets (platform design §303): who reads each, which a member's package may change, and how
// a consolidation's cases are drawn from the agents that read what it changes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mountedOn, type Organization } from "../src/agents/organization.ts";
import type { Sample } from "../src/learning/curator.ts";
import { stratifiedCases } from "../src/learning/judgment.ts";
import { privateTo, readersOf } from "../src/learning/sharing.ts";

const organization: Pick<Organization, "tree" | "plugins" | "skills"> = {
  skills: [
    { id: "skill-data", name: "Data", kind: "skill", scope: "test", readers: { "data-steward": ["direct"] } },
    { id: "skill-shared", name: "Shared", kind: "skill", scope: "test", readers: { "research-assistant": ["mount_all"], "data-steward": ["direct"], "report-reader": ["direct"] } },
    { id: "skill-fees", name: "Fees", kind: "skill", scope: "test", readers: { "report-reader": ["plugin:plugin-costs"] } },
    { id: "skill-waiting", name: "Waiting", kind: "skill", scope: "test", readers: {} },
  ],
  plugins: [{ id: "plugin-costs", name: "Costs", skills: ["skill-fees", "skill-waiting"], agents: ["report-reader"] }],
  tree: {
    nodes: {
      "research-assistant": { parent: null, mounts: [], mount_all: true, excluded: ["skill-data", "skill-fees", "skill-waiting"] },
      "data-steward": { parent: "research-assistant", mounts: ["skill-data", "skill-shared"] },
      "report-reader": { parent: "research-assistant", mounts: ["skill-shared", "plugin-costs"] },
    },
  },
};

test("structural access and recent reads both protect shared assets, even if a Plugin component has no present readers", () => {
  assert.deepEqual(mountedOn(organization, "skill-data"), ["data-steward"]);
  assert.deepEqual(mountedOn(organization, "skill-fees"), ["report-reader"], "through the plugin it is attached to");
  assert.deepEqual(mountedOn(organization, "skill-shared"), ["research-assistant", "data-steward", "report-reader"]);
  assert.deepEqual(readersOf({ id: "skill-data", kind: "skill" }, organization), ["data-steward"]);
  assert.deepEqual(readersOf({ id: "skill-data", kind: "skill" }, organization, { "research-assistant": 2 }), ["data-steward", "research-assistant"], "the root reads it once it did");
  assert.deepEqual(readersOf({ id: "playbook-data-steward", kind: "playbook" }, organization), ["data-steward"]);
  assert.equal(readersOf({ id: "memory-x", kind: "memory_entry", reader: { scope: "project", owner: "p1" } }, organization), "many");
  assert.equal(privateTo({ id: "skill-data", kind: "skill" }, "data-steward", organization), true);
  assert.equal(privateTo({ id: "skill-data", kind: "skill" }, "data-steward", organization, { "research-assistant": 1 }), false, "read by another agent, it is shared");
  assert.equal(privateTo({ id: "skill-shared", kind: "skill" }, "data-steward", organization), false);
  assert.equal(privateTo({ id: "skill-fees", kind: "skill" }, "report-reader", organization), false);
  assert.equal(privateTo({ id: "skill-waiting", kind: "skill" }, "report-reader", organization), false);
  assert.equal(privateTo({ id: "memory-y", kind: "memory_entry", reader: { scope: "agent", owner: "data-steward" } }, "data-steward", organization), true);
  assert.equal(privateTo({ id: "playbook-report-reader", kind: "playbook" }, "data-steward", organization), false);
  assert.equal(privateTo({ id: "playbook-report-reader", kind: "playbook" }, "report-reader", organization), false);
  assert.equal(privateTo({ id: "playbook-data-steward", kind: "playbook" }, "data-steward", organization), true);
});

const sample = (root: string, at: number, node: string, defect = false): Sample => ({ root, conversation: "c", at, nodes: [node], capture: `art-${root}`, replayable: [node], agent: node, work_kind: "other", source: defect ? "open_defect" : "went_well", ...(defect ? { defect: { what: "A slip.", node, component: "hard" as const } } : {}) });

test("a consolidation's cases: one for each agent that reads what changes, the rest by its reads, within the same runs", () => {
  const samples = [
    ...Array.from({ length: 30 }, (_, index) => sample(`a${index}`, index, "data-steward")),
    ...Array.from({ length: 30 }, (_, index) => sample(`b${index}`, index, "report-reader")),
    sample("c0", 1, "research-assistant"),
    sample("d0", 50, "data-steward", true),
    sample("read", 60, "data-steward"),
  ];
  const cases = stratifiedCases(samples, [{ node: "data-steward", weight: 30 }, { node: "report-reader", weight: 10 }, { node: "research-assistant", weight: 0 }], new Set(["read"]), 160);
  const by = (node: string) => cases.filter((item) => item.node === node);
  assert.equal(cases.length, 40, "160 runs whatever the number of readers");
  assert.deepEqual(by("research-assistant").map((item) => item.case), ["c0"], "a reader with no recent read: one case, left alone");
  assert.ok(by("data-steward").length > by("report-reader").length * 2, "the most read get the most cases");
  assert.equal(by("data-steward")[0]!.case, "d0", "an agent's D_accept improvement case comes first");
  assert.ok(!cases.some((item) => item.case === "read"), "never work a study read");
  assert.equal(new Set(cases.map((item) => item.case)).size, cases.length, "a case is drawn once");
  // Few cases: every stratum still gets its one first.
  assert.deepEqual(stratifiedCases([sample("x", 1, "data-steward"), sample("y", 1, "report-reader")], [{ node: "data-steward", weight: 100 }, { node: "report-reader", weight: 1 }], new Set()).map((item) => item.node).sort(), ["data-steward", "report-reader"]);
});

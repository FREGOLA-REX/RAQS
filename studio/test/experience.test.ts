// Captured experience stays within the engine's limit however much work it covers: every conversation in the
// captured tree shares one budget, and Chinese text is counted in characters.

import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { conversationsOf, experience, type ExperienceSource } from "../src/learning/experience.ts";
import { HelpersDoc } from "../src/agent/subagents.ts";
import { TeamDoc } from "../src/team/team.ts";
import { WorkDoc } from "../src/agent/work.ts";
import { PlanDoc } from "../src/agent/plan.ts";
import { PlannerDoc, PlannerRunsDoc } from "../src/agent/planner.ts";
import type { JsonObject } from "../src/engine/client.ts";

const long = (label: string) => `${label}：${"成交量放大以后的扣费回测与账户核对，".repeat(12_000)}`;

function conversation(label: string): Message[] {
  return [
    { role: "user", content: `Task: ${label}`, timestamp: 0 },
    { role: "assistant", content: [{ type: "text", text: long(`${label} 过程`) }], timestamp: 0 } as unknown as Message,
    { role: "assistant", content: [{ type: "text", text: long(`${label} 结论`) }], timestamp: 0 } as unknown as Message,
  ];
}

test("a capture of a large tree of work shares one budget and fits the engine's limit", async () => {
  // One conversation with eight units, each with three members of its own: 33 conversations of long work.
  const units = (prefix: number, count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, index) => [`u${index + 1}`, { mode: "research", status: "done", title: `工作 ${prefix}-${index}`, conversation: String(prefix * 100 + index + 1) }]));
  const reader = {
    snapshot: async (doc: unknown, id: number) => {
      if (doc === TeamDoc) return undefined;
      if (id === 1) return { units: units(1, 8) };
      if (id < 200) return { units: units(id, 3) };
      return { units: {} };
    },
    context: async (id: number) => ({ messages: conversation(`对话 ${id}`) }),
  } as unknown as ExperienceSource;
  const record = await experience(reader, 1 as never, "放量比较", BG);
  const view = JSON.parse(JSON.stringify(record), (key, value) => key === "_original" ? undefined : value);
  const size = JSON.stringify(view).length;
  assert.ok(size <= 600_000, `the record is ${size} characters`);
  const first = (record.units as Record<string, unknown>[])[0]!;
  const original = first._original as { process: string; answer: string };
  assert.ok(original.process.includes(long("对话 101 过程")), "the native source is retained before review cuts");
  assert.equal(original.answer, long("对话 101 结论"));
  assert.ok(String(first.answer).length > 1000 && String(first.process).length > 1000, "every conversation keeps a share of its process and answer");
});

test("a unit's own report coming back after it said it waits is not a send-back; a second handed message is (§217, finding 163)", async () => {
  const user = (content: string) => ({ role: "user", content, timestamp: 0 }) as Message;
  const say = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 }) as unknown as Message;
  const entries = (id: number, second: string) => [
    { id: id * 10 + 1, conversationId: id, kind: "pi.user", model: [user("Work: Read the report.")] },
    { id: id * 10 + 2, conversationId: id, kind: "pi.assistant", model: [say("A checker is on the claims; I wait for its report.")] },
    { id: id * 10 + 3, conversationId: id, kind: second, model: [user(second === "raqs.work-report" ? "[Work unit u1 \"Check\" done]\nAll checked." : "Also read the appendix.")] },
    { id: id * 10 + 4, conversationId: id, kind: "pi.assistant", model: [say("The report checks out.")] },
  ];
  const reader = {
    snapshot: async (doc: unknown, id: number) => (doc === WorkDoc && id === 1 ? { units: { u1: { mode: "agent", status: "done", title: "Delegated", conversation: "2" }, u2: { mode: "agent", status: "done", title: "Sent back", conversation: "3" } } } : undefined),
    context: async (id: number) => {
      const own = id === 2 ? entries(2, "raqs.work-report") : id === 3 ? entries(3, "pi.user") : [{ id: 1, conversationId: 1, kind: "raqs.user", model: [user("Read it.")] }];
      return { messages: own.flatMap((entry) => entry.model), entries: own };
    },
  } as unknown as ExperienceSource;
  const record = await experience(reader, 1 as never, "Reading", BG);
  const [delegated, sentBack] = record.units as { first?: { settled?: boolean }; input_count: number }[];
  assert.equal(delegated!.input_count, 2);
  assert.equal(delegated!.first, undefined, "its first input did not run alone to an end: the report it waited for came back");
  assert.equal(sentBack!.first?.settled, true, "a message handed after its answer is a send-back");
});

test("a question the user skipped is captured as their act, never quoted as their words (X1)", async () => {
  const said = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
  const answer = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 }) as unknown as Message;
  const entries = [
    { id: 1, conversationId: 1, kind: "raqs.user", data: { text: "Price my trades.", root: "1/a" }, model: [said("Price my trades.")] },
    { id: 2, conversationId: 1, kind: "pi.assistant", model: [answer("Which commission do you pay?")] },
    { id: 3, conversationId: 1, kind: "raqs.user", data: { text: "Skipped the question", root: "1/b", question: 1, skipped: true }, model: [said('You asked "Which commission do you pay?", and the user skipped it.')] },
    { id: 4, conversationId: 1, kind: "pi.assistant", model: [answer("Priced at the usual 0.025%.")] },
  ];
  const reader = {
    snapshot: async () => undefined,
    context: async () => ({ messages: entries.flatMap((entry) => entry.model), entries }),
  } as unknown as ExperienceSource;
  const record = await experience(reader, 1 as never, "Pricing", BG);
  assert.deepEqual(record.said, ["Price my trades.", "[The user skipped the agent's question, with no words of their own.]"]);
});

test("the Planner's run is captured with the plan it handed in as its answer, never as no final answer (§305's group-layer L2)", async () => {
  const planning: Message[] = [
    { role: "user", content: "The request: Price the trades.\n\nThe caller: Research Assistant.", timestamp: 0 },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "plan_propose", arguments: { goal: "Price", steps: [] } }], timestamp: 0 } as unknown as Message,
    { role: "toolResult", toolCallId: "c1", toolName: "plan_propose", content: [{ type: "text", text: "Plan recorded." }], isError: false, timestamp: 0 },
  ];
  const capture = async (proposal: unknown) => {
    const reader = {
      snapshot: async (doc: unknown, id: number) => doc === PlanDoc && id === 1 ? { order: ["p1"], plans: { p1: { id: "p1", goal: "Price", revision: 1, state: "active", steps: [], made: { by: "planner", run: "9", methods: [] } } } } : doc === PlannerDoc && id === 9 ? { proposal } : undefined,
      context: async (id: number) => ({ messages: id === 9 ? planning : [{ role: "user", content: "Price the trades.", timestamp: 0 }, { role: "assistant", content: [{ type: "text", text: "Priced." }], timestamp: 0 }] }),
    } as unknown as ExperienceSource;
    return ((await experience(reader, 1 as never, "Pricing", BG)).planner as { answer: string }[])[0]!.answer;
  };
  assert.match(await capture({ goal: "Price", steps: [], rationale: "One step." }), /^The Planner handed in its plan with plan_propose/);
  assert.equal(await capture({ none: "The named reviewer's scope does not cover this." }), "The Planner made no plan: The named reviewer's scope does not cover this.");
});

test("a plan the host made around a single delegation is captured as such, not as the agent's own (§308)", async () => {
  const capture = async (made: JsonObject) => {
    const reader = {
      snapshot: async (doc: unknown, id: number) => (doc === PlanDoc && id === 1 ? { order: ["p1"], plans: { p1: { id: "p1", goal: "Price", revision: 1, state: "active", steps: [{ id: "s1", title: "Price", dependsOn: [], status: "delivered", revision: 1, assignee: { kind: "general" } }], made } } } : undefined),
      context: async () => ({ messages: [{ role: "user", content: "Price the trades.", timestamp: 0 }, { role: "assistant", content: [{ type: "text", text: "Priced." }], timestamp: 0 }] }),
    } as unknown as ExperienceSource;
    return ((await experience(reader, 1 as never, "Pricing", BG)).plans as { made_by: string }[])[0]!.made_by;
  };
  assert.equal(await capture({ by: "delegation", unit: "u1" }), "a single delegation");
  assert.equal(await capture({ by: "delegation", unit: "u1", revised: true }), "a single delegation, then revised by the agent");
});

test("T1-09: helper runs carry root for request slicing, expose _original.conversation, and flow into conversationsOf", async () => {
  const said = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
  const answer = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 }) as unknown as Message;
  const entries = [
    { id: 1, conversationId: 1, kind: "raqs.user", data: { text: "Turn 1", root: "1/t1" }, model: [said("Turn 1")] },
    { id: 2, conversationId: 1, kind: "pi.assistant", model: [answer("Turn 1 done.")] },
    { id: 3, conversationId: 1, kind: "raqs.user", data: { text: "Turn 2", root: "1/t2" }, model: [said("Turn 2")] },
    { id: 4, conversationId: 1, kind: "pi.assistant", model: [answer("Turn 2 done.")] },
  ];
  const reader = {
    snapshot: async (doc: unknown, id: number) => {
      if (doc === HelpersDoc && id === 1) {
        return {
          runs: [
            { helper: "workspace_finder", task: "Turn 1 lookup", conversation: "21", call: "c1", root: "1/t1", at: 1 },
            { helper: "document_reader", task: "Turn 2 read", conversation: "22", call: "c2", root: "1/t2", at: 2 },
            { helper: "evidence_reader", task: "Legacy run without root", conversation: "23", call: "c3", at: 0 },
          ],
        };
      }
      if (doc === WorkDoc && id === 1) {
        return { units: { u1: { mode: "general", status: "done", title: "Sub", conversation: "30" } } };
      }
      if (doc === HelpersDoc && id === 30) {
        return { runs: [{ helper: "document_reader", task: "Nested helper", conversation: "31", call: "c4", root: "1/t1", at: 3 }] };
      }
      return undefined;
    },
    history: async (id: number) => (id === 1 ? entries : undefined),
    context: async (id: number) => {
      if (id === 1) return { messages: entries.flatMap((entry) => entry.model), entries };
      return { messages: [said(`Task for ${id}`), answer(`Answer from ${id}`)] };
    },
  } as unknown as ExperienceSource;

  // Slicing at turn 1 excludes turn 2's helper while preserving turn 1 and legacy runs.
  const sliced = await experience(reader, 1 as never, "Sliced", BG, "1/t1");
  const slicedHelpers = sliced.helpers as { task: string; root?: string; _original: { conversation: string } }[];
  assert.deepEqual(
    slicedHelpers.map((item) => [item.task, item._original.conversation]),
    [["Turn 1 lookup", "21"], ["Legacy run without root", "23"]],
    "turn 2 helper never leaks into turn 1 slice",
  );
  assert.deepEqual(conversationsOf(sliced, "1").sort(), ["1", "21", "23"]);

  // Un-sliced capture includes root, unit, nested helper, and all top-level helpers, deduplicated.
  const full = await experience(reader, 1 as never, "Full", BG);
  assert.deepEqual(conversationsOf(full, "1").sort(), ["1", "21", "22", "23", "30", "31"]);
});

test("T1-10: PlannerRunsDoc captures none and superseded replan runs alongside active plans, deduplicated and attributed in conversationsOf", async () => {
  const said = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
  const answer = (text: string) => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 }) as unknown as Message;
  const entries = [
    { id: 1, conversationId: 1, kind: "raqs.user", data: { text: "Turn 1", root: "1/t1" }, model: [said("Turn 1")] },
    { id: 2, conversationId: 1, kind: "pi.assistant", model: [answer("Turn 1 done.")] },
    { id: 3, conversationId: 1, kind: "raqs.user", data: { text: "Turn 2", root: "1/t2" }, model: [said("Turn 2")] },
    { id: 4, conversationId: 1, kind: "pi.assistant", model: [answer("Turn 2 done.")] },
  ];
  const reader = {
    snapshot: async (doc: unknown, id: number) => {
      if (doc === PlanDoc && id === 1) {
        return {
          order: ["p1"],
          plans: { p1: { id: "p1", goal: "Compare", revision: 2, state: "active", root: "1/t1", steps: [], made: { by: "planner", run: "12", playbook: "pb-v1", methods: [] } } },
        };
      }
      if (doc === PlannerRunsDoc && id === 1) {
        return {
          runs: [
            { conversation: "10", call: "c1", root: "1/t1", playbook: "pb-v1", at: 1 }, // proposal.none
            { conversation: "11", call: "c2", root: "1/t1", plan: "p1", playbook: "pb-v1", at: 2 }, // superseded by run 12
            { conversation: "12", call: "c3", root: "1/t1", plan: "p1", playbook: "pb-v1", at: 3 }, // active plan.made.run
            { conversation: "13", call: "c4", root: "1/t2", playbook: "pb-v1", at: 4 }, // turn 2 none run
          ],
        };
      }
      if (doc === PlannerDoc && id === 10) return { proposal: { none: "One lookup suffices." } };
      if (doc === PlannerDoc && id === 11) return { proposal: { goal: "Compare", steps: [], rationale: "Initial split." } };
      if (doc === PlannerDoc && id === 12) return { proposal: { goal: "Compare", steps: [], rationale: "Replanned split." } };
      if (doc === PlannerDoc && id === 13) return { proposal: { none: "Turn 2 lookup." } };
      return undefined;
    },
    history: async (id: number) => (id === 1 ? entries : undefined),
    context: async (id: number) => {
      if (id === 1) return { messages: entries.flatMap((entry) => entry.model), entries };
      return { messages: [said(`Planner brief ${id}`), answer("Handed in.")] };
    },
  } as unknown as ExperienceSource;

  // Slicing at turn 1 keeps runs 10 (none), 11 (superseded), and 12 (active p1), deduplicated, and excludes turn 2 run 13.
  const sliced = await experience(reader, 1 as never, "Planner runs", BG, "1/t1");
  const planner = sliced.planner as { plan: string | null; outcome?: string; superseded?: boolean; playbook: string | null; _original: { conversation: string } }[];
  assert.deepEqual(
    planner.map((item) => [item._original.conversation, item.plan, item.outcome ?? "active", item.superseded ?? false, item.playbook]),
    [
      ["10", null, "none", false, "pb-v1"],
      ["11", null, "superseded", true, "pb-v1"],
      ["12", "p1", "active", false, "pb-v1"],
    ],
  );
  assert.deepEqual(conversationsOf(sliced, "1").sort(), ["1", "10", "11", "12"]);

  // Full capture also includes turn 2 run 13.
  const full = await experience(reader, 1 as never, "Planner runs full", BG);
  assert.deepEqual(conversationsOf(full, "1").sort(), ["1", "10", "11", "12", "13"]);
});

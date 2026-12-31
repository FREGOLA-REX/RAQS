// What needs the user (platform design §170): one derivation from the owners of each state, in the order decide,
// answer, reply, failed, new; a request listed once; a read conversation's failure no longer the user's; three scopes.
import assert from "node:assert/strict";
import { test } from "node:test";
import { needsYouOf, type NeedsYouRecords } from "../src/shared/needs-you.ts";

const conversation = (id: string, extra: Partial<NeedsYouRecords["conversations"][number]> = {}) => ({ id, title: `Conversation ${id}`, archived: false, updated: Number(id), ...extra });
const proposal = (id: string, extra: Partial<NeedsYouRecords["proposals"][number]> = {}) => ({ id, asset_id: `asset-${id}`, asset: { kind: "skill", name: `Skill ${id}` }, parent: null, source: "study-x", created: 1, standing: "waiting", ...extra });
const question = (conversation: string, unit: string, asked: number, plan: string | null = null) => ({ conversation, plan, unit, title: `Unit ${unit}`, question: { id: 1, text: `Which window for ${unit}?`, options: ["Short", "Long"], recommended: "Long", asked } });
const run = (n: number, outcome: string, ended: number, note?: string) => ({ n, due: ended - 10, started: ended - 5, ended, outcome, ...(note ? { note } : {}) });

const records: NeedsYouRecords = {
  conversations: [
    conversation("10", { project: "project-a" }),
    conversation("11", { project: "project-a" }),
    conversation("12"),
    conversation("13", { unread: true }),
    conversation("14", { unread: true, project: "project-a" }),
    conversation("15", { unread: false }),
    conversation("16", { archived: true }),
    conversation("17", { unread: true }),
  ],
  proposals: [
    proposal("p-late", { created: 30 }),
    proposal("p-early", { created: 20, source: "study-a", asset: { kind: "strategy", name: "Reversal" } }),
    proposal("p-checking", { standing: "checking" }),
    proposal("p-learned", { created: 25, learned_from: [{ conversation: "11" }] }),
  ],
  questions: [question("10", "u2", 50), question("12", "u1", 40), question("16", "u1", 10)],
  work: [
    { conversation: "10", plan: null, goal: "Read the report", state: "needs_you", updated: 10 },
    { conversation: "10", plan: "p2", goal: "Compare the windows", state: "needs_you", updated: 10 },
    { conversation: "11", plan: "p1", goal: "Backtest", state: "running", updated: 11 },
    { conversation: "12", plan: null, goal: "Window", state: "needs_you", updated: 12 },
  ],
  schedules: [
    { id: "sch-1", name: "Nightly brief", kind: "request", conversation: "13", runs: [run(1, "done", 100), run(2, "failed", 200, "The model service was down"), run(3, "skipped", 300)] },
    { id: "sch-2", name: "Weekly review", kind: "request", conversation: "15", runs: [run(1, "stopped_tokens", 150)] },
    { id: "sch-3", name: "Price refresh", kind: "refresh", runs: [run(1, "failed", 120), run(2, "running", 130)] },
    { id: "sch-4", name: "Morning summary", kind: "request", conversation: "17", runs: [run(1, "done", 170)] },
    { id: "sch-5", name: "Recovered refresh", kind: "refresh", runs: [run(1, "failed", 80), run(2, "done", 90)] },
  ],
};

test("everything not archived, in the order decide, answer, reply, failed, new, with counts", () => {
  const read = needsYouOf(records);
  const lines = read.items.map((item) => [item.kind, "proposal" in item ? item.proposal : "schedule" in item && item.schedule ? item.schedule.id : "unit" in item ? `${item.conversation}/${item.unit}` : `${item.conversation}/${"plan" in item ? item.plan : ""}`]);
  assert.deepEqual(lines, [
    ["decide", "p-early"], ["decide", "p-learned"], ["decide", "p-late"],
    ["answer", "12/u1"], ["answer", "10/u2"],
    ["reply", "10/p2"],
    ["failed", "sch-1"], ["failed", "sch-3"],
    ["new", "sch-4"], ["new", "14/"],
  ]);
  assert.deepEqual(read.counts, { decide: 3, answer: 2, reply: 1, failed: 2, new: 2 });
});

test("a request waiting through its unit's question is listed once; one waiting by itself is listed as a reply", () => {
  const read = needsYouOf(records);
  assert.ok(!read.items.some((item) => item.kind === "reply" && item.conversation === "12"), "the unit's question stands for its request");
  assert.ok(read.items.some((item) => item.kind === "reply" && item.conversation === "10" && item.plan === "p2"), "another plan of the same conversation waits on its own");
  const asked = read.items.find((item) => item.kind === "answer" && item.conversation === "12");
  assert.deepEqual(asked && "question" in asked ? asked.question : null, { id: 1, text: "Which window for u1?", options: ["Short", "Long"], recommended: "Long" });
});

test("a failed run is the user's until they open its conversation; a refresh's until its next run settles", () => {
  const read = needsYouOf(records);
  const failed = read.items.filter((item) => item.kind === "failed");
  assert.deepEqual(failed.map((item) => item.kind === "failed" && [item.schedule.name, item.outcome, item.note, item.conversation]), [["Nightly brief", "failed", "The model service was down", "13"], ["Price refresh", "failed", null, null]], "a skipped or running run does not hide the failure before it");
  assert.ok(!read.items.some((item) => "schedule" in item && item.schedule?.id === "sch-2"), "a stopped run whose conversation was opened is no longer listed");
  assert.ok(!read.items.some((item) => "schedule" in item && item.schedule?.id === "sch-5"), "a refresh that ran again is no longer listed");
  assert.ok(!read.items.some((item) => item.kind === "new" && item.conversation === "13"), "an unread conversation listed for its failure is not listed again as new");
});

test("a project's scope keeps its conversations and the proposals from its studies or learned in it", () => {
  const read = needsYouOf(records, { project: "project-a", studies: ["study-a"] });
  assert.deepEqual(read.items.map((item) => [item.kind, "proposal" in item ? item.proposal : item.conversation]), [["decide", "p-early"], ["decide", "p-learned"], ["answer", "10"], ["reply", "10"], ["new", "14"]]);
  assert.ok(!read.items.some((item) => item.kind === "failed"), "a data refresh belongs to no project");
});

test("a conversation's scope keeps that conversation, archived or not, and the proposals learned in it", () => {
  assert.deepEqual(needsYouOf(records, { conversation: "16" }).items.map((item) => item.kind), ["answer"]);
  assert.deepEqual(needsYouOf(records, { conversation: "11" }).items.map((item) => [item.kind, "proposal" in item ? item.proposal : ""]), [["decide", "p-learned"]]);
  assert.equal(needsYouOf(records).items.some((item) => "conversation" in item && item.conversation === "16"), false, "an archived conversation is left out of the whole list");
});

test("each item names its project, a proposal those of its study and the conversations it was learned in, and counts are kept per project (§193 P7)", () => {
  const list = needsYouOf({ ...records, studyProjects: { "study-a": ["project-b"] } });
  const decided = Object.fromEntries(list.items.flatMap((item) => (item.kind === "decide" ? [[item.proposal, item.projects]] : [])));
  assert.deepEqual(decided, { "p-late": [], "p-early": ["project-b"], "p-learned": ["project-a"] });
  // project-a: the reply and the answer in 10, and the new run in 14, and the learned proposal; project-b: its study's proposal.
  const inA = list.items.filter((item) => (item.kind === "decide" ? item.projects.includes("project-a") : "project" in item && item.project === "project-a")).length;
  assert.deepEqual(list.by_project, { "project-a": inA, "project-b": 1 });
  assert.equal(needsYouOf(records).items.find((item) => item.kind === "decide" && item.proposal === "p-early")?.kind, "decide", "without study projects a proposal is still listed");
});

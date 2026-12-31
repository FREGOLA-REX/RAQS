// Each item that needs the user reads as one line with one action into its owner's place (platform design §141).
import assert from "node:assert/strict";
import { test } from "node:test";
import { urlOf } from "../src/shared/pages.ts";
import type { NeedsYou, NeedsYouItem } from "../src/shared/needs-you.ts";
import { needsYouGroups, needsYouLine } from "../web/src/ui/needsYouReading.ts";
import { NEEDS } from "../web/src/ui/states.ts";

const place = { conversation: "41", title: "Reversal after costs", project: "project-a" };
const items: NeedsYouItem[] = [
  { kind: "decide", proposal: "proposal-1", asset_id: "strategy-1", asset: { kind: "strategy", name: "SSE 50 momentum" }, parent: { kind: "strategy", name: "SSE 50 momentum" }, source: "study-1", at: 1, projects: ["project-a"] },
  { ...place, kind: "answer", unit: "u1", unit_title: "Cost check", question: { id: 3, text: "Which universe?", options: ["CSI 300"] }, at: 2 },
  { ...place, kind: "reply", plan: "p1", goal: "Compare two reports", at: 3 },
  { conversation: null, title: "Daily refresh", project: null, kind: "failed", schedule: { id: "s1", name: "Daily refresh" }, outcome: "stopped_wall", note: null, at: 4 },
  { ...place, kind: "new", schedule: { id: "s2", name: "Morning check" }, at: 5 },
];

test("each kind opens its owner's place with one action", () => {
  const [decide, answer, reply, failed, fresh] = items.map(needsYouLine);
  assert.equal(urlOf(decide!.target), "/strategies/strategy-1");
  assert.equal(decide!.fragment, "proposal:proposal-1");
  assert.equal(decide!.hue, "strategy");
  assert.equal(answer!.what, NEEDS.answer);
  assert.equal(answer!.title, "Which universe?");
  assert.equal(answer!.where, "Cost check · Reversal after costs");
  assert.equal(urlOf(answer!.target), "/c/41");
  assert.equal(reply!.title, "Compare two reports");
  assert.equal(failed!.where, "Reached its time limit");
  assert.equal(urlOf(failed!.target), "/schedules");
  assert.equal(failed!.action, "Open Schedules");
  assert.equal(fresh!.where, "From Morning check");
});

test("new results are counted apart from what asks for an action", () => {
  const list: NeedsYou = { items, counts: { decide: 1, answer: 1, reply: 1, failed: 1, new: 1 }, by_project: {} };
  const groups = needsYouGroups(list);
  assert.equal(groups.count, 4);
  assert.deepEqual(groups.attention.map((line) => line.kind), ["decide", "answer", "reply", "failed"]);
  assert.deepEqual(groups.fresh.map((line) => line.kind), ["new"]);
});

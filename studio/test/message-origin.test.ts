import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTimeline, items, scheduledOrigin, type Entry } from "../web/src/chat/model.ts";

test("a schedule's request run reads as sent by the schedule, a typed message as typed", () => {
  const entries: Entry[] = [
    { id: 1, kind: "raqs.user", data: { text: "Refresh the SSE 50 momentum report", root: "schedule:sch-7f3:4" }, model: [{ role: "user", content: "Refresh the SSE 50 momentum report" }] },
    { id: 2, kind: "raqs.user", data: { text: "Why did it drop?", root: "ui:9a1c" }, model: [{ role: "user", content: "Why did it drop?" }] },
    { id: 3, kind: "raqs.user", data: { text: "No root at all" }, model: [{ role: "user", content: "No root at all" }] },
  ];
  const users = items({ ...emptyTimeline, entries }).items.filter((item) => item.kind === "user");
  assert.deepEqual(users.map((item) => item.kind === "user" ? item.origin : null), [{ schedule: "sch-7f3", run: 4 }, undefined, undefined]);
});

test("only a whole schedule root names a schedule run", () => {
  assert.deepEqual(scheduledOrigin("schedule:a:12"), { schedule: "a", run: 12 });
  for (const root of ["schedule:a", "schedule:a:b", "schedule::3", "xschedule:a:1", "schedule:a:1:2", 7, null, undefined]) assert.equal(scheduledOrigin(root), undefined);
});

test("a compaction reads as one line with its summary inside, never as a message the user sent (§136)", () => {
  const entries: Entry[] = [
    { id: 1, kind: "raqs.user", data: { text: "Compare the two weightings" }, model: [{ role: "user", content: "Compare the two weightings" }] },
    { id: 2, kind: "pi.compaction", data: { reason: "threshold" }, model: [{ role: "user", content: [{ type: "text", text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nIC_IR beat equal weights after costs (study-1).\n</summary>" }] }] },
  ];
  const shown = items({ ...emptyTimeline, entries }).items;
  assert.deepEqual(shown.map((item) => item.kind), ["user", "notice"]);
  const notice = shown[1]!;
  assert.ok(notice.kind === "notice" && notice.text.startsWith("Earlier messages were summarized") && notice.detail === "IC_IR beat equal weights after costs (study-1).", JSON.stringify(notice));
});

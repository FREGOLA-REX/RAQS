import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTimeline, reduce } from "../web/src/chat/model.ts";
import { observeReplyWait, quietMinutes, replyActivity } from "../web/src/chat/replyWait.ts";

test("quiet time measures unchanged observed activity, retaining it across equivalent poll snapshots", () => {
  const snapshot = { type: "snapshot", entries: [{ id: 10, kind: "raqs.user" }], run: { inputs: [101] }, tools: [] };
  const key = replyActivity(reduce(emptyTimeline, snapshot));
  const wait = observeReplyWait(undefined, key, 10_000);
  const same = replyActivity(reduce(emptyTimeline, structuredClone(snapshot)));
  assert.equal(observeReplyWait(wait, same, 130_000), wait, "polling does not restart the wait");
  assert.equal(quietMinutes(wait, same, 129_999), undefined);
  assert.equal(quietMinutes(wait, same, 130_000), 2);
  assert.equal(quietMinutes(wait, same, 310_000), 5);
  assert.equal(quietMinutes(wait, same, 5000), undefined, "a clock adjustment does not invent elapsed time");
});

test("observable progress and a new run reset the wait, while settlement removes it", () => {
  let timeline = reduce(emptyTimeline, { type: "run_start", inputs: [101] });
  let wait = observeReplyWait(undefined, replyActivity(timeline), 0);
  const progress = [
    { type: "message_start", message: { role: "assistant" } },
    { type: "message_update", changes: [{ type: "text_delta", contentIndex: 0, delta: "Reading" }] },
    { type: "message_end", entry: { id: 11, kind: "pi.assistant" } },
    { type: "tool_execution_start", toolCallId: "call-1", toolName: "data_describe" },
    { type: "tool_execution_update", toolCallId: "call-1", output: { append: "First source read" } },
    { type: "tool_execution_end", toolCallId: "call-1", entry: { id: 12, kind: "pi.tool-result" } },
    { type: "auto_retry_start", attempt: 1, at: 9000, errorMessage: "busy" },
    { type: "auto_retry_end" },
    { type: "run_start", inputs: [102] },
  ];
  for (const event of progress) {
    timeline = reduce(timeline, event);
    const key = replyActivity(timeline);
    const next = observeReplyWait(wait, key, 180_000);
    assert.notEqual(next, wait, event.type);
    assert.equal(quietMinutes(next, key, 180_000), undefined, event.type);
    wait = next;
  }
  timeline = reduce(timeline, { type: "run_end" });
  assert.equal(timeline.runInputs, undefined);
  assert.equal(observeReplyWait(wait, replyActivity(timeline), 300_000), undefined);
});

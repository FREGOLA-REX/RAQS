import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTimeline, reduce } from "../web/src/chat/model.ts";
import { queuedMessages } from "../src/shared/queued-messages.ts";

test("a refreshed queue preserves complete user text/order and excludes internal receipt/write inputs", () => {
  const text = "A long original\n" + "source ".repeat(4000);
  const user = (id: number, mode: string, text: string) => ({ id, mode, content: "Execution context differs", entry: { kind: "raqs.user", data: { text } } });
  const inbox = [user(4, "followUp", text), { id: 5, mode: "steer", entry: { kind: "raqs.work-report", data: { text: "Internal receipt" } } }, { id: 6, mode: "write", entry: { kind: "raqs.user", data: { text: "Not an input" } } }, user(7, "steer", "Use the revised scope")];
  const snapshot = reduce(emptyTimeline, { type: "snapshot", entries: [], inbox, run: { inputs: [3] } });
  assert.deepEqual(queuedMessages(snapshot.inbox!), [{ id: 4, text, steering: false }, { id: 7, text: "Use the revised scope", steering: true }]);
  const stopped = reduce(snapshot, { type: "run_end" });
  assert.equal(stopped.busy, false); assert.equal(stopped.runInputs, undefined);
  assert.deepEqual(queuedMessages(stopped.inbox!), queuedMessages(snapshot.inbox!), "a stopped/stalled reply does not fabricate queue consumption");
  assert.deepEqual(queuedMessages(reduce(stopped, { type: "inbox_update", items: [] }).inbox!), []);
});

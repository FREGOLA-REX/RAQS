import assert from "node:assert/strict";
import { test } from "node:test";
import { emptyTimeline, reduce } from "../web/src/chat/model.ts";

test("a streamed reply keeps the words its first partial carried, then grows by its changes (§185)", () => {
  let state = reduce(emptyTimeline, { type: "message_start", message: { role: "assistant", content: [{ type: "text", text: "A five-day reversal signal bets " }] } });
  state = reduce(state, { type: "message_update", changes: [{ type: "text_delta", contentIndex: 0, delta: "that stocks that fell" }] });
  assert.deepEqual(state.streaming, [{ type: "text", text: "A five-day reversal signal bets that stocks that fell" }]);
  const bare = reduce(emptyTimeline, { type: "message_start", message: { role: "assistant" } });
  assert.deepEqual(bare.streaming, [], "a start without content begins empty, as before");
  assert.equal(reduce(emptyTimeline, { type: "message_start", message: { role: "user", content: "hi" } }).streaming, undefined);
});

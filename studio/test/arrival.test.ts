// A result lands with motion only when it came back while its conversation was open (platform design §144).
import assert from "node:assert/strict";
import { test } from "node:test";
import { arrivedLive } from "../web/src/ui/arrival.ts";

test("history draws at rest; a result made after the conversation was first shown arrives", () => {
  const opened = 1_793_000_000_000;
  assert.equal(arrivedLive("c1", opened - 60_000, opened), false);
  assert.equal(arrivedLive("c1", opened + 5_000, opened + 9_000), true);
  // Seconds and milliseconds read the same.
  assert.equal(arrivedLive("c1", (opened + 5_000) / 1000, opened + 9_000), true);
  // Another conversation keeps its own first showing.
  assert.equal(arrivedLive("c2", opened + 5_000, opened + 10_000), false);
});

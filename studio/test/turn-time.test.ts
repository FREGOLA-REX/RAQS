import assert from "node:assert/strict";
import { test } from "node:test";
import { tookText, turnTook } from "../web/src/chat/turnTime.ts";

test("a settled turn's duration runs from the message that opened it to its last message's start", () => {
  // Conversation 1634's first turn on the QA data: the request at 0 s, its last answer started at 131.4 s.
  assert.equal(turnTook({ at: 1_000 }, [{ at: 1_400 }, { at: 16_100 }, { at: 132_400 }]), 131_400);
  assert.equal(turnTook(undefined, [{ at: 5_000 }, { at: 65_000 }]), 60_000, "no opening time: from the first message");
  assert.equal(turnTook({ at: 1_000 }, [{ at: 1_500 }]), undefined, "under a second says nothing");
  assert.equal(turnTook({ at: 1_000 }, [{}]), undefined);
});

test("durations read rounded", () => {
  assert.deepEqual([45_000, 131_400, 3_600_000, 3_960_000].map(tookText), ["45 s", "2 min", "1 h", "1 h 6 min"]);
});

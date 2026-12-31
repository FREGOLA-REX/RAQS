import assert from "node:assert/strict";
import { test } from "node:test";
import { untouched } from "../web/src/ui/recentConversations.ts";

test("a conversation left before its first message is untouched; one written in, retitled or configured is not", () => {
  assert.equal(untouched({ titled: false, created: 1793268241897, updated: 1793268241897 }), true, "QA 5772 as listed");
  assert.equal(untouched({ titled: true, created: 1793280670345, updated: 1793280823602 }), false);
  assert.equal(untouched({ titled: false, created: 1, updated: 2 }), false, "a first message whose title is still being written");
  assert.equal(untouched({ titled: true, created: 1, updated: 1 }), false, "named by the user");
});

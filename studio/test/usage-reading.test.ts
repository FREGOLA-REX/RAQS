import { test } from "node:test";
import assert from "node:assert/strict";
import { usageConversations } from "../web/src/assets/usageReading.ts";

test("usage provenance links only public conversations, keeps actual recency, and does not guess private or malformed roots", () => {
  const visible = [{ id: "7", title: "Earlier public conversation" }, { id: "9", title: "Latest public conversation" }];
  const roots = ["8/private-member", "9/actual-latest-request", "7/ui:earlier", "9/another-request", "7prefix/request", "007/request", "9", "arbitrary"];
  assert.deepEqual(usageConversations(roots, visible), [visible[1], visible[0]]);
  assert.deepEqual(usageConversations(["8/private-member"], visible), []);
  assert.deepEqual(usageConversations(roots, []), []);
});

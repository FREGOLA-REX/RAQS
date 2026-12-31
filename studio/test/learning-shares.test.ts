import assert from "node:assert/strict";
import { test } from "node:test";
import { learningShares } from "../web/src/agents/learningShares.ts";

test("learning reads as three shares in their own units, never one funnel", () => {
  // QA's overview on 2026-10-29.
  const shares = learningShares({ observed: 14, worth: 8, proposed: 3, offered: 3, adopted: 1, effective: 0, concerns: 0, rolledBack: 0 });
  assert.equal(shares.requests.line, "8 of 14 reviewed requests had something to learn");
  assert.deepEqual(shares.requests.parts.map((part) => part.value), [8, 6]);
  assert.equal(shares.changes.line, "1 of 3 proposed changes adopted · 3 passed review");
  assert.deepEqual(shares.changes.parts.map((part) => part.value), [1, 2, 0]);
  assert.equal(shares.after.line, "No adopted change judged in later work yet");
  assert.deepEqual(shares.after.parts.map((part) => part.value), [0, 0, 0, 1]);
});

test("empty and judged overviews say so", () => {
  const empty = learningShares({ observed: 0, worth: 0, proposed: 0, offered: 0, adopted: 0, effective: 0, concerns: 0, rolledBack: 0 });
  assert.deepEqual([empty.requests.line, empty.changes.line, empty.after.line], ["No finished request reviewed yet", "No change proposed yet", "Nothing adopted yet"]);
  const judged = learningShares({ observed: 1, worth: 1, proposed: 1, offered: 1, adopted: 1, effective: 1, concerns: 0, rolledBack: 0 });
  assert.equal(judged.after.line, "1 of 1 adopted change helped in later work");
  assert.equal(judged.requests.line, "1 of 1 reviewed request had something to learn");
});

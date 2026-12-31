// What a compaction summary carries besides the model's account (B07b R4, after CORAL): the user's own words in the
// summarized stretch, read from their entries, so a plan or agreement the summary gives the user can be checked.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { userWords } from "../src/agent/compaction.ts";

const entry = (kind: string, data: unknown) => ({ id: 1, kind, data }) as unknown as EntryRecord;

test("a summary keeps the user's own words, word for word and newest first to stay, and nothing else as theirs", () => {
  const entries = [
    entry("raqs.user", { text: "Does 20-day momentum survive costs on the SSE 50?", root: "2/r1" }),
    entry("raqs.work-report", { unit: "u1" }),
    entry("pi.user", { text: "[Work unit u1 done] the audit" }),
    entry("raqs.user", { text: "Use 5 bps commission, not 3.", root: "2/r2" }),
  ];
  assert.deepEqual(userWords(entries), ["Does 20-day momentum survive costs on the SSE 50?", "Use 5 bps commission, not 3."], "a unit's report is not the user's");
  const long = "x".repeat(4_000);
  const many = [...Array.from({ length: 6 }, (_, index) => entry("raqs.user", { text: `${index} ${long}` }))];
  const kept = userWords(many);
  assert.ok(kept.every((words) => words.length <= 1_501), "each is bounded");
  assert.equal(kept.at(-1)!.slice(0, 2), "5 ", "the newest stay");
  assert.ok(kept.join("").length <= 6_000);
});

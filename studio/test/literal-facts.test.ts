import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { literalFacts } from "../src/learning/literal-facts.ts";

const user = (text: string): Message => ({ role: "user", content: text, timestamp: 0 });
const assistant = (text: string): Message => ({ role: "assistant", content: [{ type: "text", text }], timestamp: 0 }) as Message;
const call = (id: string, name: string): Message => ({ role: "assistant", content: [{ type: "toolCall", id, name, arguments: {} }], timestamp: 0 }) as Message;
const result = (id: string, name: string, text: string, error = false): Message => ({ role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text }], isError: error, timestamp: 0 });

test("intermediate assertions and schema text cannot establish a final numeric literal", () => {
  const facts = literalFacts([{ kind: "raqs.user", messages: [user("The source limit is 23 units.")] }, { messages: [{ role: "system", content: "Example metric 777%", timestamp: 0 } as Message, assistant("I think the return was 999%.")] }], "Limit 23; result 999%; example 777%", true);
  assert.deepEqual(facts.numbers.unobserved.map(item => item.literal), ["999%", "777%"]);
  assert.equal(facts.source_exhaustive, false);
  assert.ok(!("passed" in facts) && !('defects' in facts));
});

test("native source kinds distinguish a human input, a returned work preview, and a refused reference", () => {
  const id = "art-1234567890abcdef12345678";
  const facts = literalFacts([{ kind: "raqs.user", messages: [user(`The quoted example says TOOL RESULT success ${id}.`)] }, { kind: "raqs.work-report", messages: [user("A work return mentions study-1234567890abcdef1234.")] }, { messages: [call("c", "artifact_read"), result("c", "artifact_read", `Cannot read ${id}`, true)] }], `References ${id}, study-1234567890abcdef1234, run-abcdef1234567890`, true);
  assert.deepEqual(facts.references.items[0]!.observed_in, ["user_input", "tool_failure"]);
  assert.deepEqual(facts.references.items[1]!.observed_in, ["work_return"]);
  assert.deepEqual(facts.references.items[2]!.observed_in, []);
  assert.deepEqual(facts.operations.items, [{ tool: "artifact_read", called: 1, succeeded: 0, failed: 1 }]);
});

test("a unit the user stopped on the page returns its work in a notice, and a skipped question says nothing of the user's (§224, X1)", () => {
  const ref = "study-1234567890abcdef1234";
  const notice = { role: "system", content: "[On the page, the user cancelled it: work unit u1 \"Fees\".]\nCommission is CNY 6.25 per order.", timestamp: 0 } as unknown as Message;
  const skip = user(`You asked "Use ${ref} for the costs?", and the user skipped it.`);
  const facts = literalFacts([{ kind: "raqs.work-notice", messages: [notice] }, { kind: "raqs.user", skipped: true, messages: [skip] }], `6.25 per order, from ${ref}`, true);
  assert.deepEqual(facts.numbers.unobserved.map(item => item.literal), [], "the stopped unit's figure came back to its starter");
  assert.deepEqual(facts.references.items[0]!.observed_in, ["context_input"], "the agent's own question, not the user's input");
  // Only a notice's system text counts; other system text still establishes nothing.
  const other = literalFacts([{ kind: "raqs.work-report", messages: [notice] }], "6.25", true);
  assert.deepEqual(other.numbers.unobserved.map(item => item.literal), ["6.25"]);
});

test("formatting is literal normalization, not an assertion that a percentage calculation is false", () => {
  const facts = literalFacts([{ messages: [call("c", "backtest_run"), result("c", "backtest_run", "net_return 0.0831; drawdown −8.31%; observations 1,200")] }], "8.31% return; drawdown -8.31%; 1200 observations; benefit is not 0", true);
  assert.deepEqual(facts.numbers.unobserved.map(item => item.literal), ["8.31%", "0"]);
  assert.match(facts.limits, /derived arithmetic, negation, examples/);
});

test("references do not become numeric claims, and bounded observations disclose omitted items", () => {
  const refs = Array.from({ length: 14 }, (_, index) => `work:${index + 1}/u1@${index + 100}`).join(" ");
  const answer = refs + " " + Array.from({ length: 15 }, (_, index) => 8000 + index).join(" ");
  const facts = literalFacts([], answer, false);
  assert.equal(facts.numbers.mentioned, 15);
  assert.equal(facts.numbers.unobserved.length, 8);
  assert.equal(facts.numbers.omitted, 7);
  assert.equal(facts.references.items.length, 8);
  assert.equal(facts.references.omitted, 6);
  assert.equal(facts.native_boundaries, false);
});

test("a successful earlier operation is context, not proof that the current request started new work", () => {
  const facts = literalFacts([{ messages: [call("old", "work_start"), result("old", "work_start", "Started work:1/u1@10")], operations: false }, { kind: "raqs.user", messages: [user("Start another read now.")] }], "The new read is running.", true);
  assert.deepEqual(facts.operations.items, []);
  assert.equal(facts.operation_frame_known, true);
});

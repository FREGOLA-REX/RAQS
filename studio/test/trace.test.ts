// The judge's view of a run: the final answer whole, small results whole, large results shortened and labeled as such.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { answerMetrics, judgeTrace } from "../src/agent/trace.ts";

const assistant = (content: Extract<Message, { role: "assistant" }>["content"]): Message =>
  ({ role: "assistant", content, api: "x", provider: "x", model: "x", usage: {} as never, stopReason: "stop", timestamp: 0 }) as Message;
const toolResult = (toolName: string, text: string): Message =>
  ({ role: "toolResult", toolCallId: toolName, toolName, content: [{ type: "text", text }], isError: false, timestamp: 0 }) as Message;

test("answer lengths measure the actual final text, not tool evidence, earlier commentary or UTF-16 storage units", () => {
  const messages: Message[] = [assistant([{ type: "text", text: "Earlier commentary ".repeat(1000) }]), toolResult("read", "Unrelated evidence ".repeat(10000)), assistant([{ type: "text", text: "A 😀 B" }])];
  assert.deepEqual(answerMetrics(messages), { whitespace_words: 3, unicode_code_points: 5 });
  assert.deepEqual(answerMetrics([toolResult("read", "No final answer was delivered")]), { whitespace_words: 0, unicode_code_points: 0 });
  const cited = [assistant([{ type: "text", text: "# Finding\nAlpha beta. [Source](output-original)" }])];
  assert.equal(answerMetrics(cited).whitespace_words, 5, "headings and citation tokens are included consistently");
});

test("answer length facts describe the unabridged answer even when a judge receives a bounded display", () => {
  const messages = [assistant([{ type: "text", text: "word ".repeat(20000).trim() }])];
  assert.equal(answerMetrics(messages).whitespace_words, 20000);
  assert.equal(answerMetrics(messages).unicode_code_points, 99999);
  assert.match(judgeTrace(messages).answer, /omitted for this review/);
});

test("a judge sees the whole final answer and labels only what it was shown shortened", () => {
  const describe = JSON.stringify({ id: "data-1", fields: ["open", "close", "industry"], rows: 7200 });
  const read = JSON.stringify({ evidence_ref: "res@r:p1[0:90000]", text: "x".repeat(90_000) });
  const answer = `H01 … ${"y".repeat(20_000)} E26 end`;
  const messages: Message[] = [
    { role: "user", content: "Read the report", timestamp: 0 },
    assistant([{ type: "toolCall", id: "a", name: "data_describe", arguments: {} }]),
    toolResult("data_describe", describe),
    assistant([{ type: "toolCall", id: "b", name: "resource_read", arguments: { section: "n1" } }]),
    toolResult("resource_read", read),
    assistant([{ type: "text", text: answer }]),
  ];
  const trace = judgeTrace(messages);
  assert.equal(trace.answer, answer, "the final answer reaches the judge whole");
  assert.ok(trace.process.includes(`TOOL RESULT data_describe: ${describe}`), "a small result reaches the judge whole");
  assert.match(trace.process, /TOOL RESULT resource_read: \[shortened for this review from \d+ characters; the agent received the full result\]/);
  assert.ok(trace.process.includes("res@r:p1[0:90000]"), "a shortened result keeps its handles");
  assert.ok(!trace.process.includes("_shortened"), "the agent-facing paging note is not shown to the judge");
  assert.ok(!trace.process.includes(answer.slice(0, 100)), "the answer is not repeated in the process");
});

test("a run longer than the judge's budget keeps its latest part and says what it left out", () => {
  const messages: Message[] = [{ role: "user", content: "Task", timestamp: 0 }];
  for (let index = 0; index < 900; index++) {
    messages.push(assistant([{ type: "toolCall", id: `c${index}`, name: "resource_read", arguments: { offset: index } }]));
    messages.push(toolResult("resource_read", "z".repeat(5_000)));
  }
  messages.push(assistant([{ type: "text", text: "Final." }]));
  const trace = judgeTrace(messages);
  assert.ok(trace.process.length + trace.answer.length <= 200_000);
  assert.match(trace.process, /^…\[the opening \d+ characters of the process omitted for this review\]…/);
  assert.equal(trace.answer, "Final.");
});

test("in a conversation the user reads, the whole reply since the last message is the answer, and earlier text says it was shown", () => {
  const messages: Message[] = [
    { role: "user", content: "Read the report and draft a study", timestamp: 0 },
    assistant([{ type: "text", text: "Reading is under way." }, { type: "toolCall", id: "a", name: "work_start", arguments: {} }]),
    toolResult("work_start", "Started u1."),
    { role: "user", content: "[Work unit u1 done] Checked 13 of 13 claims.", timestamp: 0 },
    assistant([{ type: "text", text: "All 13 claims were checked; three hypotheses can be tested. Please confirm the costs." }, { type: "toolCall", id: "b", name: "present", arguments: {} }]),
    toolResult("present", "Shown to the user."),
    assistant([{ type: "text", text: "Do you approve these settings?" }]),
  ];
  const shown = judgeTrace(messages, { shown: true });
  assert.equal(shown.answer, "All 13 claims were checked; three hypotheses can be tested. Please confirm the costs.\n\nDo you approve these settings?", "everything the user read after the last message");
  assert.match(shown.process, /AGENT \(shown to the user\): Reading is under way\./);
  const handed = judgeTrace(messages);
  assert.equal(handed.answer, "Do you approve these settings?", "a unit hands back its final text");
  assert.match(handed.process, /AGENT: All 13 claims were checked/);
});


test("an exact capture retains long user words, tool arguments/results and answer while its review remains bounded", () => {
  const user = "Original task. " + "u".repeat(9000) + " USER_TAIL";
  const args = "a".repeat(9000) + " ARG_TAIL";
  const source = "s".repeat(90000) + " SOURCE_TAIL";
  const answer = "r".repeat(90000) + " ANSWER_TAIL";
  const messages: Message[] = [{ role: "user", content: user, timestamp: 1 }, assistant([{ type: "toolCall", id: "read", name: "resource_read", arguments: { text: args } }]), toolResult("resource_read", source), assistant([{ type: "text", text: answer }])];
  const exact = judgeTrace(messages, { exact: true });
  assert.ok(exact.process.includes(user));
  assert.ok(exact.process.includes(JSON.stringify({ text: args })));
  assert.ok(exact.process.includes(source));
  assert.equal(exact.answer, answer);
  const view = judgeTrace(messages);
  assert.ok(!view.process.includes("SOURCE_TAIL"));
  assert.match(view.process, /shortened for this review/);
  assert.ok(view.answer.includes("omitted for this review"));
});

test("what the platform told the agent mid-conversation is shown to the judge as a notice, and an empty system entry is not (§224)", () => {
  const messages = [
    { role: "system", content: "", timestamp: 0 },
    { role: "user", content: "Price the trades.", timestamp: 0 },
    { role: "system", content: "[On the page, the user cancelled it: work unit u1 \"Fees\".]", timestamp: 0 },
    { role: "assistant", content: [{ type: "text", text: "The fee work was cancelled; here is what it found." }], timestamp: 0 },
  ] as unknown as Message[];
  const { process } = judgeTrace(messages, { exact: true });
  assert.match(process, /^PLATFORM NOTICE: \[On the page, the user cancelled it: work unit u1 "Fees"\.\]$/m);
  assert.equal(process.split("\n").filter((line) => line.startsWith("PLATFORM NOTICE")).length, 1);
});

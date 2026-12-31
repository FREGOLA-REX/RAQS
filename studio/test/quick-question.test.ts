import assert from "node:assert/strict";
import { test } from "node:test";
import { quickQuestionDraft, quickSnapshotTime, readQuickAnswer } from "../web/src/chat/quickQuestion.ts";

test("quick answers retain authored text and the producer timestamp without exposing internal transport fields", () => {
  const answer = "  A claim is not a verified result.\nOriginal source remains unread.  ";
  const packet = { answer, request: "private-request", snapshot: { observed_at: 1793145600000, omitted_frames: 2, omitted_chars: 30, through_entry: 11, limits: "internal metadata" } };
  const read = readQuickAnswer(packet);
  assert.equal(read.answer, answer);
  assert.deepEqual(read.snapshot, { observed_at: 1793145600000, omitted_frames: 2, omitted_chars: 30 });
  assert.equal(Object.hasOwn(read, "request"), false);
  const question = "What does [this] mean?\nPreserve the original question.";
  const draft = quickQuestionDraft(question, read);
  assert.ok(draft.includes(question));
  assert.ok(draft.endsWith(answer));
  assert.ok(draft.includes(quickSnapshotTime(packet.snapshot.observed_at)));
  assert.equal(packet.snapshot.through_entry, 11);
});

test("missing or malformed snapshot receipts cannot be presented as a current quick answer", () => {
  const valid = { answer: "Source-qualified answer.", snapshot: { observed_at: 1793145600000, omitted_frames: 0, omitted_chars: 0 } };
  for (const value of [null, [], {}, { ...valid, answer: "   " }, { ...valid, snapshot: null }, ...[NaN, Infinity, 9e20, "today", null].map(observed_at => ({ ...valid, snapshot: { ...valid.snapshot, observed_at } })), ...[-1, 0.5, "2", null].flatMap(count => [{ ...valid, snapshot: { ...valid.snapshot, omitted_frames: count } }, { ...valid, snapshot: { ...valid.snapshot, omitted_chars: count } }])]) {
    assert.throws(() => readQuickAnswer(value), /answer could not be read/);
  }
  assert.equal(readQuickAnswer(valid).snapshot.omitted_frames, 0);
});

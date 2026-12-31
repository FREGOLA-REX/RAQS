// Replies written while work ran fold once that work reports back and is answered (platform design §36.10).

import assert from "node:assert/strict";
import { test } from "node:test";
import { group, type Item, supersededTurns } from "../web/src/chat/model.ts";

const user = (id: number): Item => ({ kind: "user", id, text: "Go ahead." });
const report = (id: number, unit: string): Item => ({ kind: "report", id, data: { unit, title: "Study", status: "done", study: null }, text: "" });
const reply = (id: number, text: string): Item => ({ kind: "assistant", id, blocks: [{ type: "text", text }] });

test("a reply written while work ran folds once a later work report is answered, before the user speaks again", () => {
  const turns = group([
    user(1),
    reply(2, "Both studies are running."),
    report(3, "u1"),
    reply(4, "Low volatility is done; momentum is still running."),
    report(5, "u2"),
    reply(6, "Low volatility is the better-supported choice."),
  ]);
  assert.deepEqual([...supersededTurns(turns)].sort(), [0, 1], "both progress replies fold, the final answer stays");
});

test("a reply the user answered stays in view, and so does the last answer", () => {
  const turns = group([user(1), reply(2, "Shall I run it?"), user(3), reply(4, "Running."), report(5, "u1"), reply(6, "Done: no effect.")]);
  assert.deepEqual([...supersededTurns(turns)], [1], "only the progress reply after the user's go-ahead folds");
  const quiet = group([user(1), reply(2, "Running."), report(3, "u1")]);
  assert.equal(supersededTurns(quiet).size, 0, "a work report nobody answered yet supersedes nothing");
});

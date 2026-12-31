import assert from "node:assert/strict";
import { test } from "node:test";
import { createConversationViewState, emptyTimeline, type Entry, initializePageActions, items, nextPageAction } from "../web/src/chat/model.ts";

const call = (id: number, key: string): Entry => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: key, name: "ui_open", arguments: {} }] }] });
const result = (id: number, key: string, path: string): Entry => ({ id, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: key, toolName: "ui_open", content: [], details: { directive: { target: { page: "note", params: { path } } } } }] });
const shown = (entries: Entry[]) => items({ ...emptyTimeline, entries });

test("opening an old conversation does not replay its pages, and new requests survive moving into the panel", () => {
  const state = createConversationViewState();
  const history = [call(1, "old"), result(2, "old", "notes/old.md")];
  initializePageActions(state, [{ type: "snapshot", entries: history }]);
  assert.equal(nextPageAction(state, shown(history)), undefined);
  state.draft = "My unsent clarification";
  const first = [...history, call(3, "report"), result(4, "report", "notes/evidence.md")];
  assert.equal(nextPageAction(state, shown(first))?.params.path, "notes/evidence.md");
  const second = [...first, call(5, "checklist"), result(6, "checklist", "notes/checklist.md")];
  initializePageActions(state, [{ type: "snapshot", entries: second }]); // Panel remount/reconnect.
  assert.equal(nextPageAction(state, shown(second))?.params.path, "notes/checklist.md");
  assert.equal(state.draft, "My unsent clarification");
  assert.equal(nextPageAction(state, shown(second)), undefined);
});

test("following can stay off without later replay, and a late earlier result cannot override the last requested page", () => {
  const state = createConversationViewState();
  state.initialized = true;
  const calls = [call(1, "first"), call(2, "last")];
  const laterReady = [...calls, result(3, "last", "notes/final.md")];
  assert.equal(nextPageAction(state, shown(laterReady))?.params.path, "notes/final.md");
  assert.equal(nextPageAction(state, shown([...laterReady, result(4, "first", "notes/earlier.md")])), undefined);
  const disabled = [...laterReady, call(5, "while-off"), result(6, "while-off", "notes/off.md")];
  nextPageAction(state, shown(disabled)); // Caller consumes but does not navigate while following is off.
  assert.equal(nextPageAction(state, shown(disabled)), undefined);
});

test("a newly created conversation can follow its first snapshot, while returning to an old view keeps missed pages as links", () => {
  const state = createConversationViewState();
  state.fresh = true;
  const entries = [call(1, "new"), result(2, "new", "notes/new.md")];
  initializePageActions(state, [{ type: "snapshot", entries }]);
  assert.equal(nextPageAction(state, shown(entries))?.params.path, "notes/new.md");
  const missed = [...entries, call(3, "missed"), result(4, "missed", "notes/while-away.md")];
  state.initialized = false; // The shell switches back after the conversation was not visible.
  initializePageActions(state, [{ type: "snapshot", entries: missed }]);
  assert.equal(nextPageAction(state, shown(missed)), undefined);
});

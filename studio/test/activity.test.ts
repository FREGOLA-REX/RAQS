// Whether a conversation's agent is at work: a run, or inputs queued for the run that takes them up; a run that ended
// because the model did not answer leaves its queued inputs waiting, and the conversation stalled rather than working.
// What the model's trouble was, in words a user reads.

import assert from "node:assert/strict";
import { test } from "node:test";
import { modelFailure, stalledBy, working } from "../src/agent/activity.ts";
import { MODEL_RETRIES, modelTrouble } from "../src/shared/model-errors.ts";

const answered = { kind: "pi.assistant", model: [{ role: "assistant", stopReason: "stop" }] };
const failed = { kind: "pi.assistant", model: [{ role: "assistant", stopReason: "error", errorMessage: "Codex CLI: network error: stream disconnected" }] };
const report = { id: 544, mode: "steer" };

test("a run, or inputs queued behind one, is work; inputs left behind by a model that did not answer are not", () => {
  assert.equal(working({ run: { inputs: [] }, inbox: [], entries: [failed] }), true, "a run under way");
  assert.equal(working({ inbox: [report], entries: [answered] }), true, "queued for the run that starts next");
  assert.equal(working({ inbox: [], entries: [failed] }), false, "idle after a failure, nothing queued");
  assert.equal(working({ inbox: [report], entries: [answered, failed] }), false, "stalled");
  assert.equal(stalledBy({ inbox: [report], entries: [answered, failed] }), "Codex CLI: network error: stream disconnected");
  assert.equal(stalledBy({ run: {}, inbox: [report], entries: [failed] }), undefined, "a run is under way again");
  assert.equal(modelFailure({ inbox: [], entries: [answered, failed] }), "Codex CLI: network error: stream disconnected", "the last run ended unanswered, nothing queued");
  assert.equal(modelFailure({ inbox: [], entries: [failed, answered] }), undefined, "a later answer settles it");
});

test("the model's trouble is told apart from its own text, and transient trouble is retried for minutes", () => {
  assert.equal(modelTrouble('Codex CLI: {"type":"error","message":"exceeded retry limit, last status: 429 Too Many Requests"}'), "busy");
  assert.equal(modelTrouble("Codex CLI: network error: stream disconnected before completion: invalid peer certificate: UnknownIssuer"), "unreachable");
  assert.equal(modelTrouble('Codex CLI: network error: {"type":"turn.failed","error":{"message":"workspace routing discovery failed"}}'), "unreachable");
  assert.equal(modelTrouble("Codex CLI: timed out: no reply within 900s"), "unreachable", "a hung turn reads as a model that could not be reached");
  assert.equal(modelTrouble("budget_exhausted: The request_root reported-token threshold has been reached; no new model call was admitted"), "budget");
  assert.equal(modelTrouble("budget_ledger_unavailable: Model-use accounting could not be confirmed; this work is stopped with existing results preserved"), "accounting", "an unanswered ledger is not a spent allowance (R5 on B07b)");
  assert.equal(modelTrouble("insufficient_quota: You exceeded your current quota"), "limit");
  assert.equal(modelTrouble("401 Unauthorized"), "sign_in");
  assert.equal(modelTrouble('Codex CLI: {"type":"turn.failed","error":{"message":"Invalid prompt: your prompt was flagged as potentially violating our usage policy."}}'), "refused", "said as a declined prompt, not an unknown reason (finding 120)");
  let waited = 0;
  for (let attempt = 1; attempt <= MODEL_RETRIES.maxRetries; attempt++) waited += Math.min(MODEL_RETRIES.baseDelayMs * 2 ** (attempt - 1), MODEL_RETRIES.maxAgentDelayMs);
  assert.ok(waited >= 5 * 60_000 && waited <= 8 * 60_000, `about six minutes of retries, not seconds (${waited / 1000} s)`);
});

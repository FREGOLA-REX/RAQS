// Health of find's tool routing (platform design §181): counted from the `routing` detail each find writes (§101), an
// offered tool counts as used only when the agent calls it before the next user message, and the flags use the
// starting thresholds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { routingHealth } from "../scripts/routing-health.ts";

const user = (text: string) => ({ kind: "raqs.user", model: [{ role: "user", content: text }] });
const call = (...names: string[]) => ({ kind: "pi.assistant", model: [{ role: "assistant", content: names.map((name, index) => ({ type: "toolCall", id: `${name}-${index}`, name, arguments: {} })) }] });
const found = (routing: Record<string, unknown> | undefined, timestamp = 10) => ({
  kind: "pi.tool-result",
  model: [{ role: "toolResult", toolName: "find", toolCallId: "find-0", timestamp, content: [], details: routing ? { routing: { version: "tool-routing-v1", candidate_count: 40, healthy: true, held: [], loaded: [], ...routing } } : { loaded: [] } }],
});

test("an offered tool counts as used only when called before the next user message", () => {
  const health = routingHealth([
    [user("compare"), call("find"), found({ basis: "exact", loaded: ["strategy_records"] }), call("strategy_records")],
    [user("chart"), call("find"), found({ basis: "bm25", loaded: ["result_view", "artifact_read"] }), call("artifact_read")],
    [user("read"), call("find"), found({ basis: "bm25", loaded: ["assets_read"] }), user("again"), call("assets_read")],
  ]);
  assert.equal(health.receipts, 3);
  assert.deepEqual(health.basis, { exact: 1, bm25: 2 });
  assert.equal(health.offered, 3);
  assert.equal(health.used, 2);
  assert.equal(health.used_first, 1);
  assert.equal(health.rates.used, 0.667);
  assert.deepEqual(health.flags, []);
});

test("fallbacks, incomplete searches, empty offers and finds from before §101 are told apart", () => {
  const health = routingHealth([
    [user("a"), call("find"), found({ basis: "bm25", fallback: "scorer_unavailable", healthy: false })],
    [user("b"), call("find"), found({ basis: "bm25", user_step: "Add a member in Agent Builder" })],
    [user("c"), call("find"), found({ basis: "probability", held: ["data_describe"] }), call("data_describe")],
    [user("d"), call("find"), found(undefined)],
  ]);
  assert.equal(health.finds, 4);
  assert.equal(health.without_receipt, 1);
  assert.deepEqual(health.fallback, { scorer_unavailable: 1 });
  assert.equal(health.unhealthy, 1);
  assert.equal(health.empty, 1, "a user-only step is an answer, not an empty offer");
  assert.equal(health.user_steps, 1);
  assert.equal(health.used, 1);
  assert.deepEqual(health.flags, ["capability search incomplete in 1 of 3 finds", "ranking fell back to BM25 in 1 of 3 scored finds", "nothing offered in 1 of 3 finds"]);
});

test("a window leaves out earlier finds, and an unused offer is flagged", () => {
  const conversation = [user("a"), call("find"), found({ basis: "exact", loaded: ["web_read"] }, 5), call("web_read"), user("b"), call("find"), found({ basis: "bm25", loaded: ["resource_read"] }, 50)];
  const all = routingHealth([conversation]);
  assert.equal(all.receipts, 2);
  assert.equal(all.used, 1);
  const recent = routingHealth([conversation], 20);
  assert.equal(recent.receipts, 1);
  assert.equal(recent.used, 0);
  assert.deepEqual(recent.flags, ["an offered tool was called in only 0 of 1 finds"]);
});

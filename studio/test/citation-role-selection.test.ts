import assert from "node:assert/strict";
import { test } from "node:test";
import { stoppedEarly } from "../src/agent/guard.ts";
import { call, scriptedModels } from "./support.ts";

const reference = "art-1234567890abcdef1234567890";
const choice = () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const });

test("a citation-only read selects a Host candidate without copying its opaque identity or original wording", async () => {
  const answer = `The observation remains qualified. [${reference}]`;
  const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "The candidate supports its authored claim.", invalid_reference: 1 }), { readsTurnEnds: true });
  const verdict = await stoppedEarly(() => models, choice)({ answer, asked: {}, open: [], goals: "", unsubmitted: [], referencesOnly: true, citationIdentities: [{ reference, status: "unknown", context: answer }] });
  assert.deepEqual(verdict.invalidReference, { reference, quote: answer });
});

test("citation-only context keeps a complete short paragraph and excludes unrelated action evidence", async () => {
  const answer = `This prefix must stay because it describes the role of the evidence. ${"qualified context ".repeat(20)}[${reference}]`;
  assert(answer.length < 600);
  let shown = "", inspected = false;
  const models = scriptedModels(({ text }) => {
    shown = text; inspected = true;
    return call("record_turn_end", { ended: "comes_back_to_the_user", why: "This identifier is discussed only." });
  }, { readsTurnEnds: true });
  const verdict = await stoppedEarly(() => models, choice)({ answer, asked: { asked: "An unrelated original task" }, open: [], goals: "", unsubmitted: [], calls: ["example"], outcomes: [{ call: "example", outcome: "succeeded", result: "UNRELATED_TOOL_OUTCOME" }], referencesOnly: true, citationIdentities: [{ reference, status: "unknown", context: answer }] });
  assert(inspected); assert.equal(verdict.ended, "comes_back_to_the_user");
  assert(!shown.includes("UNRELATED_TOOL_OUTCOME"));
  assert(shown.includes(JSON.stringify(answer)), "a paragraph within the existing bound must be shown whole");
});


test("a role verdict cannot invent an ordinal or copy an identity instead of selecting a supplied unknown candidate", async () => {
  const answer = `A qualified observation. [${reference}]`;
  for (const selected of [0, -1, 1.5, 2, "1", { reference, quote: answer }]) {
    const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: selected }), { readsTurnEnds: true });
    const verdict = await stoppedEarly(() => models, choice)({ answer, asked: {}, open: [], goals: "", unsubmitted: [], citationIdentities: [{ reference, status: "unknown", context: answer }] });
    assert.equal(verdict.ended, "no_verdict"); assert.equal(verdict.invalidReference, undefined);
  }
});

test("only unknown candidates are numbered, and long role excerpts are honestly marked", async () => {
  const other = "art-1234567890abcdef1234567891";
  const known = `An existing source. [${other}]`;
  const context = `${"An explicitly qualified observation. ".repeat(40)}[${reference}]`;
  const answer = `${known}\n\n${context}`;
  let shown = "";
  const models = scriptedModels(({ text }) => { shown = text; return call("record_turn_end", { ended: "comes_back_to_the_user", why: "An authored proof citation.", invalid_reference: 1 }); }, { readsTurnEnds: true });
  const verdict = await stoppedEarly(() => models, choice)({ answer, asked: {}, open: [], goals: "", unsubmitted: [], referencesOnly: true, citationIdentities: [{ reference: other, status: "known", context: known }, { reference, status: "unknown", context }] });
  assert(shown.includes('"context_may_be_excerpted":true'));
  assert.deepEqual(verdict.invalidReference, { reference, quote: context });
});


test("selecting the second unknown preserves its authored context when the same identity appears in two roles", async () => {
  const discussion = `The failed handle [${reference}] is being discussed, not used as proof.`;
  const proof = `The measured conclusion cites its evidence. [${reference}]`;
  const answer = `${discussion}\n\n${proof}`;
  const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "Only the second candidate is used as proof.", invalid_reference: 2 }), { readsTurnEnds: true });
  const verdict = await stoppedEarly(() => models, choice)({ answer, asked: {}, open: [], goals: "", unsubmitted: [], citationIdentities: [{ reference, status: "unknown", context: discussion }, { reference, status: "unknown", context: proof }] });
  assert.deepEqual(verdict.invalidReference, { reference, quote: proof });
});

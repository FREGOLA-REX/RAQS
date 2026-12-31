// A host-confirmed identity failure is distinct from whether a mention is an authored proof citation.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Message } from "@earendil-works/pi-ai";
import { stoppedEarly } from "../src/agent/guard.ts";
import { call, scriptedModels } from "./support.ts";

test("the existing ending reader retains an exact authored citation only after the Host confirms its identity is unknown", async () => {
  const reference = "art-1234567890abcdef1234567890";
  const answer = `The recorded result is qualified. [${reference}]`;
  const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 }), { readsTurnEnds: true });
  const input = { answer, asked: {}, open: [], goals: "", unsubmitted: [], citationIdentities: [{ reference, status: "unknown" as const, context: answer }] };
  const verdict = await stoppedEarly(() => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }))(input);
  assert.deepEqual((verdict as unknown as { invalidReference?: unknown }).invalidReference, { reference, quote: answer });
});

test("an authored encoded evidence link retains its exact quote and decoded unknown identity", async () => {
  const reference = "art-1234567890abcdef1234567890:/summary";
  const answer = `The recorded result is qualified. [Source](#evidence=${encodeURIComponent(reference)})`;
  assert.equal(answer.includes(reference), false, "the authored URL preserves its encoding");
  const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 }), { readsTurnEnds: true });
  const citationIdentities = citationCandidates(answer).map(item => ({ ...item, status: "unknown" as const }));
  assert.deepEqual(citationIdentities.map(item => item.reference), [reference]);
  const verdict = await stoppedEarly(() => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }))({ answer, asked: {}, open: [], goals: "", unsubmitted: [], citationIdentities });
  assert.deepEqual(verdict.invalidReference, { reference, quote: answer });
});

test("a model cannot select a code-only or different reference as an authored Host candidate", async () => {
  const reference = "art-1234567890abcdef1234567890:/summary";
  const other = "art-1234567890abcdef1234567891:/summary";
  for (const answer of [`An example \`[Source](#evidence=${encodeURIComponent(reference)})\``, `[Other](#evidence=${encodeURIComponent(other)})`]) {
    const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 }), { readsTurnEnds: true });
    const verdict = await stoppedEarly(() => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }))({ answer, asked: {}, open: [], goals: "", unsubmitted: [], citationIdentities: [{ reference, status: "unknown", context: answer }] });
    assert.equal(verdict.ended, "no_verdict"); assert.equal(verdict.invalidReference, undefined);
  }
});

import { citationCandidates, citationIdentities } from "../src/shared/citations.ts";
import { evidenceOf } from "../src/agent/compaction.ts";

test("Markdown candidate locations preserve whole identities and exclude code, source quotes and plain mentions", () => {
  const bad = "art-1234567890abcdef1234567890", good = "art-1234567890abcdef12345678";
  const text = `Qualified. [${bad}] [named source](${good}:/rows[0:2])\n\nPlain mention ${bad}.\n\n\`${bad}\` and \`[${bad}]\` are code.\n\n> Source says [${bad}].\n\n\`\`\`md\n[example](${bad})\n\`\`\``;
  assert.deepEqual(citationCandidates(text).map(item => item.reference), [bad, `${good}:/rows[0:2]`]);
  assert.equal(citationCandidates(`[${bad}]`)[0]!.reference.length, bad.length);
  assert.deepEqual(citationCandidates(`[${good}:/rows[0:2]; ${bad}]`).map(item => item.reference), [`${good}:/rows[0:2]`, bad]);
});

test("successful native metadata is positive identity evidence, while failed receipts and lookup failure prove no absence", async () => {
  const good = "art-1234567890abcdef12345678", bad = "art-1234567890abcdef1234567890";
  const message = { role: "toolResult", toolCallId: "one", toolName: "artifact_read", content: [], isError: false, timestamp: 1, details: { artifact_id: good } } satisfies Message;
  let calls = 0;
  const positive = await citationIdentities(`[${good}]`, evidenceOf([message]).map(([ref]) => ref), async () => { calls++; return []; });
  assert.equal(positive[0]!.status, "known"); assert.equal(calls, 0);
  const failed = await citationIdentities(`[${good}; ${bad}]`, evidenceOf([{ ...message, isError: true }].filter(item => !item.isError)).map(([ref]) => ref), async () => { throw new Error("transport"); });
  assert.deepEqual(failed.map(item => item.status), ["unverifiable", "unverifiable"]);
});

test("ending findings cannot promote discussion, unverified IDs or text from another native part into an invalid citation", async () => {
  const reference = "art-1234567890abcdef1234567890", answer = `An unknown ID was discussed; this is not evidence. [${reference}]`;
  const base = { answer, asked: {}, open: [], goals: "", unsubmitted: [] };
  for (const item of [
    { reference, status: "unverifiable" as const, context: answer },
    { reference, status: "known" as const, context: answer },
    { reference, status: "unknown" as const, context: "Different authored source." },
  ]) {
    const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "Delivered.", invalid_reference: 1 }), { readsTurnEnds: true });
    const verdict = await stoppedEarly(() => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }))({ ...base, citationIdentities: [item] });
    assert.equal(verdict.ended, "no_verdict"); assert.equal(verdict.invalidReference, undefined);
  }
  const models = scriptedModels(() => call("record_turn_end", { ended: "comes_back_to_the_user", why: "The identifier is discussed, not used as evidence." }), { readsTurnEnds: true });
  const verdict = await stoppedEarly(() => models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }))({ ...base, citationIdentities: [{ reference, status: "unknown", context: answer }] });
  assert.equal(verdict.invalidReference, undefined);
});

// The default scripted helper owns private ending responses; business scripts opt into judging them explicitly.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentSystemPrompt, getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { stoppedEarly, TURN_END } from "../src/agent/guard.ts";
import { call, say, scriptedModels } from "./support.ts";

const choice = () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const });
const reference = "art-1234567890abcdef1234567890";
const answer = `The failed handle [${reference}] is discussed here, without claiming it supports a result.`;
const input = { answer, asked: {}, open: [], goals: "", unsubmitted: [], citationIdentities: [{ reference, status: "unknown" as const, context: answer }] };

for (const referencesOnly of [false, true]) test(`default helper isolates ${referencesOnly ? "citation role" : "ordinary ending"} reads from the business script`, async () => {
  let businessCalls = 0;
  const models = scriptedModels(() => { businessCalls++; return say("This is a business response, not an ending verdict."); });
  const verdict = await stoppedEarly(() => models, choice)({ ...input, referencesOnly });
  assert.equal(businessCalls, 0, "a default private ending inspection must not invoke the business actor");
  assert.equal(verdict.ended, "comes_back_to_the_user");
  assert.equal(verdict.why, "scripted test");
  assert.equal(verdict.invalidReference, undefined);
});

test("actual Faux context carries the private tool in normalized system messages", async () => {
  const provider = fauxProvider({ tokensPerSecond: 0 });
  let observed = false;
  provider.setResponses([context => {
    observed = true;
    assert.equal(Object.hasOwn(context, "tools"), false, "providers receive TranscriptContext, not shorthand Context.tools");
    assert.deepEqual(getCurrentTools(context.messages).map(tool => tool.name), ["record_turn_end"]);
    assert.ok(context.messages.some(message => message.role === "system" && message.toolsAdded?.some(tool => tool.name === "record_turn_end")));
    assert.ok(!getCurrentSystemPrompt(context.messages)?.includes(TURN_END.slice(0, 60)), "the citation-only role has its own production prompt");
    return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Controlled protocol observation." });
  }]);
  const models = createModels(); models.setProvider(provider.provider);
  const verdict = await stoppedEarly(() => models, choice)({ ...input, referencesOnly: true });
  assert.equal(observed, true); assert.equal(verdict.ended, "comes_back_to_the_user");
});

test("readsTurnEnds opt-in receives the current private declaration and controls its verdict", async () => {
  let inspected = 0;
  const models = scriptedModels(({ tools, messages }) => {
    inspected++;
    assert.deepEqual(tools, ["record_turn_end"]);
    assert.deepEqual(getCurrentTools(messages).map(tool => tool.name), tools);
    return call("record_turn_end", { ended: "comes_back_to_the_user", why: "The identifier is discussed rather than used as proof." });
  }, { readsTurnEnds: true });
  const verdict = await stoppedEarly(() => models, choice)({ ...input, referencesOnly: true });
  assert.equal(inspected, 1); assert.equal(verdict.why, "The identifier is discussed rather than used as proof.");
});

test("ordinary business generation remains the business script's responsibility", async () => {
  let businessCalls = 0;
  const models = scriptedModels(() => { businessCalls++; return say("Controlled business answer."); });
  const model = models.getModel("faux", "faux-1")!;
  const reply = await models.completeSimple(model, { systemPrompt: "Answer the business request.", messages: [{ role: "user", content: "Read the supplied description.", timestamp: 1 }] });
  assert.equal(businessCalls, 1);
  assert.deepEqual(reply.content.filter(part => part.type === "text").map(part => part.text), ["Controlled business answer."]);
});

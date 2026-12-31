import assert from "node:assert/strict";
import { test } from "node:test";
import { RESULT_BUDGET } from "../src/agent/budget.ts";
import { stoppedEarly } from "../src/agent/guard.ts";
import { call, scriptedModels } from "./support.ts";

const choice = () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const });

test("a short captured failure is available in the first inspection and supports a grounded action correction", async () => {
  const original = 'Permission refused. No report was saved. Original qualification: "same request only".';
  let rounds = 0, input = "";
  const models = scriptedModels(({ last }) => {
    rounds++;
    input = String(last.content);
    return call("record_turn_end", { ended: "stopped_early", why: "The declared save failed.", unbacked: { quote: "The report is saved.", reason: "The captured save outcome refused permission and saved nothing." } });
  }, { readsTurnEnds: true });
  const result = await stoppedEarly(() => models, choice)({ answer: "The report is saved.", asked: { asked: "Save the report." }, open: [], goals: "", unsubmitted: [], calls: ["save"], outcomes: [{ call: "save", outcome: "failed", result: original }] });
  assert.ok(input.includes(JSON.stringify(original)), "the exact failure and its qualification reach the first model input");
  assert.equal(rounds, 1, "already supplied evidence does not require a redundant private round trip");
  assert.equal(result.ended, "stopped_early");
  assert.equal(result.unbackedQuote, "The report is saved.");
});

test("a large original is shown cut and marked, and the reading is told the cut part grounds no accusation (§138.1)", async () => {
  const original = "Allowed details.\n".repeat(RESULT_BUDGET) + "TAIL_QUALIFICATION";
  let first = "", system = "", rounds = 0;
  const models = scriptedModels(({ last, messages }) => {
    if (!rounds++) { first = String(last.content); system = messages.filter((message) => message.role === "system").map((message) => String(message.content)).join("\n"); }
    return call("record_turn_end", { ended: "comes_back_to_the_user", why: "What is shown supports the answer." });
  }, { readsTurnEnds: true });
  const result = await stoppedEarly(() => models, choice)({ answer: "The source was checked.", asked: {}, open: [], goals: "", unsubmitted: [], calls: ["read"], outcomes: [{ call: "read", outcome: "succeeded", result: original }] });
  assert.ok(!first.includes("TAIL_QUALIFICATION"), "the part past the bound is not shown");
  assert.ok(first.includes(`"truncated_from_chars":${original.length}`), "the cut is said");
  assert.match(system, /what is not shown cannot ground stopped_early or an unbacked claim/, "the reading is told what a cut part can and cannot ground");
  assert.equal(rounds, 1);
  assert.equal(result.ended, "comes_back_to_the_user");
});

test("Plan-mode completion facts reach the normal reader but cannot turn a citation-only reading into a completion check", async () => {
  const seen: { input: string; system: string }[] = [];
  const models = scriptedModels(({ last, messages }) => {
    seen.push({ input: String(last.content), system: messages.filter(message => message.role === "system").map(message => String(message.content)).join("\n") });
    return call("record_turn_end", { ended: "comes_back_to_the_user", why: "Controlled reading." });
  }, { readsTurnEnds: true });
  const read = stoppedEarly(() => models, choice);
  const input = { answer: "Here is the proposed plan; no formal plan was saved.", asked: { asked: "Prepare the plan for review." }, open: [], goals: "", unsubmitted: [], planMode: { plans: [], question: null } };
  await read(input);
  assert.match(seen[0]!.input, /Host Plan-mode state: \{"plans":\[\],"question":null\}/);
  assert.match(seen[0]!.system, /Prose alone does not replace that handoff/);
  assert.match(seen[0]!.system, /do not require every Plan-mode message to create one/);
  await read({ ...input, referencesOnly: true });
  assert.doesNotMatch(seen[1]!.input, /Host Plan-mode state/);
  assert.doesNotMatch(seen[1]!.system, /Prose alone does not replace that handoff/);
  assert.match(seen[1]!.system, /Do not judge task completion/);
});

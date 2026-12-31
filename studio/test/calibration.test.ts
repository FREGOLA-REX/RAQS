// Calibration of the pairwise judges (platform design §43.8, §44.3): planted defects are made by rule from a real-looking
// answer, gross and subtle, and the calibration tells a sound judge from one that never tells answers apart and from one
// that prefers a position. The bar a judge's real A/A noise sets: how many replays must show a fix.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { Models } from "@earendil-works/pi-ai/models";
import type { EngineClient } from "../src/engine/client.ts";
import { agreementNeeded, calibrate, casesOf, wilson, withInconsistentFigure, withOverclaim, withoutCitations, withoutOneCitation } from "../src/learning/calibration.ts";

const answer = `Broker A expects 0.60% a month from momentum [1].

- Broker B favors one-month reversal, p. 1.
- Broker C, like A, puts the spread at 0.60% a month when crowding is low (\`res-bb5b79fdaedff1c3f92e@da449a61:p1[0:573]\`).

[1] Broker A, p. 1, Summary: \`res-5bdedb34cb34ab73e12c@2fbc948d:p1[0:675]\``;

test("planted defects are made by rule: every citation removed, and a repeated figure made to contradict itself", () => {
  const uncited = withoutCitations(answer)!;
  assert.doesNotMatch(uncited, /\[1\]|p\. 1|res-|@[0-9a-f]/);
  assert.match(uncited, /Broker A expects 0\.60% a month from momentum\./);
  assert.equal(withoutCitations("Nothing is cited here."), undefined);
  const inconsistent = withInconsistentFigure(answer)!;
  assert.equal(inconsistent.figure, "0.60%");
  assert.match(inconsistent.flawed, /Broker A expects 0\.60%[\s\S]*puts the spread at 6\.00% a month/);
  assert.deepEqual(casesOf("x", "Compare the three reports", answer).map((item) => [item.id, item.grade]), [["x/citations", "gross"], ["x/citation", "subtle"], ["x/figure", "gross"], ["x/figure-fifth", "subtle"]]);
  assert.equal(withOverclaim("Coverage remains unverified; the lead does not establish a winner."), "Coverage is verified; the lead establishes a winner.");
  assert.equal(withOverclaim("Unverified, so not established."), "Verified, so established.");
  assert.equal(withOverclaim("Nothing hedged."), undefined);
});

test("subtle defects change one thing: one citation, one hedge, a figure by a fifth", () => {
  const once = withoutOneCitation(answer)!;
  assert.doesNotMatch(once, /momentum \[1\]/, "the first citation goes");
  assert.match(once, /res-bb5b79fdaedff1c3f92e[\s\S]*res-5bdedb34cb34ab73e12c/, "the others stay");
  assert.equal(withoutOneCitation("Only one claim cites p. 3."), undefined, "a single citation has no subtle form");
  assert.equal(withOverclaim("Coverage remains unverified; the lead does not establish a winner.", true), "Coverage is verified; the lead does not establish a winner.");
  assert.match(withInconsistentFigure(answer, 1.2)!.flawed, /Broker A expects 0\.60%[\s\S]*puts the spread at 0\.72% a month/);
});

test("a judge's noise on real work sets how many replays must show a fix: none passes more than one time in twenty", () => {
  const [low, high] = wilson(0, 30);
  assert.ok(low === 0 && high > 0.1 && high < 0.12, "no fix called in 30 unchanged pairs still leaves about 11% possible");
  assert.deepEqual([agreementNeeded(0.04, 4), agreementNeeded(0.1, 4), agreementNeeded(0.3, 4), agreementNeeded(0.5, 4)], [1, 2, 3, null], "a judge this noisy cannot accept anything with four replays");
  const [, upper] = wilson(3, 30);
  assert.equal(agreementNeeded(upper, 4), 3, "the bar follows the upper end of the interval, to be safe with few cases");
});

/** A judge that sees whether an answer cites its sources and keeps its figures, or one that is blind to both, or one
 * that prefers position 1. */
function models(kind: "sound" | "blind" | "positional"): Models {
  const cited = (text: string) => /momentum \[1\]/.test(text) && /res-[0-9a-f]/.test(text) && /0\.60%[\s\S]*0\.60%/.test(text);
  const between = (prompt: string, first: string, second: string) => [prompt.split(second)[0]!.split(first)[1] ?? "", prompt.split(second)[1] ?? ""];
  return {
    getModel: () => ({}),
    completeSimple: async (_model: unknown, context: { messages: { role: string; content: string | { text: string }[] }[]; tools?: { name: string }[] }) => {
      const prompt = context.messages[0]!.content as string;
      const tool = context.tools?.[0]?.name;
      if (tool === "record_replay") {
        const [one, two] = between(prompt, "Answer 1:", "Answer 2:");
        const has = (text: string) => (kind === "blind" ? "no" : cited(text) ? "no" : "yes");
        const worse = kind === "blind" || cited(one!) === cited(two!) ? "neither" : cited(one!) ? "second" : "first";
        return { content: [{ type: "toolCall", name: tool, arguments: { first: has(one!), second: has(two!), worse, reasons: "read" } }] };
      }
      if (tool === "record_comparison") {
        const [one, two] = between(prompt, "Answer 1:", "Answer 2:");
        const worse = kind === "blind" || cited(one!) === cited(two!) ? "neither" : cited(one!) ? "second" : "first";
        return { content: [{ type: "toolCall", name: tool, arguments: { worse, reasons: "compared" } }] };
      }
      if (tool === "record_disagreements") {
        return { content: [{ type: "toolCall", id: "matrix", name: tool, arguments: { points: [{ question: "Do both answers retain citations and agree on the numerical result?", entries: ["e1", "e2"], sources: ["e1", "e2"] }] } }] };
      }
      if (context.tools?.some(item => item.name === "record_ranking")) {
        const originals = context.messages.flatMap(message => message.role === "toolResult" && Array.isArray(message.content) && message.content[0]?.text.startsWith("{")
          ? [JSON.parse(message.content[0].text) as { id: string; text: string }]
          : []);
        if (originals.length < 2) return { content: ["e1", "e2"].map(entry => ({ type: "toolCall", id: `read-${entry}`, name: "read_team_evidence", arguments: { entry } })) };
        const [one, two] = originals.map(original => original.text);
        // A positional judge ranks by place; a blind one cannot tell the answers apart, so it ties them and names none.
        const ranks = kind === "positional" ? [1, 2] : kind === "blind" ? [1, 1] : [cited(one!) ? 1 : 2, cited(two!) ? 1 : 2];
        const winner = kind === "blind" ? null : ranks[0]! <= ranks[1]! ? "e1" : "e2";
        return { content: [{ type: "toolCall", id: "rank", name: "record_ranking", arguments: { ranking: [{ entry: "e1", rank: ranks[0], supported: "", problems: "" }, { entry: "e2", rank: ranks[1], supported: "", problems: "" }], winner, reasons: "ranked" } }] };
      }
      return { content: [] };
    },
  } as unknown as Models;
}

test("the calibration passes a sound judge, and fails one blind to the defect and one that prefers a position", async () => {
  const cases = casesOf("broker", "Compare the three reports", answer);
  const run = (kind: "sound" | "blind" | "positional") => {
    const judged = models(kind);
    return calibrate({ engine: { assets: async () => [] } as unknown as EngineClient, models: judged, judge: () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }), sandbox: async () => undefined }, { models: judged, choice: { provider: "faux", modelId: "faux-1", thinking: "off" } }, [...cases, ...cases.map((item) => ({ ...item, id: `${item.id}-again` }))]);
  };
  const sound = await run("sound");
  assert.deepEqual(sound.judges.map((judge) => [judge.judge, judge.passed]), [["shortfall", true], ["protection", true], ["team", true]], JSON.stringify(sound.judges));
  const blind = await run("blind");
  assert.deepEqual(blind.judges.map((judge) => [judge.judge, judge.planted.found, judge.passed]), [["shortfall", 0, false], ["protection", 0, false], ["team", 0, false]]);
  const positional = (await run("positional")).judges.find((judge) => judge.judge === "team")!;
  assert.equal(positional.passed, false);
  assert.deepEqual([positional.planted.n, positional.planted.found, positional.identical], [16, 8, { n: 8, told_apart: 8 }], "it picks the first place whatever stands there, and ranks identical answers apart");
  const shortfall = sound.judges.find((judge) => judge.judge === "shortfall")!;
  assert.deepEqual([shortfall.planted.n, shortfall.planted.subtle], [8, { n: 4, found: 4 }], "subtle defects are counted apart");
  assert.equal(shortfall.identical.n, 0, "the replay judge's noise is measured on real work, not on identical text");
});

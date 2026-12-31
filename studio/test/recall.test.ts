// A request in another language is recalled by English search words too (platform design §65): what memory, skills
// and the catalog hold is written in English, so a Chinese request found little of it by its own words.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { recallText, SEARCH_WORDS_PROMPT } from "../src/agent/recall.ts";
import { type Fixture, openStudio, say, scriptedModels, startEngine } from "./support.ts";

let fixture: Fixture;
before(async () => { fixture = await startEngine(); });
after(async () => { await fixture.close(); });

const systemText = (messages: readonly Message[]) =>
  messages
    .filter((message) => message.role === "system")
    .map((message) => [typeof message.content === "string" ? message.content : "", ...Object.values((message as { sections?: Record<string, string> }).sections ?? {})].join("\n"))
    .join("\n");

/** A documents model that writes the given words after `ms`, or fails, and counts its calls. */
function documents(reply: () => string | Error, ms = 0) {
  const asked: string[] = [];
  const models = {
    getModel: () => ({ id: "docs" }),
    completeSimple: async (_model: unknown, context: { systemPrompt: string; messages: { content: string }[] }) => {
      asked.push(context.messages[0]!.content);
      assert.equal(context.systemPrompt, SEARCH_WORDS_PROMPT);
      await delay(ms);
      const value = reply();
      return value instanceof Error ? { content: [], errorMessage: value.message } : { content: [{ type: "text", text: value }] };
    },
  } as unknown as Models;
  return { models: () => models, asked };
}
const DOCS = () => ({ provider: "test", modelId: "docs", thinking: "low" as const });

test("words in another script get English search words once per message; English words, the switch off or a failure leave the user's words", async () => {
  const { models, asked } = documents(() => "SSE 50, momentum, backtest, after costs");
  let on = true;
  const words = recallText(models, DOCS, () => on, 1_000);
  assert.equal(await words("Backtest 20-day momentum on the SSE 50"), "Backtest 20-day momentum on the SSE 50", "English is recalled by its own words, with no call");
  const chinese = "用上证50做个20日动量回测，扣费后看";
  const [one, two] = await Promise.all([words(chinese), words(chinese)]);
  assert.equal(one, `${chinese}\nSSE 50, momentum, backtest, after costs`, "the user's words stay beside the English, so codes and names still match as written");
  assert.equal(two, one);
  assert.deepEqual(asked, [chinese], "the recalls of one request share one call");
  assert.equal(await words(chinese), one, "and later requests of the message read it from the cache");
  on = false;
  assert.equal(await words("另一个问题"), "另一个问题", "with recall_translation off, no call");
  assert.equal(asked.length, 1);

  let fail = true;
  const failing = documents(() => (fail ? new Error("hung") : "volume breakout"));
  const retried = recallText(failing.models, DOCS, () => true, 1_000);
  assert.equal(await retried("放量突破"), "放量突破", "a failed call leaves the user's words");
  fail = false;
  assert.equal(await retried("放量突破"), "放量突破\nvolume breakout", "and is tried again on the next request");
  assert.equal(failing.asked.length, 2);
});

test("a request does not wait past the bound for its words: it recalls by the user's words, and the next request has them", async () => {
  const slow = documents(() => "low volatility anomaly", 150);
  const words = recallText(slow.models, DOCS, () => true, 30);
  assert.equal(await words("低波动异象"), "低波动异象", "late: the first request goes on with the user's words");
  await delay(200);
  assert.equal(await words("低波动异象"), "低波动异象\nlow volatility anomaly", "the call it started serves the next request");
  assert.equal(slow.asked.length, 1);
});

for (const state of ["on", "off"] as const) {
  test(`recall_translation ${state}: a Chinese request that hands work on reads an English method entry ${state === "on" ? "in full" : "only by its headline"}`, async () => {
    const METHOD = "When a comparison uses index members: check point-in-time membership with the member that owns data checks before any study, and hand the coverage note along with the study.";
    let caller = "";
    let translated = 0;
    const models = scriptedModels(({ messages, last, text }) => {
      const system = systemText(messages);
      if (system.includes("You write the English search words of a request")) {
        translated += 1;
        return say("comparison, momentum, reversal, index members, membership");
      }
      if (last.role === "user" && text.includes("指数成分股")) {
        caller = system;
        return say("我会先核对成分股。");
      }
      return say("Done.");
    });
    const studio = await openStudio(fixture, models, `recall-${state}`, { switches: { recall_translation: state } });
    try {
      const saved = await studio.engine.saveMemory({ scope: "organization", owner: "", kind: "method", text: METHOD, source: { conversation: "test" } });
      const { id } = await studio.conversations.create();
      await studio.conversations.send(id, "在指数成分股上比较一下动量和反转");
      await studio.harness.waitForIdle(BG);
      // The headline is the entry's opening; only the full entry reaches its last words.
      const full = /hand the coverage note along with the study\./;
      const methods = caller.slice(caller.indexOf("[Methods for handing work on"), caller.indexOf("[Methods for handing work on") + 900);
      if (state === "on") {
        assert.ok(translated >= 1, "the documents model wrote the request's search words");
        assert.match(methods, full, "the method is read in full by the turn that hands work on");
      } else {
        assert.equal(translated, 0);
        assert.doesNotMatch(methods, full, "by the Chinese words alone it is not about the method, so only its headline is listed");
        assert.match(caller, new RegExp(String(saved.id)), "the index still lists it");
      }
    } finally {
      await studio.close();
    }
  });
}

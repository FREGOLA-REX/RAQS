// The words a request is recalled by: memory, skills marked likely relevant, catalog tools and earlier work are all
// found by the request's words. What they are found in is written in English, the product's language, so a request in
// another language found little: on the Chinese-question roots a skill was marked likely relevant on 24-29% of the
// user's requests, on the English ones 44-63% (r36, r40), and a memory entry is given in full only when its words match.

import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { errorFields, logger } from "../log.ts";
import { type ModelChoice, SHORT_CALL } from "../models/index.ts";
import type { FactSite } from "./facts.ts";
import { modelCallSite, withModelBudgetScope } from "../models/budgets.ts";

const log = logger("recall");

/** The user's latest words in a request. */
export function latestUserText(messages: readonly Message[]): string {
  const message = messages.findLast((item) => item.role === "user");
  if (!message) return "";
  return typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
}

/** A request's words as recall reads them, for the request `root` pinned its switches at. */
export type RecallText = (text: string, root?: string, site?: FactSite) => Promise<string>;
export const OWN_WORDS: RecallText = async (text) => text;

/** A letter of any script but Latin: words an English recall cannot match. */
const OTHER_SCRIPT = /[\p{L}--\p{Script=Latin}]/v;
const CACHED = 500;
/** How long a request waits for its words: on gpt-5-nano they take 5-6 s (six Chinese requests, 10-25). Later, the request
 * goes on with the user's words and the next request of the message has them. */
const WAIT_MS = 10_000;

export const SEARCH_WORDS_PROMPT =
  "You write the English search words of a request, to look up what an assistant remembers, its skills and tools, and earlier work. Reply with the words only, on one line, comma-separated, at most 40: the subjects, data, methods, measures and constraints the request names, in English. Keep codes, tickers and proper names as written. Never answer the request.";

/**
 * The user's words, and for words in another script English search words the documents model writes, once per message
 * (concurrent recalls of one request share the call). Recall reads both, since what it searches can be in either
 * language; a model call that fails or times out leaves the user's words alone, and is tried again next request.
 */
export function recallText(models: () => Models, choice: () => ModelChoice, on: (root?: string) => boolean, wait = WAIT_MS): RecallText {
  const cache = new Map<string, Promise<string>>();
  return async (text, root, site) => {
    if (!text.trim() || !OTHER_SCRIPT.test(text) || !on(root)) return text;
    const key = createHash("sha256").update(text).digest("hex");
    let words = cache.get(key);
    if (!words) {
      words = searchWords(site ? withModelBudgetScope(models(), modelCallSite(site, "recall_words")) : models(), choice(), text).catch((error: unknown) => {
        log.warn("search words not written", errorFields(error));
        cache.delete(key);
        return "";
      });
      cache.set(key, words);
      if (cache.size > CACHED) cache.delete(cache.keys().next().value!);
    }
    let late: ReturnType<typeof setTimeout> | undefined;
    const english = await Promise.race([words, new Promise<undefined>((resolve) => { late = setTimeout(() => resolve(undefined), wait); })]);
    clearTimeout(late);
    if (english === undefined) log.info("search words late; this request recalls by the user's words", { waited_ms: wait });
    return english ? `${text}\n${english}` : text;
  };
}

async function searchWords(models: Models, choice: ModelChoice, text: string): Promise<string> {
  const model = models.getModel(choice.provider, choice.modelId);
  if (!model) return "";
  const started = Date.now();
  const reply = await models.completeSimple(model, { systemPrompt: SEARCH_WORDS_PROMPT, messages: [{ role: "user", content: text.slice(0, 2000), timestamp: Date.now() }] }, { ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking as "high" }), ...SHORT_CALL });
  if (reply.errorMessage) throw new Error(reply.errorMessage);
  const words = reply.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(" ").replace(/\s+/g, " ").trim().slice(0, 600);
  log.info("search words", { model: `${choice.provider}/${choice.modelId}`, ms: Date.now() - started, words });
  return words;
}

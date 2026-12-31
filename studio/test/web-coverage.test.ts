// A bounded specialized reader must not turn unread original text into a whole-page absence (§86).
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Models } from "@earendil-works/pi-ai/models";
import { extract } from "../src/agent/web.ts";

const choice = { provider: "fixture", modelId: "documents", thinking: "off" as const };
const absent = {
  getModel: () => ({ id: "documents" }),
  completeSimple: async () => ({ content: [{ type: "toolCall", id: "record", name: "record_extract", arguments: { found: false, quotes: [], answer: "" } }] }),
} as unknown as Models;

test("a fact beyond the supplied 60000-character extraction window remains unread rather than absent from the page", async () => {
  const text = "Ordinary source context. ".repeat(4000) + "\nFinal section: the controlled source's execution restriction is stated here.";
  const result = await extract(absent, choice, "What execution restriction does the final section state?", text, "res-controlled@revision-1");
  assert.equal(result.found, false);
  if (result.found) throw new Error("The bounded negative must remain a negative");
  assert.match(result.reason, /inspected.*(?:window|text)/i);
  assert.deepEqual(result.coverage, { offset: 0, provided_chars: 60000, total_chars: text.length, truncated: true });
});

test("quote offsets use the Library reader's Unicode code points rather than JavaScript string units", async () => {
  const quote = "The execution limit is stated in the original.";
  const models = { getModel: absent.getModel, completeSimple: async () => ({ content: [{ type: "toolCall", id: "record", name: "record_extract", arguments: { found: true, quotes: [quote], answer: quote } }] }) } as unknown as Models;
  const result = await extract(models, choice, "What is stated?", `📘 ${quote}`, "res-controlled@revision-1");
  assert.equal(result.found, true);
  if (!result.found) throw new Error("The actual short quote must be found");
  assert.equal(result.quotes[0]!.evidence_ref, `res-controlled@revision-1:p1[2:${2 + quote.length}]`);
});

test("a model window does not split a surrogate pair and its continuation stays on the same original character", async () => {
  const result = await extract(absent, choice, "What does the final note say?", "a".repeat(59999) + "📘tail", "res-controlled@revision-1");
  assert.deepEqual(result.coverage, { offset: 0, provided_chars: 59999, total_chars: 60004, truncated: true });
});

test("an unavailable model claims no supplied text and leaves original recovery at the beginning", async () => {
  const result = await extract({ getModel: () => undefined } as unknown as Models, choice, "What does it say?", "The actual original text.", "res-controlled@revision-1");
  assert.equal(result.found, false);
  assert.deepEqual(result.coverage, { offset: 0, provided_chars: 0, total_chars: 25, truncated: true });
});

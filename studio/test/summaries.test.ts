// Background section summaries: one batch per model call through record_summaries, only requested sections stored,
// and a section the model keeps skipping stops being retried.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { EngineClient, PendingSummary } from "../src/engine/client.ts";
import { Summaries } from "../src/resources/summaries.ts";
import { call, scriptedModels } from "./support.ts";

const item = (sha: string, text = "Section text."): PendingSummary => ({
  text_sha: sha.repeat(64),
  resource_id: "res-a",
  section: `n${sha}`,
  document: "Notes",
  title: `Section ${sha}`,
  pages: [1, 2],
  text,
  total_chars: Array.from(text).length,
});

test("a batch is summarized in one call and only requested sections are stored", async () => {
  const stored: { text_sha: string; summary: string }[][] = [];
  const prompts: string[] = [];
  const engine = {
    pendingSummaries: async () => [item("a"), item("b")],
    storeSummaries: async (_model: string, summaries: { text_sha: string; summary: string }[]) => {
      stored.push(summaries);
      return { stored: summaries.length };
    },
  } as unknown as EngineClient;
  const models = scriptedModels(({ text }) => {
    prompts.push(text);
    return call("record_summaries", {
      summaries: [
        { text_sha: "a".repeat(64), summary: "Covers section a." },
        { text_sha: "f".repeat(64), summary: "Not asked for." },
      ],
    });
  });
  const summaries = new Summaries(engine, models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }));
  assert.equal(await summaries.summarizeBatch(), true);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /text_sha="a{64}".*title="Section a"/s);
  assert.match(prompts[0]!, /text_sha="b{64}"/);
  assert.deepEqual(stored, [[{ text_sha: "a".repeat(64), summary: "Covers section a.", coverage: { offset: 0, provided_chars: 13, total_chars: 13, truncated: false, basis: "section_introduction_and_headings" } }]]);
  // The stub keeps returning both sections; b is skipped by the model each time and left alone after three tries.
  for (let attempt = 0; attempt < 2; attempt++) await summaries.summarizeBatch();
  await summaries.summarizeBatch();
  assert.match(prompts.at(-2)!, /text_sha="b{64}"/);
  assert.doesNotMatch(prompts.at(-1)!, /text_sha="b{64}"/, "a section skipped three times is not sent again");
});

test("nothing runs without a usable model", async () => {
  let asked = false;
  const engine = { pendingSummaries: async () => ((asked = true), [item("a")]) } as unknown as EngineClient;
  const summaries = new Summaries(engine, scriptedModels(() => call("record_summaries", { summaries: [] })), () => ({ provider: "openai", modelId: "gpt-5-pro", thinking: "high" }));
  assert.equal(await summaries.summarizeBatch(), false);
  assert.equal(asked, false);
});

test("the model and stored summary retain actual Unicode navigation coverage, not a model-supplied claim", async () => {
  const input = { ...item("c", "😀".repeat(6000)), total_chars: 9000 };
  const prompts: string[] = [], stored: unknown[] = [];
  const engine = { pendingSummaries: async () => [input], storeSummaries: async (_model: string, rows: unknown[]) => { stored.push(...rows); return { stored: rows.length }; } } as unknown as EngineClient;
  const models = scriptedModels(({ text }) => { prompts.push(text); return call("record_summaries", { summaries: [{ text_sha: input.text_sha, summary: "An opening navigation description.", coverage: { provided_chars: 9000, total_chars: 9000, truncated: false } }] }); });
  const summaries = new Summaries(engine, models, () => ({ provider: "faux", modelId: "faux-1", thinking: "off" }));
  assert.equal(await summaries.summarizeBatch(), true);
  assert.match(prompts[0]!, /provided_chars="6000"/);
  assert.match(prompts[0]!, /total_chars="9000"/);
  assert.deepEqual(stored, [{ text_sha: input.text_sha, summary: "An opening navigation description.", coverage: { offset: 0, provided_chars: 6000, total_chars: 9000, truncated: true, basis: "section_introduction_and_headings" } }]);
  await summaries.stop();
});

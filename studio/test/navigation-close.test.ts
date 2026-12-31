import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { EngineClient } from "../src/engine/client.ts";
import { Summaries } from "../src/resources/summaries.ts";
import { FigureNotes } from "../src/resources/notes.ts";
import { call, scriptedModels } from "./support.ts";

const choice = () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const });
const section = { text_sha: "a".repeat(64), resource_id: "res-controlled", section: "n1", document: "Controlled source", title: "Test section", pages: [1], text: "Only controlled source text.", total_chars: 28 };
const figure = { note_key: "b".repeat(64), document: "Controlled source", kind: "table" as const, title: "Controlled table", page: 1, image: "controlled", mime: "image/png" };

for (const kind of ["section", "figure"] as const) {
  const answer = () => kind === "section" ? call("record_summaries", { summaries: [{ text_sha: section.text_sha, summary: "Controlled navigation text." }] }) : call("record_note", { note: "Controlled navigation text." });
  test(`${kind} navigation shutdown drains the admitted source read and rejects later dispatch`, async () => {
    const began = Promise.withResolvers<void>(), held = Promise.withResolvers<[]>();
    let reads = 0, settled = false;
    const pending = async () => { reads++; began.resolve(); return held.promise; };
    const engine = { pendingSummaries: pending, pendingNotes: pending } as unknown as EngineClient;
    const models = scriptedModels(answer);
    const writer = kind === "section" ? new Summaries(engine, models, choice) : new FigureNotes(engine, models, choice);
    try {
      writer.start(); await began.promise;
      const closing = Promise.resolve(writer.stop()).then(() => { settled = true; });
      await delay(10);
      assert.equal(settled, false, "the admitted source read must finish before the engine closes");
      held.resolve([]); await closing;
      writer.start();
      assert.equal(await (writer instanceof Summaries ? writer.summarizeBatch() : writer.noteOne()), false);
      assert.equal(reads, 1, "a stopped owner cannot read or dispatch new work");
    } finally {
      held.resolve([]); await delay(0); await writer.stop();
    }
  });

  test(`${kind} navigation shutdown cancels its model and drains settlement without storing a late result`, async () => {
    const began = Promise.withResolvers<void>(), held = Promise.withResolvers<ReturnType<typeof answer>>();
    let aborted = false, finished = false, stored = 0;
    const engine = {
      pendingSummaries: async () => [section], pendingNotes: async () => [figure],
      storeSummaries: async () => ({ stored: ++stored }), storeNotes: async () => ({ stored: ++stored }),
    } as unknown as EngineClient;
    const models = scriptedModels(answer);
    models.completeSimple = async (_model, _context, options) => {
      options?.signal?.addEventListener("abort", () => {
        aborted = true;
        void delay(30).then(() => { finished = true; held.resolve(answer()); });
      }, { once: true });
      began.resolve(); return held.promise;
    };
    const writer = kind === "section" ? new Summaries(engine, models, choice) : new FigureNotes(engine, models, choice);
    const running = writer instanceof Summaries ? writer.summarizeBatch() : writer.noteOne();
    try {
      await began.promise; await writer.stop();
      assert.equal(aborted, true, "the native model port must receive the originating shutdown signal");
      assert.equal(finished, true, "stop must await the provider settlement");
      assert.equal(await running, false);
      assert.equal(stored, 0, "a cancelled navigation result must remain pending for the next owner");
    } finally {
      held.resolve(answer()); await running; await writer.stop();
    }
  });
}

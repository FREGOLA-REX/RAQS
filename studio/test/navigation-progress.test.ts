import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { EngineClient, PendingNote, PendingSummary } from "../src/engine/client.ts";
import { FigureNotes } from "../src/resources/notes.ts";
import { Summaries } from "../src/resources/summaries.ts";
import { call, say, scriptedModels } from "./support.ts";
const choice = () => ({ provider: "faux", modelId: "faux-1", thinking: "off" as const });
const hash = (n: number) => n.toString(16).padStart(64, "0");
const image = (n: number): PendingNote => ({ note_key: hash(n), document: "Controlled", kind: "figure", title: `Image ${n}`, page: n, image: "controlled", mime: "image/png" });

test("an automatic missing note does not idle other images and completed images are not repeated", async () => {
  const waiting = [image(1), image(2)], stored = new Set<string>(), requested: number[] = [];
  const engine = { pendingNotes: async (limit: number, exclude: string[] = []) => waiting.filter(x => !stored.has(x.note_key) && !exclude.includes(x.note_key)).slice(0, limit), storeNotes: async (_model: string, rows: { note_key: string }[]) => { rows.forEach(x => stored.add(x.note_key)); return { stored: rows.length }; } } as unknown as EngineClient;
  const models = scriptedModels(({ text }) => { const id = text.includes("Image 1") ? 1 : 2; requested.push(id); return id === 1 && requested.filter(x => x === 1).length === 1 ? say("No record supplied") : call("record_note", { note: `Controlled image ${id}` }); });
  const writer = new FigureNotes(engine, models, choice);
  try {
    writer.start(); const end = Date.now() + 2000;
    while (stored.size < 2 && Date.now() < end) await delay(10);
    assert.equal(stored.size, 2, "a completed response without a record must not park the remaining queue");
    assert.deepEqual(requested, [1, 2, 1], "unattempted work goes first and the successful item is not repeated");
  } finally { await writer.stop(); }
});

test("exhausted notes cannot consume the whole pending window and hide a later eligible image", async () => {
  const pending = Array.from({ length: 5 }, (_, i) => image(i + 1));
  const stored = new Set<string>(), counts = new Map<number, number>();
  const engine = { pendingNotes: async (limit: number, exclude: string[] = []) => pending.filter(x => !stored.has(x.note_key) && !exclude.includes(x.note_key)).slice(0, limit), storeNotes: async (_model: string, rows: { note_key: string }[]) => { rows.forEach(x => stored.add(x.note_key)); return { stored: rows.length }; } } as unknown as EngineClient;
  const models = scriptedModels(({ text }) => { const id = Number(/Image (\d+)/.exec(text)![1]); counts.set(id, (counts.get(id) ?? 0) + 1); return id === 5 ? call("record_note", { note: "The later eligible image" }) : say("No record supplied"); });
  const writer = new FigureNotes(engine, models, choice);
  try {
    for (let i = 0; i < 13 && !stored.has(hash(5)); i++) await writer.noteOne();
    assert.ok(stored.has(hash(5)), "the existing canonical pending selection must exclude spent inputs before applying its limit");
    assert.ok([...counts.entries()].every(([id, count]) => id === 5 ? count === 1 : count <= 3));
    assert.equal(pending.length, 5, "failed source inputs remain pending, not silently marked complete");
  } finally { await writer.stop(); }
});

test("exhausted section summaries cannot hide the source after the bounded pending window", async () => {
  const healthy = hash(81), pending: PendingSummary[] = Array.from({ length: 81 }, (_, i) => ({ text_sha: hash(i + 1), resource_id: "res-controlled", section: `n${i + 1}`, document: "Controlled", title: `Section ${i + 1}`, pages: [1], text: "Controlled source.", total_chars: 18 }));
  const stored = new Set<string>(), counts = new Map<string, number>();
  const engine = { pendingSummaries: async (limit: number, exclude: string[] = []) => pending.filter(x => !stored.has(x.text_sha) && !exclude.includes(x.text_sha)).slice(0, limit), storeSummaries: async (_model: string, rows: { text_sha: string }[]) => { rows.forEach(x => stored.add(x.text_sha)); return { stored: rows.length }; } } as unknown as EngineClient;
  const models = scriptedModels(({ text }) => { const ids = [...text.matchAll(/text_sha="([a-f0-9]{64})"/g)].map(x => x[1]!); ids.forEach(id => counts.set(id, (counts.get(id) ?? 0) + 1)); return call("record_summaries", { summaries: ids.includes(healthy) ? [{ text_sha: healthy, summary: "Later eligible source" }] : [] }); });
  const writer = new Summaries(engine, models, choice);
  try {
    for (let i = 0; i < 22 && !stored.has(healthy); i++) await writer.summarizeBatch();
    assert.ok(stored.has(healthy));
    assert.ok([...counts.values()].every(n => n <= 3));
  } finally { await writer.stop(); }
});

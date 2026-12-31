import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { LocalSpeech } from "../src/speech.ts";

test("a local voice produces real WAV data and refuses invalid or cancelled requests", { skip: process.platform !== "darwin" }, async () => {
  const root = await mkdtemp(join(tmpdir(), "raqs-speech-test-"));
  const speech = new LocalSpeech(root);
  try {
    const generated = await speech.render("The net return was minus 7.79 percent. Rank IC was 0.054.", "en");
    const bytes = await readFile(speech.file(generated.id));
    assert.equal(bytes.toString("ascii", 0, 4), "RIFF");
    assert.equal(bytes.toString("ascii", 8, 12), "WAVE");
    const data = bytes.indexOf(Buffer.from("data"));
    assert.ok(data >= 12 && bytes.readUInt32LE(data + 4) > 44_100, "more than one second of actual PCM audio");
    assert.throws(() => speech.file("../settings.json"), /unavailable/);
    await assert.rejects(speech.render("x".repeat(6001), "en"), /6000/);
    const abort = new AbortController(); abort.abort();
    await assert.rejects(speech.render("Cancelled", "en", abort.signal), /cancelled/);
  } finally {
    speech.close();
    await rm(root, { recursive: true, force: true });
  }
});

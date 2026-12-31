// The composer's side of voice input (§240): a recording becomes the 16 kHz mono PCM WAV the speech-to-text server
// reads, and the words spoken go out after the typed draft, through the composer's own send.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { encodeWav, MAX_SECONDS, SAMPLE_RATE, withSpoken } from "../web/src/ui/recording.ts";
import { MAX_AUDIO_BYTES, MAX_SECONDS as SERVER_MAX_SECONDS } from "../src/transcription.ts";

test("a recording is a 16 kHz mono 16-bit PCM WAV file with its samples clamped", () => {
  const bytes = encodeWav(new Float32Array([0, 0.5, -0.5, 1, -1, 2, -2]));
  const view = new DataView(bytes.buffer);
  const text = (at: number, length: number) => String.fromCharCode(...bytes.slice(at, at + length));
  assert.deepEqual([text(0, 4), text(8, 4), text(12, 4), text(36, 4)], ["RIFF", "WAVE", "fmt ", "data"]);
  assert.equal(view.getUint32(4, true), bytes.length - 8, "RIFF size");
  assert.deepEqual([view.getUint16(20, true), view.getUint16(22, true), view.getUint32(24, true), view.getUint32(28, true), view.getUint16(32, true), view.getUint16(34, true)], [1, 1, SAMPLE_RATE, SAMPLE_RATE * 2, 2, 16]);
  assert.equal(view.getUint32(40, true), 7 * 2, "data size");
  const samples = Array.from({ length: 7 }, (_, index) => view.getInt16(44 + index * 2, true));
  assert.deepEqual(samples, [0, 16383, -16384, 32767, -32768, 32767, -32768], "out-of-range samples clamp to full scale");
});

test("the longest recording the composer makes is one the server accepts", () => {
  assert.equal(MAX_SECONDS, SERVER_MAX_SECONDS);
  assert.ok(encodeWav(new Float32Array(MAX_SECONDS * SAMPLE_RATE)).length <= MAX_AUDIO_BYTES);
});

test("spoken words follow the typed draft on their own line, or stand alone", () => {
  assert.equal(withSpoken("", "看一下沪深300的动量"), "看一下沪深300的动量");
  assert.equal(withSpoken("   \n", "spoken"), "spoken", "a blank draft is no draft");
  assert.equal(withSpoken("Compare these two windows  \n", "and add turnover"), "Compare these two windows\nand add turnover");
});

test("both composers send spoken words through the same function as typed words", async () => {
  const web = join(import.meta.dirname, "..", "web", "src");
  const conversation = await readFile(join(web, "chat", "Conversation.tsx"), "utf8");
  assert.match(conversation, /const speak = \(spoken: string\) => \{\s*const message = withSpoken\(presentation\.draft \?\? "", spoken\);\s*setText\(message\);\s*void send\(message\);/);
  assert.match(conversation, /<VoiceInput disabled=\{[^}]+\} onText=\{speak\} \/>/);
  const home = await readFile(join(web, "pages", "Home.tsx"), "utf8");
  assert.match(home, /<VoiceInput disabled=\{busy\} onText=\{\(spoken\) => \{ const message = withSpoken\(text, spoken\); setText\(message\); void start\(message\); \}\} \/>/);
});

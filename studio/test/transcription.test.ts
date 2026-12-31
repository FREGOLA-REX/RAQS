// Voice input's local speech-to-text server (§240), with a stand-in for CrispASR: the server starts on first use and is
// kept, a server that died is started again, a server that cannot start says why, closing Studio stops it, and the
// gateway passes one WAV recording in and its text out. A real CrispASR run is in the acceptance record, not here.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { startGateway } from "../src/http/server.ts";
import { LocalTranscriber, MAX_AUDIO_BYTES } from "../src/transcription.ts";
import { encodeWav } from "../web/src/ui/recording.ts";
import { type Fixture, openStudio, scriptedModels, say, startEngine } from "./support.ts";

// Answers like `crispasr --server`: GET /health, then POST /v1/audio/transcriptions with a multipart WAV and a language.
// FAKE_START=fail exits at once; FAKE_DELAY_MS holds each answer. It writes its pid beside the model file.
const FAKE = `#!/usr/bin/env node
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const port = Number(args[args.indexOf("--port") + 1]);
const model = args[args.indexOf("-m") + 1];
if (process.env.FAKE_START === "fail") { console.error("crispasr: cannot open model file"); process.exit(3); }
writeFileSync(model + ".pid", String(process.pid));
writeFileSync(model + ".args", JSON.stringify(args));
createServer((request, response) => {
  if (request.url === "/health") { response.end(JSON.stringify({ status: "ok" })); return; }
  const chunks = [];
  request.on("data", (chunk) => chunks.push(chunk));
  request.on("end", () => setTimeout(() => {
    const body = Buffer.concat(chunks).toString("latin1");
    const language = /name="language"\\r\\n\\r\\n(\\w+)/.exec(body)?.[1];
    if (!body.includes("RIFF")) { response.statusCode = 400; response.end(JSON.stringify({ error: { message: "missing required field 'file'" } })); return; }
    response.end(JSON.stringify({ text: language === "zh" ? " 你好，世界 " : "  " }));
  }, Number(process.env.FAKE_DELAY_MS ?? 0)));
}).listen(port, "127.0.0.1");
`;

let dir: string;
let binary: string;
let model: string;
const wav = Buffer.from(encodeWav(new Float32Array(16_000).fill(0.1)));
const pid = async () => Number(await readFile(`${model}.pid`, "utf8"));
const alive = (id: number) => { try { process.kill(id, 0); return true; } catch { return false; } };
const exited = async (id: number) => { for (let tries = 0; alive(id) && tries < 100; tries++) await new Promise((resolve) => setTimeout(resolve, 20)); return !alive(id); };

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "raqs-transcription-"));
  binary = join(dir, "crispasr");
  model = join(dir, "model.gguf");
  await writeFile(binary, FAKE);
  await chmod(binary, 0o755);
  await writeFile(model, "gguf");
});
after(async () => { await rm(dir, { recursive: true, force: true }); });

test("voice input is unavailable without the server or its model, and says so", async () => {
  for (const options of [{ binary: join(dir, "missing"), model }, { binary, model: join(dir, "missing.gguf") }, { binary: "", model: "" }]) {
    const transcriber = new LocalTranscriber(options);
    assert.equal(transcriber.available, false);
    await assert.rejects(transcriber.transcribe(wav, "zh"), /unavailable/);
  }
});

test("the server starts on first use, is kept, and refuses what is not one WAV recording in English or Chinese", async () => {
  const transcriber = new LocalTranscriber({ binary, model });
  try {
    assert.equal(transcriber.available, true);
    assert.equal(await transcriber.transcribe(wav, "zh"), "你好，世界", "the text, trimmed, in the language asked for");
    const first = await pid();
    assert.equal(await transcriber.transcribe(wav, "en"), "", "nothing said is an empty text");
    assert.equal(await pid(), first, "the same server answers again");
    const args = JSON.parse(await readFile(`${model}.args`, "utf8")) as string[];
    assert.deepEqual(args.slice(args.indexOf("--vad")), ["--vad", "--require-vad", "-vm", "webrtc", "-vp", "500", "-vsd", "1000"], "silence is cut before the model reads it");
    await assert.rejects(transcriber.transcribe(Buffer.from("not audio at all, longer than a WAV header, really......"), "zh"), /WAV recording/);
    await assert.rejects(transcriber.transcribe(Buffer.alloc(MAX_AUDIO_BYTES + 1), "zh"), /120 seconds/);
    await assert.rejects(transcriber.transcribe(wav, "fr" as "zh"), /English or Chinese/);
    const abort = new AbortController(); abort.abort();
    await assert.rejects(transcriber.transcribe(wav, "zh", abort.signal), /cancelled/);
  } finally { transcriber.close(); }
});

test("a server that died is started again; closing Studio stops it", async () => {
  const transcriber = new LocalTranscriber({ binary, model });
  await transcriber.transcribe(wav, "zh");
  const first = await pid();
  process.kill(first, "SIGKILL");
  assert.ok(await exited(first));
  assert.equal(await transcriber.transcribe(wav, "zh"), "你好，世界", "the next request starts a new server");
  const second = await pid();
  assert.notEqual(second, first);
  transcriber.close();
  assert.ok(await exited(second), "close stops the server");
  await assert.rejects(transcriber.transcribe(wav, "zh"), /stopping/);
});

test("a server that dies during a request is replaced at once, before its exit is reported", async () => {
  process.env.FAKE_DELAY_MS = "400";
  const transcriber = new LocalTranscriber({ binary, model });
  try {
    await transcriber.transcribe(wav, "zh");
    const first = await pid();
    const running = transcriber.transcribe(wav, "zh");
    setTimeout(() => process.kill(first, "SIGKILL"), 100);
    await assert.rejects(running, /did not answer/);
    assert.equal(await transcriber.transcribe(wav, "zh"), "你好，世界", "the very next request gets a new server");
    assert.notEqual(await pid(), first);
  } finally { delete process.env.FAKE_DELAY_MS; transcriber.close(); }
});

test("a server that cannot start says why, and the next request tries again", async () => {
  process.env.FAKE_START = "fail";
  const transcriber = new LocalTranscriber({ binary, model });
  try {
    await assert.rejects(transcriber.transcribe(wav, "zh"), /stopped while starting \(exit 3\): crispasr: cannot open model file/);
    delete process.env.FAKE_START;
    assert.equal(await transcriber.transcribe(wav, "zh"), "你好，世界");
  } finally { delete process.env.FAKE_START; transcriber.close(); }
});

test("at most two recordings are written down at once; a third is told to wait", async () => {
  process.env.FAKE_DELAY_MS = "400";
  const transcriber = new LocalTranscriber({ binary, model });
  try {
    const running = [transcriber.transcribe(wav, "zh"), transcriber.transcribe(wav, "zh")];
    await assert.rejects(transcriber.transcribe(wav, "zh"), /busy/);
    assert.deepEqual(await Promise.all(running), ["你好，世界", "你好，世界"]);
    assert.equal(await transcriber.transcribe(wav, "zh"), "你好，世界", "a slot frees when a recording is done");
  } finally { delete process.env.FAKE_DELAY_MS; transcriber.close(); }
});

let fixture: Fixture;
test("the gateway takes one WAV recording with the session token and returns its text", async () => {
  fixture = await startEngine();
  const studio = await openStudio(fixture, scriptedModels(() => say("Noted.")), "transcription", { transcription: { binary, model } });
  const gateway = await startGateway(studio, { port: 0 });
  const post = (body: BodyInit, query = "?language=zh", token = gateway.token) => fetch(`http://127.0.0.1:${gateway.port}/api/transcription${query}`, { method: "POST", headers: { "x-raqs-token": token, "content-type": "audio/wav" }, body });
  try {
    const session = await (await fetch(`http://127.0.0.1:${gateway.port}/api/session`)).json() as { transcription?: { available: boolean } };
    assert.deepEqual(session.transcription, { available: true });
    const answered = await post(wav);
    assert.equal(answered.status, 200);
    assert.deepEqual(await answered.json(), { text: "你好，世界" });
    assert.equal((await post(wav, "?language=zh", "stale")).status, 403, "the session token is required");
    assert.equal((await post(wav, "?language=fr")).status, 400);
    assert.equal((await post(wav, "")).status, 400);
    assert.equal((await post(new Uint8Array(MAX_AUDIO_BYTES + 1))).status, 413);
    const refused = await post(new TextEncoder().encode("plain words, not a recording of anything said aloud"));
    assert.equal(refused.status, 400);
    assert.match(((await refused.json()) as { message: string }).message, /WAV recording/);
  } finally {
    await gateway.close();
    await studio.close();
    await fixture.close();
  }
});

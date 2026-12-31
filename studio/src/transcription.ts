// Speech to text for the composer: a local CrispASR server running Cohere Transcribe 2 Nano (Q8_0 GGUF) on loopback.
// The server starts on the first request and stays for the life of Studio, so the model loads once. Audio never leaves
// the machine and is never stored: the gateway passes one recording's WAV to the local server and returns the text,
// which the composer then sends like typed words. Neither the audio nor its text is a research artifact here.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";
import { RequestError } from "./shared/errors.ts";

export const TRANSCRIPTION_LANGUAGES = ["en", "zh"] as const;
export type TranscriptionLanguage = (typeof TRANSCRIPTION_LANGUAGES)[number];

/** The longest recording accepted: two minutes of 16 kHz mono 16-bit PCM, plus a WAV header. */
export const MAX_SECONDS = 120;
const SAMPLE_RATE = 16_000;
const HEADER_LIMIT = 4096;
export const MAX_AUDIO_BYTES = MAX_SECONDS * SAMPLE_RATE * 2 + HEADER_LIMIT;
/** Measured on Nano Q8_0 (2026-12-09, i9-13900KF): 4 threads transcribe 10 s in 0.33 s; 16 threads are no faster. */
const THREADS = 4;
const START_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 60_000;
const HEALTH_POLL_MS = 200;
const MAX_IN_FLIGHT = 2;
/** Voice activity detection, CrispASR's built-in webrtc detector: the model reads speech only. Without it the model
 * writes words for silence (2 s of silence gave "一个人在户外户外。", 2026-12-09); with it silence is "". 500 ms of padding
 * around speech keeps the speech text as it was without detection; 300 ms cut the last syllable (会飞 became 会肥).
 * `--require-vad` makes a server whose detector does not load fail to start instead of running without it. */
const VAD = ["--vad", "--require-vad", "-vm", "webrtc", "-vp", "500", "-vsd", "1000"];

export type TranscriberOptions = {
  /** The CrispASR executable; its bundled libraries sit beside it. */
  binary: string;
  /** The GGUF model file. */
  model: string;
};

type Server = { port: number; child: ChildProcess };

export class LocalTranscriber {
  readonly available: boolean;
  private readonly options: TranscriberOptions;
  private server: Promise<Server> | undefined;
  /** What `server` resolved to, once it has. */
  private current: Server | undefined;
  private inFlight = 0;
  private closed = false;

  constructor(options: TranscriberOptions) {
    this.options = options;
    this.available = existsSync(options.binary) && existsSync(options.model);
  }

  /** The text spoken in one WAV recording, in `language`; empty when nothing was said. */
  async transcribe(wav: Buffer, language: TranscriptionLanguage, signal?: AbortSignal): Promise<string> {
    if (!this.available) throw new RequestError("Voice input is unavailable on this host");
    if (!TRANSCRIPTION_LANGUAGES.includes(language)) throw new RequestError("Choose English or Chinese for voice input");
    checkWav(wav);
    if (signal?.aborted) throw new RequestError("Voice input was cancelled");
    if (this.inFlight >= MAX_IN_FLIGHT) throw new RequestError("Voice input is busy; try again shortly");
    this.inFlight += 1;
    try {
      const server = await this.start();
      if (signal?.aborted) throw new RequestError("Voice input was cancelled");
      const form = new FormData();
      form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "recording.wav");
      form.append("language", language);
      form.append("response_format", "json");
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      const response = await fetch(`http://127.0.0.1:${server.port}/v1/audio/transcriptions`, {
        method: "POST",
        body: form,
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      }).catch((error: unknown) => {
        if (signal?.aborted) throw new RequestError("Voice input was cancelled");
        // A server that does not answer, or not in time, is replaced now: its exit may not be reported yet, and the
        // next request must not go to its port.
        this.discard(server);
        if (timeout.aborted) throw new RequestError("Voice input took too long; try a shorter recording");
        throw new RequestError(`The local speech service did not answer: ${error instanceof Error ? error.message : String(error)}`);
      });
      const body = (await response.json().catch(() => ({}))) as { text?: unknown; error?: { message?: unknown } };
      if (!response.ok || typeof body.text !== "string") {
        const reason = typeof body.error?.message === "string" ? body.error.message : `status ${response.status}`;
        throw new RequestError(`The local speech service could not transcribe this recording (${reason})`);
      }
      return body.text.trim();
    } finally {
      this.inFlight -= 1;
    }
  }

  close(): void {
    this.closed = true;
    const server = this.server;
    this.server = undefined;
    this.current = undefined;
    void server?.then(({ child }) => child.kill("SIGTERM"), () => undefined);
  }

  /** Stops `server` and forgets it if it is the current one, so the next request starts another. */
  private discard(server: Server): void {
    if (this.current === server) {
      this.current = undefined;
      this.server = undefined;
    }
    server.child.kill("SIGKILL");
  }

  /** The running server, started once; a server that failed, exited or was discarded is started again by the next request. */
  private start(): Promise<Server> {
    if (this.closed) return Promise.reject(new RequestError("Studio is stopping"));
    this.server ??= launch(this.options).then(
      (server) => {
        if (this.server === started) this.current = server;
        server.child.once("exit", () => {
          if (this.server === started) this.server = undefined;
          if (this.current === server) this.current = undefined;
        });
        return server;
      },
      (error: unknown) => {
        if (this.server === started) this.server = undefined;
        throw error;
      },
    );
    const started = this.server;
    return started;
  }
}

/** A RIFF/WAVE file within the size limit; the server reads the format itself. */
function checkWav(wav: Buffer): void {
  if (wav.length > MAX_AUDIO_BYTES) throw new RequestError(`Voice input accepts up to ${MAX_SECONDS} seconds at a time`);
  if (wav.length <= 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") {
    throw new RequestError("Voice input needs a WAV recording");
  }
}

async function launch({ binary, model }: TranscriberOptions): Promise<Server> {
  const port = await freePort();
  const child = spawn(binary, ["--server", "-m", model, "--host", "127.0.0.1", "--port", String(port), "-t", String(THREADS), ...VAD], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, LD_LIBRARY_PATH: [dirname(binary), process.env.LD_LIBRARY_PATH].filter(Boolean).join(":") },
  });
  // Studio exiting, on an uncaught error too, ends the server with it: a stray one would hold its model in memory.
  // (Nothing runs when Studio itself is killed with SIGKILL.)
  const orphan = () => { child.kill("SIGKILL"); };
  process.once("exit", orphan);
  let tail = "";
  child.stderr!.on("data", (chunk: Buffer) => { tail = (tail + chunk.toString("utf8")).slice(-2000); });
  let exited: string | undefined;
  child.once("exit", (code, signal) => { exited = `exit ${code ?? signal}`; process.off("exit", orphan); });
  child.once("error", (error) => { exited = error.message; });
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) throw new RequestError(`The local speech service stopped while starting (${exited}): ${lastLine(tail)}`);
    const ready = await fetch(`http://127.0.0.1:${port}/health`).then(async (response) => {
      await response.text().catch(() => "");
      return response.ok;
    }, () => false);
    if (ready) return { port, child };
    await new Promise((resolve) => setTimeout(resolve, HEALTH_POLL_MS));
  }
  child.kill("SIGKILL");
  throw new RequestError("The local speech service did not start in time");
}

function lastLine(text: string): string {
  return text.trim().split("\n").at(-1) ?? "";
}

/** A loopback port free at this moment; the server binds it right after. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
  });
}

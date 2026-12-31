// Local macOS voices produce ordinary audio. The browser owns playback, pause and position; no model or cloud TTS
// service sees the text. Audio is an expiring presentation cache, never a research artifact or learning observation.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, stat, unlink } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { RequestError } from "./shared/errors.ts";

const VOICES = { en: "Samantha", zh: "Tingting" } as const;
const MAX_TEXT = 6000;
const KEEP = 24;

export class LocalSpeech {
  readonly available = process.platform === "darwin" && existsSync("/usr/bin/say");
  readonly root: string;
  private readonly jobs = new Set<ChildProcess>();
  constructor(root: string) { this.root = root; }

  file(id: string): string {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id)) throw new RequestError("This audio is unavailable; read it aloud again");
    return join(this.root, `${id}.wav`);
  }

  async render(text: string, language: "en" | "zh", signal?: AbortSignal): Promise<{ id: string; voice: string; url: string }> {
    if (!this.available) throw new RequestError("Local read aloud is unavailable on this host");
    if (!text.trim() || text.length > MAX_TEXT) throw new RequestError(`Read aloud accepts between 1 and ${MAX_TEXT} characters at a time`);
    if (signal?.aborted) throw new RequestError("Read aloud was cancelled");
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await this.prune();
    if (this.jobs.size >= 2) throw new RequestError("Read aloud is busy; try again shortly");
    if (signal?.aborted) throw new RequestError("Read aloud was cancelled");
    const id = randomUUID();
    const file = this.file(id);
    const voice = VOICES[language];
    const child = spawn("/usr/bin/say", ["-v", voice, "-o", file, "--file-format=WAVE", "--data-format=LEI16@22050"], { stdio: ["pipe", "ignore", "ignore"] });
    this.jobs.add(child);
    let cancelled = false;
    const cancel = () => { cancelled = true; child.kill("SIGKILL"); };
    const timer = setTimeout(cancel, 30_000);
    timer.unref();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", () => reject(new RequestError("The local voice could not start")));
        child.once("close", (code) => code === 0 && !cancelled ? resolve() : reject(new RequestError(cancelled ? "Read aloud was cancelled or took too long" : "The local voice could not create audio")));
        child.stdin!.on("error", () => undefined);
        child.stdin!.end(text);
      });
      if ((await stat(file)).size < 128) throw new RequestError("The local voice produced no playable audio");
      await chmod(file, 0o600);
      return { id, voice, url: `/api/speech/${id}` };
    } catch (error) {
      await unlink(file).catch(() => undefined);
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      this.jobs.delete(child);
    }
  }

  close(): void {
    for (const child of this.jobs) child.kill("SIGKILL");
  }

  private async prune(): Promise<void> {
    const files = await Promise.all((await readdir(this.root)).filter((name) => /^[0-9a-f-]+\.wav$/u.test(name)).map(async (name) => ({ name, info: await stat(join(this.root, name)).catch(() => undefined) })));
    const ordered = files.filter((entry) => entry.info).sort((a, b) => b.info!.mtimeMs - a.info!.mtimeMs);
    await Promise.all(ordered.filter((entry, index) => index >= KEEP || Date.now() - entry.info!.mtimeMs > 3_600_000).map((entry) => unlink(join(this.root, entry.name)).catch(() => undefined)));
  }
}

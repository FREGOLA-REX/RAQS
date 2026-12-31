// Persistent pi-ai credential store in the auth.json format the pi CLI uses, so one login serves both.
// Writes take a `<file>.lock` directory lock, the convention the pi CLI's lockfile uses, and stay owner-only.

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { AuthOperationOptions, Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";

const STALE_LOCK_MS = 10_000;

export class FileCredentialStore implements CredentialStore {
  readonly path: string;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(path: string) {
    this.path = path;
  }

  async read(providerId: string): Promise<Credential | undefined> {
    return (await this.load())[providerId];
  }

  async list(): Promise<readonly CredentialInfo[]> {
    return Object.entries(await this.load()).map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    return this.serialized(async () => {
      const all = await this.load();
      const next = await fn(all[providerId]);
      if (next === undefined) return all[providerId];
      all[providerId] = next;
      await this.save(all);
      return next;
    }, options);
  }

  delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    return this.serialized(async () => {
      const all = await this.load();
      delete all[providerId];
      await this.save(all);
    }, options);
  }

  private serialized<T>(work: () => Promise<T>, options?: AuthOperationOptions): Promise<T> {
    const run = this.chain.then(() => this.locked(work, options?.signal));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async locked<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const lock = `${this.path}.lock`;
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    for (;;) {
      signal?.throwIfAborted();
      try {
        await mkdir(lock);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        const age = Date.now() - (await stat(lock).then((s) => s.mtimeMs, () => Date.now()));
        if (age > STALE_LOCK_MS) await rm(lock, { recursive: true, force: true });
        else await delay(50);
      }
    }
    try {
      return await work();
    } finally {
      await rm(lock, { recursive: true, force: true });
    }
  }

  private async load(): Promise<Record<string, Credential>> {
    try {
      const parsed = JSON.parse(await readFile(this.path, "utf8")) as unknown;
      return parsed && typeof parsed === "object" ? (parsed as Record<string, Credential>) : {};
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw error;
    }
  }

  private async save(all: Record<string, Credential>): Promise<void> {
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(all, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, this.path);
  }
}

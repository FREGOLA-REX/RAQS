// A workspace's runtime control values, kept by revision (platform design §61.7), after the reference harness's RevisionedJsonStore
// (app/config/runtime_state_store.py): current.json, an immutable revisions/N.json for every revision and a history
// line for each change. Every write names who made it and why, and the revision it was made on, so two writers never
// overwrite each other unseen; a rollback is a new revision with an earlier revision's values. Writes hold a lock and
// replace files atomically, so a crash leaves the last complete revision.

import { appendFileSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { checkValue } from "./catalog.ts";

export type Revision = { revision: number; values: Record<string, string>; at: number; actor: string; reason: string };
export type Change = { revision: number; at: number; actor: string; reason: string; changes: Record<string, string | null>; rollback_of?: number };
export type Author = { actor: string; reason: string; expected: number };

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;

export class RevisionConflict extends Error {
  constructor(expected: number, current: number) {
    super(`The runtime control is at revision ${current}, not ${expected}: read it again and make the change on what is there now`);
  }
}

export class RuntimeStore {
  readonly dir: string;

  constructor(root: string) {
    this.dir = join(root, "runtime-control");
  }

  /** The current revision; revision 0 with no values before anything was written. */
  read(): Revision {
    const path = join(this.dir, "current.json");
    if (!existsSync(path)) return { revision: 0, values: {}, at: 0, actor: "", reason: "" };
    return JSON.parse(readFileSync(path, "utf8")) as Revision;
  }

  /** One stored revision, as it was written; revision 0 is every default, before anything was written. */
  revision(n: number): Revision {
    if (n === 0) return { revision: 0, values: {}, at: 0, actor: "", reason: "" };
    const path = join(this.dir, "revisions", `${n}.json`);
    if (!existsSync(path)) throw new Error(`No revision ${n}`);
    return JSON.parse(readFileSync(path, "utf8")) as Revision;
  }

  /** Every change, oldest first. */
  history(): Change[] {
    const path = join(this.dir, "history.jsonl");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as Change);
  }

  /** Set values (null takes one back to its default) on the revision the writer read. */
  write(changes: Record<string, string | null>, author: Author): Revision {
    for (const [name, value] of Object.entries(changes)) if (value !== null) checkValue(name, value);
    return this.commit(author, (current) => {
      const values = { ...current.values };
      for (const [name, value] of Object.entries(changes)) {
        if (value === null) delete values[name];
        else values[name] = value;
      }
      return { values, change: changes };
    });
  }

  /** Return to an earlier revision's values, as a new revision. */
  rollback(to: number, author: Author): Revision {
    const earlier = this.revision(to);
    return this.commit(author, (current) => {
      const change: Record<string, string | null> = {};
      for (const name of new Set([...Object.keys(current.values), ...Object.keys(earlier.values)])) {
        if (current.values[name] !== earlier.values[name]) change[name] = earlier.values[name] ?? null;
      }
      return { values: { ...earlier.values }, change, rollbackOf: to };
    });
  }

  private commit(author: Author, apply: (current: Revision) => { values: Record<string, string>; change: Record<string, string | null>; rollbackOf?: number }): Revision {
    if (!author.actor.trim() || !author.reason.trim()) throw new Error("A change to the runtime control names who makes it and why");
    mkdirSync(join(this.dir, "revisions"), { recursive: true });
    return this.locked(() => {
      const current = this.read();
      if (current.revision !== author.expected) throw new RevisionConflict(author.expected, current.revision);
      const { values, change, rollbackOf } = apply(current);
      const next: Revision = { revision: current.revision + 1, values, at: Date.now(), actor: author.actor.trim(), reason: author.reason.trim().slice(0, 500) };
      atomicWrite(join(this.dir, "revisions", `${next.revision}.json`), next);
      atomicWrite(join(this.dir, "current.json"), next);
      const line: Change = { revision: next.revision, at: next.at, actor: next.actor, reason: next.reason, changes: change, ...(rollbackOf !== undefined ? { rollback_of: rollbackOf } : {}) };
      appendFileSync(join(this.dir, "history.jsonl"), `${JSON.stringify(line)}\n`);
      return next;
    });
  }

  /** One writer at a time across processes (a Studio and the CLI); a lock left by a crashed writer expires. */
  private locked<T>(run: () => T): T {
    const lock = join(this.dir, "lock");
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        mkdirSync(lock);
        break;
      } catch {
        if (existsSync(lock) && Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { recursive: true, force: true });
        else if (Date.now() > deadline) throw new Error("The runtime control is being changed by another writer; try again");
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25);
      }
    }
    try {
      return run();
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  }
}

function atomicWrite(path: string, value: unknown): void {
  const temporary = `${path}.${process.pid}.tmp`;
  const fd = openSync(temporary, "w", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(value, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, path);
}

/** A workspace that set switches before the runtime control existed (§61.5, its settings.json) gets them as revision 1,
 * once; nothing is imported into a store that already has a revision. */
export function importEarlier(store: RuntimeStore, values: Record<string, string> | undefined): Revision | undefined {
  if (store.read().revision !== 0 || !values || !Object.keys(values).length) return undefined;
  return store.write(values, { actor: "migration", reason: "Switches the workspace's settings.json set before the runtime control (§61.5)", expected: 0 });
}

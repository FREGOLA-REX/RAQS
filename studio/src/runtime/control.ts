// The runtime control (platform design §61.7): the catalog's values for one workspace, resolved from the catalog's
// defaults, the workspace's store and this process's overrides, each value with its source. A value read at call time
// follows the store from the next request; a value that shapes an assembly or starts a background loop is the one this
// process opened with until it restarts, and the state says which changes wait for a restart. A request reads the values
// pinned when it began, as the reference harness pins a turn (runtime_config_pinned), so a change never splits a request; pins are
// kept in the store's folder and outlive a restart. A stamp names the values a piece of work ran with, so an A/B arm's
// records say which arm they came from.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ModelChoice, parseModelChoice } from "../models/index.ts";
import { CATALOG, CATALOG_HASH, checkValue, MODEL_NODES, NODE_NAMES, type NodeName, type Role, type Source, SWITCH_NAMES, type SwitchEntry, type SwitchName, type SwitchStates } from "./catalog.ts";
import { type Author, type Change, type Revision, RuntimeStore } from "./store.ts";

/** Pins read back at open: the latest, which covers every request still going. */
const PINS_KEPT = 5_000;

/** Switch values with their sources, and the model nodes set apart from their roles. */
export type Resolved = { values: SwitchStates; sources: Record<SwitchName, Source>; models: Partial<Record<NodeName, { value: string; source: Source }>>; revision: number };

/** What the work ran with: the store's revision, a hash of every value, the values that differ from the catalog's
 * defaults with where each came from, and the catalog read against. */
export type Stamp = { revision: number; hash: string; changed: Record<string, { value: string; source: Source }>; catalog: string };

/** What a switch in shadow would have done (§61.7): its key, the request and conversation, the decision it computed and
 * did not act on, and a digest of what it decided from. */
export type ShadowRecord = { key: SwitchName; at: number; root: string | null; conversation: string | null; would: unknown; digest: string };
/** Records read back by the API and the drivers; the file is kept to twice that. */
const SHADOWS_KEPT = 5_000;

/** One entry as the API and the CLI show it. */
export type EntryState = SwitchEntry & { name: SwitchName; value: string; source: Source; effective: string; pending_restart: boolean };

export class RuntimeControl {
  readonly store: RuntimeStore;
  private readonly overrides: Record<string, string>;
  /** The values this process opened with: what restart-activated entries keep until the next open. */
  readonly opened: Resolved;
  /** Each request's values, pinned when it began. */
  private readonly pins = new Map<string, Resolved>();

  constructor(store: RuntimeStore, overrides: Readonly<Record<string, string>> = {}) {
    this.store = store;
    this.overrides = Object.fromEntries(Object.entries(overrides).map(([name, value]) => [checkValue(name, value), value]));
    this.opened = this.resolve();
    const lines = existsSync(this.pinsPath) ? readFileSync(this.pinsPath, "utf8").split("\n").filter(Boolean) : [];
    const kept = lines.slice(-PINS_KEPT);
    for (const line of kept) {
      const pin = JSON.parse(line) as { root: string } & Resolved;
      this.pins.set(pin.root, { values: pin.values, sources: pin.sources, models: pin.models ?? {}, revision: pin.revision });
    }
    // The file keeps what is read back, so it never grows past twice that.
    if (lines.length > 2 * PINS_KEPT) writeFileSync(this.pinsPath, `${kept.join("\n")}\n`);
  }

  private get pinsPath(): string {
    return join(this.store.dir, "pins.jsonl");
  }

  /** A request's values: pinned the first time it asks (its start), the same values every time after. */
  pin(root: string): Resolved {
    const known = this.pins.get(root);
    if (known) return known;
    const now = this.inForce();
    this.pins.set(root, now);
    mkdirSync(this.store.dir, { recursive: true });
    appendFileSync(this.pinsPath, `${JSON.stringify({ root, at: Date.now(), ...now })}\n`);
    return now;
  }

  /** The values now: defaults, then the store's current revision, then this process's overrides. */
  resolve(stored: Revision = this.store.read()): Resolved {
    const values = {} as SwitchStates;
    const sources = {} as Record<SwitchName, Source>;
    for (const name of SWITCH_NAMES) {
      const override = this.overrides[name];
      const kept = stored.values[name];
      // A stored value the catalog no longer takes is set aside, not trusted.
      const valid = kept !== undefined && (CATALOG[name] as SwitchEntry).values.includes(kept);
      [values[name], sources[name]] = override !== undefined ? [override, "process"] : valid ? [kept, "workspace"] : [CATALOG[name].default, "default"];
    }
    const models: Resolved["models"] = {};
    for (const node of NODE_NAMES) {
      const override = this.overrides[`model.${node}`];
      const kept = stored.values[`model.${node}`];
      const usable = kept !== undefined && (() => { try { parseModelChoice(kept); return true; } catch { return false; } })();
      if (override !== undefined) models[node] = { value: override, source: "process" };
      else if (usable) models[node] = { value: kept, source: "workspace" };
    }
    return { values, sources, models, revision: stored.revision };
  }

  /** An entry's value in force: as the request pinned it when one is named, else from the store for what is read at call
   * time; from the open for what waits for a restart. */
  value(name: SwitchName, root?: string): string {
    const activation = (CATALOG[name] as SwitchEntry).activation;
    if (activation === "restart") return this.opened.values[name];
    if (root && activation === "next_request") return this.pin(root).values[name];
    return this.resolve().values[name];
  }

  on(name: SwitchName, root?: string): boolean {
    return this.value(name, root) === "on";
  }

  /** A node's model when the workspace or the process set it apart from its role; undefined follows the role. */
  model(node: NodeName): ModelChoice | undefined {
    const set = this.resolve().models[node];
    return set ? parseModelChoice(set.value) : undefined;
  }

  /** Every entry with its desired value, the value in force and whether a restart is pending; every model node with its
   * role and the model set apart for it, if any. */
  state(): { revision: number; entries: EntryState[]; models: { name: NodeName; role: Role; gates: string; model: string | null; source: Source }[] } {
    const now = this.resolve();
    return {
      revision: now.revision,
      entries: SWITCH_NAMES.map((name) => {
        const entry = CATALOG[name] as SwitchEntry;
        const effective = this.value(name);
        return { ...entry, name, value: now.values[name], source: now.sources[name], effective, pending_restart: effective !== now.values[name] };
      }),
      models: NODE_NAMES.map((name) => ({ name, role: MODEL_NODES[name].role, gates: MODEL_NODES[name].gates, model: now.models[name]?.value ?? null, source: now.models[name]?.source ?? "default" })),
    };
  }

  /** What a piece of work ran with: a request's pinned values, or what is in force now. */
  stamp(root?: string): Stamp {
    const resolved = root ? this.pin(root) : this.inForce();
    return this.stampOf(resolved);
  }

  /** What a request already under way or finished ran with, read without pinning it: its pin when it has one, else what
   * is in force now, said so. A request from before pins existed is never given today's values as its own. */
  recorded(root: string): Stamp & { pinned: boolean } {
    const pin = this.pins.get(root);
    return { ...this.stampOf(pin ?? this.inForce()), pinned: Boolean(pin) };
  }

  /** A value as a request already under way or finished pinned it, without pinning one that has none. */
  recordedValue(name: SwitchName, root: string): string {
    const activation = (CATALOG[name] as SwitchEntry).activation;
    if (activation === "next_request" && this.pins.has(root)) return this.pins.get(root)!.values[name];
    return this.value(name);
  }

  private stampOf(resolved: Resolved): Stamp {
    const hash = createHash("sha256").update(JSON.stringify([SWITCH_NAMES.map((name) => [name, resolved.values[name]]), NODE_NAMES.map((node) => [node, resolved.models[node]?.value ?? null])])).digest("hex").slice(0, 16);
    const changed = Object.fromEntries([
      // A request pinned before a switch existed has no value for it: the stamp says only what the pin knew.
      ...SWITCH_NAMES.filter((name) => resolved.values[name] !== undefined && resolved.values[name] !== CATALOG[name].default).map((name) => [name, { value: resolved.values[name], source: resolved.sources[name] }] as const),
      ...Object.entries(resolved.models).map(([node, set]) => [`model.${node}`, set!] as const),
    ]);
    return { revision: resolved.revision, hash, changed, catalog: CATALOG_HASH };
  }

  /** The values in force for each entry, by its activation. */
  inForce(): Resolved {
    const now = this.resolve();
    const values = { ...now.values };
    const sources = { ...now.sources };
    for (const name of SWITCH_NAMES) {
      if ((CATALOG[name] as SwitchEntry).activation === "restart") {
        values[name] = this.opened.values[name];
        sources[name] = this.opened.sources[name];
      }
    }
    return { values, sources, models: now.models, revision: now.revision };
  }

  /** Lines in the shadow file, counted once and kept, so a record does not read the file. */
  private shadowCount: number | undefined;

  private get shadowsPath(): string {
    return join(this.store.dir, "shadows.jsonl");
  }

  /** Record what a switch in shadow would have done. Shadow measures; it never acts, and a failed record never stops
   * the work it shadows. Returns `true` when the line was durably appended to `shadows.jsonl`, `false` on write error. */
  shadow(record: { key: SwitchName; root?: string | null; conversation?: string | null; would: unknown; inputs?: unknown }): boolean {
    try {
      const line: ShadowRecord = { key: record.key, at: Date.now(), root: record.root ?? null, conversation: record.conversation ?? null, would: record.would, digest: createHash("sha256").update(JSON.stringify(record.inputs ?? null)).digest("hex").slice(0, 16) };
      mkdirSync(this.store.dir, { recursive: true });
      this.shadowCount ??= existsSync(this.shadowsPath) ? readFileSync(this.shadowsPath, "utf8").split("\n").filter(Boolean).length : 0;
      appendFileSync(this.shadowsPath, `${JSON.stringify(line)}\n`);
      this.shadowCount += 1;
      if (this.shadowCount > 2 * SHADOWS_KEPT) {
        const lines = readFileSync(this.shadowsPath, "utf8").split("\n").filter(Boolean).slice(-SHADOWS_KEPT);
        writeFileSync(this.shadowsPath, `${lines.join("\n")}\n`);
        this.shadowCount = lines.length;
      }
      return true;
    } catch {
      // A measurement that cannot be written is lost to the log, never crashing the caller; callers that persist
      // authoritative shadow state check the boolean return to retain unexported records for replay.
      return false;
    }
  }

  /** Shadow records, newest last, by key and request when given. */
  shadows(filter: { key?: string; root?: string; limit?: number } = {}): ShadowRecord[] {
    if (!existsSync(this.shadowsPath)) return [];
    const all = readFileSync(this.shadowsPath, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as ShadowRecord);
    const kept = all.filter((item) => (!filter.key || item.key === filter.key) && (!filter.root || item.root === filter.root));
    return kept.slice(-(filter.limit ?? 200));
  }

  set(changes: Record<string, string | null>, author: Author): Revision {
    return this.store.write(changes, author);
  }

  rollback(to: number, author: Author): Revision {
    return this.store.rollback(to, author);
  }

  history(): Change[] {
    return this.store.history();
  }
}

/** --switch name=value arguments as this process's overrides. */
export function parseSwitchArgs(args: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    args.map((arg) => {
      const at = arg.indexOf("=");
      if (at <= 0) throw new Error(`--switch takes name=value, not ${arg}`);
      return [arg.slice(0, at).trim(), arg.slice(at + 1).trim()];
    }),
  );
}

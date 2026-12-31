// The platform's running time: wall-clock time less the time the Studio was not running. Budgets that bound work (a
// work unit's wall-clock allowance, a team's time pool) count in it, so work that was running when the Studio stopped
// resumes with the time it had left instead of timing out the moment the Studio is back. Timestamps people read stay
// wall-clock time.

import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { errorFields, logger } from "./log.ts";

const log = logger("clock");

/** How often the Studio records that it is alive: a crash counts at most this long as running time. */
const BEAT_MS = 30_000;

type Saved = { offline: number; alive: number };

export type RunningClockOptions = {
  /** Monotonic wall clock source (defaults to Date.now; tests may inject a virtual offset clock). */
  now?: () => number;
  /** Running-time scale multiplier (defaults to 1 in production; tests may accelerate wall-budget countdowns). */
  scale?: number;
};

export class RunningClock {
  private readonly path: string;
  /** Milliseconds the Studio was down before this process started; fixed while it runs. */
  private readonly offline: number;
  private readonly realNow: () => number;
  private readonly scale: number;
  private readonly startedReal: number;
  private readonly startedRunning: number;
  private timer: NodeJS.Timeout | undefined;

  private constructor(path: string, offline: number, realNow: () => number, scale: number) {
    this.path = path;
    this.offline = offline;
    this.realNow = realNow;
    this.scale = scale > 0 ? scale : 1;
    this.startedReal = realNow();
    this.startedRunning = this.startedReal - offline;
  }

  /** The clock kept at `path`: the time since the Studio was last alive is added to the time it was down before. */
  static open(path: string, options?: RunningClockOptions): RunningClock {
    const realNow = options?.now ?? Date.now;
    const scale = options?.scale ?? 1;
    let offline = 0;
    try {
      const saved = JSON.parse(readFileSync(path, "utf8")) as Saved;
      offline = saved.offline + Math.max(0, realNow() - saved.alive);
    } catch (error) {
      // No clock yet (a new root, or one from before running time) counts nothing as down.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("running clock unreadable; counting no earlier downtime", errorFields(error));
    }
    const clock = new RunningClock(path, offline, realNow, scale);
    clock.save();
    clock.timer = setInterval(() => clock.save(), BEAT_MS);
    clock.timer.unref();
    return clock;
  }

  /** Running milliseconds now. */
  now(): number {
    if (this.scale === 1) return this.realNow() - this.offline;
    return this.startedRunning + (this.realNow() - this.startedReal) * this.scale;
  }

  /** The wall-clock instant, in this process, at which running time reaches `at`. */
  wallAt(at: number): number {
    if (this.scale === 1) return at + this.offline;
    const remainingRunning = at - this.now();
    return Date.now() + Math.ceil(remainingRunning / this.scale);
  }

  close(): void {
    clearInterval(this.timer);
    this.save();
  }

  private save(): void {
    try {
      writeFileSync(`${this.path}.tmp`, JSON.stringify({ offline: this.offline, alive: this.realNow() } satisfies Saved));
      renameSync(`${this.path}.tmp`, this.path);
    } catch (error) {
      log.warn("running clock not saved", errorFields(error));
    }
  }
}

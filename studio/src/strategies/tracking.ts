// Adopted strategies followed in the background: whenever newer data holds trading days a strategy has not been
// measured on, the engine measures it there, one strategy at a time, so the Strategies page shows how each has done
// since its research without anyone asking. Custom factors are computed again on newer data first, and factors in use
// or pinned are followed since their evaluation last (platform design §47.3). A next version waiting for the user whose comparison with the version in
// use was made under earlier rules (or before both were measured on a test) is measured again the same way, after the
// strategies, so the user never decides on figures that do not line up. The engine owns the measurement; this only
// schedules it.

import { type EngineClient, EngineError } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";

const log = logger("tracking");

/** How often to look for newer data when nothing nudges sooner: data changes on refreshes, not by the minute. */
const IDLE_MS = 180_000;
const BACKOFF_MS = 600_000;
/** Updates tried per strategy before it is left for a later start. */
const ATTEMPTS = 3;

export class StrategyTracking {
  private readonly engine: EngineClient;
  /** Keyed by strategy id, or `proposal:<id>` for a comparison. */
  private readonly failures = new Map<string, { attempts: number; reason: string }>();
  /** The waiting next version being compared now, for the page to say so. */
  comparing?: string;
  private wake?: () => void;
  private running = false;
  private stopped = false;
  private loopDone?: Promise<void>;
  private runDone?: Promise<boolean>;

  constructor(engine: EngineClient) {
    this.engine = engine;
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** Data may have been brought up to date: look now instead of at the next idle round. */
  nudge(): void {
    this.wake?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    await Promise.allSettled([this.loopDone, this.runDone]);
  }

  private async loop(): Promise<void> {
    try {
      while (!this.stopped) {
        let pause = IDLE_MS;
        try {
          if (await this.updateOnce()) continue;
        } catch (error) {
          if (!this.stopped) log.warn("tracking round failed", errorFields(error));
          pause = BACKOFF_MS;
        }
        if (this.stopped) break;
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, pause);
          this.wake = () => { clearTimeout(timer); resolve(); };
        });
        this.wake = undefined;
      }
    } finally {
      this.running = false;
      this.wake = undefined;
    }
  }

  /** Why a strategy is no longer measured in the background, once its attempts ran out: for the page to say so. */
  failure(strategy: string): string | undefined {
    const failed = this.failures.get(strategy);
    return failed && failed.attempts >= ATTEMPTS ? failed.reason : undefined;
  }

  /** Why a waiting next version could not be compared, once its attempts ran out. */
  comparisonFailure(proposal: string): string | undefined {
    return this.failure(`proposal:${proposal}`);
  }

  /** The user asks again: the strategy gets fresh attempts. */
  retry(strategy: string): void {
    this.failures.delete(strategy);
  }

  /** The user asks again for a comparison: fresh attempts, now. */
  compare(proposal: string): void {
    this.failures.delete(`proposal:${proposal}`);
    this.nudge();
  }

  /** One step of what newer data calls for, in order: a custom factor computed again on newer base data (a strategy
   * researched on it is measured on that); a strategy measured on unmeasured newer days; a waiting next version
   * compared again; a factor followed since its evaluation (used by a strategy, or pinned). True when one was done
   * and more may be waiting. */
  updateOnce(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.runDone) return this.runDone;
    const current = this.runUpdate().finally(() => { if (this.runDone === current) this.runDone = undefined; });
    this.runDone = current;
    return current;
  }

  private async runUpdate(): Promise<boolean> {
    const factors = await this.engine.factorsPending();
    if (this.stopped) return false;
    const method = factors.recompute.find((id) => this.attempts(`factor:${id}`) < ATTEMPTS);
    if (method) {
      await this.attempt(`factor:${method}`, () => this.engine.recomputeFactor(method));
      return true;
    }
    const next = (await this.engine.strategiesTracking()).find((item) => item.stale && this.attempts(item.strategy) < ATTEMPTS);
    if (this.stopped) return false;
    if (next) {
      await this.attempt(next.strategy, async () => {
        const updated = (await this.engine.trackStrategy(next.strategy)) as unknown as {
          record?: { decay?: { position?: string; recommended_action?: string; summary?: string; cusum?: { triggered?: boolean } } } | null;
          decay?: { position?: string; recommended_action?: string; summary?: string; cusum?: { triggered?: boolean } };
        } | null;
        // W3-Q-P0-06: Inspect `decay` returned by live tracking updates and log decay triggers immediately.
        const decay = updated?.record?.decay ?? updated?.decay;
        if (decay?.position === "below" || decay?.cusum?.triggered === true) {
          log.warn("strategy decay alert detected during tracking update", {
            strategy: next.strategy,
            position: decay.position ?? "below",
            cusum_triggered: Boolean(decay.cusum?.triggered),
            recommended_action: decay.recommended_action ?? "deweight_or_retire",
            summary: decay.summary ?? "",
          });
        }
        return updated;
      });
      return true;
    }
    const due = (await this.engine.proposals("draft")).find((item) => item.comparison && !item.comparison.current && this.attempts(`proposal:${item.id}`) < ATTEMPTS);
    if (this.stopped) return false;
    if (!due) {
      const followed = factors.track.find((id) => this.attempts(`since:${id}`) < ATTEMPTS);
      if (!followed) return false;
      await this.attempt(`since:${followed}`, () => this.engine.trackFactor(followed));
      return true;
    }
    this.comparing = due.id;
    try {
      await this.attempt(`proposal:${due.id}`, () => this.engine.compareProposal(due.id));
    } finally {
      this.comparing = undefined;
    }
    return true;
  }

  private attempts(key: string): number {
    return this.failures.get(key)?.attempts ?? 0;
  }

  private async attempt(key: string, measure: () => Promise<unknown>): Promise<void> {
    try {
      await measure();
      this.failures.delete(key);
    } catch (error) {
      if (this.stopped) return;
      const reason = error instanceof EngineError ? error.detail : error instanceof Error ? error.message : String(error);
      this.failures.set(key, { attempts: this.attempts(key) + 1, reason });
      log.warn("background measurement failed", { key, ...errorFields(error) });
    }
  }
}

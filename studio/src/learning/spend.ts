// What learning spends on extra runs (platform design §44.3 item 6, after RSI RSI v5.3, which caps a round at 30):
// each replay of a candidate, probe of a diagnosis or rerun of a corrected step is one agent run in the read-only
// sandbox. Runs are counted by day and by the study they serve, and capped per day. Checks that cannot finish within
// what is left of the day do not start, and wait for the next day; what started finishes.

import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";
import { ModelBudgetError } from "../models/budgets.ts";

/** Extra runs a day: v5.3's budget for a round, until the measured counts of the first studies set it (§44.5). */
export const DAILY_RUNS = 30;
/** What one study is expected to run before enough are measured: one candidate on three sources, a held-out case and
 * two protection samples, each run as it was and with the candidate. */
export const PRIOR_RUNS = 12;
/** Studies measured before their mean replaces the prior. */
const MEASURED = 3;
/** A study's runs are complete once none came for this long. */
const SETTLED_MS = 6 * 3_600_000;
/** Maximum reservation lifetime before stale crash recovery reclaims it (AQR-DEEP-R-R01). */
export const RESERVATION_TTL_MS = 2 * 3_600_000;
const KEPT = 200;

type Reservation = { day: string; remaining: number; study?: string; bootId?: string; createdAt?: number; expiresAt?: number };
type Spend = { day: string; runs: number; studies: Record<string, { runs: number; at: number }>; reservations?: Record<string, Reservation> };
export const SpendDoc = defineDoc<Spend>({ kind: "raqs.learning-spend", version: 1, scope: "session", initial: () => ({ day: "", runs: 0, studies: {} }) });

const today = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);
const yesterday = (now = Date.now()) => new Date(now - 86_400_000).toISOString().slice(0, 10);
const isLiveReservation = (item: Reservation, day: string, bootId: string, now: number): boolean => {
  if (item.expiresAt !== undefined && item.expiresAt <= now) return false;
  if (item.bootId !== undefined && item.bootId !== bootId) return false;
  if (item.remaining <= 0) return false;
  if (item.day === day) return true;
  // A live reservation owned by the current process boot stays valid across a single UTC midnight rollover (within TTL),
  // while historical days (e.g. "2000-01-01") remain strictly expired.
  return item.bootId === bootId && item.day === yesterday(now);
};
const held = (doc: Spend, day: string, bootId: string, now: number) =>
  Object.values(doc.reservations ?? {})
    .filter((item) => isLiveReservation(item, day, bootId, now))
    .reduce((sum, item) => sum + item.remaining, 0);

export class LearningSpend {
  private readonly harness: Harness;
  readonly bootId: string;

  constructor(harness: Harness, bootId: string = randomUUID()) {
    this.harness = harness;
    this.bootId = bootId;
  }

  /** Sweep orphaned reservations left behind by an earlier crashed process boot or expired TTL (AQR-DEEP-R-R01). */
  async recoverBoot(now = Date.now()): Promise<number> {
    return await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SpendDoc);
      const day = today(now);
      const entries = Object.entries(doc.reservations ?? {});
      let reclaimed = 0;
      const kept: Record<string, Reservation> = {};
      for (const [key, item] of entries) {
        if (isLiveReservation(item, day, this.bootId, now) && item.bootId === this.bootId) {
          kept[key] = item;
        } else {
          reclaimed += item.remaining;
        }
      }
      if (reclaimed > 0 || entries.length !== Object.keys(kept).length) {
        doc.reservations = kept;
      }
      return reclaimed;
    }, BG);
  }

  /** One run started, for `study` when it serves one. */
  async ran(study?: string, reservation?: string, now = Date.now()): Promise<void> {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SpendDoc);
      const day = today(now);
      if (doc.day !== day) Object.assign(doc, { day, runs: 0 });
      if (reservation) {
        const item = doc.reservations?.[reservation];
        const live = item ? isLiveReservation(item, day, this.bootId, now) : false;
        if (!item || !live || item.study !== study || item.remaining < 1) {
          throw new ModelBudgetError("budget_learning_reservation", "This run has no remaining paired allowance for its study and day");
        }
        // Roll an active in-process reservation smoothly across UTC midnight instead of aborting mid-pair!
        if (item.day !== day && item.bootId === this.bootId) {
          item.day = day;
        }
        item.remaining -= 1;
      } else if (doc.runs + held(doc, day, this.bootId, now) >= DAILY_RUNS) {
        throw new ModelBudgetError("budget_learning_exhausted", "Learning's extra-run allowance is held or exhausted for today");
      }
      doc.runs += 1;
      if (!study) return;
      const kept = doc.studies[study] ?? { runs: 0, at: 0 };
      doc.studies[study] = { runs: kept.runs + 1, at: now };
      const ids = Object.keys(doc.studies);
      if (ids.length > KEPT) for (const id of ids.sort((a, b) => doc.studies[a]!.at - doc.studies[b]!.at).slice(0, ids.length - KEPT)) delete doc.studies[id];
    }, BG);
  }

  /** One owner holds the complete pair before starting; a duplicate owner never borrows an active hold. */
  async reserve(key: string, needed: number, study?: string, now = Date.now(), ttlMs = RESERVATION_TTL_MS): Promise<boolean> {
    if (!key || !Number.isSafeInteger(needed) || needed < 1 || needed > DAILY_RUNS) return false;
    return await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SpendDoc), day = today(now);
      if (doc.day !== day) Object.assign(doc, { day, runs: 0 });
      const liveEntries = Object.entries(doc.reservations ?? {}).filter(([, item]) => isLiveReservation(item, day, this.bootId, now));
      const liveMap = Object.fromEntries(liveEntries);
      const currentHeld = liveEntries.reduce((sum, [, item]) => sum + item.remaining, 0);
      if (liveMap[key] || doc.runs + currentHeld + needed > DAILY_RUNS) return false;
      doc.reservations = {
        ...liveMap,
        [key]: {
          day,
          remaining: needed,
          ...(study ? { study } : {}),
          bootId: this.bootId,
          createdAt: now,
          expiresAt: now + Math.max(1_000, ttlMs),
        },
      };
      return true;
    }, BG);
  }

  /** Only unused allowance is released; actual started runs and their study history remain. */
  async release(key: string): Promise<void> {
    await this.harness.commit(async (tx) => { const doc = await tx.doc(SpendDoc); if (doc.reservations) delete doc.reservations[key]; }, BG);
  }

  /** Runs left today, and what a study is expected to run: the mean of measured studies, or the prior. */
  async today(now = Date.now()): Promise<{ runs: number; left: number; cap: number; perStudy: number; measured: number }> {
    const doc = await this.harness.snapshot(SpendDoc, BG);
    const day = today(now);
    const runs = doc?.day === day ? doc.runs : 0;
    const settled = Object.values(doc?.studies ?? {}).filter((study) => now - study.at > SETTLED_MS);
    const perStudy = settled.length >= MEASURED ? Math.ceil(settled.reduce((sum, study) => sum + study.runs, 0) / settled.length) : PRIOR_RUNS;
    return { runs, left: Math.max(0, DAILY_RUNS - runs - (doc ? held(doc, day, this.bootId, now) : 0)), cap: DAILY_RUNS, perStudy, measured: settled.length };
  }

  /** Whether `needed` more runs fit in what is left today. */
  async fits(needed: number): Promise<boolean> {
    return (await this.today()).left >= needed;
  }
}

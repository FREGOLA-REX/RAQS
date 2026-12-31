// Automatic research on adopted strategies runs in the background (platform design §32). The engine owns each
// campaign's windows, rounds, archive, scores and gate; this schedules them. A running campaign gets its next round,
// handed to the executing agent in the strategy's research conversation as a fresh context carrying the round's brief; a
// round whose study has ended is settled; a round whose agent stopped without starting its study fails; a finishing
// campaign is concluded, which looks at its test once; and the next campaign starts when the engine says one is due.
// Every step reads the engine's record first, so a restart picks up where it was.

import { ConversationBusy } from "../conversations.ts";
import { modelTrouble, TROUBLE } from "../shared/model-errors.ts";
import { EngineError, type EngineClient, type ImprovementCampaign, type ImprovementLoop, type ImprovementRound } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import type { Studio } from "../studio.ts";

const log = logger("improvement");

const IDLE_MS = 60_000;
const BACKOFF_MS = 300_000;
/** How long a dispatched round's agent may sit idle without having started its study before the round fails. */
const GRACE_MS = 120_000;
/** How long the next round waits for the last one's report to reach the conversation before it starts anyway. */
const REPORT_MS = 600_000;
const ENDED = new Set(["completed", "failed", "budget_exhausted", "cancelled"]);

export class StrategyImprovement {
  private readonly studio: Pick<Studio, "conversations"> & { clock?: Pick<Studio["clock"], "now"> };
  private readonly engine: EngineClient;
  /** When each round was seen idle without its study, to give its agent a grace period. */
  private readonly idleSince = new Map<string, number>();
  /** Per strategy, the round just settled whose report and conclusion the conversation has yet to show, and the
   * platform's word on it, written after them so the conversation reads in order. */
  private readonly settled = new Map<string, { campaign: string; study: string | null; at: number; number: number; round: string; text: string }>();
  private wake?: () => void;
  private running = false;
  private stopped = false;
  private loopDone?: Promise<void>;
  private runDone?: Promise<boolean>;
  private nextDeadline?: number;

  private readonly graceMs: number;

  private readonly reportMs: number;

  constructor(studio: Pick<Studio, "conversations"> & { clock?: Pick<Studio["clock"], "now"> }, engine: EngineClient, options: { graceMs?: number; reportMs?: number } = {}) {
    this.studio = studio;
    this.engine = engine;
    this.graceMs = options.graceMs ?? GRACE_MS;
    this.reportMs = options.reportMs ?? REPORT_MS;
  }

  /** Active running clock (ms): pauses during offline downtime so 2h pause+resume never falsely expires a campaign (C4-TDD-RSI-08). */
  private nowMs(): number {
    return this.studio.clock ? this.studio.clock.now() : Date.now();
  }

  start(): void {
    if (this.running || this.stopped) return;
    this.running = true;
    this.loopDone = this.loop();
  }

  /** A campaign was started, finished or changed, or data changed: look now. */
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
          if (await this.stepOnce()) continue;
          if (this.nextDeadline !== undefined) pause = Math.min(pause, Math.max(1, this.nextDeadline - this.nowMs()));
        } catch (error) {
          if (!this.stopped) log.warn("improvement step failed", errorFields(error));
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

  /** Advance each strategy's automatic research by at most one step; true when something happened and more may be
   * waiting. One strategy's trouble is logged and left for its next look, never a stop for the ones after it. */
  stepOnce(): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    if (this.runDone) return this.runDone;
    const current = this.runStep().finally(() => { if (this.runDone === current) this.runDone = undefined; });
    this.runDone = current;
    return current;
  }

  private async runStep(): Promise<boolean> {
    let moved = false;
    this.nextDeadline = undefined;
    for (const loop of await this.engine.improvementLoops()) {
      if (this.stopped) break;
      const deadline = loop.campaign?.deadline;
      if (deadline != null && deadline * 1000 > this.nowMs()) this.nextDeadline = Math.min(this.nextDeadline ?? Infinity, deadline * 1000);
      try {
        moved = (await this.stepLoop(loop)) || moved;
      } catch (error) {
        if (!this.stopped) log.warn("improvement loop step failed", { strategy: loop.strategy, ...errorFields(error) });
      }
    }
    return moved;
  }

  private async stepLoop(loop: ImprovementLoop): Promise<boolean> {
    if (this.stopped) return false;
    let campaign = loop.campaign;
    const expired = campaign?.deadline != null && campaign.deadline * 1000 <= this.nowMs();
    if (expired && campaign) {
      // The user may have extended the allowance while another strategy was being processed. The engine owns
      // expiry and performs its stop transition; never cancel from an older list projection alone.
      const current = (await this.engine.improvementStatus(loop.strategy)).campaign;
      if (this.stopped) return false;
      if (!current || current.id !== campaign.id || current.deadline == null || current.deadline * 1000 > this.nowMs() || !["running", "paused", "finishing"].includes(current.state)) return false;
      campaign = { ...campaign, state: "finishing", open_round: current.rounds.find((round) => round.state !== "settled") ?? null, last_round: current.rounds.at(-1)?.id ?? campaign.last_round };
      const round = campaign.open_round?.id ?? campaign.last_round;
      if (loop.conversation && round) await this.studio.conversations.stopRound(loop.conversation, round);
      if (this.stopped) return false;
      this.settled.delete(loop.strategy);
      if (campaign.open_round && !campaign.open_round.study_id) {
        await this.engine.failRound(campaign.open_round.id, "The campaign used its total time allowance before its study started");
        return true;
      }
    } else if (!(await this.wrappedUp(loop))) return false;
    if (this.stopped) return false;
    if (!campaign) {
      if (!loop.next.due) return false;
      await this.engine.startImprovement(loop.strategy, { reason: loop.next.why });
      log.info("campaign started", { strategy: loop.strategy, why: loop.next.why });
      return true;
    }
    if (campaign.open_round) return await this.advance(loop, campaign.open_round);
    if (campaign.state === "finishing") {
      const concluded = await this.engine.concludeCampaign(campaign.id);
      log.info("campaign concluded", { strategy: loop.strategy, campaign: campaign.number, result: concluded.outcome?.result });
      if (this.stopped) return true;
      if (loop.conversation) await this.studio.conversations.noteRound(loop.conversation, { round: campaign.id, number: campaign.number, text: conclusion(concluded), strategy: loop.strategy }).catch((error: unknown) => log.warn("campaign note failed", errorFields(error)));
      // A question's search also answers in the conversation it was asked in (§43.9).
      if (!this.stopped && loop.origin && loop.origin !== loop.conversation) await this.studio.conversations.noteRound(loop.origin, { round: campaign.id, number: campaign.number, text: conclusion(concluded), strategy: loop.strategy }).catch((error: unknown) => log.warn("campaign note failed", errorFields(error)));
      return true;
    }
    if (campaign.state !== "running") return false;
    let claimed: ImprovementRound;
    try {
      claimed = await this.engine.claimRound(loop.strategy);
    } catch (error) {
      // The campaign finished or stopped as the round was asked for (its budget spent, the version in use changed):
      // the next look concludes it.
      if (error instanceof EngineError && error.code.startsWith("campaign_")) {
        await this.noteIfStopped(loop, campaign.id);
        return true;
      }
      throw error;
    }
    return await this.dispatch(loop, claimed);
  }

  /** Whether the conversation has shown the last settled round through: its study's report, the agent's conclusion
   * on it, then the platform's word, written here. Until then the next round, or the campaign's conclusion, waits;
   * a report that never comes holds it at most `reportMs`. */
  private async wrappedUp(loop: ImprovementLoop): Promise<boolean> {
    const last = this.settled.get(loop.strategy);
    if (!last) return true;
    if (loop.conversation && last.study && this.nowMs() - last.at < this.reportMs) {
      const shown = await this.studio.conversations.reportIn(loop.conversation, last.study).catch(() => ({ delivered: true, busy: false }));
      if (this.stopped) return false;
      if (!shown.delivered || shown.busy) return false;
    }
    if (this.stopped) return false;
    this.settled.delete(loop.strategy);
    if (loop.conversation) await this.studio.conversations.noteRound(loop.conversation, { round: last.round, number: last.number, text: last.text }).catch((error: unknown) => log.warn("round note failed", errorFields(error)));
    await this.noteIfStopped(loop, last.campaign);
    return true;
  }

  /** A campaign the engine stopped (rounds kept failing, the version in use changed) says so in its conversation. */
  private async noteIfStopped(loop: ImprovementLoop, campaignId: string): Promise<void> {
    if (this.stopped || !loop.conversation) return;
    const campaign = (await this.engine.improvementStatus(loop.strategy)).campaign;
    if (this.stopped) return;
    if (campaign?.id !== campaignId || campaign.state !== "stopped") return;
    await this.studio.conversations.noteRound(loop.conversation, { round: campaign.id, number: campaign.number, text: conclusion(campaign), strategy: loop.strategy }).catch((error: unknown) => log.warn("campaign note failed", errorFields(error)));
  }

  private async advance(loop: ImprovementLoop, round: ImprovementRound): Promise<boolean> {
    if (this.stopped) return false;
    if (round.state === "open") return await this.dispatch(loop, round);
    // A study agent that ended without a finished answer leaves its study paused; the round settles on what it measured.
    // A round whose unit the user paused waits for them to resume or stop it (§223).
    if (round.study_id && round.study_state === "paused") {
      if (loop.conversation && await this.studio.conversations.studyHeld(loop.conversation, round.study_id).catch(() => false)) return false;
      await this.engine.stop(round.study_id, "failed", "The study agent ended without a finished answer");
      return true;
    }
    if (round.study_id && round.study_state && ENDED.has(round.study_state)) {
      const settled = await this.engine.settleRound(round.id);
      log.info("round settled", { strategy: loop.strategy, round: settled.index ?? settled.number, result: settled.outcome?.result });
      this.settled.set(loop.strategy, { campaign: round.campaign ?? "", study: round.study_id, at: this.nowMs(), number: settled.index ?? settled.number, round: round.id, text: verdict(settled) });
      return true;
    }
    if (round.state === "dispatched" && !round.study_id) {
      const state: { working: boolean; stalled?: string; failed?: string } = loop.conversation ? await this.studio.conversations.state(loop.conversation).catch(() => ({ working: false })) : { working: false };
      if (this.stopped) return false;
      if (state.working) {
        this.idleSince.delete(round.id);
        return false;
      }
      // Its model stopped answering even after the retries: the round failed for that, not for its research.
      const unanswered = state.stalled ?? state.failed;
      if (unanswered) {
        this.idleSince.delete(round.id);
        const failed = await this.engine.failRound(round.id, `The executing agent's model did not answer: ${TROUBLE[modelTrouble(unanswered)].replace(/^The /, "the ")}`);
        this.settled.set(loop.strategy, { campaign: round.campaign ?? "", study: null, at: this.nowMs(), number: failed.index ?? failed.number, round: round.id, text: verdict(failed) });
        return true;
      }
      const since = this.idleSince.get(round.id) ?? this.nowMs();
      this.idleSince.set(round.id, since);
      if (this.nowMs() - since < this.graceMs) return false;
      this.idleSince.delete(round.id);
      const failed = await this.engine.failRound(round.id, "The executing agent stopped without starting the round's study");
      this.settled.set(loop.strategy, { campaign: round.campaign ?? "", study: null, at: this.nowMs(), number: failed.index ?? failed.number, round: round.id, text: verdict(failed) });
      return true;
    }
    return false;
  }

  /** Hand a claimed round to the campaign's executing agent in the strategy's research conversation, opening it on
   * the first round. A conversation still at work (a conclusion being written, the user talking to the agent) keeps
   * it for later. */
  private async dispatch(loop: ImprovementLoop, round: ImprovementRound): Promise<boolean> {
    if (this.stopped) return false;
    const agent = loop.campaign?.agent ?? loop.agent;
    let conversation = loop.conversation;
    if (conversation) {
      try {
        await this.studio.conversations.conversation(conversation);
      } catch {
        conversation = null;
      }
    }
    try {
      if (this.stopped) return false;
      if (!conversation) {
        const created = await this.studio.conversations.create(loop.kind === "question" ? `Researching: ${loop.name}` : `Improving ${loop.name}`, { agent, ...(loop.project ? { project: loop.project } : {}) });
        conversation = created.id;
        await this.engine.attachImprovement(loop.strategy, conversation);
      }
      if (this.stopped) return false;
      const brief = await this.engine.roundBrief(round.id);
      if (this.stopped) return false;
      await this.studio.conversations.startRound(conversation, { round: round.id, number: round.index ?? round.number, text: brief.summary, handoff: brief.handoff, agent });
      await this.engine.roundDispatched(round.id);
      log.info("round dispatched", { strategy: loop.strategy, round: round.index ?? round.number, direction: round.direction, parent: round.parent?.kind });
      return true;
    } catch (error) {
      // A conversation at work keeps the round for later; a shutdown mid-dispatch is not the round's failure.
      if (error instanceof ConversationBusy || this.stopped) return false;
      // An agent that is no longer on the roster, or a model that is not signed in: the round cannot run.
      await this.engine.failRound(round.id, `The round could not start: ${error instanceof Error ? error.message : String(error)}`);
      throw error;
    }
  }
}

/** The platform's word on a settled round, for the strategy's research conversation. */
export function verdict(round: ImprovementRound): string {
  const outcome = round.outcome;
  const number = round.index ?? round.number;
  const why = outcome?.reasons?.length ? `: ${outcome.reasons[0]}` : "";
  const measured = outcome?.tried?.length ?? 0;
  const counted = `${measured} new configuration${measured === 1 ? "" : "s"}`;
  if (outcome?.result === "improved") {
    const best = (outcome.tried ?? [])
      .map((entry) => entry.scores[round.rules]?.cv && entry.scores[round.rules]!.qualified ? entry.scores[round.rules]!.cv : null)
      .filter((cv) => cv !== null)
      .sort((a, b) => (b.lower ?? 0) - (a.lower ?? 0))[0];
    const blocks = best ? ` It beat the version in use in ${Math.round(best.wins * best.blocks.length)} of ${best.blocks.length} blocks of the search period.` : "";
    return `Round ${number} measured ${counted} and found the best so far in this campaign.${blocks} The test is looked at once, when the campaign finishes.`;
  }
  if (outcome?.result === "no_gain") return `Round ${number} measured ${counted}; none beat the campaign's best so far${why}.`;
  if (outcome?.result === "rejected") return `Round ${number} was not counted${why}.`;
  return `Round ${number} did not finish${why}.`;
}

/** The platform's word on a concluded campaign: what its one look at the test showed and what waits for the user. */
/** The test in figures: the best beside what it was measured against (the version in use, or a question's baseline
 * and other controls), after costs, and whether other work had looked at those days before. */
function onTest(campaign: ImprovementCampaign): string {
  const test = campaign.outcome?.test;
  if (!test) return "";
  const pct = (value: number | null | undefined) => (value == null ? "—" : `${value > 0 ? "+" : value < 0 ? "−" : ""}${(Math.abs(value) * 100).toFixed(1)}%`);
  const rows = [{ name: "its best", figures: test.candidate }, { name: test.baseline ?? "the version in use", figures: test.in_use }, ...(test.controls ?? [])].filter((row) => row.figures?.net_return != null);
  const figures = rows.length ? ` After costs on the test: ${rows.map((row) => `${row.name} ${pct(row.figures.net_return)} (maximum drawdown ${pct(row.figures.max_drawdown)})`).join("; ")}.` : "";
  return `${figures}${campaign.earlier_looks ? " Other work had looked at these days before, so it was not a fresh test." : ""}`;
}

export function conclusion(campaign: ImprovementCampaign): string {
  const outcome = campaign.outcome;
  const question = Boolean(outcome?.against) || Boolean(campaign.strategy?.startsWith("line-"));
  const pbo = outcome?.diagnostics?.pbo;
  const luck = pbo != null ? ` The probability that the search's choice was overfit is ${Math.round(pbo * 100)}%.` : "";
  const head = `Automatic research ${campaign.number > 1 ? `(campaign ${campaign.number}) ` : ""}${campaign.state === "stopped" ? "stopped" : "finished"}${campaign.reason ? ` — ${campaign.reason.charAt(0).toLowerCase()}${campaign.reason.slice(1)}` : ""}, after ${campaign.used.rounds} round${campaign.used.rounds === 1 ? "" : "s"} and ${campaign.used.experiments} backtest${campaign.used.experiments === 1 ? "" : "s"}.`;
  const window = outcome?.test?.window ? `${outcome.test.window[0].slice(0, 10)} to ${outcome.test.window[1].slice(0, 10)}` : "the test";
  const why = outcome?.reasons?.[0] ?? "";
  if (outcome?.result === "proposed") return `${head} Its best configuration was also better than the version in use on the test, ${window}, which nothing in the campaign saw, and was ahead in at least 90% of paired block resamples of the test returns.${onTest(campaign)} It waits for your decision on the strategy's page.`;
  if (outcome?.result === "found") return `${head} Its best configuration was also better than ${outcome.against ?? "the baseline"} on the test, ${window}, which nothing in the search saw, and was ahead in at least 90% of paired block resamples of the test returns.${onTest(campaign)} ${outcome.note ?? ""} Nothing is proposed: keeping it as a strategy is yours to decide.`.replace(/\s+/g, " ").trim();
  if (outcome?.result === "not_confirmed" && question) return `${head} Its best configuration, chosen by cross-validation on the search period, did not hold up on the test, ${window}: ${why.charAt(0).toLowerCase()}${why.slice(1)}.${onTest(campaign)}${luck} So the search does not show a configuration better than ${outcome.against ?? "the baseline"}.`;
  if (outcome?.result === "not_confirmed") return `${head} Its best configuration, chosen by cross-validation on the search period, did not meet the final acceptance requirements on the test, ${window}: ${why.charAt(0).toLowerCase()}${why.slice(1)}.${onTest(campaign)}${luck} Nothing is proposed.`;
  if (outcome?.result === "nothing_qualified") return `${head} No configuration beat ${outcome.against ?? (campaign.strategy?.startsWith("line-") ? "the baseline" : "the version in use")} consistently across the search period, so this campaign did not run its final validation test.`;
  if (outcome?.result === "time_limit") return `${head} Completed evidence is preserved. Final validation was not completed within the time allowance, so no new version is proposed.`;
  if (campaign.state === "stopped") return `${head} Completed evidence is preserved; no new version is proposed.`;
  return `${head} Its best configuration could not be proposed${why ? `: ${why}` : ""}.`;
}

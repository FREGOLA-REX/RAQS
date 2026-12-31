// One word, tone and sign for each generic state a piece of work, a run or a step can be in (platform design §140).
// Readers of their own objects map their states onto these; no surface spells a generic state a second way.

import { common } from "../i18n/common.ts";

export type Tone = "live" | "warn" | "bad" | "good" | "quiet";
export type Mark = { label: string; tone: Tone; icon: string | null };

export const MARK = {
  working: { label: common.states.working, tone: "live", icon: null },
  needs_you: { label: common.states.needsYou, tone: "warn", icon: "alert" },
  /** A plan whose assistant stopped to wait for work under way elsewhere, with nothing asked of the user (§191). */
  waiting_results: { label: common.states.waitingResults, tone: "quiet", icon: "clock" },
  paused: { label: common.states.paused, tone: "quiet", icon: "pause" },
  not_started: { label: common.states.notStarted, tone: "quiet", icon: "clock" },
  done: { label: common.states.done, tone: "quiet", icon: "check" },
  blocked: { label: common.states.blocked, tone: "warn", icon: "alert" },
  stopped: { label: common.states.stopped, tone: "quiet", icon: "close" },
  timed_out: { label: common.states.timedOut, tone: "bad", icon: "clock" },
  failed: { label: common.states.failed, tone: "bad", icon: "close" },
  taken_back: { label: common.states.takenBack, tone: "quiet", icon: "close" },
} as const satisfies Record<string, Mark>;

/** What the user is needed for, where the surface knows: answering a question, or deciding on a proposal or draft. */
export const NEEDS = {
  answer: common.states.needsAnswer,
  decision: common.states.needsDecision,
};

/** A host status that ended work short of done, as its mark. */
export function endedMark(status: string): Mark | undefined {
  return ({ failed: MARK.failed, timed_out: MARK.timed_out, discarded: MARK.taken_back, stopped: MARK.stopped, blocked: MARK.blocked } as Record<string, Mark>)[status];
}

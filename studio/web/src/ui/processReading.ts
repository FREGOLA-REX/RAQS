// Presentation of the existing output.process record. No lifecycle, scoring or execution policy.
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";

export type ProcessEntry = { id: string; kind: "result" | "review" | "revision" | "verification"; by: string; agent?: string; status: string | null; about?: string[]; text: string; study?: string };
export type ProcessStage = { name: string; ranking?: string[]; comparison?: string; entries: ProcessEntry[] };
export type ProcessSelection = { method: "judge" | "cohort" | "verification"; outcome?: "selected" | "no_winner" | "inconclusive" | "compared"; winner?: string; study?: string; reasons?: string; comparison?: string; holdout?: Record<string, number | null> | null };
export type ProcessHanded = { by: string; agent?: string; status: string; text: string; study?: string };
export type ProcessRound = { number: number; direction: string; result: string; study?: string };
export type Process = {
  team?: { topology: string; kind: "work" | "research"; question: string; rounds: number; stages: ProcessStage[]; selection: ProcessSelection | null };
  handed?: ProcessHanded[];
  rounds?: ProcessRound[];
} | null;
export type ProcessTone = "quiet" | "good" | "warn" | "bad";
export type ProcessMark = { label: string; tone: ProcessTone; icon: "clock" | "check" | "alert" | "close" };
const copy = ui.process;
const ROUND: Record<string, ProcessMark> = {
  improved: { label: copy.roundState.improved, tone: "good", icon: "check" },
  no_gain: { label: copy.roundState.noGain, tone: "quiet", icon: "check" },
  rejected: { label: copy.roundState.rejected, tone: "warn", icon: "alert" },
  failed: { label: common.states.failed, tone: "bad", icon: "close" },
  open: { label: copy.roundState.open, tone: "quiet", icon: "clock" },
  dispatched: { label: copy.roundState.dispatched, tone: "quiet", icon: "clock" },
  running: { label: common.states.working, tone: "quiet", icon: "clock" },
  settled: { label: copy.roundState.settled, tone: "quiet", icon: "check" },
  stopped: { label: common.states.stopped, tone: "quiet", icon: "close" },
  paused: { label: common.states.paused, tone: "quiet", icon: "clock" },
};

/** A campaign output records its outcome; a still-open round underneath it is not a live or successful result. */
export function roundReading(round: ProcessRound, source: Record<string, unknown> = {}): ProcessMark {
  if (["open", "dispatched", "running"].includes(round.result) && typeof source.campaign === "string" && source.campaign.length > 0 && typeof source.result === "string" && source.result.length > 0)
    return { label: source.result === "stopped" ? copy.stoppedBeforeResult : copy.endedWithoutResult, tone: "quiet", icon: "close" };
  return ROUND[round.result] ?? { label: round.result || copy.statusUnavailable, tone: "quiet", icon: "clock" };
}

/** Selection, a decision to select nobody, and an absent selection are different records. */
export function selectionReading(selection: ProcessSelection | null): ProcessMark {
  if (!selection) return { label: copy.selection.notRecorded, tone: "quiet", icon: "clock" };
  if (selection.outcome === "compared") return { label: copy.selection.compared, tone: "quiet", icon: "check" };
  if (selection.outcome === "inconclusive") return { label: copy.selection.inconclusive, tone: "warn", icon: "alert" };
  if (!selection.winner) return { label: copy.selection.noWinner, tone: "warn", icon: "alert" };
  return { label: copy.selection.selected, tone: "quiet", icon: "check" };
}

/** A team selection's recorded outcome as words; undefined when none is recorded. */
export function selectionOutcome(outcome: string | undefined): string | undefined {
  if (outcome === "selected") return copy.selection.selected;
  if (outcome === "no_winner") return copy.selection.noWinner;
  if (outcome === "inconclusive") return copy.selection.inconclusive;
  if (outcome === "compared") return copy.selection.compared;
  return outcome?.replace(/_/g, " ");
}

export function selectionMethod(method: string): string {
  if (method === "verification") return copy.method.verification;
  return method === "judge" ? copy.method.judge : method === "cohort" ? copy.method.cohort : copy.method.recorded;
}

/** Board entry names are local to their execution, even when an Artifact keeps its identity across versions. */
export function processEntryKey(output: string, source: Record<string, unknown>, entry: string): string {
  return `process-entry:${JSON.stringify([output, typeof source.unit_conversation === "string" ? source.unit_conversation : null, entry])}`;
}

export function processSummary(process: Process): string {
  if (!process) return "";
  if (process.rounds) return copy.summaryRounds(process.rounds.length);
  if (process.handed) return copy.summaryHanded(process.handed.length);
  const team = process.team;
  return team ? `${copy.summaryStages(team.stages.length)}${team.rounds > 1 ? copy.summaryTeamRounds(team.rounds) : ""} · ${team.selection ? copy.selectionRecorded : copy.selectionNotRecorded}` : "";
}

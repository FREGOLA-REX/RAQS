import type { NeedsYou } from "./needs-you.ts";

// A research project's overview (platform design §131, §133): where the research stands, read from existing records
// only, every line naming the record it comes from. Conclusions are listed side by side, never merged into a project
// verdict; a finding with no recorded next step adds none; no model writes any of it. The gateway reads the records and
// the project page shows the result; this derivation is the one place that decides what the overview says.

/** One completed study's conclusion with what bounds it: its version, sample windows, data kind and holdout. */
export type OverviewFinding = {
  study: string;
  title: string;
  verdict: string | null;
  version: { position: number; of: number } | null;
  windows: Record<string, [string, string]> | null;
  simulated: boolean;
  holdout: "evaluated" | "not evaluated";
  created: number;
  next_steps: string[];
  /** False when the report could not be read now: the line names the study but says nothing of its result. */
  readable: boolean;
};

/** Automatic research the project's strategies or questions run: on and waiting for its next round, running, paused. */
export type OverviewResearch = { strategy: string; kind: "strategy" | "question"; name: string; state: "running" | "paused" | "on"; conversation: string | null; origin: string | null; next: string | null };

export type ProjectOverview<Schedule = unknown> = {
  goal: string | null;
  findings: OverviewFinding[];
  /** What needs the user in this project: the same derivation as everywhere else, at project scope (§170). */
  waiting: NeedsYou;
  running: { conversation: string; goal: string; state: string }[];
  research: OverviewResearch[];
  schedules: Schedule[];
  next_steps: { text: string; study: string; title: string }[];
};

type Study = { study_id: string; title: string | null; objective: string; verdict: string | null; created: number };
type Report = Record<string, unknown> | undefined;
type Loop = { strategy: string; kind?: "strategy" | "question"; origin?: string | null; name: string; state: "on" | "paused" | "stopped"; conversation: string | null; project: string | null; campaign: { state: string } | null; next: { due: boolean; why: string } };

/** A completed study as the overview names it, from its report when the report can be read. */
export function findingOf(study: Study, report: Report): OverviewFinding {
  const setup = (report?.setup ?? {}) as { windows?: Record<string, [string, string]>; data?: { simulated?: boolean } };
  const thread = report?.thread as { position?: number; versions?: unknown[] } | undefined;
  const acceptance = report?.acceptance as object | null | undefined;
  const narrative = (report?.narrative ?? {}) as { verdict?: string; next_steps?: string[] };
  return {
    study: study.study_id,
    title: study.title ?? study.objective,
    verdict: narrative.verdict ?? study.verdict ?? null,
    version: thread?.position && thread.versions && thread.versions.length > 1 ? { position: thread.position, of: thread.versions.length } : null,
    windows: setup.windows ?? null,
    simulated: setup.data?.simulated === true,
    holdout: acceptance ? "evaluated" : "not evaluated",
    created: study.created,
    next_steps: narrative.next_steps ?? [],
    readable: report !== undefined,
  };
}

/** The overview of project `project` from its records: its description, findings, what needs the user, work rows,
 * schedules and the automatic research loops (only this project's, and only those not stopped). */
export function overviewOf<Schedule>(input: {
  project: string;
  description: string;
  findings: OverviewFinding[];
  waiting: NeedsYou;
  work: { conversation: string; goal: string; state: string; task_status?: "planned" | "working" | "needs_you" | "blocked" | "awaiting_acceptance" | "completed" | "completed_with_limits" | "paused" | "cancelled" }[];
  schedules: Schedule[];
  loops: Loop[];
}): ProjectOverview<Schedule> {
  const { findings, work } = input;
  return {
    goal: input.description || null,
    findings,
    waiting: input.waiting,
    // Plan rows use task_status. The old state string is read only for standalone legacy rows.
    running: work.flatMap((row) => {
      const state = row.task_status === "working" ? "running" : row.task_status === "needs_you" ? "needs_you" :
        row.task_status === "blocked" || row.task_status === "awaiting_acceptance" ? "waiting" : row.task_status === "paused" ? "paused" : row.task_status ? undefined : row.state;
      return state === "running" || state === "waiting" || state === "paused" ? [{ conversation: row.conversation, goal: row.goal, state }] : [];
    }),
    research: input.loops
      .filter((loop) => loop.project === input.project && loop.state !== "stopped")
      .map((loop) => ({
        strategy: loop.strategy,
        kind: loop.kind ?? "strategy",
        name: loop.name,
        state: loop.state === "paused" ? "paused" : loop.campaign ? "running" : "on",
        conversation: loop.conversation,
        origin: loop.origin ?? null,
        next: loop.next.due ? null : loop.next.why,
      })),
    schedules: input.schedules,
    next_steps: findings.flatMap((finding) => finding.next_steps.map((text) => ({ text, study: finding.study, title: finding.title }))),
  };
}

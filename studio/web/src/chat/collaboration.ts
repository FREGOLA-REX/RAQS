// A reading projection of existing plans and work. No synthetic participants, messages or progress.
import type { Unit } from "../api.ts";
import { workKind, workState } from "../../../src/shared/work-view.ts";
import { endedMark, MARK, NEEDS } from "../ui/states.ts";
import { tasks as copy } from "../i18n/tasks.ts";

/** A plan the strip shows: a unit's own, always open, or the conversation's, which may be cancelled (§228). */
export type CollaborationPlan = Omit<Unit["plans"][number], "state"> & { state: "active" | "paused" | "cancelled" };
export type CollaborationScope = {
  id: string;
  title: string;
  plan?: CollaborationPlan;
  units: Unit[];
  created: number;
};
export function collaborationScopes(
  plans: readonly CollaborationPlan[],
  units: readonly Unit[],
): CollaborationScope[] {
  const groups = new Map<string, CollaborationScope>(
    plans.map((plan) => [
      `plan:${plan.id}`,
      { id: `plan:${plan.id}`, title: plan.goal, plan, units: [], created: 0 },
    ]),
  );
  for (const unit of units) {
    const key =
      unit.plan && groups.has(`plan:${unit.plan}`)
        ? `plan:${unit.plan}`
        : `request:${unit.origin || unit.name}`;
    const group = groups.get(key) ?? {
      id: key,
      title: unit.title,
      units: [],
      created: unit.created,
    };
    group.units.push(unit);
    group.created = Math.max(group.created, unit.created);
    groups.set(key, group);
  }
  return [...groups.values()].sort(
    (a, b) => b.created - a.created || a.id.localeCompare(b.id),
  );
}

export function defaultCollaboration(scopes: readonly CollaborationScope[]) {
  // A cancelled plan waits for nothing: its steps keep the state they stopped in (§228).
  const live = scopes.filter((scope) => scope.plan?.state !== "cancelled");
  return (
    live.find(
      (scope) => collaborationActivity(scope.units, scope.plan?.steps).waiting,
    ) ??
    live.find(
      (scope) => collaborationActivity(scope.units, scope.plan?.steps).running,
    ) ??
    scopes[0]
  );
}

/** A roster identity may be shared; every execution keeps its own visible work position. */
export function collaborationJobs(units: readonly Unit[], paused = false) {
  return [...units]
    .sort((a, b) => a.created - b.created || a.name.localeCompare(b.name))
    .map((unit) => {
      const id = `${unit.conversation}/${unit.name}`;
      const own = workState(unit);
      return {
        id,
        unit,
        kind: workKind(unit),
        identity: unit.agent?.id ?? id,
        state: paused && own === "running" ? ("paused" as const) : own,
      };
    });
}

/** Reviews and revisions continue the same member; stage membership does not create another executor. */
export function collaborationMembers(unit: Unit) {
  const members = new Map<
    string,
    {
      id: string;
      name: string;
      title: string;
      status: string;
      studyId: string | null;
      conversation?: string;
      stages: string[];
    }
  >();
  for (const stage of unit.team?.stages ?? [])
    for (const member of stage.members) {
      const id = `${unit.conversation}/${member.name}`;
      const previous = members.get(id);
      members.set(id, {
        ...member,
        id,
        stages: [...(previous?.stages ?? []), stage.name],
      });
    }
  return [...members.values()];
}

/** Stage membership is recorded separately from each participant's latest work status. */
export function collaborationStage(unit: Unit, selected?: number) {
  const stages = unit.team?.stages ?? [], latest = stages.length - 1;
  const index = selected === undefined || !Number.isInteger(selected) ? latest : Math.max(0, Math.min(selected, latest));
  const stage = stages[index], members = collaborationMembers(unit);
  const names = new Set(stage?.members.map(member => member.name));
  return { stage, index, latest, members: members.filter(member => names.has(member.name)), others: members.filter(member => !names.has(member.name)) };
}

/** Purpose and workflow are independent recorded properties, not member permission classes. */
export function teamPurpose(kind?: string): { label: string; description: string } {
  const purposes = copy.team.purposes;
  if (kind === "research") return { ...purposes.research };
  if (kind === "work") return { ...purposes.work };
  return { ...purposes.other };
}

export function teamWorkflow(topology: string): { label: string; description: string } {
  const workflows = copy.team.workflows;
  if (topology === "diverge") return { ...workflows.diverge };
  if (topology === "cascade") return { ...workflows.cascade };
  if (topology === "debate") return { ...workflows.debate };
  return { ...workflows.other };
}

/** Selection is not team completion or proof that every underlying source was independently checked. */
export function teamSelectionReading(selection: NonNullable<Unit["team"]>["selection"]) {
  if (!selection) return undefined;
  const words = copy.team.selections;
  if (selection.outcome === "compared") return { label: words.compared.label, description: words.compared.description, evaluation: words.compared.evaluation };
  if (selection.outcome === "inconclusive") return { label: words.inconclusive.label, description: words.inconclusive.description, evaluation: undefined };
  if (selection.method === "verification") return { label: words.verification.label, description: words.verification.description, evaluation: undefined };
  if (selection.method === "judge") return { label: words.judge.label, description: words.judge.description, evaluation: undefined };
  if (selection.method === "cohort") return {
    label: words.cohort.label,
    description: words.cohort.description,
    evaluation: selection.evaluated ? words.cohort.evaluated : words.cohort.notEvaluated,
  };
  return { label: words.other.label, description: words.other.description, evaluation: undefined };
}

/** Describes a stage's purpose, not a receipt that anyone read or used another result. */
export function teamStagePurpose(name: string): string | undefined {
  return (copy.team.stagePurposes as Record<string, string>)[name];
}

/** Pausing the surrounding plan cannot revive a team stage whose work already ended. */
export function teamStageStanding(settled: boolean, status: string, paused = false): string {
  if (settled) return copy.team.stageStanding.finished;
  if (!["running", "waiting_input", "paused"].includes(status)) return copy.team.stageStanding.endedUnfinished;
  return paused || status === "paused" ? MARK.paused.label : copy.team.stageStanding.notFinished;
}

export function collaborationStatus(status: string) {
  return endedMark(status)?.label;
}

/** A new assignment retains the unit's prior settled summary; it is not live progress from that assignment. */
export function returnedUpdateReading(unit: Pick<Unit, "status" | "summary">) {
  if (!unit.summary) return undefined;
  return unit.status === "running"
    ? { title: copy.team.returned.previousTitle, note: copy.team.returned.previousNote }
    : { title: copy.team.returned.lastTitle, note: copy.team.returned.lastNote };
}

/** Attempt lineage comes from the recorded relation, never a repeated title or an assumed successful retry. */
export function collaborationScopeTitle(scope: CollaborationScope): string {
  if (scope.plan || scope.units.length !== 1) return scope.title;
  const unit = scope.units[0]!;
  const attempt = unit.replacedBy ? copy.team.earlierAttempt : unit.replaces ? copy.team.laterAttempt : undefined;
  if (!attempt) return scope.title;
  const status = collaborationStatus(unit.status);
  return `${attempt}${status ? ` · ${status}` : ""} — ${scope.title}`;
}

/** Only inputs actually recorded in a work brief; a dependency alone is not a handoff. */
export function collaborationInputs(units: readonly Unit[]) {
  return units.flatMap((unit) =>
    (unit.brief?.inputs ?? []).map((input) => ({ unit, input })),
  );
}

export function handoffIdentity(
  unit: Pick<Unit, "conversation">,
  input: { plan?: string; step: string },
) {
  return `${unit.conversation}/${input.plan ?? ""}/${input.step}`;
}

export function teamStageLabel(name: string) {
  return (copy.team.stageLabels as Record<string, string>)[name] ?? name;
}

/** Exact step evidence is a reference, independently of who authored the Artifact. */
export function deliveredArtifactSteps(output: { id?: string }, plan?: CollaborationPlan) {
  return output.id ? plan?.steps.filter(step =>
    (step.status === "delivered" || step.status === "partial") && step.delivery?.evidence.includes(output.id!),
  ) ?? [] : [];
}

/** A recorded execution wins over coincident local names; explicit delivery evidence proves a link, not authorship. */
export function collaborationOutputRelation(
  output: { id?: string; source: Record<string, unknown> },
  scope: CollaborationScope,
): "work" | "request" | "legacy" | "delivery" | undefined {
  const known = new Set<string>();
  type WorkNode = { conversation: string; children?: readonly WorkNode[] };
  const visit = (unit: WorkNode) => {
    known.add(unit.conversation);
    unit.children?.forEach(visit);
  };
  scope.units.forEach(visit);
  const execution = output.source.unit_conversation;
  if (typeof execution === "string" && known.has(execution)) return "work";
  if (scope.plan?.root && output.source.request === scope.plan.root)
    return "request";
  if (deliveredArtifactSteps(output, scope.plan).length) return "delivery";
  if (typeof execution === "string") return undefined;
  if (
    scope.units.some((unit) => unit.name === output.source.unit) ||
    (scope.plan && output.source.plan === scope.plan.id)
  )
    return "legacy";
  return undefined;
}

/** A coordinator's own completion does not erase independently recorded child or team-member activity. */
export function collaborationActivity(
  units: readonly Unit[],
  steps: readonly { status: string }[] = [],
) {
  let running = steps.some((step) => step.status === "running"),
    waiting = steps.some(
      (step) => step.status === "blocked" || step.status === "stale",
    );
  type ActivityRecord = {
    status: string;
    question?: unknown;
    children?: readonly ActivityRecord[];
  };
  const visit = (unit: ActivityRecord) => {
    running ||= unit.status === "running";
    waiting ||=
      unit.status === "waiting_input" ||
      Boolean(unit.question && unit.status !== "done");
    unit.children?.forEach(visit);
  };
  for (const unit of units) {
    visit(unit);
    for (const stage of unit.team?.stages ?? [])
      if (!stage.settled) stage.members.forEach(visit);
  }
  return { running, waiting };
}

/** Page visibility is not coordinator activity. Keep stopped coordination separate from running descendants. */
export function collaborationStanding(scope: CollaborationScope, coordinating: boolean, stale = false): { label: string; continuation: boolean; running: boolean } {
  const workers = collaborationActivity(scope.units);
  const signals = collaborationActivity(scope.units, scope.plan?.steps);
  const needsAnswer = scope.units.some(unit => workState(unit) === "needs_you");
  const standing = (label: string, continuation = false) => ({ label, continuation, running: !stale && scope.plan?.state !== "paused" && scope.plan?.state !== "cancelled" && !continuation && signals.running });
  const words = copy.team.standing;
  if (stale) return standing(words.lastReceived);
  if (scope.plan?.state === "cancelled") return standing(MARK.stopped.label);
  if (scope.plan?.state === "paused") return standing(needsAnswer ? words.pausedNeedsAnswer : signals.waiting ? words.pausedNeedsAttention : MARK.paused.label);
  if (needsAnswer) return standing(NEEDS.answer);
  if (signals.waiting) return standing(words.needsAttention);
  const unfinished = scope.plan?.steps.some(step => !["delivered", "partial", "dropped"].includes(step.status));
  if (unfinished && !coordinating && !workers.running) return standing(words.readyToContinue, true);
  if (signals.running) return standing(MARK.working.label);
  return standing(scope.plan?.steps.some(step => step.status === "pending") ? words.planned : words.recorded);
}

/** Only a recorded, unambiguous starter gets a name; no coordinator is inferred from a portrait or a title. */
export function collaborationStarter(units: readonly Unit[]): { id: string; name: string } | undefined {
  const known = new Map(units.flatMap(unit => unit.startedBy ? [[unit.startedBy.id, unit.startedBy] as const] : []));
  return known.size === 1 ? [...known.values()][0] : undefined;
}

/** A settled question as its card says it (§72, §139): the user's own words, or what the platform chose for them, why,
 * and that they can say otherwise. Nothing for a background gap with no choice. */
export function settledQuestion(decided: Unit["decided"]): { lead: string; question: string; choice: string; note?: string } | undefined {
  if (!decided?.choice) return undefined;
  const words = copy.team.settled;
  if (decided.by === "user" && decided.skipped) return { lead: words.skipped, question: decided.question, choice: decided.needsUser ? words.stillYours : words.leftToAssistant };
  if (decided.by === "user") return { lead: words.answered, question: decided.question, choice: decided.choice };
  const lead = decided.because === "waited" ? words.decidedAfterWait : words.decided;
  return { lead, question: decided.question, choice: decided.choice, note: words.note(decided.why ?? "") };
}

// Bounded reading feedback over existing owner snapshots. No execution state, fabricated event times or model context.
import type { Unit } from "../api.ts";
import type { WorkReceipt } from "./model.ts";
import { workState } from "../../../src/shared/work-view.ts";
import { handoffIdentity, teamStageLabel, type CollaborationPlan } from "./collaboration.ts";
import { common } from "../i18n/common.ts";
import { tasks as copy } from "../i18n/tasks.ts";

export type ArtifactReading = {
  id: string;
  title: string;
  state: string;
  versions: number;
  source: Record<string, unknown>;
};
type WorkReading = {
  id: string;
  unit: string;
  conversation: string;
  title: string;
  status: string;
  standing: ReturnType<typeof workState>;
  question?: number;
  inputs: { id: string; title: string; plan?: string; step: string }[];
  stage?: { index: number; name: string; settled: boolean };
};
type ArtifactSnapshot = {
  id: string;
  title: string;
  state: string;
  version: number;
  unit?: string;
  execution?: string;
  plan?: string;
  request?: string;
};
export type WorkReadingSnapshot = {
  epoch?: number;
  work?: WorkReading[];
  artifacts?: ArtifactSnapshot[];
  receipts?: WorkReceipt[];
  /** Canonical entry ids are monotonic; restoring an older visible report is not a new delivery. */
  receiptHighWater?: number;
  deliveries?: { id: string; plan: string; step: string; title: string; at: number; evidence: string[]; current: boolean }[];
  deliveryHighWater?: Record<string, number>;
};
export type WorkChange = {
  key: string;
  entity: string;
  kind: "work" | "question" | "finished" | "received" | "stage" | "input" | "artifact" | "delivery";
  label: string;
  title: string;
  unit?: string;
  execution?: string;
  input?: string;
  artifact?: string;
  plan?: string;
  request?: string;
  fromStep?: string;
  receipt?: WorkReceipt;
};

export type FigureCue = { key: string; kind: "enter" | "attention" | "settle" | "return" };
/** A finite visual response to a new observed fact, never a guessed execution event. */
export function workFigureCue(unit: Unit, changes: readonly WorkChange[], active: ReadonlySet<string>): FigureCue | undefined {
  const state = workState(unit);
  for (const change of [...changes].reverse()) {
    if (!active.has(change.key) || change.execution !== unit.conversation || change.unit !== unit.name) continue;
    if (change.kind === "received") return { key: change.key, kind: state === "needs_you" ? "attention" : "return" };
    if (change.kind === "question" && state === "needs_you") return { key: change.key, kind: "attention" };
    if (change.kind === "work" && state === "running") return { key: change.key, kind: "enter" };
    if ((change.kind === "finished" || change.kind === "work") && ["done", "paused", "partial", "ended"].includes(state)) return { key: change.key, kind: "settle" };
  }
  return undefined;
}
const text = (value: unknown) =>
  typeof value === "string" ? value : undefined;

export function workReadingSnapshot(
  units: readonly Unit[],
  outputs: readonly ArtifactReading[],
  workReady: boolean,
  outputsReady: boolean,
  receipts?: readonly WorkReceipt[],
  epoch?: number,
  plans?: readonly CollaborationPlan[],
): WorkReadingSnapshot {
  return {
    ...(epoch !== undefined ? { epoch } : {}),
    ...(receipts !== undefined ? { receipts: [...receipts].sort((a, b) => a.entry - b.entry) } : {}),
    ...(workReady && plans !== undefined ? { deliveries: plans.flatMap(plan => plan.steps.flatMap(step =>
      typeof step.delivery?.at === "number" ? [{ id: `${plan.id}/${step.id}`, plan: plan.id, step: step.id, title: step.title, at: step.delivery.at, evidence: step.delivery.evidence, current: step.status === "delivered" || step.status === "partial" }] : [],
    )) } : {}),
    ...(workReady
      ? {
          work: units
            .map((unit) => {
              const stages = unit.team?.stages,
                last = stages?.at(-1);
              return {
                id: `${unit.conversation}/${unit.name}`,
                unit: unit.name,
                conversation: unit.conversation,
                title: unit.title,
                status: unit.status,
                standing: workState(unit),
                question: unit.question?.id,
                inputs: (unit.brief?.inputs ?? []).map((input) => ({
                  id: handoffIdentity(unit, input),
                  title: input.title,
                  plan: input.plan,
                  step: input.step,
                })),
                stage: last
                  ? {
                      index: stages!.length - 1,
                      name: last.name,
                      settled: last.settled,
                    }
                  : undefined,
              };
            })
            .sort((a, b) => a.id.localeCompare(b.id)),
        }
      : {}),
    ...(outputsReady
      ? {
          artifacts: outputs
            .map((output) => ({
              id: output.id,
              title: output.title,
              state: output.state,
              version: output.versions,
              unit: text(output.source.unit),
              execution: text(output.source.unit_conversation),
              plan: text(output.source.plan),
              request: text(output.source.request),
            }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        }
      : {}),
  };
}

/** Each reader establishes its own first baseline. A late first output list is still history. */
export function observeWorkChanges(
  previous: WorkReadingSnapshot | undefined,
  next: WorkReadingSnapshot,
): { observed: WorkReadingSnapshot; changes: WorkChange[] } {
  if (previous && previous.epoch !== next.epoch) previous = { epoch: next.epoch, receiptHighWater: previous.receiptHighWater, deliveryHighWater: previous.deliveryHighWater };
  const changes: WorkChange[] = [];
  if (previous?.work && next.work) {
    const old = new Map(previous.work.map((unit) => [unit.id, unit]));
    for (const unit of next.work) {
      const before = old.get(unit.id),
        base = {
          entity: `work:${unit.id}`,
          unit: unit.unit,
          execution: unit.conversation,
          title: unit.title,
        };
      if (!before)
        changes.push({
          ...base,
          key: `work:${unit.id}:created`,
          kind: "work",
          label:
            unit.status === "running"
              ? copy.changes.started
              : copy.changes.added,
        });
      if (
        unit.status === "waiting_input" &&
        (!before ||
          before.status !== unit.status ||
          before.question !== unit.question)
      )
        changes.push({
          ...base,
          key: `work:${unit.id}:question:${unit.question ?? "open"}`,
          kind: "question",
          label: common.states.needsAnswer,
        });
      else if (unit.status === "done" && before && before.status !== "done")
        changes.push({
          ...base,
          key: `work:${unit.id}:done`,
          kind: "finished",
          label: unit.standing === "done" ? copy.changes.finished : copy.changes.ended,
        });
      else if (!before || before.status !== unit.status) {
        const label = (
          {
            running: before ? copy.changes.resumed : undefined,
            paused: copy.changes.paused,
            failed: copy.changes.failed,
            timed_out: copy.changes.timedOut,
            stopped: copy.changes.stopped,
            discarded: copy.changes.takenBack,
            blocked: copy.changes.blocked,
          } as Record<string, string | undefined>
        )[unit.status];
        if (label)
          changes.push({
            ...base,
            key: `work:${unit.id}:${unit.status}`,
            kind: "work",
            label,
          });
      }
      const inputs = new Set(before?.inputs.map((input) => input.id) ?? []);
      for (const input of unit.inputs)
        if (!inputs.has(input.id))
          changes.push({
            ...base,
            entity: `input:${input.id}`,
            key: `input:${input.id}`,
            kind: "input",
            input: input.id,
            label: copy.changes.material,
            title: input.title,
            plan: input.plan,
            fromStep: input.step,
          });
      const last = before?.stage;
      if (
        unit.stage &&
        (!last ||
          last.index !== unit.stage.index ||
          last.name !== unit.stage.name ||
          last.settled !== unit.stage.settled)
      )
        changes.push({
          ...base,
          entity: `stage:${unit.id}:${unit.stage.index}`,
          key: `stage:${unit.id}:${unit.stage.index}:${unit.stage.settled}`,
          kind: "stage",
          label: unit.stage.settled
            ? copy.changes.stageFinished
            : copy.changes.stageUpdated,
          title: `${unit.title} · ${teamStageLabel(unit.stage.name)}`,
        });
    }
  }
  if (previous?.receipts && next.receipts) {
    const high = previous.receiptHighWater ?? previous.receipts.reduce((value, receipt) => Math.max(value, receipt.entry), 0);
    for (const receipt of next.receipts) {
      if (receipt.entry <= high) continue;
      const unit = next.work?.find(unit => unit.unit === receipt.unit);
      if (unit) changes.push({ key: `receipt:${receipt.conversation}/${receipt.entry}`, entity: `work:${unit.id}`, kind: "received", label: copy.changes.returned, title: unit.title, unit: unit.unit, execution: unit.conversation, receipt });
    }
  }
  if (previous?.artifacts && next.artifacts) {
    const old = new Map(
      previous.artifacts.map((output) => [output.id, output]),
    );
    for (const output of next.artifacts) {
      const before = old.get(output.id);
      const base = {
        entity: `artifact:${output.id}`,
        kind: "artifact" as const,
        artifact: output.id,
        title: output.title,
        unit: output.unit,
        execution: output.execution,
        plan: output.plan,
        request: output.request,
      };
      if (output.state !== "current") {
        if (before && before.state !== output.state)
          changes.push({
            ...base,
            key: `artifact-state:${output.id}:${output.state}`,
            label:
              output.state === "taken_back"
                ? copy.changes.artifactTakenBack
                : copy.changes.artifactReplaced,
          });
        continue;
      }
      if (!before || before.state !== "current")
        changes.push({
          ...base,
          key: `output:${output.id}:${output.version}`,
          label: copy.changes.artifactAvailable,
        });
      else if (output.version > before.version)
        changes.push({
          ...base,
          key: `output:${output.id}:${output.version}`,
          label: copy.changes.artifactVersion,
        });
    }
  }
  const deliveryHighWater = { ...previous?.deliveryHighWater };
  for (const delivery of next.deliveries ?? []) {
    if (previous?.deliveries && delivery.current && delivery.at > (deliveryHighWater[delivery.id] ?? 0)) {
      for (const artifact of next.artifacts ?? []) if (artifact.state === "current" && delivery.evidence.includes(artifact.id))
        changes.push({ key: `delivery:${delivery.id}:${delivery.at}:${artifact.id}`, entity: `delivery:${delivery.id}:${artifact.id}`, kind: "delivery", label: copy.changes.artifactLinked, title: artifact.title, plan: delivery.plan, fromStep: delivery.step, artifact: artifact.id });
    }
    deliveryHighWater[delivery.id] = Math.max(deliveryHighWater[delivery.id] ?? 0, delivery.at);
  }
  const receipts = next.receipts ?? previous?.receipts;
  return {
    observed: {
      ...(next.epoch !== undefined ? { epoch: next.epoch } : {}),
      work: next.work ?? previous?.work,
      artifacts: next.artifacts ?? previous?.artifacts,
      deliveries: next.deliveries ?? previous?.deliveries,
      deliveryHighWater,
      ...(receipts !== undefined ? { receipts, receiptHighWater: receipts.reduce((high, receipt) => Math.max(high, receipt.entry), previous?.receiptHighWater ?? 0) } : {}),
    },
    changes,
  };
}

/** Latest feedback per exact object, with all full records kept at their original homes. */
export function recentWorkChanges(
  previous: readonly WorkChange[],
  incoming: readonly WorkChange[],
  limit = 8,
): WorkChange[] {
  const latest = new Map<string, WorkChange>();
  for (const change of [...previous, ...incoming]) {
    latest.delete(change.entity);
    latest.set(change.entity, change);
  }
  return [...latest.values()].slice(-limit);
}

// Read the existing plan state without turning partial work into a completed delivery.
import type { PlanStep } from "../api.ts";
import { stepState, type WorkState } from "../../../src/shared/work-view.ts";
import { work } from "../i18n/work.ts";

/** Plan controls qualify execution; a ready step is not running while its plan is paused. */
export function planStepState(step: { id: string; status: string }, current?: { id: string; state: WorkState }, paused = false, ended = false): WorkState | "waiting" {
  const own = stepState(step.status);
  // A cancelled plan's step under way, or waiting on the user, ended with it; one never started stays not started (§228).
  if (ended) return own === "running" || own === "needs_you" ? "ended" : own;
  if (paused) return own === "running" ? "paused" : own;
  return current?.id === step.id && (own === "waiting" || own === "running") ? current.state : own;
}

/** Disclosure is browser view state, scoped to the exact conversation, plan and optional node. */
export const planDisclosureKey = (conversation: string, plan: string, step?: string) => `plan-disclosure:${JSON.stringify([conversation, plan, step ?? null])}`;

/** `ended`: a cancelled plan goes no further, so what it stopped on is not reported as blocked or to redo (§228). */
export function planProgress(all: readonly PlanStep[], ended = false) {
  const steps = all.filter((step) => step.status !== "dropped");
  const delivered = steps.filter((step) => step.status === "delivered").length;
  const partial = steps.filter((step) => step.status === "partial").length;
  const blocked = steps.filter((step) => step.status === "blocked").length;
  const stale = steps.filter((step) => step.status === "stale").length;
  const current = ["running", "blocked", "stale", "pending", "partial"]
    .map((status) => steps.find((step) => step.status === status)).find(Boolean);
  const summary = [
    work.progress.delivered(delivered, steps.length),
    partial ? work.progress.partly(partial) : "",
    blocked && !ended ? work.progress.blocked(blocked) : "",
    stale && !ended ? work.progress.redo(stale) : "",
  ].filter(Boolean).join(" · ");
  return { steps, delivered, partial, blocked, stale, current, summary };
}

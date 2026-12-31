// A review of the Planner's plan before it is set (platform design §74), after the reference harness's plan critic
// (orchestration_planner.py, _critique_plan): one model call reads the words the plan answers, the brief it was made from
// and the plan as it will be set, and names only load-bearing problems. What the platform checks in code (ids, cycles,
// who reports to whom, which skills go along) it leaves alone. It judges quality, never permission, so no verdict is
// no objection: a review that cannot be had never holds a plan back.

import { Type } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelChoice } from "../models/index.ts";
import { CONFIRM_FIRST } from "../shared/confirm-first.ts";
import { COORDINATOR_STEP } from "../shared/plan-doers.ts";
import { itemKey, type Assignee, type PlanReviewUnavailableReason, type StepInput } from "./plan.ts";
export type { PlanReviewUnavailableReason } from "./plan.ts";

export const PLAN_REVIEW = `You review a plan before it is set, for the agent that will run it on a quantitative research platform. A flawed plan spends the studies and teams it starts, so be adversarial, and flag only load-bearing problems, each naming its step and specific enough to fix:
1. Missing work: a part of the request no step does, or something the request asks to receive (a comparison, a report, a chart, a saved strategy, a number) that no step hands back.
2. A missing input: a step that uses an original another step hands back must name the producing step and item, with its acceptance condition. A required item must be adopted and readable before work starts. An optional item may remain missing without holding up that step. A sequencing edge alone does not grant a named original.
3. A wrong doer: measured results (a backtest, a signal's evaluation, any figure computed from market data) from anyone but a study or a research team, while arithmetic on figures the request or its sources supply may be done by any doer; a step given to a report whose role does not own that work; an organization the request asks for (a coordinator splitting work, a team, independent attempts) that the plan does not keep; a team for a step that needs no independent approaches or cross-review.
4. A deliverable that does not say concretely what the step hands back, omits what the request needs from that step, or, for a step that establishes facts, asks for no evidence.
5. Check-backs: a check that asks the user again for what the request already settled, or none before spending or saving that the request or the user's preferences say to confirm first. ${CONFIRM_FIRST}
How the platform runs a plan, which is right and not to be flagged:
- ${COORDINATOR_STEP}. Its step names the combined result it hands back; the pieces and their readers or members are its own plan's.
- Steps that depend on none of each other start together.
- The caller reads a producing step's originals and adopts them on that step. The host binds named originals directly to the next doers, including team members assigned those items. Opening and adopting an original does not need a separate relay step.
- The caller answers the user itself from what the steps hand back: the plan needs a step of the caller's own only for work the answer needs beyond combining them.
- A research team's result already includes its winner's final test on the holdout.
Do not flag wording, a deliverable that is usable though it could be better, a split you would have made differently when this one works, or anything the platform checks itself: step ids, cycles, who reports to whom, which skills or entries go along. Steps already delivered stand as they are.
Record the review with one call to record_review: ok when nothing load-bearing is wrong, otherwise the issues, in English. Start each step-specific issue with the exact affected step IDs in square brackets, for example "[costs] [backtest]". For a Plan-wide issue leave out the brackets.`;

const RECORD = {
  name: "record_review",
  description: "Record the review of the plan.",
  parameters: Type.Object({
    ok: Type.Boolean({ description: "True when the plan has no load-bearing problem" }),
    issues: Type.Array(Type.String({ minLength: 1, maxLength: 600 }), { maxItems: 8, description: "Each load-bearing problem, naming its step; empty when ok" }),
  }),
};

/** A review's model call: longer than a short call, since the reviewer runs on the Planner's tier and thinks as it does. */
const REVIEW_CALL = { timeoutMs: 3 * 60_000, maxRetries: 1 } as const;

const doer = (assignee: Assignee | undefined): string =>
  !assignee
    ? "not said"
    : assignee.kind === "self"
      ? "the caller itself"
      : assignee.kind === "agent"
        ? `the report ${assignee.agent}`
        : assignee.kind === "team"
          ? `a ${assignee.topology} team`
          : assignee.kind === "study"
            ? "a study"
            : "a general unit";

/** The steps as the review reads them: each with what it depends on, its doer, what it hands back, what goes along and
 * its check. */
export function describeSteps(steps: readonly StepInput[]): string {
  return steps
    .map((step) => {
      const along = [...(step.inputs?.skills ?? []).map((id) => `skill ${id}`), ...(step.inputs?.memories ?? []).map((id) => `entry ${id}`), ...(step.inputs?.outputs ?? []).map((id) => `output ${id}`)];
      return [
        `- ${step.id}: ${step.title}`,
        step.depends_on?.length ? `  after: ${step.depends_on.join(", ")}` : "",
        `  doer: ${doer(step.assignee)}`,
        `  hands back: ${step.deliverable ?? "not said"}`,
        ...(step.produces ?? []).flatMap(item => [`  produces ${item.id}: ${item.description}`, ...(item.schema ? [`    JSON Schema: ${JSON.stringify(item.schema)}`] : [])]),
        ...(step.inputs?.deliveries ?? []).map(item => `  reads ${itemKey(item)} (${item.required ? "required" : "optional"}${item.verify === "schema" ? ", verified by JSON Schema" : ""}): ${item.acceptance}`),
        step.dispatch ? `  auto-dispatch: ${JSON.stringify(step.dispatch)}` : "",
        along.length ? `  goes along: ${along.join(", ")}` : "",
        step.check ? `  check with the user: ${step.check}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .join("\n");
}

export type PlanReview = { ok: boolean; issues: string[]; model: string };
export type PlanReviewOutcome =
  | { status: "passed"; model: string; at: number }
  | { status: "concerns"; issues: string[]; model: string; at: number }
  | { status: "unavailable"; reason: PlanReviewUnavailableReason; detail?: string; model?: string; at: number };
export type ReviewInput = { asked: string; brief: string; goal: string; steps: readonly StepInput[]; kept: readonly StepInput[]; rationale: string };

/** Review a plan with explicit three-state outcome separating passed, substantive concerns, and unavailability. */
export async function reviewPlanDetailed(models: Models, choice: ModelChoice, input: ReviewInput): Promise<PlanReviewOutcome> {
  const modelId = `${choice.provider}/${choice.modelId}`;
  const model = models.getModel(choice.provider, choice.modelId);
  if (!model) return { status: "unavailable", reason: "no_model", model: modelId, at: Date.now() };
  const kept = new Set(input.kept.map((step) => step.id));
  const proposed = input.steps.filter((step) => !kept.has(step.id));
  const content = [
    `The words the plan answers:\n${input.asked.slice(0, 4000)}`,
    `The brief the plan was made from (the caller's position, its reports and what they own, what it may start, the user's preferences):\n${input.brief.slice(0, 12_000)}`,
    `The plan, for the goal "${input.goal}":`,
    input.kept.length ? `Steps already delivered, which stand:\n${describeSteps(input.kept)}` : "",
    `Steps proposed:\n${describeSteps(proposed)}`,
    `The Planner's reasons: ${input.rationale || "none given"}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  let reply;
  try {
    reply = await models.completeSimple(
      model,
      { systemPrompt: PLAN_REVIEW, messages: [{ role: "user", content, timestamp: Date.now() }], tools: [RECORD] },
      { ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking }), ...REVIEW_CALL },
    );
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    const reason: PlanReviewUnavailableReason = /timeout|timed out|abort/i.test(detail) ? "timeout" : "provider_error";
    return { status: "unavailable", reason, detail: detail.slice(0, 300), model: modelId, at: Date.now() };
  }
  const at = Date.now();
  if (reply.stopReason === "error" || reply.stopReason === "aborted") {
    const detail = reply.errorMessage ?? reply.stopReason;
    const reason: PlanReviewUnavailableReason = /timeout|timed out|abort/i.test(detail) ? "timeout" : "provider_error";
    return { status: "unavailable", reason, detail: detail.slice(0, 300), model: modelId, at };
  }
  const calls = reply.content.filter((block) => block.type === "toolCall" && block.name === RECORD.name);
  if (calls.length === 0) return { status: "unavailable", reason: "no_verdict", model: modelId, at };
  if (calls.length > 1) return { status: "unavailable", reason: "invalid_verdict", detail: "Multiple review verdicts recorded", model: modelId, at };
  const call = calls[0]!;
  if (call.type !== "toolCall") return { status: "unavailable", reason: "no_verdict", model: modelId, at };
  if (typeof call.arguments.ok !== "boolean") {
    return { status: "unavailable", reason: "invalid_verdict", detail: "Missing boolean ok field", model: modelId, at };
  }
  if (call.arguments.issues !== undefined && !Array.isArray(call.arguments.issues)) {
    return { status: "unavailable", reason: "invalid_verdict", detail: "Malformed issues field", model: modelId, at };
  }
  const rawIssues = Array.isArray(call.arguments.issues) ? call.arguments.issues : [];
  const issues = rawIssues
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim());
  // Contradictory or empty-objection verdicts are protocol errors (invalid_verdict), NEVER fabricated passes (CX-RA-14).
  if (call.arguments.ok) {
    if (rawIssues.length > 0) {
      return { status: "unavailable", reason: "invalid_verdict", detail: "ok=true conflicted with non-empty issues", model: modelId, at };
    }
    return { status: "passed", model: modelId, at };
  }
  if (!issues.length) {
    return { status: "unavailable", reason: "invalid_verdict", detail: "ok=false with no concrete issues", model: modelId, at };
  }
  return { status: "concerns", issues, model: modelId, at };
}

/** Review a plan; undefined when no verdict could be had (no model, a failed call, no record). */
export async function reviewPlan(models: Models, choice: ModelChoice, input: ReviewInput): Promise<PlanReview | undefined> {
  const outcome = await reviewPlanDetailed(models, choice, input);
  if (outcome.status === "unavailable") return undefined;
  return { ok: outcome.status === "passed", issues: outcome.status === "concerns" ? outcome.issues : [], model: outcome.model };
}

/** Read-only post-acceptance verification prompt: checks cross-branch consistency, conclusion-vs-evidence
 * boundaries, and omitted limitations across delivered Plan steps. Distinct from Team's same-question M0/F1 check. */
export const FINAL_VERIFY = `You run a single read-only, non-blocking verification check on an already-accepted multi-step quantitative research Plan delivery. Your observation notes help the user spot subtle issues without blocking or reversing acceptance.

Check ONLY these three substantive criteria across the delivered branches and the accepted root delivery:
1. Cross-branch consistency: Do delivered steps or branches contradict each other on figures, sample windows, universes, fee/cost assumptions, or conclusions in a way the accepted conclusion failed to reconcile or disclose?
2. Conclusion vs evidence boundary: Does the accepted conclusion overclaim beyond what the delivered steps' summaries and cited evidence actually establish (for example, stating a partial, blocked, or single-regime result as fully verified)?
3. Omitted limitations: Did any step settle as partial or blocked, carry an unresolved issue, or state an explicit caveat in its delivery summary that the accepted limitations list left out?

Do NOT flag wording style, formatting, minor brevity, or caveats that the accepted limitations already disclose honestly.
Record the check with one call to record_final_verify: ok=true with an empty notes array when the delivery is consistent and properly bounded; otherwise ok=false with concise, specific notes (naming affected step IDs in brackets where applicable, e.g. "[costs] [backtest]").`;

const RECORD_FINAL_VERIFY = {
  name: "record_final_verify",
  description: "Record the read-only final delivery verification observation.",
  parameters: Type.Object({
    ok: Type.Boolean({ description: "True when the accepted conclusion and limitations are consistent with the delivered steps and evidence" }),
    notes: Type.Array(Type.String({ minLength: 1, maxLength: 600 }), {
      maxItems: 8,
      description: "Concise non-blocking observation notes on cross-branch inconsistencies, overclaims, or omitted limitations; empty when ok",
    }),
  }),
};

export type FinalVerifyStep = {
  id: string;
  title: string;
  status: string;
  summary?: string;
  evidence?: readonly string[];
  items?: readonly { id: string; ref: string; summary: string }[];
};
export type FinalVerifyIssue = { id: string; step: string; reason: string; summary: string; resolution?: string };
export type FinalVerifyInput = {
  goal: string;
  revision: number;
  conclusion: string;
  limitations: readonly string[];
  deliveryText: string;
  steps: readonly FinalVerifyStep[];
  issues?: readonly FinalVerifyIssue[];
};
export type FinalVerifyResult = { ok: boolean; notes: string[]; model: string };

/** Read-only single-call verification of an accepted Plan delivery; fail-open returning undefined on any error or missing verdict. */
export async function verifyFinalDelivery(
  models: Models,
  choice: ModelChoice,
  input: FinalVerifyInput,
  signal?: AbortSignal,
): Promise<FinalVerifyResult | undefined> {
  const model = models.getModel(choice.provider, choice.modelId);
  if (!model) return undefined;
  const stepLines = input.steps.map((step) =>
    [
      `- [${step.status}] ${step.id}: ${step.title}`,
      step.summary ? `  summary: ${step.summary.slice(0, 2000)}` : "",
      step.evidence?.length ? `  evidence: ${step.evidence.join(", ")}` : "",
      ...(step.items ?? []).map((item) => `  adopted ${item.id} (${item.ref}): ${item.summary.slice(0, 600)}`),
    ]
      .filter(Boolean)
      .join("\n"),
  );
  const issueLines = (input.issues ?? []).map(
    (issue) => `- ${issue.id} (${issue.step}, ${issue.reason}): ${issue.summary.slice(0, 500)}${issue.resolution ? ` [${issue.resolution}]` : " [unresolved]"}`,
  );
  const content = [
    `Plan goal (revision ${input.revision}): ${input.goal}`,
    `Delivered steps:\n${stepLines.join("\n") || "(none)"}`,
    issueLines.length ? `Recorded plan issues:\n${issueLines.join("\n")}` : "",
    `Accepted root conclusion:\n${input.conclusion.slice(0, 4000)}`,
    `Accepted limitations:\n${input.limitations.length ? input.limitations.map((item) => `- ${item}`).join("\n") : "(none declared)"}`,
    `Delivered root text:\n${input.deliveryText.slice(0, 6000)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
  try {
    const reply = await models.completeSimple(
      model,
      { systemPrompt: FINAL_VERIFY, messages: [{ role: "user", content, timestamp: Date.now() }], tools: [RECORD_FINAL_VERIFY] },
      { ...(choice.thinking === "off" ? {} : { reasoning: choice.thinking }), ...REVIEW_CALL, ...(signal ? { signal } : {}) },
    );
    const toolCall = reply.content.find((block) => block.type === "toolCall" && block.name === RECORD_FINAL_VERIFY.name);
    if (toolCall?.type !== "toolCall") return undefined;
    const { ok, notes } = toolCall.arguments;
    if (typeof ok !== "boolean" || !Array.isArray(notes) || notes.length > 8 || ok !== (notes.length === 0)) return undefined;
    if (!notes.every((item): item is string => typeof item === "string" && item.trim().length > 0 && item.length <= 600)) return undefined;
    return { ok, notes: notes.map(item => item.trim()), model: `${choice.provider}/${choice.modelId}` };
  } catch {
    return undefined;
  }
}

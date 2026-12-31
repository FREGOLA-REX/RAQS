// The Planner (platform design §49): one built-in agent that any node calls as a tool, plan_make, when it decides the
// work needs a plan rather than doing it alone. The platform assembles what it reads about the caller's position; it
// returns a plan whose steps record who does each part, what goes along, what it hands back and when the caller checks
// back, and it executes nothing. The plan is set as plan_set sets one (applyPlan), so it stays the caller's to revise
// and run. Its Playbook is an asset learning improves like any agent's; the method entries it applies are the group's.

import { CONFIRM_FIRST } from "../shared/confirm-first.ts";
import { COORDINATOR_STEP } from "../shared/plan-doers.ts";
import { todayLine } from "../shared/today.ts";
import { TURN_GUARD } from "../shared/speakers.ts";
import type { Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import type { Message } from "@earendil-works/pi-ai";
import { type ConversationId, defineDoc, defineExtension, defineTool, type Extension, GenerationTask, hook, section, type ToolExecutionApi, type ToolExecutionResult, wrapTool } from "@earendil-works/pi-durable";
import type { Models } from "@earendil-works/pi-ai/models";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { ensureBuiltin } from "../agents/builtin.ts";
import { dispatchableTargets, FULL_REPORTS_THRESHOLD, rankReports, TOP_REPORTS } from "../agents/organization.ts";
import { type AgentDefinition, playbookId } from "../agents/roster.ts";
import type { EngineClient, Recalled } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import type { ModelChoice } from "../models/index.ts";
import { modelCallSite, withModelBudgetScope } from "../models/budgets.ts";
import { TOPOLOGIES } from "../team/team.ts";
import { conversationId, conversationKey, TurnDoc } from "./documents.ts";
import type { WorkFactsWriter } from "./facts.ts";
import { guard } from "./guard.ts";
import { memoryFacts, type MemoryPolicy, type MethodsSwitch, methodNote, scopesOf, shadowMethods } from "./memory.ts";
import { OWN_WORDS, type RecallText } from "./recall.ts";
import { appliedPlan, applyPlan, asInput, bindReviewConcerns, PlanDoc, type PlanMade, type PlanReviewStatus, type PlanWork, proposedStepSchema, renderPlan, repairChain, repairSchema, requirePlanRepair, type ReviewConcern, revise, sentences, type StepInput, stepScopeRef, type StepScopeRef } from "./plan.ts";
import { type Position, positionOf } from "./steps.ts";
import { runChild } from "./subagents.ts";
import { judgeTrace } from "./trace.ts";
import { type PlanReviewOutcome, reviewPlanDetailed } from "./review.ts";
import { PLANNER } from "../agents/organization.ts";
import { factSite, MAX_NESTING, MAX_REQUEST_UNITS, UnitInfoDoc, WorkDoc } from "./work.ts";

export { PLANNER };
export const PLANNER_MAX_TOOL_CALLS = 16;

const log = logger("planner");

/** A planning run's whole time; the tools it may use to look before it plans. */
const RUN_WALL_MS = 10 * 60_000;
const READS = ["output_find", "output_read", "study_inspect", "memory_read", "skill_read"] as const;
/** Below these the brief says what is left of the request's allowance. */
const TIGHT = { units: 10, levels: 3 };

const INSTRUCTIONS = `You plan work for the agent that called you. You never do the work, never start it and never address the user.

Plan from the request and what the brief says about the caller's position:
- Split the work where the parts need different people, different inputs or an order. Do not split what one doer does well in one go, and do not plan a single action.
- When the request says how a part is to be organized (a team, a coordinator handing pieces to several doers, independent attempts), plan it that way. A coordinator is a general unit: its step hands back the combined result, and its brief says to hand each piece to the report that owns that kind of work and combine what comes back. Plan it otherwise only for a reason you give in the rationale, for the caller to tell the user.
- Give each step to whoever is best placed, from what the brief lists:
  - the caller itself (reading a mounted skill when one fits), for what one doer does cleanly without separate context or restricted tools;
  - one of its reports, when its role owns that domain or the step needs isolated context (such as reading long sources) or restricted capabilities;
  - a cross-layer specialist (when the brief lists one for the root coordinator): assign the leaf specialist directly for focused single-leaf work when its inputs are ready and no multi-step subdomain orchestration is needed; assign the middle manager to run a Subplan when the subdomain needs multi-step orchestration, multi-member coordination, or subtree memory stewardship; never bypass a manager gate listed under gated subtrees; receipts and exceptions always return to the dispatcher / contract owner;
  - a general unit, for a self-contained job that needs isolated context or parallel execution and no report owns;
  - a team, only when independent approaches and cross-review are what the step needs;
  - a study, for numerical research.
- Say what each step hands back, concretely enough that the next step can use it.
- For a delegated step that is fully prepared, put its self-contained brief in dispatch.objective so the host can start it when its required inputs are adopted and authorization allows. Configure a Study or research Team only with checked draft IDs that were actually supplied. Leave dispatch out when the coordinator still needs to prepare the assignment.
- Hand along only what the doer cannot read by itself: a skill of the caller's that the doer does not read, an entry from the caller's own work, an output. The user's preferences and the project's and organization's entries already reach every member, and the caller's own steps need nothing handed along.
- Put a check where the caller must come back to the user before going on, such as before spending a large budget or saving a strategy, or where a result decides what comes next. ${CONFIRM_FIRST} Then plan no step or check to ask it again.
- Keep to the allowance the brief gives.

When the request needs no plan, say so instead of making one.`;

export const PLANNER_DEFINITION: AgentDefinition = {
  name: "Planner",
  role: {
    owns: ["Splitting work into steps when a request needs a plan", "Choosing who does each step and what goes along", "Saying what each step hands back and where the caller checks back with the user"],
    notOwns: ["Doing or starting any work", "The user's decisions", "Who reports to whom in the organization"],
  },
  instructions: INSTRUCTIONS,
  capabilities: ["read_research"],
  card: { summary: "Makes plans for the agent that asks: who does each step, what goes along, what each step hands back and when to check back with you. It never does the work itself.", tags: ["planning"] },
  samples: ["Plan a comparison of two signals on the SSE 50 with a data check first and a shareable summary last.", "Plan how to read three broker reports and turn their claims into testable hypotheses."],
};

/** Install the Planner, and keep the platform's own versions of it current (agents/builtin.ts). */
export const ensurePlanner = (engine: EngineClient): Promise<void> => ensureBuiltin(engine, PLANNER, PLANNER_DEFINITION);

/** The platform's part of every planning run, never learned: how the plan is handed in. */
const PLANNER_RULES = `Record the plan with plan_propose: the goal in the user's words, then each step with an id, a title in plain words the user will read, and its decision (assignee, deliverable, inputs, check). Give each original needed downstream a named item in produces. List the originals each successor uses in inputs.deliveries, marking each required or optional and stating what qualifies it. Leave out depends_on for steps with inputs.deliveries because the platform derives their edges. Use depends_on for a step with only sequencing dependencies. The caller adopts each original on the producing step after checking it. The host hands that original directly to its next doers, so skip separate relay steps. Assign only the reports and cross-layer specialists the brief lists (never assign gated descendants directly; route gated subtrees through their gating manager), the team topologies it lists, and skills it lists as the caller's. When the caller is the root coordinator choosing between a manager and a cross-layer leaf specialist: dispatch the leaf specialist directly for focused single-leaf work with inputs ready; assign the middle manager for multi-step subdomain work, multi-member coordination, or subtree memory stewardship; never bypass a structural manager gate; receipts and exceptions return to the dispatcher / contract owner. Keep the organization the user asked for: ${COORDINATOR_STEP}. When the brief lists methods for this kind of work, apply those that fit, resolving each role to the reports the brief lists, and name the ones you apply in methods. When the request needs no plan, call plan_propose with none and the reason. When planning again, the steps already delivered stay as they are: propose what remains, which may depend on them, and give work to redo a new step id. If plan_propose refuses, correct the plan and call it again. Write the goal, titles, deliverables, checks and reasons in English, the product's language, whatever language the request or its sources are in.`;

export type PlanReviewMode = "on" | "off" | "shadow";

/** What a planning run must keep to, written when it starts: the caller's position (steps.ts), the conversation the plan
 * will be set in, whose check a proposal must pass, the method entries the brief showed, and, when plans are reviewed
 * for the request (§74), the words the plan answers and review mode. Captured and replayed whole (§49.14), so a replayed
 * Playbook is reviewed as the live one was. */
type PlannerPosition = Position & { conversation: string; methods?: Record<string, string>; review?: { asked: string; mode?: "on" | "shadow" } };
/** `concerns`: substantive issues the review still found in the plan as handed in again, bound to their reviewed scope.
 * `reviewStatus`: explicit review provenance (passed / concerns / unavailable / off), never conflated with concerns. */
type Proposal = { goal: string; steps: StepInput[]; rationale: string; methods?: string[]; concerns?: ReviewConcern[]; reviewStatus?: PlanReviewStatus } | { none: string };
type PlannerReviewRound = { round: number; stepIds: string[]; stepRefs?: StepScopeRef[]; issues: string[] };
// A planning run's record, kept like a helper's run: through a taken-back turn; a fork starts without it. `kept` are the
// delivered steps of a plan planned again, which stay as they are; `reviews`, the issues each review of a proposal found.
export const PlannerDoc = defineDoc<{
  position?: PlannerPosition;
  kept?: StepInput[];
  repairable?: string[];
  proposal?: Proposal;
  reviews?: string[][];
  reviewRounds?: PlannerReviewRound[];
  reviewStatus?: PlanReviewStatus;
  toolCalls?: number;
  maxToolCalls?: number;
}>({ kind: "raqs.planner", version: 1, scope: "conversation", history: "latest", fork: "initial", initial: () => ({}) });

/** Each Planner invocation recorded on the calling conversation so `none` and superseded replan runs remain captured. */
export type PlannerRunRecord = { conversation: string; call: string; root?: string; plan?: string; playbook?: string; at: number };
export const PlannerRunsDoc = defineDoc<{ runs: PlannerRunRecord[] }>({
  kind: "raqs.planner-runs",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ runs: [] }),
});

/** Reviews of a plan in one planning run (§74): the first one's issues send the plan back, the second's go with it. */
const REVIEWS = 2;

/** A plan planned again: its delivered steps as they were, in their place, then the steps proposed for what remains. */
const withKept = (kept: readonly StepInput[], proposed: readonly StepInput[], repairable: readonly string[] = []): StepInput[] => [
  ...kept.map(step => repairable.includes(step.id) ? proposed.find(change => change.id === step.id) ?? step : step),
  ...proposed.filter(step => !kept.some(done => done.id === step.id)),
];

/** The Planner's side: handing in the plan, checked as the caller's plan_set will check it (steps.ts), so a plan handed
 * in is never refused after the run (C1 r52, finding 126). */
const proposeTool = (work: PlanWork, review: PlanReviewDependencies | undefined, messages: PlannerDependencies["messages"]) => defineTool({
  name: "plan_propose",
  description: "Hand in the plan for the caller, or say that the request needs none.",
  executionMode: "sequential",
  parameters: Type.Object({
    goal: Type.Optional(Type.String({ minLength: 1, maxLength: 300, description: "The user's question the plan answers, in their words" })),
    steps: Type.Optional(Type.Array(proposedStepSchema, { minItems: 1, maxItems: 30 })),
    rationale: Type.Optional(Type.String({ maxLength: 1200, description: "Why this split and these doers, in a few sentences for the caller" })),
    methods: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "IDs from the brief's Method entries that this plan applies. Carry a Skill to its step in inputs.skills." })),
    none: Type.Optional(Type.String({ maxLength: 600, description: "Instead of a plan: why the request needs none" })),
  }),
  execute: async (args, api, context) => {
    const doc = await api.snapshot(PlannerDoc, api.conversationId, context);
    if (!doc?.position) throw new Error("This conversation is not a planning run");
    const finish = (proposal: Proposal) => ({
      output: [{ type: "text" as const, text: "none" in proposal ? "Recorded: no plan." : "Plan recorded." }],
      control: { terminate: true as const },
    });
    const handIn = async (proposal: Proposal) => finish(await api.commit(async tx => {
      const planner = await tx.doc(PlannerDoc, api.conversationId);
      return planner.proposal ??= proposal;
    }, context));
    if (doc.proposal) return finish(doc.proposal);
    if (args.none) return handIn({ none: args.none });
    if (!args.goal || !args.steps?.length) throw new Error("Give the goal and the steps, or none with the reason");
    // The same checks a plan_set makes (ids, dependencies, cycles) on the plan as it will be, then the caller's position.
    const { plan } = revise({ revision: 0, steps: [], goal: "" }, args.goal, withKept(doc.kept ?? [], args.steps as StepInput[], doc.repairable));
    const position = doc.position;
    const problems = (await work.checkSteps?.(api, conversationId(position.conversation)!, args.steps as StepInput[], context, "the caller")) ?? [];
    for (const id of (args.methods ?? []).filter((item) => !(item in (position.methods ?? {})))) {
      // Skills and method entries are both ways of doing work; only the brief's method entries go in methods (finding 125).
      problems.push(position.skills.includes(id) ? `${id} is a skill, not a method entry: a skill goes along with a step in its inputs.skills` : `no method entry ${id} in the brief`);
    }
    if (problems.length) throw new Error(`The plan cannot be set for the caller: ${sentences(problems)}`);
    // The review of the plan against the words it answers (§74 / P1-RAQS-01):
    // - Three distinct outcomes: passed, substantive concerns, or unavailable (fail-open for advisory review).
    // - In "on" mode, round-1 substantive concerns send the plan back once; round-2 substantive concerns attach to
    //   `reviewConcerns`. If review is unavailable on round 1, NEVER fabricate a concern: persist `reviewStatus: unavailable`
    //   and proceed unreviewed. If unavailable on round 2 after round-1 concerns, preserve the real round-1 concerns
    //   alongside `reviewStatus: unavailable`.
    // - In "shadow" mode, run once, record what it would have flagged, and never refuse or attach concerns.
    const reviewMode = position.review ? (position.review.mode ?? "on") : "off";
    const reviews = doc.reviews ?? [];
    const currentStepIds = plan.steps.map((step) => step.id);
    const currentStepRefs = plan.steps.map(stepScopeRef);
    const priorRound = doc.reviewRounds?.at(-1);
    let concerns: ReviewConcern[] | undefined =
      reviewMode === "on" && reviews.length > 0
        ? bindReviewConcerns(reviews.at(-1)!, priorRound?.stepRefs ?? priorRound?.stepIds ?? currentStepRefs, currentStepRefs, priorRound?.round ?? reviews.length)
        : undefined;
    let reviewStatus: PlanReviewStatus | undefined =
      reviewMode === "off" ? { state: "off" } : reviewMode === "on" ? doc.reviewStatus : undefined;
    if (review && position.review && reviewMode === "shadow") {
      if (reviews.length === 0) {
        const site = await factSite(api, api.conversationId, context);
        const steps = plan.steps.map(asInput);
        const outcome = await reviewOf(review, messages, api, context, { asked: position.review.asked, goal: args.goal, steps, kept: doc.kept ?? [], rationale: args.rationale ?? "" });
        if (outcome.status === "unavailable") {
          log.info("plan review shadow unavailable", { run: String(api.conversationId), reason: outcome.reason, model: outcome.model });
        } else {
          const issues = outcome.status === "concerns" ? outcome.issues : [];
          const ok = outcome.status === "passed";
          await api.commit(async (tx) => {
            const record = await tx.doc(PlannerDoc, api.conversationId);
            record.reviews = [...(record.reviews ?? []), issues];
            record.reviewRounds = [...(record.reviewRounds ?? []), { round: (record.reviewRounds?.length ?? 0) + 1, stepIds: currentStepIds, stepRefs: currentStepRefs, issues }];
          }, context);
          log.info("plan review shadow", { run: String(api.conversationId), issues: issues.length, model: outcome.model, ok });
          review.shadow?.({
            root: site.root,
            conversation: position.conversation,
            would: { ok, issues, model: outcome.model, goal: args.goal },
            inputs: { asked: position.review.asked, goal: args.goal, steps, kept: doc.kept ?? [], rationale: args.rationale ?? "" },
          });
        }
      }
      // Shadow review is strictly observe-only: NEVER write official reviewStatus or clear/attach Plan concerns (CX-RA-15).
      concerns = undefined;
      reviewStatus = undefined;
    } else if (review && position.review && reviewMode === "on" && reviews.length < REVIEWS && (reviews.length === 0 || reviews[0]!.length > 0)) {
      const outcome = await reviewOf(review, messages, api, context, { asked: position.review.asked, goal: args.goal, steps: plan.steps.map(asInput), kept: doc.kept ?? [], rationale: args.rationale ?? "" });
      if (outcome.status === "unavailable") {
        reviewStatus = { state: "unavailable", reason: outcome.reason, ...(outcome.detail ? { detail: outcome.detail } : {}), ...(outcome.model ? { model: outcome.model } : {}), at: outcome.at };
        await api.commit(async (tx) => {
          (await tx.doc(PlannerDoc, api.conversationId)).reviewStatus = reviewStatus;
        }, context);
        log.info("plan review unavailable", { run: String(api.conversationId), review: reviews.length + 1, reason: outcome.reason, model: outcome.model });
        const firstRound = doc.reviewRounds?.[0];
        concerns =
          reviews.length > 0 && reviews[0]!.length > 0
            ? bindReviewConcerns(reviews[0]!, firstRound?.stepRefs ?? firstRound?.stepIds ?? currentStepRefs, currentStepRefs, firstRound?.round ?? 1)
            : undefined;
      } else {
        const issues = outcome.status === "concerns" ? outcome.issues : [];
        const ok = outcome.status === "passed";
        const roundNumber = reviews.length + 1;
        reviewStatus = ok ? { state: "passed", model: outcome.model, at: outcome.at } : { state: "concerns", model: outcome.model, at: outcome.at, count: issues.length };
        await api.commit(async (tx) => {
          const record = await tx.doc(PlannerDoc, api.conversationId);
          record.reviews = [...(record.reviews ?? []), issues];
          record.reviewRounds = [...(record.reviewRounds ?? []), { round: roundNumber, stepIds: currentStepIds, stepRefs: currentStepRefs, issues }];
          record.reviewStatus = reviewStatus;
        }, context);
        log.info("plan review", { run: String(api.conversationId), review: roundNumber, issues: issues.length, model: outcome.model, outcome: ok ? "ok" : reviews.length === 0 ? "refused" : "advised" });
        if (!ok && reviews.length === 0) {
          throw new Error(`A review of the plan before it is set found load-bearing problems: ${issues.map((issue, index) => `(${index + 1}) ${issue}`).join(" ")} Correct the plan and call plan_propose again. Where you judge a point mistaken, keep that part and say why in rationale.`);
        }
        concerns = ok ? [] : bindReviewConcerns(issues, currentStepRefs, currentStepRefs, roundNumber);
      }
    }
    return handIn({
      goal: args.goal,
      steps: args.steps as StepInput[],
      rationale: args.rationale ?? "",
      methods: [...new Set(args.methods ?? [])],
      ...(concerns !== undefined ? { concerns } : {}),
      ...(reviewStatus ? { reviewStatus } : {}),
    });
  },
});

/** The review of a Planner's plan (§74): its mode for a request (on/off/shadow), shadow recorder, the model it runs
 * on, and the user's words of a request. */
export type PlanReviewDependencies = {
  mode(root: string): PlanReviewMode;
  shadow?(record: { root: string; conversation: string; would: unknown; inputs?: unknown }): void;
  models(): Models;
  /** The node plan_review's model: the one set apart for it, else the planning run's own (`ran`). */
  model(ran: ModelChoice | undefined): ModelChoice;
  /** The user's message of request `root` in their conversation, when it can be found. */
  asked(conversation: ConversationId, root: string): Promise<string | undefined>;
};

/** One review of a proposal, from the brief the planning run was given; explicitly reports unavailability. */
async function reviewOf(review: PlanReviewDependencies, messages: PlannerDependencies["messages"], api: ToolExecutionApi, context: Context, plan: { asked: string; goal: string; steps: StepInput[]; kept: StepInput[]; rationale: string }): Promise<PlanReviewOutcome> {
  try {
    const models = withModelBudgetScope(review.models(), modelCallSite(await factSite(api, api.conversationId, context), "plan_review"));
    const [transcript, turn] = await Promise.all([messages(api.conversationId, context), api.snapshot(TurnDoc, api.conversationId, context)]);
    const first = transcript.find((message) => message.role === "user");
    const brief = !first ? "" : typeof first.content === "string" ? first.content : first.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    const ran = turn?.execution ? { provider: turn.execution.model.provider, modelId: turn.execution.model.modelId, thinking: turn.execution.thinking as ModelChoice["thinking"] } : undefined;
    const outcome = await reviewPlanDetailed(models, review.model(ran), { ...plan, brief });
    if (outcome.status === "unavailable") log.info("plan review", { run: String(api.conversationId), outcome: "unavailable", reason: outcome.reason });
    return outcome;
  } catch (error) {
    log.warn("plan review failed; the plan goes on unreviewed", errorFields(error));
    const detail = error instanceof Error ? error.message : String(error);
    return { status: "unavailable", reason: /timeout|timed out|abort/i.test(detail) ? "timeout" : "provider_error", detail: detail.slice(0, 300), at: Date.now() };
  }
}

export type PlannerDependencies = {
  engine: EngineClient;
  visibleOutputs: import("./outputs.ts").OutputKeeper["visibleOutputs"];
  /** Whether the Planner is shown method entries (switch method_entries, platform design §61.7), read at each run; on
   * when unset. */
  methods?: MethodsSwitch;
  /** Cross-conversation memory recall enablement and strategy policy. */
  memoryPolicy?: MemoryPolicy;
  work: PlanWork;
  facts: WorkFactsWriter;
  /** The Planner in force: its Playbook's text and version, and the model the user chose for it, if any. */
  planner(): Promise<{ text: string; version: string; model?: { provider: string; modelId: string; thinking: string } } | undefined>;
  /** What an agent may do: its capabilities, or undefined for the Research Assistant, who may do everything. */
  capabilities(node: string): Promise<readonly string[] | undefined>;
  /** The extensions whose read tools (READS) a planning run looks with, as the caller would read. */
  reading: Extension[];
  messages(id: ConversationId, context: Context): Promise<readonly Message[]>;
  /** Optional cross-script search expansion for matching direct reports to non-English requests. */
  words?: RecallText;
  /** The review of the plans it hands in (§74); none, no review. */
  review?: PlanReviewDependencies;
  /** Maximum read tool calls allowed per planning run before read tools are removed and convergence via plan_propose is forced. */
  maxToolCalls?: number;
};

/** A report's handoff on a line, as far as it is written: what it is given and what it hands back (cf on §305: a line
 * with returns but no brief read "it is given  and hands back …"). */
const handedOn = (handoff?: { brief?: string; returns?: string } | null) => {
  const parts = [handoff?.brief ? `is given ${handoff.brief}` : "", handoff?.returns ? `hands back ${handoff.returns}` : ""].filter(Boolean);
  return parts.length ? `. On this line it ${parts.join(" and ")}` : "";
};

export function plannerExtension(deps: PlannerDependencies) {
  const { engine } = deps;
  const maxToolCalls = deps.maxToolCalls ?? PLANNER_MAX_TOOL_CALLS;
  const reads = deps.reading.flatMap((extension) => extension.tools ?? []).filter((tool) => (READS as readonly string[]).includes(tool.name));
  const missing = READS.filter((name) => !reads.some((tool) => tool.name === name));
  if (missing.length) throw new Error(`The Planner reads with ${missing.join(", ")}, which no extension given has`);
  // What a planning run is: the Planner's Playbook as its instructions, as every agent's are, so a replay can put a
  // candidate in its place (§49.14); the platform's rules; the read tools without the notes their extensions give a doer
  // (the brief says what the caller has); and the tool it hands the plan in with.
  // Bounded read-tool budget + repeat guard: READS are durably counted in PlannerDoc while `plan_propose` stays
  // uncharged and available so the Planner can always converge cleanly.
  const run = defineExtension({
    name: "planner-run",
    sections: [section("role", async () => PLANNER_RULES, { tag: false }), section("today", () => todayLine(), { tag: false })],
    tools: [proposeTool(deps.work, deps.review, deps.messages), ...reads],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const doc = await api.snapshot(PlannerDoc, api.conversationId, context);
          const limit = doc?.maxToolCalls ?? maxToolCalls;
          if (doc?.position && (doc.toolCalls ?? 0) >= limit) {
            const removable = getCurrentTools(request.messages)
              .filter((tool) => tool.name !== "plan_propose")
              .map((tool) => ({ name: tool.name }));
            return {
              messages: [
                ...request.messages,
                {
                  role: "system" as const,
                  content: `This planning run has used its ${limit} read tool calls. Call plan_propose now with the evidence already gathered (or with none and the reason). Read tools are no longer available for this run.`,
                  ...(removable.length ? { toolsRemoved: removable } : {}),
                  timestamp: Date.now(),
                },
              ],
            };
          }
          const guarded = guard(request.messages);
          if (guarded === request.messages) return undefined;
          // Never strip `plan_propose` on hard guard so the Planner can still terminate cleanly.
          const last = guarded.at(-1);
          if (last && last.role === "system" && "toolsRemoved" in last && Array.isArray(last.toolsRemoved)) {
            const filtered = last.toolsRemoved.filter((tool) => tool.name !== "plan_propose");
            return { messages: [...guarded.slice(0, -1), { ...last, toolsRemoved: filtered }] };
          }
          return { messages: guarded };
        },
      }),
    ],
    wraps: reads.map((registered) =>
      wrapTool(registered, (tool) => ({
        ...tool,
        execute: async (args, api, context) => {
          const allowed = await api.commit(async (tx) => {
            const doc = await tx.doc(PlannerDoc, api.conversationId);
            const limit = doc.maxToolCalls ?? maxToolCalls;
            const used = doc.toolCalls ?? 0;
            if (used >= limit) return false;
            doc.toolCalls = used + 1;
            return true;
          }, context);
          if (!allowed) {
            throw new Error("This planning run has used its read tool call allowance; call plan_propose now with what you have.");
          }
          return tool.execute(args, api, context);
        },
      })),
    ),
  });

  /** What the Planner reads about the caller: its position in the organization, what it may start, what is left of
   * the request's allowance, what the project already holds and what it knows (platform design §49.3). */
  const position = async (api: ToolExecutionApi, request: string, context: Context) => {
    // What the caller may start, as its plan_set checks it.
    const [{ position: at, binding, node, skills: mounted, general }, info] = await Promise.all([positionOf(deps, api, api.conversationId, context), api.snapshot(UnitInfoDoc, api.conversationId, context)]);
    // A trial plans against the organization it holds throughout: names and what each report reads too (§305).
    const organization = await engine.organization(binding?.preview);
    const { caller, topologies, studies } = at;
    const own = organization.nodes.find((item) => item.id === caller);
    const allTargets = dispatchableTargets(node).filter((target) => at.reports.includes(target.id));
    const reports = allTargets.filter((target) => target.direct);
    const crossLayer = allTargets.filter((target) => !target.direct);
    const site = await factSite(api, api.conversationId, context);
    const searchQuery = allTargets.length > FULL_REPORTS_THRESHOLD ? await (deps.words ?? OWN_WORDS)(request.slice(0, 2000), site.root, site) : request.slice(0, 2000);
    const topReportIds = allTargets.length > FULL_REPORTS_THRESHOLD ? new Set(rankReports(searchQuery, allTargets, TOP_REPORTS).map((item) => item.id)) : new Set(allTargets.map((item) => item.id));
    const used = (await api.snapshot(WorkDoc, conversationId(site.user_conversation)!, context))?.started?.find((entry) => entry.root === site.root)?.units ?? 0;
    const depth = info?.name ? info.depth : 0;
    const units = Math.max(0, MAX_REQUEST_UNITS - used);
    const levels = Math.max(0, MAX_NESTING - depth - 1);
    const memoryOn = deps.memoryPolicy?.enabled(site.root) ?? true;
    const memoryStrategy = deps.memoryPolicy?.strategy(site.root) ?? "baseline";
    const [recalled, outputs] = await Promise.all([
      // In a replay of a learned entry, it reads the candidate as if adopted, as the caller's own turns do.
      memoryOn
        ? engine.recallMemory(request.slice(0, 2000), scopesOf(binding), undefined, binding?.preview, (deps.methods?.mode(site.root) ?? "on") !== "off", memoryStrategy).catch((): Recalled => ({ memories: [], index: [] }))
        : Promise.resolve({ memories: [], index: [] } as Recalled),
      binding?.project
        ? engine.outputs({ project: binding.project, limit: 10 })
            .then(({ outputs }) => deps.visibleOutputs(api, api.conversationId, outputs, context))
            .catch(() => [])
        : Promise.resolve([]),
    ]);
    // Under shadow the Planner is not shown the method entries it would have been; they are recorded instead (§61.7).
    const memory = deps.methods?.mode(site.root) === "shadow" ? shadowMethods(recalled, deps.methods, site.root, String(api.conversationId), request.slice(0, 2000)) : recalled;
    const nameOf = (id: string | undefined) => organization.nodes.find((item) => item.id === id)?.name ?? id;
    const scope = (value: string, owner?: string) =>
      value === "agent"
        ? "the caller's own work (its reports cannot read it)"
        : value === "subtree"
          ? `the group of ${nameOf(owner)} (it and every agent under it read it)`
          : value === "project"
            ? "this project (every member here reads it)"
            : "all research (everyone reads it)";
    // What each report reads by itself, so a skill goes along only to a report without it.
    const reads = (id: string) => {
      const mounts = organization.skills.filter((skill) => skill.readers?.[id]?.length);
      return mounts.length ? `; reads the skills ${mounts.map((mount) => `${mount.id} (${mount.name})`).join(", ")}` : "; reads no skills of its own";
    };
    // The user's preferences reach every agent with every turn, so they are said, not offered to hand along (finding 126).
    const preferences = memory.memories.filter((card) => card.scope === "user").map((card) => `- ${card.text}`);
    const known = [...memory.memories.filter((card) => card.scope !== "user").map((card) => `- ${card.id}, about ${scope(card.scope, card.owner)}: ${card.text}`), ...memory.index.map((line) => `- ${line.id}, about ${scope(line.scope, line.owner)}: ${line.headline}`)];
    const name = `${own?.name ?? caller} (${caller})`;
    const lines = [
      general ? `The caller: a general work unit working for ${name} on "${info!.title}".` : `The caller: ${name}${info?.name ? `, working on "${info.title}" for whoever started it` : ""}.${node.role ? ` It owns: ${node.role.owns.join("; ")}.` : ""}`,
      // What it owes (D2): a unit, what it was asked for and what its line asks back; an agent talking with the user
      // owes the user.
      info?.brief?.deliverable ? `What the caller must hand back to whoever started it: ${info.brief.deliverable}` : "",
      info?.handoff?.returns ? `What its line asks it to hand back: ${info.handoff.returns}` : "",
      node.routing ? `The caller's routing, set by the user or adopted from learning (who gets which work, what goes along, when to come back to the user); the plan keeps to it unless the request says otherwise:\n${node.routing}` : "",
      reports.length
        ? [
            "Its reports, who may each take a step:",
            ...reports.map((report) =>
              topReportIds.has(report.id)
                ? `- ${report.id} (${report.name})${report.role ? `: owns ${report.role.owns.join("; ")}${report.role.notOwns.length ? `; not ${report.role.notOwns.join("; ")}` : ""}` : ""}${reads(report.id)}${handedOn(report.handoff)}`
                : `- ${report.id} (${report.name})${report.role?.owns.length ? `: ${report.role.owns.join("; ").slice(0, 140)}` : ""}${reads(report.id)}`,
            ),
          ].join("\n")
        : "It has no reports; general units may take its steps.",
      crossLayer.length
        ? [
            "Cross-layer specialists the caller may also dispatch directly (focused single-leaf work with inputs ready; assign their manager for multi-step subdomain orchestration or subtree memory stewardship):",
            ...crossLayer.map((target) => {
              const via = `${nameOf(target.parent)} / ${target.path.join(" -> ")}`;
              return topReportIds.has(target.id)
                ? `- ${target.id} (${target.name}, via ${via})${target.role ? `: owns ${target.role.owns.join("; ")}${target.role.notOwns.length ? `; not ${target.role.notOwns.join("; ")}` : ""}` : ""}${reads(target.id)}${handedOn(target.handoff)}`
                : `- ${target.id} (${target.name}, via ${via})${target.role?.owns.length ? `: ${target.role.owns.join("; ").slice(0, 140)}` : ""}${reads(target.id)}`;
            }),
          ].join("\n")
        : "",
      node.gated?.length
        ? [
            "Gated subtrees (cannot be dispatched directly; assign the gating manager instead):",
            ...[...node.gated.reduce((map, item) => map.set(item.via, [...(map.get(item.via) ?? []), item]), new Map<string, NonNullable<typeof node.gated>>()).entries()].map(
              ([via, items]) => `- Gated under ${items[0]!.via_name} (${via}): ${items.map((item) => `${item.id} (${item.name})`).join(", ")} — must dispatch through ${via}, never directly`,
            ),
          ].join("\n")
        : "",
      topologies.length
        ? `Team topologies: ${Object.entries(TOPOLOGIES).filter(([name]) => topologies.includes(name)).map(([name, spec]) => `${name} (${spec.summary}; ${spec.kinds.join(" or ")} members)`).join("; ")}. A research team's members run studies under one shared measurement, and the team then tests its winner once on the holdout itself: its result already includes the final test.`
        : "It starts no teams.",
      studies ? "" : "It runs no studies: numerical research is not its to start.",
      mounted.length ? `Skills the caller reads, which may go along with a step: ${mounted.map((mount) => `${mount.id} (${mount.name})`).join("; ")}.` : "",
      // The guards against runaway work (§43) only shape a plan when little of them is left.
      units < TIGHT.units || levels < TIGHT.levels ? `Allowance left in this request: ${units} more work units, and work nests at most ${levels} levels below the caller.` : "",
      outputs.length ? ["What this project already holds (outputs, read with output_read):", ...outputs.map((item) => `- ${item.id}: ${item.title}`)].join("\n") : "",
      preferences.length ? ["The user's preferences, which every agent reads with every turn (nothing to hand along):", ...preferences].join("\n") : "",
      known.length ? ["What is remembered (memory, read with memory_read; an entry may go along with a step in its inputs.memories):", ...known].join("\n") : "",
      // How kinds of work are split, handed along and checked back, in terms of roles (§55): resolved here against the
      // caller's reports, and named in plan_propose's methods when applied.
      methodNote(memory).replace(/^\[[^\]]*\]/, "Methods for this kind of work (apply those that fit; name the ones you apply in methods):"),
    ].filter(Boolean);
    const methods = Object.fromEntries([...(memory.methods ?? []), ...(memory.method_index ?? [])].map((item) => [item.id, item.version]));
    // The words the plan answers, when plans are reviewed for this request (§74): the user's message in their
    // conversation; a unit's brief as its starter wrote it; else the request as the caller put it to the Planner.
    const reviewMode = deps.review?.mode(site.root) ?? "off";
    const review = reviewMode !== "off"
      ? {
          asked: info?.name
            ? [info.brief?.objective ?? info.title, info.brief?.deliverable ? `To hand back: ${info.brief.deliverable}` : ""].filter(Boolean).join("\n")
            : ((await deps.review!.asked(conversationId(site.user_conversation)!, site.root).catch(() => undefined)) ?? request),
          mode: reviewMode,
        }
      : undefined;
    const kept: PlannerPosition = { ...at, conversation: String(api.conversationId), ...(Object.keys(methods).length ? { methods } : {}), ...(review ? { review } : {}) };
    // What the plan is made from, kept as facts of the caller's request (§39.5): the organization version whose routing
    // and handoffs it read, and the memory it was shown.
    const shown = [{ ...site, kind: "loaded" as const, asset_id: "organization", version: node.version, detail: { routing: Boolean(node.routing), handoffs: allTargets.filter((report) => report.handoff).length, service: PLANNER } }, ...memoryFacts(site, memory, PLANNER)];
    const names = new Map(organization.nodes.map((item) => [item.id, item.name] as const));
    return { text: lines.join("\n\n"), position: kept, binding, site, mounts: mounted.map((mount) => mount.ref), shown, names };
  };

  const make = defineTool({
    name: "plan_make",
    replay: "safe",
    // A plan is set before the calls of the same message that name it run: the round runs in order (S1 on r56 and
    // r60, finding 143: a work_start on the plan ran first and was refused, twice in one request).
    executionMode: "sequential",
    description:
      "Ask the Planner for a plan when the work needs several steps and doers rather than doing it alone: it reads your " +
      "position (your reports and their roles, what you may start, what the project holds and what is known) and makes " +
      "a plan whose steps say who does each part, what goes along, what each hands back and when you check back with " +
      "the user. The plan is set as yours, as plan_set would set it; revise it with plan_set if anything should change. " +
      "To plan again after a step was blocked or facts changed, name the plan and say what happened.",
    parameters: Type.Object({
      goal: Type.String({ minLength: 1, maxLength: 300, description: "The user's question the plan answers, in their words" }),
      request: Type.String({ minLength: 1, maxLength: 4000, description: "What the user asked, with any constraints they set, as the Planner should read it" }),
      plan: Type.Optional(Type.String({ pattern: "^p[0-9]+$", description: "The plan to plan again" })),
      happened: Type.Optional(Type.String({ maxLength: 2000, description: "For planning again: what happened that calls for it" })),
      repair: Type.Optional(repairSchema),
    }),
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      const reply = (result: Awaited<ReturnType<typeof applyPlan>>) => ({
        output: [{ type: "text" as const, text: result.plannerText ?? renderPlan(result.plan) }],
        details: { plan: result.plan.id, revision: result.plan.revision, invalidated: result.invalidated, run: result.plan.made?.by === "planner" ? result.plan.made.run : null },
      });
      const recorded = await appliedPlan(api, context);
      if (recorded) return reply(recorded);
      const current = args.plan ? (await api.snapshot(PlanDoc, api.conversationId, context))?.plans[args.plan] : undefined;
      if (args.plan && !current) throw new Error(`No Plan ${args.plan} in this conversation`);
      if (current) {
        const revision = await api.memo("plan-revision", current.revision, context);
        if (revision !== current.revision) throw new Error("The Plan changed while the Planner was preparing it; confirm the current Plan before planning again");
      }
      const issue = args.repair && requirePlanRepair(current, args.repair, api.callId);
      if (issue && issue.decisions.some(decision => decision.action === "replan" && decision.key === api.callId)) {
        return { output: [{ type: "text", text: renderPlan(current!) }], details: { plan: current!.id, revision: current!.revision } };
      }
      const planner = await api.memo<NonNullable<Awaited<ReturnType<typeof deps.planner>>>>("planner-input", context) ??
        await deps.planner().then(value => value && api.memo("planner-input", value, context));
      if (!planner) throw new Error("The Planner is not installed; make the plan yourself with plan_set");
      const capture = async () => {
        const view = await position(api, `${args.goal}\n${args.request}`, context);
        return { ...view, binding: view.binding ?? null, names: Object.fromEntries(view.names),
          done: (current?.steps ?? []).filter(step => step.status === "delivered" || step.status === "partial").map(asInput),
          repairable: issue ? [...repairChain(current!, issue)] : [],
        };
      };
      const saved = await api.memo<Awaited<ReturnType<typeof capture>>>("planner-position", context);
      const { text, position: at, binding, site, mounts, shown, names, done, repairable } = saved ?? await api.memo("planner-position", await capture(), context);
      const brief = [
        `The request: ${args.request}`,
        `The goal, in the user's words: ${args.goal}`,
        current ? `The plan as it stands:\n${renderPlan(current)}${args.happened ? `\n\nWhat happened: ${args.happened}` : ""}` : "",
        issue ? `Repair ${issue.id} on ${issue.step}${issue.item ? `/${issue.item}` : ""}: ${issue.summary}\n${args.repair!.why}\nChange a real execution contract on the affected chain (${repairable.join(", ")}). You may revise a delivered step on this chain or insert a prerequisite. Keep independent settled steps. Titles and check-back wording do not repair the issue.` : "",
        text,
      ]
        .filter(Boolean)
        .join("\n\n");
      const { key, id, messages } = await runChild(api, context, {
        extensions: [run],
        offered: new Set([...READS, "plan_propose"]),
        // It reads the skills, memory and outputs the caller reads, at the versions the caller holds.
        binding: { node: at.caller, mounts, ...(binding?.project ? { project: binding.project } : {}), toolsOff: binding?.toolsOff ?? [] },
        task: brief,
        requestId: `planner:${api.callId}`,
        instructions: planner.text,
        wallMs: RUN_WALL_MS,
        what: "Planner",
        ...(planner.model ? { model: planner.model } : {}),
        messages: deps.messages,
        setup: async (tx, child) => {
          Object.assign(await tx.doc(PlannerDoc, child), { position: at, kept: done, toolCalls: 0, maxToolCalls, ...(issue ? { repairable } : {}) });
          const runs = (await tx.doc(PlannerRunsDoc, api.conversationId)).runs;
          const childKey = conversationKey(child);
          if (!runs.some((entry) => entry.conversation === childKey)) {
            runs.push({
              conversation: childKey,
              call: api.callId,
              root: site.root,
              ...(args.plan ? { plan: args.plan } : {}),
              playbook: planner.version,
              at: Date.now(),
            });
          }
        },
        again: async (child, messages, ctx) => {
          if ((await api.snapshot(PlannerDoc, child, ctx))?.proposal) return undefined;
          const refusal = messages.findLast((message) => message.role === "toolResult" && message.toolName === "plan_propose" && message.isError);
          const said = refusal?.role === "toolResult" ? refusal.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join(" ").replace(/<\/?harness>|\[error\]/g, "").trim() : "";
          const why = said ? ` plan_propose refused it: ${said.slice(0, 1500)}` : "";
          return `${TURN_GUARD} this planning run ended without a plan handed in.]${why} Correct the plan and call plan_propose again, or call it with none and the reason.`;
        },
      });
      // The Playbook the plan was made with, attributed to the Planner's own node rather than the caller's (§39.5, §49).
      deps.facts.record({ ...site, node: PLANNER, kind: "loaded", asset_id: playbookId(PLANNER), version: planner.version, detail: { service: PLANNER, caller: site.node } }, ...shown);
      const proposal = (await api.snapshot(PlannerDoc, id, context))?.proposal;
      if (!proposal) throw new Error(`The Planner handed in no plan${messages.length ? `: ${judgeTrace(messages).answer.slice(0, 600)}` : ""}. Make the plan yourself with plan_set.`);
      if ("none" in proposal) return { output: [{ type: "text", text: `The Planner made no plan: ${proposal.none}` }], details: { run: key } };
      // The method entries it applied, at the versions it was shown, for learning to attribute the outcome (§55).
      const made: PlanMade = { by: "planner", run: key, playbook: planner.version, methods: (proposal.methods ?? []).map((method) => `${method}@${at.methods?.[method]}`) };
      // Planning again was asked for: what the new plan changes restarts, delivered steps staying as they are.
      const result = await applyPlan(api, deps.work, {
        ...(args.plan ? { plan: args.plan, restart: "all" as const, why: args.happened?.trim() || proposal.rationale.trim() || args.request } : {}),
        ...(current ? { expectedRevision: current.revision } : {}),
        ...(args.repair ? { repair: args.repair } : {}),
        goal: proposal.goal, steps: withKept(done, proposal.steps, repairable),
      }, context, made, proposal.concerns, plan => `${renderPlan(plan, (id) => names[id])}\n\nThe Planner's reasons: ${proposal.rationale || "none given"}\nThis plan is yours now. The host starts configured assignments when admitted. Prepare the remaining assignments or revise them with plan_set.`, proposal.reviewStatus);
      if (!args.plan) {
        await api.commit(async (tx) => {
          const entry = (await tx.doc(PlannerRunsDoc, api.conversationId)).runs.find((item) => item.conversation === key);
          if (entry && !entry.plan) entry.plan = result.plan.id;
        }, context);
      }
      return reply(result);
    },
  });

  // `brief`: what the Planner reads about a caller, for a replay that plans again under another configuration (§305).
  return { caller: defineExtension({ name: "planner", tools: [make] }), run, brief: position };
}

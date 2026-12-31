// Research teams: several members work on one question at once, review each other's results, and a selection gate
// picks the result the evidence supports. A team is a work unit whose conversation runs the team lead; the members are
// the lead's own work units, so planning, nudging, stopping, study binding and reporting are those of every unit. The
// topology's stages, member counts, budgets, what each member is shown and the selection are held in the team document
// and moved only by code. The lead writes the members' briefs and the final synthesis; it never ranks members.

import { isDeepStrictEqual } from "node:util";
import { judgeCandidates, verifyCandidate, type Disagreement, type Evidence, type Verification } from "./adjudication.ts";
import type { Context } from "@earendil-works/chord/context";
import { createHash, randomUUID } from "node:crypto";
import { type Message, Type, validateToolArguments } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import {
  type ConversationId,
  type DocumentReader,
  defineDoc,
  defineTask,
  defineExtension,
  defineTool,
  GenerationTask,
  hook,
  section,
  type Conversation,
  type Harness,
  type TaskId,
  type ToolExecutionApi,
  ToolTask,
  type Tx,
} from "@earendil-works/pi-durable";
import { addDirectMemoryExposure, MemoryExposureDoc, mergeExposureRefs, type MemoryExposureRef } from "../agent/memory.ts";
import { BindingDoc, conversationId, conversationKey } from "../agent/documents.ts";
import { parseWorkFileRef, parseWorkResultRef, workFileRef, workResultRef } from "../shared/work-result.ts";
import { deliver, type InputBinding, itemKey, ownPlan, plain, revise, selectInputs } from "../agent/plan.ts";
import { callAs, present, WORKSPACE_READ_TOOLS } from "../agent/engine-tools.ts";
import type { RunningClock } from "../clock.ts";
import { engineOriginal, factSite, readWorkResultPublication, type StartRequest, type UnitInit, UnitInfoDoc, type UnitRecord, type UnitStatus, uiOrigin, WorkDoc, type workExtension } from "../agent/work.ts";
import { EngineError, type EngineClient, type JsonObject, type JsonValue, type PairedLead } from "../engine/client.ts";
import { compactText, fitResult, readText, textOutline, textReadFields } from "../agent/budget.ts";
import type { ModelChoice } from "../models/index.ts";
import { modelCallSite, withModelBudgetScope } from "../models/budgets.ts";
import { RequestError } from "../shared/errors.ts";
import { type SlippageTier, sellTaxLabel, slippageText } from "../shared/costs.ts";

// Supported team topologies are diverge, debate, and cascade. Multi-step plans with dependencies use unified PlanDoc
// DAG steps whose deliveries pass on as SHA-256 content-hashed references (conversation-plans.md).
/** The board owner's single argument schema, also used by native wire-contract checks. */
export const boardReadParameters = Type.Union([
  Type.Object({ section: Type.Literal("question"), ...textReadFields }, { additionalProperties: false, description: "Read only the original question; no board entry selector." }),
  Type.Object({ entry: Type.String({ minLength: 1 }), ...textReadFields }, { additionalProperties: false, description: "Read one exact granted board original; no section or entries selector." }),
  Type.Object({ entries: Type.Array(Type.String(), { minItems: 1, maxItems: 20 }) }, { additionalProperties: false, description: "Read bounded previews of selected granted entries; no section or singular entry selector." }),
  Type.Object({ offset: textReadFields.offset, limit: textReadFields.limit }, { additionalProperties: false, description: "Read the granted board index. Omit all selectors; page with offset/limit." }),
]);

export type Topology = "diverge" | "debate" | "cascade";
/** What a team's members do: research studies under one shared measurement, or other work (reading, comparing). */
export type TeamKind = "work" | "research";

/** A team's original request keeps one clock across new supervisors, reviews and pauses. Later explicitly granted
 * requests have their own assignment allowance; an unrelated ancestor must not capture that new request. */
export async function teamDeadline(reader: DocumentReader, conversation: ConversationId, context: Context): Promise<number | undefined> {
  let at: ConversationId | undefined = conversation;
  let info = await reader.snapshot(UnitInfoDoc, at, context);
  const root = info?.root;
  const visited = new Set<ConversationId>();
  let deadline: number | undefined;
  while (at !== undefined && info?.name && info.root === root && !visited.has(at)) {
    visited.add(at);
    // Trial replays and their helpers use sandbox limits, not a historical production timestamp.
    if ((await reader.snapshot(BindingDoc, at, context))?.trial) return undefined;
    if (!info.started || info.started === root) {
      const team = await reader.snapshot(TeamDoc, at, context);
      if (team?.question && Number.isFinite(team.pool.deadline)) deadline = Math.min(deadline ?? Infinity, team.pool.deadline);
    }
    at = info.parent ? conversationId(info.parent) : undefined;
    info = at !== undefined ? await reader.snapshot(UnitInfoDoc, at, context) : undefined;
  }
  return deadline;
}
type Mode = "work" | "review" | "revise";
/** What a stage's members are shown of the board besides their own entries. */
type Shows = "nothing" | "peer" | "all-results" | "reviews-of-own";
type StageSpec = { name: string; mode: Mode; min: number; max: number; shows: Shows };
// Every topology ends in a selection by rank: the cohort comparison for studies, a judge for other work. Steps that
// build on each other are a plan of dependent nodes, whose deliveries pass on as references (conversation-plans.md).
type TopologySpec = { summary: string; kinds: TeamKind[]; stages: StageSpec[] };

const reviseStage: StageSpec = { name: "revise", mode: "revise", min: 0, max: 0, shows: "reviews-of-own" };

export const TOPOLOGIES: Record<Topology, TopologySpec> = {
  diverge: {
    summary: "2-5 members explore different approaches independently, each then reviews one peer's result, and the selection gate picks the best supported result",
    kinds: ["work", "research"],
    stages: [
      { name: "explore", mode: "work", min: 2, max: 5, shows: "nothing" },
      { name: "review", mode: "review", min: 0, max: 0, shows: "peer" },
      reviseStage,
    ],
  },
  debate: {
    summary: "2-4 members answer independently, each critiques other answers, authors address verified defects once, and an independent judge selects",
    kinds: ["work"],
    stages: [
      { name: "propose", mode: "work", min: 2, max: 4, shows: "nothing" },
      { name: "critique", mode: "review", min: 0, max: 0, shows: "all-results" },
      reviseStage,
    ],
  },
  cascade: {
    summary: "One independent probe, positive verification, and wider exploration only when a second perspective can resolve the result",
    kinds: ["work", "research"],
    stages: [
      { name: "probe", mode: "work", min: 1, max: 1, shows: "nothing" },
      { ...reviseStage, name: "repair-probe" },
      { name: "expand", mode: "work", min: 2, max: 5, shows: "nothing" },
      { name: "review", mode: "review", min: 0, max: 0, shows: "peer" },
      reviseStage,
    ],
  },
};

/** What a member sees on its team's board: its own entries and those the platform granted it. */
export function memberSees(state: TeamState, name: string): (entry: Entry) => boolean {
  const granted = new Set(state.stages.flatMap((stage) => stage.grants[name] ?? []));
  return (entry) => entry.by === name || granted.has(entry.id);
}

/** The evidence handles a member may follow from its board, the exact returned files among them (§203.1). */
export async function boardRefs(read: DocumentReader, member: ConversationId, context: Context): Promise<string[]> {
  const info = await read.snapshot(UnitInfoDoc, member, context);
  const state = info?.parent ? await read.snapshot(TeamDoc, conversationId(info.parent)!, context) : undefined;
  if (!state?.question || !info?.name) return [];
  return state.board.filter(memberSees(state, info.name)).flatMap((entry) => entry.refs);
}

export type Entry = {
  id: string;
  stage: number;
  /** The member unit, or "judge" / "platform" for the selection. */
  by: string;
  kind: "result" | "review" | "revision" | "verification" | "selection";
  version?: 1 | 2;
  revises?: string;
  publication?: string;
  filesError?: string;
  rule?: string;
  verification?: Verification;
  text: string;
  /** Evidence handles: studies, nominated runs, artifacts, and the exact files a member returned (work:…#file=N). */
  refs: string[];
  /** Entries the author was shown and worked from. */
  informed_by: string[];
  status?: UnitStatus;
  study?: string;
  run?: string;
};

type MemberSpec = { title: string; brief: string; inputs?: string[]; board_inputs?: string[]; agent?: string; initial_candidate?: JsonObject; rule?: string; research_mode?: string };

/** A rule the caller fixed for a study team to compare: one member runs exactly it. */
export type Rule = { id: string; name: string; candidate: JsonObject };

export type StageRecord = {
  name: string;
  mode: Mode;
  /** The briefs of a work stage, recorded before its members start so a retry starts the same members. */
  specs: MemberSpec[];
  members: string[];
  /** Board entries each member was given, beyond its own. */
  grants: Record<string, string[]>;
  /** Review and revise stages: members already sent their assignment. */
  sent: string[];
  /** Tool calls each member of a work stage may use, taken from the team's pool when the stage was planned. */
  budget: number;
  settled: boolean;
  skipped?: true;
  /** A generation's members ranked best first, and the comparison behind it: recorded by the retired evolve topology. */
  ranking?: string[];
  comparison?: string;
};

export type Selection = {
  method: "cohort" | "judge" | "verification";
  winner?: string;
  entry: string;
  /** The cohort comparison or judge verdict, and the winner's sealed acceptance evaluation. */
  comparison?: string;
  acceptance?: JsonObject;
  /** A team of fixed rules: every rule evaluated once on the sealed window, and their comparison there. */
  sealed?: { comparison?: string; members: JsonObject[]; missing?: string[] };
  outcome?: "selected" | "no_winner" | "inconclusive" | "compared";
  excluded?: { entry: string; verification?: string; reason: string }[];
  disagreements?: Disagreement[];
  reads?: Verification["reads"];
  /** The nominations compared in words: each one's result and the leader's paired lead, on each window measured. */
  compared?: string;
  /** A judge's ranks for the entries it read: equal ranks for results equally supported. */
  ranking?: { entry: string; rank: number }[];
  reasons: string;
};

export type TeamState = {
  /** The request that started the team; unique across the workspace, it names the members' requests too. */
  origin: string;
  topology: Topology;
  kind: TeamKind;
  question: string;
  /** Study teams: the one request every member's study shares except its objective and starting candidate. */
  measurement?: JsonObject;
  /** Study teams comparing rules the caller fixed: each is one member's starting candidate, run under candidate_policy
   * fixed, so the selection compares the rules themselves (C1 on r47: with one starting candidate per measurement, a
   * caller ran two studies instead of a team, and a lead retyped the rules until the platform accepted them). */
  rules?: Rule[];
  stages: StageRecord[];
  board: Entry[];
  next: number;
  pool: { toolCalls: number; deadline: number };
  selection?: Selection;
  finished?: { summary: string; at: number };
  /** Rounds run one after another: a round runs the topology's stages and ends with a selection. */
  round: number;
  /** Stage index the current round began at. */
  roundStart: number;
  /** Selections of earlier rounds, which compared nothing on the sealed window. */
  rounds: Selection[];
  /** The last stage that could not start, and why; cleared when a stage starts. A fact of the platform's, read by the
   * lead and by the work that started the team beside the lead's own account. */
  failure?: { stage: number; name: string; reason: string; started: number; at: number };
};

export const TeamDoc = defineDoc<TeamState>({
  kind: "raqs.team",
  version: 2,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  // Version 1 called work members "task" and research members "study".
  migrate: (value): TeamState => {
    const old = value as unknown as Omit<TeamState, "kind"> & { kind: string };
    return { ...old, kind: old.kind === "study" ? "research" : "work" } as TeamState;
  },
  initial: () => ({ origin: "", topology: "diverge", kind: "work", question: "", stages: [], board: [], next: 1, pool: { toolCalls: 0, deadline: 0 }, round: 1, roundStart: 0, rounds: [] }),
});

const MEMBER_TOOL_CALLS = 120;
const MIN_MEMBER_TOOL_CALLS = 20;
const LEAD_TOOL_CALLS = 80;
const teamBudget = Type.Object({
  tool_calls: Type.Optional(Type.Integer({ minimum: 60, maximum: 1600, description: "Tool calls the members share, 400 by default. A member does good research with about 120; the first round takes at most two thirds of the pool, so 400 funds three members and a short second round." })),
  wall_seconds: Type.Optional(Type.Integer({ minimum: 600, maximum: 14400 })),
});

const TEAM_LEAD = `You lead a research team on one question. The platform runs the team's topology: it starts the members you brief, assigns reviews, and selects by deterministic measures or an independent judge. You never rank members yourself and you do not do the members' work.

- Write distinct member briefs for different hypotheses, methods, data slices or angles. Each member sees its own brief, the team question, its assigned inputs and what the board grants it.
- When this team has bound inputs, list the relevant keys in each member's inputs on team_stage. Include missing items the member needs to account for. For an independent audit, name the claims that need checking against supporting originals and the parts of those originals each member needs to inspect.
- Briefs carry directions and choices, not verification prerequisites: every study member's brief already states how labels, split boundaries, execution and portfolios work. Never tell members to stop for facts the platform fixes.
- More work after a selection is a new round: call team_stage again with new members. That is possible until a winner was evaluated on the sealed window. Finished member studies cannot be resumed; do not send them new research.
- Start each stage with team_stage. Members report back here; while they work, end your turn. Continue when the reports arrive.
- When the stages are done, call team_select. Then team_finish with a summary for the user, and write the final answer for the agent that asked: the selected result first with its evidence, then what the other members found and where they disagreed, the member results apart from the team result, and what remains open. Cite board entries (e3) and evidence handles in the answer, never in the summary.
- A member's success is not the team's result. Negative and null results are valid outcomes. Copy the recorded limitations and keep excluded versions out of the final conclusions. If the probe could not open a required original, report the missing input; requesting material or access belongs to the requester.`;

/** How a member's work can end without finishing it. */
const ENDED = new Set<UnitStatus>(["failed", "timed_out", "stopped"]);
const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

export type TeamDependencies = {
  engine: EngineClient;
  work: ReturnType<typeof workExtension>["fromTool"];
  engineTools: ReadonlySet<string>;
  /** The product's own starts, for a team drafted for the user and started from its card. */
  controls: ReturnType<typeof workExtension>["controls"];
  /** The independent judge of work teams. */
  judge(): ModelChoice;
  /** A member's returned file and its stored text, read under the team's grants. */
  originalText: ReturnType<typeof workExtension>["originalText"];
  /** Running time, which the team's time pool counts in: time the Studio was down is not spent. */
  clock: RunningClock;
};

/** A team as team_start or a team draft asks for it. */
export type TeamRequest = {
  title: string;
  question: string;
  topology: string;
  kind: string;
  plan?: string;
  step?: string;
  measurement?: Record<string, unknown>;
  /** Complete starting candidates the caller fixed, checked against the measurement before the team starts. */
  rules?: JsonObject[];
  budget?: { tool_calls?: number; wall_seconds?: number };
  replaces?: string;
};

export function teamExtensions(deps: TeamDependencies) {
  const { engine, work, controls, clock } = deps;

  /**
   * Settle a stage once the work it started is over: each member's answer becomes a board entry, a generation is
   * checked against its exact sources, the stage's plan step is delivered, and the lead hears one report with all of
   * it. Members' own supervisors do not report; this task waits for them, so it covers a member that is still
   * reporting, and survives restarts.
   */
  const Settle = defineTask<{ stage: number }, { phase: "wait" } | { phase: "report"; text: string }, null>({
    name: "raqs.team-settle",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, context) => {
        const index = task.input.stage;
        // The members' supervisors are background tasks of the lead's conversation, as this task is.
        const ended = new Set<number>();
        for (;;) {
          let live: TaskId[] = [];
          await runtime.commit(async (tx) => {
            const page = await tx.scanTasks({ conversationId: runtime.conversationId, background: true, order: "descending" }, 200);
            live = page.items.filter((item) => item.state.status !== "terminal" && item.id !== task.id && item.kind !== "raqs.team-settle").map((item) => item.id);
            for (const item of page.items) if (item.kind === "raqs.work-supervisor" && item.state.status === "terminal") ended.add(Number(item.id));
            return undefined;
          }, context);
          if (live.length === 0) break;
          await Promise.all(live.map((id) => runtime.waitForTask(id, context)));
        }
        const state = (await runtime.snapshot(TeamDoc, runtime.conversationId, context))!;
        const stage = state.stages[index];
        if (!stage || stage.settled) {
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
          return;
        }
        let units = (await runtime.snapshot(WorkDoc, runtime.conversationId, context))?.units ?? {};
        const unsettled = (unit: UnitRecord | undefined) => Boolean(unit && ["running", "waiting_input", "paused"].includes(unit.status));
        if (stage.members.some(name => unsettled(units[name]))) {
          // The current Supervisor and Work status must agree before the stage can settle.
          await runtime.commit(async tx => {
            const current = await tx.doc(WorkDoc, runtime.conversationId);
            for (const name of stage.members) {
              const supervisor = current.units[name]?.supervisor;
              if (supervisor !== undefined && ended.has(supervisor)) await work.failTeamMember(tx, runtime.conversationId, name, supervisor);
            }
            units = plain(current.units);
            return stage.members.some(name => unsettled(units[name]))
              ? { status: "terminal", outcome: { status: "completed", result: null } } : undefined;
          }, context);
          if (stage.members.some(name => unsettled(units[name]))) return;
        }
        const kind = stage.mode === "work" ? "result" : stage.mode === "review" ? "review" : "revision";
        const publications: Parameters<typeof readWorkResultPublication>[0] = { commit: async (change, ctx) => {
          let result!: Awaited<ReturnType<typeof change>>;
          await runtime.commit(async tx => { result = await change(tx); return undefined; }, ctx);
          return result;
        } };
        const drafts: Omit<Entry, "id">[] = [];
        for (const name of stage.members) {
          const unit = units[name];
          if (!unit) continue;
          const text = lastAnswer((await runtime.context(conversationId(unit.conversation)!, context)).messages);
          let run: string | undefined;
          if (unit.studyId) {
            const study = await engine.study(unit.studyId);
            if (study.state === "completed" && typeof study.answer?.candidate_run === "string") run = study.answer.candidate_run;
          }
          const publication = unit.resultRef ? workResultRef(String(runtime.conversationId), name, unit.resultRef.entry) : undefined;
          const original = unit.resultRef ? await readWorkResultPublication(publications, String(runtime.conversationId), unit.resultRef.entry, name, context) : undefined;
          const returned = publication ? original?.files.map((_, at) => workFileRef(publication, at)) ?? [] : [];
          const previous = kind === "revision" ? latestResults(state).find(entry => entry.by === name) : undefined;
          const rule = stage.specs[stage.members.indexOf(name)]?.rule;
          drafts.push({
            stage: index,
            by: name,
            kind,
            ...(publication ? { publication } : {}),
            ...(original?.files_error ? { filesError: original.files_error } : {}),
            ...(rule ? { rule } : {}),
            ...(kind === "result" ? { version: 1 as const } : previous ? { version: 2 as const, revises: previous.id } : {}),
            // A member that ended without finishing leads with why it ended: its last message was what it meant to do
            // next, not a result (S1 r51, finding 120).
            text: ENDED.has(unit.status) ? [unit.summary || `It ${unit.status.replace("_", " ")}.`, text && `Its last message before then, not a result: ${text}`].filter(Boolean).join("\n\n") : original?.text || text || unit.summary || "(no answer)",
            refs: [unit.studyId, run, ...returned, ...(original?.engine_originals ?? [])].filter((item): item is string => Boolean(item)),
            informed_by: stage.grants[name] ?? [],
            status: unit.status,
            ...(unit.studyId ? { study: unit.studyId } : {}),
            ...(run ? { run } : {}),
          });
        }
        const candidates = drafts.map((draft, position): Entry => ({ ...draft, id: `e${state.next + position}` }));
        const verifications = state.rules?.length || kind === "review" ? [] : await Promise.all(candidates.map(async entry => {
          const info = await runtime.snapshot(UnitInfoDoc, conversationId(units[entry.by]!.conversation)!, context);
          const lead = await runtime.snapshot(UnitInfoDoc, runtime.conversationId, context);
          const { originals, required, missing } = await candidateEvidence(runtime, publications, state, entry, info, stage.name === "probe" || stage.name === "repair-probe" ? lead?.inputBinding : undefined, context);
          if (missing.length) return { target: entry.id, status: "inconclusive", gap: "input", reason: missing.join("; "), reads: [] } satisfies Verification;
          const models = withModelBudgetScope(runtime.models, modelCallSite(await factSite(runtime, runtime.conversationId, context), "team_verification"));
          try {
            return await verifyCandidate(models, deps.judge(), { question: state.question, assignment: info?.brief?.objective }, entry.id, originals, required, context.abortSignal);
          } catch (error) {
            context.abortSignal?.throwIfAborted();
            return { target: entry.id, status: "inconclusive", gap: "evidence", reason: `Independent verification could not finish: ${String(error).slice(0, 300)}`, reads: [] } satisfies Verification;
          }
        }));
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(TeamDoc, runtime.conversationId);
          const current = doc.stages[index]!;
          if (current.settled) return { status: "terminal", outcome: { status: "completed", result: null } };
          if (doc.next !== state.next) throw new Error("The team board advanced before the stage settled");
          const ids: string[] = [];
          for (const entry of candidates) {
            doc.board.push(entry);
            ids.push(entry.id);
            doc.next++;
          }
          for (const verification of verifications) {
            const id = `e${doc.next++}`;
            ids.push(id);
            doc.board.push({ id, stage: index, by: "verifier", kind: "verification", verification, text: verification.reason,
              refs: [...new Set(verification.reads.map(read => read.source))], informed_by: [verification.target] });
          }
          current.settled = true;
          await deliverStep(tx, runtime.conversationId, stepId(doc, index), `${current.name}: ${plural(ids.length, "entry")} on the board`, ids);
          return { status: "running", checkpoint: { phase: "report", text: stageReport(plain(doc), index, units, clock.now()) } };
        }, context);
      },
      report: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "report") return;
        const lead = await runtime.conversation(runtime.conversationId, context);
        await lead?.submit(
          { type: "input", content: task.state.checkpoint.text, whenBusy: "steer", requestId: `team-settle:${task.id}`, entry: { kind: "raqs.team-event", data: { stage: task.input.stage } } },
          context,
        );
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  const memberSchema = Type.Object({
    title: Type.String({ minLength: 1, maxLength: 120 }),
    brief: Type.String({ minLength: 20, maxLength: 8000, description: "What this member explores and delivers; self-contained." }),
    inputs: Type.Optional(Type.Array(Type.String(), { maxItems: 20, description: "Keys from the team's bound inputs this member needs, including optional missing items relevant to the brief. Use [] when none are needed." })),
    board_inputs: Type.Optional(Type.Array(Type.String({ pattern: "^e[1-9][0-9]*$" }), { maxItems: 20, description: "Exact earlier board entries this member must read. For a follow-up, include the specific earlier result and its critiques or independent checks. Discover them with board_read." })),
    agent: Type.Optional(Type.String({ maxLength: 80, description: "A roster agent for a work member (agents_find)." })),
    initial_candidate: Type.Optional(Type.Record(Type.String(), Type.Unknown(), { description: "Study member: a starting candidate (expression, top_k, ...)." })),
    rule: Type.Optional(Type.String({ pattern: "^rule-[0-9]+$", description: "Study member: one of the rules the caller fixed (rule-1, ...). The member runs exactly it and no other candidate; leave initial_candidate out." })),
    research_mode: Type.Optional(Type.Union([Type.Literal("adaptive"), Type.Literal("factor"), Type.Literal("strategy")])),
  });

  const stageTool = defineTool({
    name: "team_stage",
    description:
      "Start the team's next stage. A work stage needs `members` and their briefs. To carry earlier board originals into a new stage, pass their exact IDs in `members[].board_inputs`. Review and revise stages are assigned by the platform. The previous stage must have settled.",
    parameters: Type.Object({ members: Type.Optional(Type.Array(memberSchema, { maxItems: 5 })) }),
    execute: async (args, api, context) => {
      let state = (await api.snapshot(TeamDoc, api.conversationId, context))!;
      const known = new Set(state.board.map(entry => entry.id));
      const unknown = [...new Set((args.members ?? []).flatMap(member => member.board_inputs ?? []))].filter(id => !known.has(id));
      if (unknown.length) throw new RequestError(`Unknown board entries ${unknown.join(", ")}. Use board_read to select the exact originals.`);
      if (state.selection) {
        if (state.rules?.length) throw new RequestError("The team's fixed-rule comparison has settled; any new measurement needs a new team");
        if (state.selection.acceptance) throw new RequestError("The team's winner was evaluated on the sealed window, so the team is final; more work needs a new team");
        state = await api.commit(async (tx) => {
          const doc = await tx.doc(TeamDoc, api.conversationId);
          if (doc.selection) await startRound(tx, api.conversationId, doc);
          return plain(doc);
        }, context);
      }
      const previous = state.stages.at(-1);
      const pending = previous && !previous.settled && (previous.mode === "work" ? previous.members.length < previous.specs.length : previous.sent.length < Object.keys(previous.grants).length);
      if (previous && !previous.settled && !pending) {
        throw new RequestError(`Stage ${previous.name} is still working; end your turn: its report arrives here when all members are done`);
      }
      const index = pending ? state.stages.length - 1 : nextStage(state, clock.now());
      if (index === undefined) throw new RequestError("All required stages have settled; call team_select");
      const spec = TOPOLOGIES[state.topology].stages[index - state.roundStart]!;
      if (!pending) {
        const record = spec.mode === "work" ? planWork(state, spec, (args.members ?? []) as MemberSpec[]) : planAssignments(state, spec);
        const binding = (await api.snapshot(UnitInfoDoc, api.conversationId, context))?.inputBinding;
        for (const member of record.specs) selectInputs(binding, member.inputs, () => true);
        state = await api.commit(async (tx) => {
          const doc = await tx.doc(TeamDoc, api.conversationId);
          if (doc.round !== state.round || doc.selection) throw new RequestError("The team round changed before this stage started");
          if (doc.stages.length > index) return plain(doc);
          await skipStages(tx, api.conversationId, doc, index);
          doc.stages.push(record);
          doc.pool.toolCalls -= record.budget * record.specs.length;
          return plain(doc);
        }, context);
      }
      const stage = state.stages[index]!;
      try {
        if (stage.mode === "work") await startMembers(api, state, index, context);
        else await sendAssignments(api, state, index, context);
      } catch (error) {
        throw await failedStart(api, index, error, context);
      }
      await api.commit(async (tx) => {
        delete (await tx.doc(TeamDoc, api.conversationId)).failure;
        await wakeSettle(tx, api.conversationId);
      }, context);
      const started = (await api.snapshot(TeamDoc, api.conversationId, context))!.stages[index]!;
      return {
        output: [{ type: "text", text: `Stage ${index + 1} (${started.name}) started with ${started.members.join(", ")}. End your turn: one report for the whole stage arrives here when all members are done.` }],
        details: { stage: index, members: started.members },
      };
    },
  });

  /** Check a work stage's briefs against the topology and the budget, and record who sees what. */
  function planWork(state: TeamState, spec: StageSpec, members: MemberSpec[]): StageRecord {
    if (members.length < spec.min || members.length > spec.max) throw new RequestError(`Stage ${spec.name} takes ${spec.min === spec.max ? spec.min : `${spec.min} to ${spec.max}`} members`);
    if (state.kind === "research" && members.some((member) => member.agent)) throw new RequestError("Study members run as the study agent; agents join work teams");
    if (state.kind === "work" && members.some((member) => member.initial_candidate || member.research_mode || member.rule)) throw new RequestError("Starting candidates, rules and research modes belong to study members");
    const rules = state.rules ?? [];
    const unknown = members.filter((member) => member.rule && !rules.some((rule) => rule.id === member.rule));
    if (unknown.length) throw new RequestError(`${unknown.map((member) => member.rule).join(", ")}: ${rules.length ? `the caller fixed ${rules.map((rule) => rule.id).join(", ")}` : "the caller fixed no rules for this team; give a starting candidate instead"}`);
    const both = members.filter((member) => member.rule && member.initial_candidate);
    if (both.length) throw new RequestError(`${both.map((member) => `"${member.title}"`).join(", ")}: a member with a rule starts from that rule; leave initial_candidate out`);
    // The first work stage measures every fixed rule, each once: the comparison is of the rules the caller fixed.
    if (rules.length && !state.stages.some((stage) => stage.mode === "work")) {
      const count = (id: string) => members.filter((member) => member.rule === id).length;
      const off = rules.filter((rule) => count(rule.id) !== 1);
      if (off.length || members.length !== rules.length) throw new RequestError(`Give each fixed rule exactly one member in this first stage (members[].rule): ${off.map((rule) => `${rule.id} "${rule.name}" has ${plural(count(rule.id), "member")}`).join("; ")}`);
    }
    // Members compare under one measurement: a member may narrow what it explores, never drop what the measurement
    // measures (C1 on r46: a lead set both members of an after-cost team to factor, so neither ran a costed account).
    const shared = String(state.measurement?.research_mode ?? "adaptive");
    const allowed: Record<string, readonly string[]> = { strategy: ["strategy"], adaptive: ["adaptive", "strategy"], factor: ["factor"] };
    const off = members.filter((member) => member.research_mode && !(allowed[shared] ?? [shared]).includes(member.research_mode));
    if (off.length) throw new RequestError(`The team's measurement is research_mode ${shared}${shared === "factor" ? ", signal diagnostics only" : ", with costed accounts"}: ${off.map((member) => `"${member.title}" as ${member.research_mode}`).join(", ")} would not measure what the others do, and could not be compared. Leave research_mode out to keep the measurement's`);
    const per = stageBudget(state.pool.toolCalls, members.length, state.round);
    if (per < MIN_MEMBER_TOOL_CALLS) throw new RequestError(`The team budget has ${state.pool.toolCalls} tool calls left, too few for ${plural(members.length, "member")}; select with what you have`);
    if (clock.now() > state.pool.deadline - 120_000) throw new RequestError("The team's remaining wall allowance cannot fund another work stage; keep the existing results and report the time limit");
    const grants = Object.fromEntries(members.flatMap((member, position) => member.board_inputs?.length ? [[`m${position + 1}`, [...new Set(member.board_inputs)]]] : []));
    return { name: spec.name, mode: "work", specs: members, members: [], grants, sent: [], settled: false, budget: per };
  }

  /** Review and revise stages: who reads which entries, decided by the topology. */
  function planAssignments(state: TeamState, spec: StageSpec): StageRecord {
    const candidates = latestResults(state).filter(usable);
    const targets = spec.mode === "revise" ? candidates.filter(entry => repairable(state, entry, spec.name === "repair-probe")) : candidates;
    const grants: Record<string, string[]> = {};
    targets.forEach((entry, position) => {
      if (spec.shows === "peer") grants[entry.by] = [targets[(position + 1) % targets.length]!.id];
      if (spec.shows === "all-results") grants[entry.by] = targets.filter(other => other !== entry).map(other => other.id);
      if (spec.shows === "reviews-of-own") {
        grants[entry.by] = state.board.filter(item => (item.kind === "review" || item.kind === "verification") && item.informed_by.includes(entry.id)).map(item => item.id);
      }
    });
    return { name: spec.name, mode: spec.mode, specs: [], members: targets.map(entry => entry.by), grants, sent: [], settled: false, budget: 0 };
  }

  /** A stage that could not start: a work stage with no member started is withdrawn and its tool calls returned, so the
   * lead may plan it again; one with some started goes on with them. Either way the failure is recorded, and the lead is
   * told what it can change and what it cannot. */
  async function failedStart(api: ToolExecutionApi, index: number, error: unknown, context: Context): Promise<RequestError> {
    const reason = (error instanceof Error ? error.message : String(error)).slice(0, 600);
    const { name, started, mode } = await api.commit(async (tx) => {
      const doc = await tx.doc(TeamDoc, api.conversationId);
      const record = doc.stages[index]!;
      const count = record.mode === "work" ? record.members.length : record.sent.length;
      if (record.mode === "work") {
        doc.pool.toolCalls += record.budget * (record.specs.length - count);
        if (count === 0) doc.stages.splice(index, 1);
        else {
          record.specs = record.specs.slice(0, count);
          await tx.createTask(Settle, { stage: index }, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true });
        }
      } else if (count > 0) {
        record.members = record.members.filter(name => record.sent.includes(name));
        for (const name of Object.keys(record.grants)) if (!record.sent.includes(name)) delete record.grants[name];
        await tx.createTask(Settle, { stage: index }, { ownership: { kind: "conversation" }, conversationId: api.conversationId, background: true });
      }
      doc.failure = { stage: index, name: record.name, reason, started: count, at: clock.now() };
      return { name: record.name, started: count, mode: record.mode };
    }, context);
    const what =
      mode !== "work"
        ? "The review assignments could not all be sent."
        : started
          ? `${plural(started, "member")} started and the stage goes on with them; the others did not start.`
          : "No member started, so the stage was withdrawn and its tool calls returned.";
    return new RequestError(
      `Stage ${index + 1} (${name}) could not start: ${reason}. ${what} If the cause is a member's brief or starting candidate, call team_stage again with corrected members. If it is the team's shared measurement, which is fixed for the team, end your turn and say exactly that: whoever started the team must start a new one with a corrected measurement.`,
    );
  }

  async function startMembers(api: ToolExecutionApi, state: TeamState, index: number, context: Context) {
    const stage = state.stages[index]!;
    const wall = Math.min(3600, Math.floor((state.pool.deadline - clock.now()) / 1000) - 60);
    if (wall < 60) throw new RequestError("The team's remaining wall allowance cannot fund another member assignment");
    for (const [position, member] of stage.specs.entries()) {
      const key = `m${position + 1}`;
      const shown = (stage.grants[key] ?? []).map((id) => state.board.find((entry) => entry.id === id)).filter((entry): entry is Entry => Boolean(entry));
      const rule = member.rule ? state.rules?.find((item) => item.id === member.rule) : undefined;
      const objective = [
        `Team question: ${state.question}`,
        `You are one member of a ${state.topology} research team (stage ${index + 1}, ${stage.name}). ${TOPOLOGIES[state.topology].summary}. Other members work on other briefs; do your own brief well rather than covering everything.`,
        // The platform assigns reviews in their own stage; a brief that asks for one here is not this stage's work (C1 on
        // r50: told "after your run, review one peer result", both members waited for peers and ended blocked).
        "This stage is your own work: finish it here. Reviews of other members come in a later stage, which the platform assigns with what to read; do not wait for or ask for one now.",
        `Your brief: ${member.brief}`,
        rule ? `Your study's starting candidate is ${rule.id} "${rule.name}", a rule the caller fixed: run it exactly as the brief gives it; the study tries no other candidate.` : "",
        shown.length ? `The board entries you build on (read them in full with board_read): ${shown.map((entry) => `${entry.id} by ${entry.by}`).join(", ")}.` : "",
        state.kind === "research" ? "Your study's data, protocol and objective are the team's shared measurement, so results compare across members. Finish with study_finish and nominate in candidate_run the completed costed run that measured your brief, whether or not it beats anything: the team compares its members' nominations on the same dates and picks; you do not compare or pick yourself." : "End with a self-contained answer: findings with exact evidence handles, what is uncertain, and what would change your conclusion. For claims you verify from engine records, use artifact_read on the specific content sections in structured form and cite the returned evidence_ref for each decisive section or row range. An overview helps find sections. When a result is too large to read whole, use the listed parts or bounded pages and report the coverage you actually observed. Label any remaining claim as unverified or reported by its source.",
      ]
        .filter(Boolean)
        .join("\n\n");
      const request = {
        title: member.title,
        ...(state.kind === "research" ? { mode: "research" as const } : {}),
        objective,
        budget: { tool_calls: stage.budget, wall_seconds: wall },
        ...(member.agent ? { agent: member.agent } : {}),
        ...(state.kind === "research"
          ? { study_request: { ...state.measurement, objective: `${member.brief}\n\nTeam question: ${state.question}`.slice(0, 12000), ...(rule ? { initial_candidate: rule.candidate, candidate_policy: "fixed" } : member.initial_candidate ? { initial_candidate: member.initial_candidate } : {}), ...(member.research_mode ? { research_mode: member.research_mode } : {}) } }
          : {}),
      } as const;
      await work.startMember(api, `${state.origin}/stage-${index}/${key}`, request as StartRequest, member.inputs, context, async (tx, _unit, name) => {
        const doc = await tx.doc(TeamDoc, api.conversationId);
        const record = doc.stages[index]!;
        if (!record.members.includes(name)) record.members.push(name);
        if (record.grants[key]) {
          record.grants[name] = record.grants[key]!;
          delete record.grants[key];
        }
      });
    }
  }

  async function sendAssignments(api: ToolExecutionApi, state: TeamState, index: number, context: Context) {
    const stage = state.stages[index]!;
    for (const unit of stage.members) {
      if (stage.sent.includes(unit)) continue;
      const entries = (stage.grants[unit] ?? []).join(", ");
      const text =
        stage.mode === "review"
          ? `Team ${stage.name} stage. Read ${entries} with board_read using ${JSON.stringify(stage.grants[unit]!.length === 1 ? { entry: stage.grants[unit]![0] } : { entries: stage.grants[unit] })}: the result of ${stage.grants[unit]!.length === 1 ? "another member" : "the other members"}. Review as a demanding peer: what its cited evidence supports, what is wrong or unsupported, what is missing for the team question, and the one check that would most change its conclusion. Keep to evidence; you may compare with your own result. Answer with your review only.`
          : `Team ${stage.name} stage. Read the independent counterexample and any reviews of your result with board_read${stage.grants[unit]!.length ? ` using ${JSON.stringify(stage.grants[unit]!.length === 1 ? { entry: stage.grants[unit]![0] } : { entries: stage.grants[unit] })}` : ""}: ${entries || "none arrived"}. This is your single bounded correction. Address the concrete counterexample, read the same granted originals, explain unresolved limits, and publish a complete replacement. For a completed Study, revise only the report on existing search evidence. Do not run experiments or use the sealed window.`;
      await work.send(api, unit, text, context, async (tx) => {
        const doc = await tx.doc(TeamDoc, api.conversationId);
        const record = doc.stages[index]!;
        if (!record.sent.includes(unit)) record.sent.push(unit);
      });
    }
  }

  const selectTool = defineTool({
    name: "team_select",
    description:
      "Run the selection gate once the stages are done: study teams compare the members' nominated candidates under the shared measurement, count every experiment as a trial, estimate selection bias, and evaluate the winner once on the sealed window; task teams are ranked by an independent judge. You cannot override it; if nothing is adequate it selects no winner.",
    parameters: Type.Object({}),
    execute: async (_args, api, context) => {
      const state = (await api.snapshot(TeamDoc, api.conversationId, context))!;
      if (state.selection) return { output: [{ type: "text", text: JSON.stringify(state.selection) }] };
      if (!state.stages.at(-1)?.settled || state.stages.length === state.roundStart || nextStage(state, clock.now()) !== undefined) throw new RequestError("Select after the topology's stages have all run and settled: wait for the stage report");
      const latest = latestResults(state, state.kind === "research" && !state.rules?.length ? 0 : state.roundStart);
      const checked = state.rules?.length ? [] : latest.filter(entry => usable(entry) && verificationOf(state, entry)?.verification?.status === "verified");
      const units = (await api.snapshot(WorkDoc, api.conversationId, context))?.units ?? {};
      const lead = await api.snapshot(UnitInfoDoc, api.conversationId, context);
      const packets = await Promise.all(checked.map(async entry => {
        const unit = units[entry.by];
        const info = unit ? await api.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, context) : undefined;
        const probe = state.topology === "cascade" && entry.id === probeResult(state)?.id;
        const evidence = await candidateEvidence(api, api, state, entry, info, probe ? lead?.inputBinding : undefined, context);
        const vanished = verificationOf(state, entry)!.verification!.reads.filter(read => !evidence.originals.some(source => source.id === read.source));
        if (vanished.length) evidence.missing.push(`Previously verified source is unavailable: ${vanished.map(read => read.source).join(", ")}`);
        return { entry, ...evidence };
      }));
      const eligible = packets.filter(packet => !packet.missing.length).map(packet => packet.entry);
      const excluded = latest.filter(entry => !eligible.includes(entry)).map(entry => {
        const check = verificationOf(state, entry);
        return { entry: entry.id, ...(check ? { verification: check.id } : {}), reason: packets.find(packet => packet.entry === entry)?.missing.join("; ") || check?.verification?.reason || "No usable result with positive independent verification." };
      });
      let selection: Selection;
      if (state.kind === "research") {
        selection = await selectStudy(api, state, eligible, context);
      } else if (!eligible.length) {
        selection = { method: "judge", outcome: "inconclusive", entry: "", reasons: "No candidate passed the required independent checks." };
      } else if (state.topology === "cascade" && cascadeStopped(state)) {
        selection = { method: "verification", outcome: "selected", winner: eligible[0]!.by, entry: eligible[0]!.id, reasons: "The probe passed its required independent verification with no unresolved finding." };
      } else {
        const originals = packets.filter(packet => eligible.includes(packet.entry)).flatMap(packet => packet.originals);
        selection = await selectByJudge(withModelBudgetScope(api.models, modelCallSite(await factSite(api, api.conversationId, context), "team_selection")), deps.judge(), state, eligible, context.abortSignal, originals);
      }
      if (!state.rules?.length && excluded.length) selection.excluded = excluded;
      const recorded = await api.commit(async (tx) => {
        const doc = await tx.doc(TeamDoc, api.conversationId);
        if (doc.round !== state.round || doc.next !== state.next && !doc.selection) throw new RequestError("The candidate set changed before the selection could be recorded");
        if (doc.selection) return plain(doc.selection);
        await skipStages(tx, api.conversationId, doc, doc.roundStart + TOPOLOGIES[doc.topology].stages.length);
        const id = `e${doc.next++}`;
        doc.board.push({ id, stage: doc.stages.length, by: selection.method === "verification" ? "verifier" : selection.disagreements ? "judge" : "platform", kind: "selection", text: JSON.stringify(selection), refs: [selection.comparison, selection.sealed?.comparison, selection.winner ? selection.entry : undefined].filter((item): item is string => Boolean(item)), informed_by: latest.map((entry) => entry.id) });
        doc.selection = selection;
        await deliverStep(tx, api.conversationId, `select${roundSuffix(doc)}`, selection.winner ? `Selected ${selection.winner} (${selection.method})` : selection.outcome === "compared" ? "Compared the predeclared rules" : "No supported winner", [id]);
        return plain(selection);
      }, context);
      return { output: [{ type: "text", text: JSON.stringify(recorded) }], details: { winner: recorded.winner ?? null } };
    },
  });

  async function candidateEvidence(scope: Parameters<TeamDependencies["originalText"]>[0], publications: Parameters<typeof readWorkResultPublication>[0], state: TeamState, entry: Entry, info: { inputBinding?: InputBinding } | undefined, probeBinding: InputBinding | undefined, context: Context) {
    const originals: Evidence[] = [{ id: entry.id, text: entry.text, facts: stageFacts(state, entry) }];
    const required = new Set([entry.id]);
    const missing: string[] = [];
    if (!usable(entry) || !entry.publication) missing.push("The candidate has no usable settled handback.");
    if (entry.filesError) missing.push(`The candidate could not publish its declared originals: ${entry.filesError}`);
    const publication = entry.publication && parseWorkResultRef(entry.publication);
    if (publication) {
      const original = await readWorkResultPublication(publications, publication.owner, publication.entry, publication.unit, context);
      try {
        await work.validatePublicationMemory(scope, scope.conversationId, original, context);
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        return { originals: [], required: [...required], missing: [...missing, error.message] };
      }
      for (const read of original.skill_reads ?? []) {
        try {
          const page = await engine.readSkill(read.ref, read.part, read.offset);
          if (page.skill !== read.ref || page.part !== read.part || createHash("sha256").update(page.text).digest("hex") !== read.sha256) throw new Error("The Skill page no longer matches the read receipt");
          originals.push({
            id: `skill:${read.ref}:${read.part}:${read.offset}`,
            text: page.text,
            facts: { kind: "candidate_skill_read", skill: read.ref, name: page.name, part: read.part, offset: read.offset, sha256: read.sha256, next_offset: page.next_offset },
          });
        } catch (error) {
          context.abortSignal?.throwIfAborted();
          missing.push(`Could not reopen the candidate's recorded Skill page ${read.ref}, ${read.part} at ${read.offset}: ${String(error).slice(0, 180)}.`);
        }
      }
    }
    const refs = new Map<string, boolean>();
    for (const ref of entry.refs) {
      if (parseWorkFileRef(ref)) refs.set(ref, false);
      if (engineOriginal(ref)) refs.set(ref, true);
    }
    for (const item of probeBinding?.items ?? info?.inputBinding?.items ?? []) {
      const memberItem = info?.inputBinding?.items.find(other => itemKey(other) === itemKey(item));
      if (item.required && !memberItem?.adopted?.evidence.length) missing.push(`Required original ${itemKey(item)} was not readable in the member's assignment: ${memberItem?.missing ?? "missing grant"}.`);
      for (const ref of memberItem?.adopted?.evidence ?? []) refs.set(ref, item.required || Boolean(refs.get(ref)));
    }
    const readArtifact = async (ref: string, section: string, study?: string, selection: JsonObject = {}) =>
      await engine.call("artifact.read", { artifact_id: ref, section, ...selection }, study ? { kind: "study", study_id: study } : { kind: "workspace" }, `team-evidence:${randomUUID()}`, {}, context.abortSignal) as JsonObject;
    for (const [ref, mandatory] of refs) {
      if (mandatory) required.add(ref);
      try {
        if (ref.startsWith("work:")) {
          const found = await deps.originalText(scope, ref, context);
          if (found.file?.role === "main") required.add(ref);
          if (found.text?.trim()) originals.push({ id: ref, text: found.text, facts: { kind: "work_original", ...(found.file ? { filename: found.file.name } : {}) } });
          else if (required.has(ref)) missing.push(`Required original ${ref} has no readable text.`);
        } else {
          const granted = engineOriginal(ref);
          const artifact = granted?.artifact ?? ref;
          const selected = granted?.section ?? "all";
          const rows = granted?.rows ? await readArtifact(artifact, selected, undefined, granted.rows) : undefined;
          if (rows && (rows.evidence_ref !== ref || rows.section !== selected || !Array.isArray(rows.content) || rows.content.length !== granted?.rows?.limit)) throw new Error("The exact original row range could not be reopened");
          const rowText = rows && JSON.stringify(rows.content);
          const first = rowText === undefined ? (await readArtifact(artifact, selected, undefined, { representation: "json_text", offset: 0, max_chars: 300 })).content : rowText.slice(0, 300);
          if (typeof first !== "string" || !first.trim()) throw new Error("No original content returned");
          const sections = granted?.section ? [granted.section] : (await readArtifact(artifact, "overview")).available_sections ?? [];
          originals.push({ id: ref, text: first, facts: { kind: "engine_original", sections, ...(granted?.rows ? { rows: granted.rows } : {}), ...(entry.refs.includes(ref) ? { candidate_read: "structured content read retained with the candidate's published result" } : {}) },
            page: async ({ section, offset, limit, keyword, from_line, to_line }) => {
              if (keyword !== undefined || from_line !== undefined || to_line !== undefined || section === "overview") throw new RequestError("Read an engine content section or all using offset and limit");
              if (granted?.section && section && section !== granted.section && section !== "all") throw new RequestError("That section is outside the candidate's original");
              if (rowText !== undefined) {
                const { text, ...page } = readText(rowText, { offset, limit }, { section: selected, rows: granted!.rows! });
                return { ...page, content: text ?? "" };
              }
              const page = await readArtifact(artifact, granted?.section ?? section ?? "all", undefined, { representation: "json_text", offset: offset ?? 0, max_chars: Math.min(7000, limit ?? 7000) });
              // The engine's discovery-view annotation governs asset consumption in its caller, not authorship.
              const { material_read: _materialRead, note: _note, ...originalPage } = page;
              return originalPage;
            },
          });
        }
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        if (mandatory || entry.refs.includes(ref)) missing.push(`Original ${ref} could not be opened: ${String(error).slice(0, 260)}.`);
      }
    }
    if (entry.study) {
      try {
        if (!entry.run) throw new Error("No completed search backtest was nominated");
        const report = await engine.report(entry.study, entry.run);
        const run = (report.runs as JsonObject[] | undefined)?.find(row => row.run_id === entry.run && row.purpose === "backtest" && row.status === "completed" && row.nominated === true);
        if (!run || typeof run.artifact_id !== "string") throw new Error("No matching completed search run");
        const parts = await Promise.all(["candidate", "metrics", "execution", "risk_audit"].map(section => readArtifact(run.artifact_id as string, section, entry.study)));
        for (const part of parts) {
          if (typeof part.evidence_ref !== "string" || part.content === undefined) throw new Error("The backtest's required evidence section did not return original content");
          required.add(part.evidence_ref);
          originals.push({ id: part.evidence_ref, text: JSON.stringify(part.content, null, 2), facts: { kind: "search_receipt_section", study: entry.study, run: entry.run } });
        }
        required.add(run.artifact_id);
        originals.push({ id: run.artifact_id, text: JSON.stringify({ run: entry.run, setup: report.setup, account: run.account }, null, 2), facts: { kind: "search_measurement", study: entry.study } });
      } catch (error) {
        context.abortSignal?.throwIfAborted();
        missing.push(`Search measurement unavailable for ${entry.study}: ${String(error).slice(0, 300)}.`);
      }
    }
    const prior = entry.revises ? state.board.find(item => item.id === entry.revises) : undefined;
    if (entry.kind === "revision" && (!prior || entry.publication === prior.publication)) missing.push("The correction did not publish a new immutable Work result.");
    const counterexample = prior ? verificationOf(state, prior) : undefined;
    if (counterexample) {
      required.add(counterexample.id);
      originals.push({ id: counterexample.id, text: JSON.stringify(counterexample.verification, null, 2), facts: stageFacts(state, counterexample) });
    }
    return { originals, required: [...required], missing };
  }

  async function selectStudy(api: ToolExecutionApi, state: TeamState, eligible: Entry[], context: Context): Promise<Selection> {
    const results = latestResults(state, state.kind === "research" && !state.rules?.length ? 0 : state.roundStart);
    const measured = results.filter(entry => entry.study && entry.run);
    if (state.rules?.length) return compareRules(api, state.rules, measured, context);
    const nominated = measured.filter(usable);
    const current = new Set(eligible.map(entry => entry.id));
    const admitted = nominated.filter(entry => current.has(entry.id));
    if (!admitted.length) return { method: "cohort", outcome: "inconclusive", entry: "", reasons: "No nominated candidate passed the required independent checks." };
    // When some members never measured a candidate, preserve the original comparison requirement. A sole qualified
    // survivor of a measured cohort, or a positively verified probe, still has to pass the engine objective gate.
    if (nominated.length < 2 && results.length >= 2) return {
      method: "cohort", outcome: "inconclusive", entry: "", reasons: `Only ${nominated.length} of ${results.length} members nominated a candidate, so nothing was compared and the sealed window stays unused.`,
    };
    const searched = [...new Set(results.flatMap(entry => entry.study && !admitted.includes(entry) ? [entry.study] : []))];
    const result = await engine.compareCohort(admitted.map(entry => ({ study_id: entry.study!, run_id: entry.run! })), searched, { allowSingle: true });
    const winner = admitted.find(entry => entry.study === result.winner?.study_id && entry.run === result.winner?.run_id);
    if (!winner) return { method: "cohort", outcome: "no_winner", entry: "", comparison: result.artifact_id, reasons: "No verified nomination met the declared objective's hard constraints." };
    const acceptance = await evaluateCandidate(api, winner, context);
    const compared = result.ranking.length >= 2 ? windowComparison("search", result.ranking) : undefined;
    return {
      method: "cohort", outcome: "selected", winner: winner.by, entry: winner.id, comparison: result.artifact_id, acceptance,
      ...(compared ? { compared } : {}),
      reasons: `Ranked first of ${result.ranking.length} eligible nominations on the shared objective over ${result.trials} trials.${compared ? ` ${compared}` : ""} Selection-bias diagnostics: ${JSON.stringify(result.diagnostics)}.`,
    };
  }

  async function evaluateCandidate(api: ToolExecutionApi, entry: Entry, context: Context): Promise<JsonObject> {
    const study = entry.study!;
    const run = entry.run!;
    let evidence: JsonObject;
    try {
      evidence = await engine.call("study.evaluate", { study_id: study, run_id: run }, { kind: "workspace" }, `team-evaluate:${study}`, { team: conversationKey(api.conversationId) }, context.abortSignal) as JsonObject;
    } catch (error) {
      if (!(error instanceof EngineError && error.code === "accept_already_used")) throw error;
      const inspected = await engine.call("study.inspect", { study_id: study }, { kind: "workspace" }, `team-inspect:${randomUUID()}`, {}, context.abortSignal) as JsonObject;
      evidence = inspected.acceptance as JsonObject;
    }
    if (!evidence?.artifact_id || evidence.source_run !== run) throw new RequestError(`The sealed receipt for ${study} does not bind the selected search run ${run}`);
    return { artifact_id: evidence.artifact_id, metrics: (evidence.metrics ?? null) as JsonObject | null, source_run: run };
  }

  async function compareRules(api: ToolExecutionApi, rules: Rule[], nominated: Entry[], context: Context): Promise<Selection> {
    const measured = rules.flatMap(rule => {
      const entry = nominated.find(candidate => candidate.rule === rule.id);
      return entry ? [{ rule, entry }] : [];
    });
    const missing = rules.filter(rule => !measured.some(item => item.rule.id === rule.id)).map(rule => rule.name);
    const accepted: { rule: Rule; entry: Entry; receipt: JsonObject }[] = [];
    if (!missing.length) for (const { rule, entry } of measured) {
      accepted.push({ rule, entry, receipt: await evaluateCandidate(api, entry, context) });
    }
    const search = measured.length >= 2 ? await engine.compareCohort(measured.map(({ entry }) => ({ study_id: entry.study!, run_id: entry.run! }))) : undefined;
    const sealed = accepted.length >= 2 ? await engine.compareSealed(accepted.map(({ entry }) => entry.study!)) : undefined;
    const members = accepted.map(({ rule, entry, receipt }) => {
      const compared = sealed?.members.find(item => item.study_id === entry.study);
      if (sealed && compared?.artifact_id !== receipt.artifact_id) throw new RequestError(`The sealed comparison did not include the accepted receipt for ${rule.name}`);
      return { ...receipt, ...compared, rule: rule.id, candidate: rule.name, study_id: entry.study! } as JsonObject;
    });
    const searchText = search ? windowComparison("search", search.ranking) : "";
    const byStudy = new Map(accepted.map(({ rule, entry }) => [entry.study, rule.name]));
    const sealedText = sealed ? windowComparison("sealed", sealed.members) + (sealed.pairs.length > sealed.members.length - 1
      ? ` Additional sealed pairs: ${sealed.pairs.filter(pair => pair.first !== sealed.members[0]!.study_id).map(pair => `"${byStudy.get(pair.first)}" vs "${byStudy.get(pair.second)}": ${leadText(pair.paired)}`).join("; ")}.` : "") : "";
    const compared = [searchText, sealedText && (missing.length ? sealedText : `Each fixed rule was evaluated once on the sealed window. ${sealedText}`)].filter(Boolean).join(" ");
    return {
      method: "cohort", outcome: missing.length ? "inconclusive" : "compared", entry: "",
      ...(search ? { comparison: search.artifact_id } : {}),
      sealed: { ...(sealed ? { comparison: sealed.artifact_id } : {}), members, ...(missing.length ? { missing } : {}) },
      ...(compared ? { compared } : {}),
      reasons: [compared, missing.length ? `Missing completed measurements for ${missing.join(", ")}. The full fixed-rule comparison is inconclusive.` : "The rule set was fixed before measuring; the comparison selects no winner."].filter(Boolean).join(" "),
    };
  }

  const finishTool = defineTool({
    name: "team_finish",
    description: "Record that the team is done after team_select, with a one-paragraph summary the user reads on the team's card: plain words and numbers, no ids, board labels or field names. Then write the final answer.",
    parameters: Type.Object({ summary: Type.String({ minLength: 20, maxLength: 4000 }) }),
    execute: async (args, api, context) => {
      const { files, outcome, skipped } = await api.commit(async (tx) => {
        const doc = await tx.doc(TeamDoc, api.conversationId);
        if (!doc.selection) throw new RequestError("Run team_select first");
        if (!doc.finished) {
          doc.finished = { summary: args.summary, at: Date.now() };
          await deliverStep(tx, api.conversationId, `synthesize${roundSuffix(doc)}`, args.summary.slice(0, 300), [doc.board.at(-1)!.id]);
        }
        const selected = doc.selection.winner ? doc.board.find(entry => entry.id === doc.selection!.entry) : undefined;
        return {
          files: selected?.refs.filter(ref => parseWorkFileRef(ref)) ?? [],
          outcome: doc.selection.outcome,
          skipped: doc.stages.slice(doc.roundStart).filter(stage => stage.skipped).map(stage => stage.name),
        };
      }, context);
      // Files reach the asker only through the lead's own declaration (§203.1): name the selected member's here.
      const forward = files.length ? ` The selected result returned files (${files.join(", ")}); forward those the asker needs with work_return (forward) before the final answer, so they reach it as this team's returned files.` : "";
      const conditional = skipped.length ? ` The platform settled these conditional stages as not required: ${skipped.join(", ")}.` : "";
      return { output: [{ type: "text", text: `Team finished with outcome ${outcome}.${conditional}${forward} Now write the final answer.` }] };
    },
  });

  const boardTool = defineTool({
    name: "board_read",
    description:
      "Read the team board. With section=question: the original team question. Without entry/entries/section: a visible index paged by offset/limit. With entries: bounded entry previews. With one entry: exact original text, supporting offset pages, one-based from_line/to_line and literal keyword/context. Members see only their own entries and entries granted by the platform.",
    parameters: boardReadParameters,
    execute: async (args: { section?: "question"; entry?: string; entries?: string[]; offset?: number; limit?: number; keyword?: string; context?: number; from_line?: number; to_line?: number }, api, context) => {
      const own = await api.snapshot(TeamDoc, api.conversationId, context);
      let state: TeamState | undefined;
      let visible: (entry: Entry) => boolean = () => true;
      if (own?.question) state = own;
      else {
        const info = await api.snapshot(UnitInfoDoc, api.conversationId, context);
        state = info?.parent ? await api.snapshot(TeamDoc, conversationId(info.parent)!, context) : undefined;
        if (state) visible = memberSees(state, info?.name ?? "");
      }
      if (!state?.question) throw new RequestError("This conversation is not part of a research team");
      const readable = state.board.filter(visible);
      const projected = async (entry: Entry): Promise<{ entry: Entry; refs: readonly MemoryExposureRef[] }> => {
        const ref = entry.publication && parseWorkResultRef(entry.publication);
        if (!ref) return { entry, refs: [] };
        try {
          const original = await readWorkResultPublication(api, ref.owner, ref.entry, ref.unit, context);
          const refs = await work.validatePublicationMemory(api, api.conversationId, original, context);
          return { entry, refs };
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          return { entry: { ...entry, text: "[Original unavailable because its Memory source is no longer valid.]", refs: [] }, refs: [] };
        }
      };
      const supplied = async (entries: Entry[]) => {
        const views = await Promise.all(entries.map(projected));
        const refs = views.reduce((merged, view) => mergeExposureRefs(merged, view.refs), [] as MemoryExposureRef[]);
        if (refs.length) {
          const { root } = await factSite(api, api.conversationId, context);
          await api.commit(async tx => {
            addDirectMemoryExposure(await tx.doc(MemoryExposureDoc, api.conversationId), root, refs);
          }, context);
        }
        return views.map(view => view.entry);
      };
      if (args.entry !== undefined && args.entries !== undefined) throw new RequestError("Choose entry for an exact original or entries for previews");
      const reply = (body: JsonObject) => ({ output: [{ type: "text" as const, text: JSON.stringify(body) }] });
      if (args.section === "question") {
        if (args.entry !== undefined || args.entries !== undefined) throw new RequestError('Choose one read target: {"section":"question"} for the original question, {"entry":"<id>"} for one exact granted original, or {"entries":["<id>"]} for previews. Do not combine these selectors.');
        return reply(readText(state.question, args, { section: "question", topology: state.topology }));
      }
      const questionPage = readText(state.question, { limit: 1200 }, {}, 2500);
      const questionContext = { question: String(questionPage.text ?? ""), question_reader: { tool: "board_read", section: "question", total: state.question.length, next_offset: typeof questionPage.next_offset === "number" ? questionPage.next_offset : null } };
      if (args.entry !== undefined) {
        const target = readable.find(item => item.id === args.entry);
        if (!target) throw new RequestError("No readable board entry matches this request");
        const [entry] = await supplied([target]);
        return reply(readText(entry!.text, args, { ...questionContext, ...stageFacts(state, entry!), refs: entry!.refs, ...(entry!.study ? { study: entry!.study } : {}), ...(entry!.run ? { run: entry!.run } : {}) }));
      }
      if (args.keyword !== undefined || args.from_line !== undefined || args.to_line !== undefined) throw new RequestError("Choose one entry for text search or line reading");
      if (!args.entries?.length) {
        const offset = args.offset ?? 0;
        let count = Math.min(args.limit ?? 20, 100, Math.max(0, readable.length - offset));
        const entries = await supplied(readable.slice(offset, offset + count));
        const page = () => ({ ...questionContext, topology: state!.topology, offset, total: readable.length, next_offset: offset + count < readable.length ? offset + count : null, entries: entries.slice(0, count).map(entry => ({ id: entry.id, kind: entry.kind, by: entry.by, stage: entry.stage, source_role: stageFacts(state!, entry), ...(entry.status ? { status: entry.status } : {}), chars: entry.text.length, opening: entry.text.replace(/\s+/g, " ").slice(0, 200) })), read: "Use entry for exact original text; entries returns previews." });
        while (JSON.stringify(page()).length > 14000 && count > 1) count = Math.max(1, Math.floor(count / 2));
        const body = page();
        if (JSON.stringify(body).length > 14000) throw new RequestError("Board index metadata exceeds its page budget");
        return reply(body);
      }
      const shown = await supplied(readable.filter(entry => args.entries!.includes(entry.id)));
      return { output: [{ type: "text", text: fitResult({ ...questionContext, topology: state.topology, entries: shown.map(entry => ({ ...entry, source_role: stageFacts(state!, entry), text: compactText(entry.text, `board_read entry=${entry.id}`, Math.max(600, Math.floor(8000 / Math.max(1, shown.length)))), chars: entry.text.length, outline: textOutline(entry.text), reader: { tool: "board_read", entry: entry.id } })) } as unknown as JsonValue).text }] };
    },
  });

  const lead = defineExtension({
    name: "team-lead",
    tools: [stageTool, selectTool, finishTool, boardTool],
    tasks: [Settle],
    sections: [section("role", () => TEAM_LEAD, { tag: false })],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const state = await api.snapshot(TeamDoc, api.conversationId, context);
          if (!state?.question) return undefined;
          const units = (await api.snapshot(WorkDoc, api.conversationId, context))?.units ?? {};
          return { messages: [...request.messages, { role: "system", content: teamNote(state, units, Math.max(0, Math.ceil((state.pool.deadline - clock.now()) / 1000))), timestamp: Date.now() }] };
        },
      }),
      // Members are started by stages and the winner is evaluated by the selection gate, never directly.
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (["work_start", "work_send", "work_stop"].includes(call.name)) return { block: "Only team_stage assigns work to members." };
          if (call.name === "study_evaluate") return { block: "team_select evaluates the winner once." };
          if (deps.engineTools.has(call.name) && !WORKSPACE_READ_TOOLS.has(call.name)) {
            return { block: "The Team Lead reads existing research. Measurements and changes belong to the Team stages." };
          }
          if (call.name !== "work_return") return undefined;
          const state = await api.snapshot(TeamDoc, api.conversationId, context);
          const chosen = state?.selection?.winner ? state.board.find(entry => entry.id === state.selection?.entry) : undefined;
          const args = (call.arguments ?? {}) as { forward?: unknown; main?: unknown; attachments?: unknown };
          if (!state?.finished || !chosen || args.main !== undefined || args.attachments !== undefined ||
              !Array.isArray(args.forward) || !args.forward.length || args.forward.some(ref => !chosen.refs.includes(ref))) {
            return { block: "After team_finish, forward only the exact files of the selected result." };
          }
          return undefined;
        },
      }),
    ],
  });

  const member = defineExtension({ name: "team-member", tools: [boardTool] });

  /** What starting a team commits, for team_start and for a team draft started from its card alike: the lead's unit,
   * and the team's state and the lead's plan written in the commit that creates it. */
  const teamOf = (args: TeamRequest, origin: string): { request: StartRequest; init: UnitInit } => {
    const topology = TOPOLOGIES[args.topology as Topology];
    if (!topology) throw new RequestError(`No team topology ${args.topology}: ${Object.keys(TOPOLOGIES).join(", ")}`);
    const kind = args.kind as TeamKind;
    if (!topology.kinds.includes(kind)) throw new RequestError(`A ${args.topology} team takes ${topology.kinds.join(" or ")} members; ${kind} members work in ${Object.entries(TOPOLOGIES).filter(([, spec]) => spec.kinds.includes(kind)).map(([name]) => name).join(" or ")} teams`);
    // Members share the measurement; candidates are each member's own. A starting candidate in the draft (and a policy
    // fixing it) would bind every member to it, so it goes to the lead to assign instead.
    const { initial_candidate: seed, candidate_policy: _policy, ...measurement } = (args.measurement ?? {}) as JsonObject;
    if (kind === "research") {
      if (!args.measurement) throw new RequestError("A study team needs study_draft: the draft_id of the measurement its members share");
      if (Array.isArray(measurement.auto_fields) && measurement.auto_fields.length) throw new RequestError("Fix every research choice before members are compared: draft the measurement with auto_fields: []");
    }
    if (args.rules?.length && args.topology === "cascade") throw new RequestError("Fixed rules use diverge so every predeclared rule starts in the first stage");
    if (args.rules?.length && kind !== "research") throw new RequestError("Fixed rules are compared by a study team: kind research, on their shared measurement");
    const rules: Rule[] = (args.rules ?? []).map((candidate, index) => ({ id: `rule-${index + 1}`, name: String(candidate.name ?? `rule ${index + 1}`), candidate }));
    const seeded = rules.length
      ? `\n\nThe caller fixed ${plural(rules.length, "rule")} to compare: ${rules.map((rule) => `${rule.id} "${rule.name}"`).join(", ")}. In the first stage give each its own member with members[].rule: that member runs exactly its rule and no other candidate, so the selection compares the rules themselves. It evaluates every rule once on the sealed window. Your answer is that comparison: each rule's results, and the lead on their common sessions with its paired range, on the search window and on the sealed window, as team_select states them.`
      : seed
        ? `\n\nThe draft carried a starting candidate; assign it to the member it fits, others start from their own: ${JSON.stringify(seed)}`
        : "";
    let budget: TeamRequest["budget"];
    if (args.budget !== undefined) {
      try {
        budget = validateToolArguments({ name: "team_budget", description: "Team pool limits", parameters: teamBudget }, { type: "toolCall", id: origin, name: "team_budget", arguments: args.budget });
      } catch (error) {
        throw new RequestError(error instanceof Error ? error.message : "Invalid Team budget");
      }
    }
    const toolCalls = budget?.tool_calls ?? 400;
    const wall = budget?.wall_seconds ?? 7200;
    const deadline = clock.now() + wall * 1000;
    const request: StartRequest = {
      title: args.title,
      mode: "team",
      topology: args.topology,
      teamResearch: kind === "research",
      ...(args.step !== undefined ? { step: args.step, ...(args.plan ? { plan: args.plan } : {}) } : {}),
      objective: `Team question: ${args.question}\n\nTopology: ${args.topology} — ${topology.summary}. ${kind === "research" ? "Members run studies under one shared measurement." : "Members do the work as agents or general work units."} Start the first stage with team_stage.${seeded}`,
      budget: { tool_calls: LEAD_TOOL_CALLS, wall_seconds: wall },
      ...(args.replaces ? { replaces: args.replaces } : {}),
    };
    const init: UnitInit = async (tx, unit) => {
      Object.assign(await tx.doc(TeamDoc, unit), {
        origin,
        topology: args.topology as Topology,
        kind,
        question: args.question,
        ...(kind === "research" ? { measurement } : {}),
        ...(rules.length ? { rules } : {}),
        stages: [],
        board: [],
        next: 1,
        pool: { toolCalls, deadline },
        round: 1,
        roundStart: 0,
        rounds: [],
      } satisfies TeamState);
      // The lead's one plan is the topology's stages, which code writes.
      const plan = await ownPlan(tx, unit, "team_stages");
      const steps = roundSteps(plain(await tx.doc(TeamDoc, unit))).map((step, index, all) => ({ ...step, depends_on: index ? [all[index - 1]!.id] : [] }));
      const next = revise(plain(plan), `Answer the team question: ${args.question.slice(0, 300)}`, steps).plan;
      Object.assign(plan, plain(next));
    };
    return { request, init };
  };

  const startTool = defineTool({
    name: "team_start",
    replay: "safe",
    description:
      "Start a research team on one question: several members work in parallel and review each other, and a selection gate picks the best supported result. Topologies: " +
      Object.entries(TOPOLOGIES).map(([name, spec]) => `${name} (${spec.summary}; ${spec.kinds.join(" or ")} members)`).join("; ") +
      ". To search many configurations of one idea, draft automatic research on the question (improvement_draft with question) instead: it searches round after round against a baseline and tests its best once. On a plan step (plan, step), the team serves it as a work unit does: it starts from what the step's dependencies delivered, and its answer reaches you to deliver the step. A study team needs `study_draft`: the draft_id of a study_draft with every research choice fixed (auto_fields empty), whose request all members share so their results compare; its selection runs the winner's one sealed evaluation itself. To compare rules the user fixed (exact definitions, no search), draft the measurement once per rule with that rule as initial_candidate and pass the drafts as rule_drafts instead: each rule gets its own member, who runs exactly it, and the team compares them under the one measurement. Send more work to a team with work_send: it runs another round unless its winner was already evaluated on the sealed window. Use a team when independent attempts and cross-review add value, not for a single lookup.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 120 }),
      question: Type.String({ minLength: 20, maxLength: 8000 }),
      topology: Type.Union(Object.keys(TOPOLOGIES).map((name) => Type.Literal(name))),
      kind: Type.Union([Type.Literal("work"), Type.Literal("research")]),
      plan: Type.Optional(Type.String({ pattern: "^p[0-9]+$" })),
      step: Type.Optional(Type.String()),
      study_draft: Type.Optional(Type.String({ minLength: 1, maxLength: 80, description: "A study team's shared measurement: the draft_id study_draft returned. A research team takes exactly one of study_draft and rule_drafts; a work team neither" })),
      rule_drafts: Type.Optional(
        Type.Array(Type.String({ minLength: 1, maxLength: 80 }), {
          minItems: 2,
          maxItems: 5,
          description: "A comparison of rules the user fixed, in place of study_draft (never with it): one study_draft per rule, each with its rule as initial_candidate and everything else the same",
        }),
      ),
      budget: Type.Optional(teamBudget),
      replaces: Type.Optional(Type.String({ pattern: "^u[0-9]+$", description: "A finished unit or team of this conversation this team does again (the same question): its result then reads as replaced by this one's" })),
    }),
    execute: async (args, api, context) => {
      const origin = `${conversationKey(api.conversationId)}/${api.callId}`;
      let started = await work.started(api, origin, context);
      if (!started) {
        const { study_draft, rule_drafts, ...team } = args;
        const { request, init } = await prepare(team, { study_draft, rule_drafts }, origin);
        started = await work.start(api, origin, request, context, init);
      }
      return { output: [{ type: "text", text: `Started team ${started.name} (${args.topology}). It reports back when it has a result.` }], details: { unit: started.name, conversation: started.conversation } };
    },
  });

  /** Resolve checked draft references once through the same Team request factory for tools and Plan dispatch. */
  async function prepare(team: TeamRequest, drafts: { study_draft?: string; rule_drafts?: string[] }, origin: string) {
    const { study_draft, rule_drafts } = drafts;
    if (study_draft && rule_drafts) throw new RequestError("Pass study_draft for one shared measurement, or rule_drafts for fixed rules on one, not both");
    const measured = rule_drafts ? await ruleMeasurement(rule_drafts) : study_draft ? { measurement: (await engine.studyDraft(study_draft)).request } : {};
    return teamOf({ ...team, ...measured }, origin);
  }

  /** Rule drafts as one measurement and its rules: each draft was checked with its rule, and they must agree on the rest. */
  async function ruleMeasurement(ids: string[]): Promise<{ measurement: JsonObject; rules: JsonObject[] }> {
    const requests = await Promise.all(ids.map(async (id) => (await engine.studyDraft(id)).request as JsonObject));
    const missing = ids.filter((_, index) => !requests[index]!.initial_candidate);
    if (missing.length) throw new RequestError(`${missing.join(", ")} carries no rule: draft each rule as the study's initial_candidate`);
    const shared = ({ initial_candidate: _rule, candidate_policy: _policy, objective: _objective, ...rest }: JsonObject) => rest;
    const first = shared(requests[0]!);
    const differing = [...new Set(requests.slice(1).flatMap((request) => {
      const other = shared(request);
      return [...new Set([...Object.keys(first), ...Object.keys(other)])].filter((key) => !isDeepStrictEqual(first[key], other[key]));
    }))];
    if (differing.length) throw new RequestError(`The rule drafts differ in ${differing.join(", ")}: rules compare only under one measurement, so draft each with the same data, windows, costs, objective and budget`);
    return { measurement: requests[0]!, rules: requests.map((request) => request.initial_candidate as JsonObject) };
  }

  const researchTopologies = Object.entries(TOPOLOGIES).filter(([, spec]) => spec.kinds.includes("research")).map(([name]) => name);
  const draftTool = defineTool({
    name: "team_draft",
    description:
      "Draft a research team for the user to start from its card, as study_draft drafts a study: the team's question, its topology, and its shared measurement (measurement takes study_draft's arguments; every research choice is fixed so members compare, so auto_fields is empty). Use it when you propose a research team for the user to confirm. To compare rules the user fixed, give them as rules: each is run exactly, one study per rule. The card starts the team; when the user agreed in the conversation instead, start it with team_start and this draft's request as measurement.",
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 120 }),
      question: Type.String({ minLength: 20, maxLength: 8000 }),
      topology: Type.Union(researchTopologies.map((name) => Type.Literal(name))),
      plan: Type.Optional(Type.String({ pattern: "^p[0-9]+$" })),
      step: Type.Optional(Type.String()),
      measurement: Type.Record(Type.String(), Type.Unknown(), { description: "study_draft's arguments for the measurement every member shares" }),
      rules: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()), { minItems: 2, maxItems: 5, description: "Rules the user fixed, each a complete starting candidate as study_draft's initial_candidate" })),
    }),
    execute: async (args, api, context) => {
      const binding = (await api.snapshot(BindingDoc, api.conversationId, context)) ?? { kind: "workspace" as const };
      let draft: JsonObject;
      try {
        draft = (await callAs(engine, "study.draft", { ...(args.measurement as JsonObject), auto_fields: [] }, binding, api, context)) as JsonObject;
      } catch (error) {
        if (error instanceof EngineError) throw new Error(`${error.code}: ${error.detail}`);
        throw error;
      }
      // Each rule is checked against the measurement as its member's study will start, and kept as the engine read it.
      const rules: JsonObject[] = [];
      for (const rule of args.rules ?? []) {
        try {
          rules.push(((await callAs(engine, "study.draft", { ...(args.measurement as JsonObject), auto_fields: [], initial_candidate: rule as JsonObject }, binding, api, context)) as { request: JsonObject }).request.initial_candidate as JsonObject);
        } catch (error) {
          if (error instanceof EngineError) throw new Error(`Rule ${rules.length + 1} "${String(rule.name ?? "")}": ${error.code}: ${error.detail}`);
          throw error;
        }
      }
      const team = { title: args.title, question: args.question, topology: args.topology, ...(args.step !== undefined ? { step: args.step, ...(args.plan ? { plan: args.plan } : {}) } : {}), ...(rules.length ? { rules } : {}) };
      // Checked now as its card will start it, so a draft the user is shown can start.
      teamOf({ ...team, kind: "research", measurement: draft.request as JsonObject }, "draft");
      return present("team.draft", { ...draft, team }, true);
    },
  });

  /** A team draft the user started from its card: the team it names, on the measurement it drafted. */
  const start = async (harness: Harness, parent: Conversation, requestId: string, draft: { team: Omit<TeamRequest, "kind" | "measurement">; request: JsonObject }, context: Context) => {
    const { request, init } = teamOf({ ...draft.team, kind: "research", measurement: draft.request }, uiOrigin(parent.id, requestId));
    return await controls.start(harness, parent, requestId, request, context, init);
  };

  const starter = defineExtension({ name: "team-start", tools: [startTool, draftTool] });
  /** The platform's record of a team, for the work that started it (see `teamRecord`). */
  const record = async (harness: { snapshot: ToolExecutionApi["snapshot"] }, conversation: ConversationId, context: Context): Promise<string | undefined> => {
    const state = await harness.snapshot(TeamDoc, conversation, context);
    if (!state?.question) return undefined;
    return teamRecord(state, (await harness.snapshot(WorkDoc, conversation, context))?.units ?? {}, Math.max(0, Math.ceil((state.pool.deadline - clock.now()) / 1000)));
  };

  /** A team resumed after a pause in a stage: the pause ended that stage's settle with the lead's other work, so it is
   * started again once the members are resumed (S1 on r57, finding 151: the stage report never came). A second settle
   * where one still runs ends at once, since the stage is settled once. */
  const wakeSettle = async (tx: Tx, lead: ConversationId): Promise<void> => {
    const state = await tx.doc(TeamDoc, lead);
    const index = state.stages.length - 1;
    const stage = state.stages[index];
    if (!stage || stage.settled || (stage.mode === "work" ? stage.members.length < stage.specs.length : stage.sent.length < Object.keys(stage.grants).length)) return;
    const page = await tx.scanTasks({ conversationId: lead, background: true, order: "descending" }, 200);
    if (page.items.some(item => item.kind === "raqs.team-settle" && item.state.status !== "terminal")) return;
    await tx.createTask(Settle, { stage: index }, { ownership: { kind: "conversation" }, conversationId: lead, background: true });
  };
  const resumed = async (scope: { commit(change: (tx: Tx) => Promise<undefined>, context: Context): Promise<unknown> }, lead: ConversationId, context: Context): Promise<void> => {
    await scope.commit(async tx => {
      await wakeSettle(tx, lead);
      return undefined;
    }, context);
  };

  return { starter, lead, member, start, prepare, record, resumed, wakeSettle };
}

function windowComparison(name: string, members: { candidate: string; metrics: JsonObject; paired?: PairedLead | null }[]) {
  return `On the ${name} window ${members.map(member => `"${member.candidate}" ${percentText(member.metrics.net_return)} net`).join(", ")}; "${members[0]!.candidate}" leads ${members.slice(1).map(member => `"${member.candidate}" ${leadText(member.paired)}`).join("; ")}.`;
}

const percentText = (value: unknown): string => (typeof value === "number" ? `${(value * 100).toFixed(1)}%` : "n/a");

/** A paired lead as a reader takes it: the lead, on how many common sessions, the range the paired resamples support. */
export function leadText(lead: PairedLead | null | undefined): string {
  if (!lead || lead.lead === null) return "(no common sessions to pair)";
  const sharpe = lead.objective === "sharpe";
  const value = (x: number) => (sharpe ? `${x >= 0 ? "+" : ""}${x.toFixed(2)} Sharpe` : `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} points`);
  const range = lead.interval_90 ? `90% paired range ${value(lead.interval_90[0])} to ${value(lead.interval_90[1])}` : "too few sessions for a range";
  const ahead = lead.ahead === null ? "" : `, ahead in ${Math.round(lead.ahead * 100)}% of resamples`;
  return `by ${value(lead.lead)} of ${sharpe ? "Sharpe" : lead.objective === "excess_return" ? "excess return" : "net return"} over ${lead.sessions} common sessions ${lead.first} to ${lead.last} (${range}${ahead})`;
}

/** Each stage, its members and their state: the facts a lead and its starter both read. */
function stageLines(state: TeamState, units: Record<string, { status: UnitStatus; title: string }>): string[] {
  return state.stages.map((stage, index) => {
    const label = `- Stage ${index + 1} ${stage.name}`;
    if (stage.skipped) return `${label}: skipped`;
    const members = stage.members.map((name) => `${name} "${units[name]?.title ?? ""}" ${units[name]?.status ?? "starting"}`).join("; ");
    return `${label}: ${stage.settled ? "settled" : "working"} — ${members || "starting"}`;
  });
}

/** The last stage that could not start, and why. */
function failureLines(state: TeamState): string[] {
  const failure = state.failure;
  return failure ? [`- Stage ${failure.stage + 1} ${failure.name} could not start${failure.started ? ` all its members (${failure.started} started)` : ""}: ${failure.reason}`] : [];
}

/** Mechanical source roles: when an authored original was produced, distinct from later team actions. */
function stageFacts(state: { stages?: TeamState["stages"] }, entry: Entry): JsonObject {
  const stage = state.stages?.[entry.stage];
  return { entry: entry.id, by: entry.by, kind: entry.kind, stage: entry.stage + 1, stage_name: stage?.name ?? "unrecorded", refs: entry.refs, stage_mode: stage?.mode ?? null, ...(entry.version ? { version: entry.version } : {}), ...(entry.revises ? { revises: entry.revises } : {}), ...(entry.verification ? { target: entry.verification.target, verdict: entry.verification.status } : {}), ...(entry.status ? { status: entry.status } : {}), informed_by: entry.informed_by };
}

/** What the platform knows of a team, for the work that started it: its stages and members, a stage that could not
 * start, and its selection. The lead's own account is read beside it, never in its place. */
export function teamRecord(state: TeamState, units: Record<string, { status: UnitStatus; title: string }>, remainingSeconds?: number): string {
  const selection = state.selection
    ? [
        `- Selection: ${state.selection.outcome === "compared" ? "fixed-rule comparison, every fixed rule evaluated once on the sealed window" : state.selection.winner ? `winner ${state.selection.winner} by ${state.selection.method === "cohort" ? "the cohort comparison" : state.selection.method === "verification" ? "independent probe verification" : "the independent judge"}${state.selection.sealed ? ", every fixed rule evaluated once on the sealed window" : state.selection.acceptance ? ", evaluated once on the sealed window" : ""}` : "no winner"}`,
        // A comparison of fixed rules is answered by the comparison itself, which the platform states as it measured it.
        ...(state.rules?.length && state.selection.compared ? [`- Comparison: ${state.selection.compared}`] : []),
      ]
    : [];
  const stages = stageLines(state, units);
  const chosen = state.selection?.entry ? state.board.find(entry => entry.id === state.selection!.entry) : undefined;
  const board = state.board.filter(entry => entry.kind !== "selection" && entry.stage >= (state.roundStart ?? 0));
  const rest = board.filter(entry => entry.id !== chosen?.id);
  const ordered = [...(chosen ? [chosen] : []), ...rest.filter(entry => entry.kind === "verification"), ...rest.filter(entry => entry.kind !== "verification")];
  const originals = [
    ...(state.selection ? ["", "# Recorded selection", "The following is the recorded judgment, not a new verification or a statement of unit completion.", state.selection.reasons, ...(state.selection.excluded?.map(item => `Excluded ${item.entry}: ${item.reason}`) ?? [])] : []),
    ...(state.selection?.entry && !chosen ? ["", "The selected board original is unavailable; no substitute was selected."] : []),
    ...(ordered.length ? ["", "# Current round board originals", "These are authored records from their stated stages. A statement about what was available at one stage does not state what happened at a later stage. Host completion/status and professional quality remain separate."] : []),
    ...ordered.flatMap(entry => ["", `# ${entry.id === chosen?.id ? "Selected board original" : "Board original"} ${entry.id}`, `Host stage facts: ${JSON.stringify(stageFacts(state, entry))}`, `Evidence references: ${JSON.stringify(entry.refs)}`, "", entry.text]),
  ];
  return ["[The platform's record of this team]", ...(remainingSeconds !== undefined ? [`- Shared team wall time remaining at this read: ${remainingSeconds} seconds; parallel member intervals overlap.`] : []), ...measurementLines(state.measurement), ...(stages.length ? stages : ["- No stage started"]), ...failureLines(state), ...selection, ...originals].join("\n");
}

/** The shared measurement as the platform holds it, so the team's answer states what every result was measured under
 * without a member having to read it back (C1 r52, finding 137: "cost convention not provided in the summaries"). */
function measurementLines(measurement: JsonObject | undefined): string[] {
  const protocol = measurement?.protocol as Record<string, unknown> | undefined;
  if (!protocol) return [];
  const number = (key: string, fallback: number) => (typeof protocol[key] === "number" ? (protocol[key] as number) : fallback);
  const day = (key: string) => String(protocol[key] ?? "").slice(0, 10);
  const fee = number("fee_bps", 5);
  const minimum = number("min_fee", 0);
  const costs = [
    `commission per side ${fee} bps${minimum ? `, at least ${protocol.region === "us" ? "$" : "¥"}${minimum} an order` : ""}`,
    `cash slippage per side ${slippageText(number("slippage_bps", 2), protocol.slippage_tiers as SlippageTier[] | undefined)}`,
    sellTaxLabel(protocol.sell_tax ?? "flat", number("sell_tax_bps", 0)),
  ].join("; ");
  const horizon = number("horizon", 1);
  return [`- Measurement every member ran under: ${costs}; in-sample ${day("search_start")} to ${day("search_end")}, holdout ${day("accept_start")} to ${day("accept_end")}; returns over ${horizon} ${horizon === 1 ? "session" : "sessions"}${protocol.benchmark ? `; benchmark ${protocol.benchmark}` : ""}`];
}

/** The lead's per-request view: stage progress, who is still working, and what to do next. */
function teamNote(state: TeamState, units: Record<string, { status: UnitStatus; title: string }>, remainingSeconds: number): string {
  const topology = TOPOLOGIES[state.topology];
  const lines = [...stageLines(state, units), ...failureLines(state)];
  const last = state.stages.at(-1);
  const total = String(topology.stages.length);
  const next = state.finished
    ? "Write the final answer."
    : state.selection
      ? "Call team_finish, then write the final answer."
      : !last
        ? "Start the first stage with team_stage."
        : !last.settled
          ? "Members are working; end your turn until their reports arrive, then call team_stage or team_select."
          : "Call team_stage for the next stage, or team_select when the topology's stages are done.";
  return `[Research team: ${state.topology}, ${state.kind} members, ${total} stages, ${state.pool.toolCalls} member tool calls left]\nTeam wall time remaining: ${remainingSeconds} seconds. This is one shared deadline; parallel member intervals overlap.\n${lines.join("\n") || "- no stage yet"}\nNext: ${next}`;
}

const stepTitle = (id: string): string =>
  id.startsWith("select") ? "Selection gate: deterministic ranking or independent judge" : id.startsWith("synthesize") ? "Final synthesis for the requester" : `Stage ${id}`;

/** Plan step ids of later rounds carry the round. */
const roundSuffix = (state: TeamState): string => (state.round > 1 ? `-r${state.round}` : "");

/** Plan step of stage `index`: its name, marked with its round after the first. */
function stepId(state: TeamState, index: number): string {
  return `${TOPOLOGIES[state.topology].stages[index - state.roundStart]!.name}${roundSuffix(state)}`;
}

/** Steps of one round: its stages, then the selection and the synthesis. */
function roundSteps(state: TeamState): { id: string; title: string }[] {
  const suffix = roundSuffix(state);
  const names = TOPOLOGIES[state.topology].stages.map((stage) => stage.name);
  return [...names.map((name) => `${name}${suffix}`), `select${suffix}`, `synthesize${suffix}`].map((id) => ({ id, title: stepTitle(id) }));
}

/** Close the current round and open the next: its selection moves to history and its steps join the plan. */
async function startRound(tx: Tx, lead: ConversationId, state: TeamState) {
  const selection = state.selection!;
  const finished = `synthesize${roundSuffix(state)}`;
  await deliverStep(tx, lead, finished, "Superseded by a new round", [state.board.findLast((entry: Entry) => entry.kind === "selection")?.id ?? "team"]);
  state.rounds.push(plain(selection));
  delete state.selection;
  delete state.finished;
  state.round += 1;
  state.roundStart = state.stages.length;
  const plan = await ownPlan(tx, lead, "team_stages");
  const kept = plan.steps.filter((step) => step.status !== "dropped").map((step) => ({ id: step.id, title: step.title, depends_on: step.dependsOn }));
  const added = roundSteps(plain(state)).map((step, index, all) => ({ ...step, depends_on: index ? [all[index - 1]!.id] : [] }));
  Object.assign(plan, plain(revise(plain(plan), plan.goal, [...kept, ...added]).plan));
}

async function deliverStep(tx: Tx, lead: ConversationId, step: string, summary: string, evidence: string[]) {
  const plan = await ownPlan(tx, lead, "team_stages");
  const next = plain(plan);
  if (!next.steps.some((item) => item.id === step && item.status !== "delivered")) return;
  deliver(next, step, "delivered", summary, evidence.length ? evidence : ["team"]);
  plan.steps = plain(next.steps);
  if (next.deliverySeq !== undefined) plan.deliverySeq = next.deliverySeq;
}

/** Split what is left of the team's tool calls evenly over `count` members, capped per member. */
/** Tool calls each member of a work stage gets from the pool left. The first round takes at most two thirds of it, so a
 * further round of the same size can still run (§43.9: q5's first team spent 360 of 400 calls and could not go on). */
export function stageBudget(left: number, count: number, round: number): number {
  const usable = round === 1 ? Math.floor((left * 2) / 3) : left;
  return Math.min(MEMBER_TOOL_CALLS, Math.floor(usable / Math.max(1, count)));
}

/** Each current member's exact newest candidate. Reviews never stand in for a revision. */
function latestResults(state: TeamState, start = state.roundStart): Entry[] {
  const byMember = new Map<string, Entry>();
  for (const entry of state.board) {
    if (entry.stage >= start && (entry.kind === "result" || entry.kind === "revision")) byMember.set(entry.by, entry);
  }
  return [...byMember.values()];
}

export function eligibleTeamEntries(state: TeamState): Entry[] {
  const latest = latestResults(state, state.kind === "research" && !state.rules?.length ? 0 : state.roundStart);
  return latest.filter(entry => !state.selection?.excluded?.some(excluded => excluded.entry === entry.id));
}

const usable = (entry: Entry): boolean => entry.status === "done" || entry.status === "blocked";
const verificationOf = (state: Pick<TeamState, "board">, entry: Entry) =>
  state.board.findLast(row => row.kind === "verification" && row.verification?.target === entry.id);

function repairable(state: TeamState, entry: Entry, probe: boolean): boolean {
  return usable(entry) && entry.kind === "result" && (state.stages[entry.stage]?.name === "probe") === probe &&
    verificationOf(state, entry)?.verification?.status === "still_defective";
}

function probeResult(state: TeamState): Entry | undefined {
  return latestResults(state).find(entry => entry.stage === state.roundStart || entry.revises && state.board.some(prior => prior.id === entry.revises && prior.stage === state.roundStart));
}

function cascadeStopped(state: TeamState): boolean {
  if (state.topology !== "cascade") return false;
  const probe = probeResult(state);
  return Boolean(probe && verificationOf(state, probe)?.verification?.status === "verified" &&
    !state.stages.slice(state.roundStart).some(stage => stage.name === "expand" && !stage.skipped));
}

/** Conditional stage admission reads only settled versions and their independent checks. */
function nextStage(state: TeamState, now: number): number | undefined {
  const specs = TOPOLOGIES[state.topology].stages;
  const candidates = latestResults(state).filter(usable);
  const probe = state.topology === "cascade" ? probeResult(state) : undefined;
  const check = probe ? verificationOf(state, probe)?.verification : undefined;
  for (let index = state.stages.length - state.roundStart; index < specs.length; index++) {
    const spec = specs[index]!;
    const at = state.roundStart + index;
    if (spec.mode === "revise") {
      if (candidates.some(entry => repairable(state, entry, spec.name === "repair-probe"))) return at;
    } else if (spec.name === "expand") {
      const enough = now <= state.pool.deadline - 120_000 && stageBudget(state.pool.toolCalls, spec.min, state.round) >= MIN_MEMBER_TOOL_CALLS;
      if (enough && (!probe || check?.status === "still_defective" || check?.gap === "perspective")) return at;
    } else if (spec.mode === "review") {
      if (candidates.length >= 2 && !cascadeStopped(state)) return at;
    } else return at;
  }
  return undefined;
}

async function skipStages(tx: Tx, lead: ConversationId, state: TeamState, until: number) {
  while (state.stages.length < until) {
    const index = state.stages.length;
    const spec = TOPOLOGIES[state.topology].stages[index - state.roundStart]!;
    state.stages.push({ name: spec.name, mode: spec.mode, specs: [], members: [], grants: {}, sent: [], budget: 0, settled: true, skipped: true });
    await deliverStep(tx, lead, stepId(state, index), `Conditional stage ${spec.name} was not required`, []);
  }
}

/** A conversation's final answer: the text of its newest assistant message with text. */
function lastAnswer(messages: readonly Message[]): string {
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    const text = message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
    if (text.trim()) return text;
  }
  return "";
}

/** The lead's one report for a settled stage: the entries in brief and what to do next. */
function stageReport(state: TeamState, index: number, units: Record<string, { title: string; status: UnitStatus }>, now: number): string {
  const stage = state.stages[index]!;
  const entries = state.board.filter((entry) => entry.stage === index && entry.kind !== "selection");
  const lines = entries.map((entry) => `- ${entry.id} by ${entry.by} "${units[entry.by]?.title ?? ""}" (${entry.status ?? "done"}): ${entry.text.replace(/\s+/g, " ").slice(0, 400)}`);
  const at = nextStage(state, now);
  const next = at === undefined ? undefined : TOPOLOGIES[state.topology].stages[at - state.roundStart];
  const action = !next ? "Call team_select." : next.mode === "work" ? `Brief the next ${next.name} with team_stage (members).` : `Call team_stage for the ${next.name} stage.`;
  return [`[Team stage ${index + 1} ${stage.name} settled]`, ...lines, `Read entries in full with board_read. Next: ${action}`].join("\n");
}

/** The judge sees only the eligible exact versions and evidence granted for this invocation. */
export async function selectByJudge(models: Models, choice: ModelChoice, state: Pick<TeamState, "question" | "board"> & Partial<Pick<TeamState, "stages" | "roundStart">>, candidates: Entry[], signal?: AbortSignal, originals: Evidence[] = []): Promise<Selection> {
  const required = new Set<string>();
  const evidence = new Map(originals.map(source => [source.id, source]));
  function add(entry: Entry, mandatory: boolean) {
    if (!evidence.has(entry.id)) evidence.set(entry.id, {
      id: entry.id, text: entry.verification ? JSON.stringify(entry.verification, null, 2) : entry.text, facts: stageFacts(state, entry),
    });
    if (mandatory) required.add(entry.id);
  }
  for (const entry of candidates) {
    add(entry, true);
    const check = verificationOf(state, entry);
    if (check) {
      add(check, true);
      for (const read of check.verification!.reads) if (evidence.has(read.source)) required.add(read.source);
    }
    for (const review of state.board.filter(item => item.kind === "review" && item.informed_by.includes(entry.id))) add(review, false);
  }
  const { verdict, reasons, matrix, reads } = await judgeCandidates(models, choice, state.question, candidates.map(entry => entry.id), [...evidence.values()], [...required], signal);
  if (!verdict) return { method: "judge", outcome: "inconclusive", entry: "", reasons, disagreements: matrix, reads };
  const winner = candidates.find(entry => entry.id === verdict.winner);
  return {
    method: "judge", outcome: winner ? "selected" : "no_winner", ...(winner ? { winner: winner.by } : {}), entry: winner?.id ?? "",
    ranking: verdict.ranking.map(({ entry, rank }) => ({ entry, rank })), reasons: `${reasons}\nRanking: ${JSON.stringify(verdict.ranking)}`, disagreements: matrix, reads,
  };
}

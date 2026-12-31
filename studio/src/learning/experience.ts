// Experience for learning: a stretch of agent work projected into one bounded record. A conversation brings its own
// process and final answer, each of its work units the same (recursively), and a team its board. Results are shortened
// the way an independent judge reads them, so the record stays within the engine's size limit.

import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, EntryRecord } from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import { BindingDoc, conversationId, TurnDoc } from "../agent/documents.ts";
import { judgeTrace } from "../agent/trace.ts";
import { type HelperRun, HelpersDoc } from "../agent/subagents.ts";
import { type Assignee, currentAcceptance, type Plan, PlanDoc, type RootDelivery } from "../agent/plan.ts";
import { PlannerDoc, type PlannerRunRecord, PlannerRunsDoc } from "../agent/planner.ts";
import { MAX_NESTING, UnitInfoDoc, WorkDoc } from "../agent/work.ts";
import type { JsonObject } from "../engine/client.ts";
import { eligibleTeamEntries, TeamDoc } from "../team/team.ts";
import { selectionAttribution } from "./team-attribution.ts";
import { literalFacts, type LiteralFramePart } from "./literal-facts.ts";

/** Characters a whole captured record may take, under the engine's limit; every conversation in it shares them. */
const TOTAL_BUDGET = 480_000;
/** At most this much process per conversation, however few conversations there are. */
const PROCESS_BUDGET = 60_000;
/** The user's own messages a record keeps: the latest this many, each at most this long. */
const SAID_MESSAGES = 12;
const SAID_CHARS = 2_000;

/** `history`: a conversation's whole record, oldest first, compacted or not; a cut at a request reads it, so nothing
 * written after the request (a compaction's summary of later turns) reaches it (finding 168). */
export type ExperienceSource = DocumentReader & { context(id: ConversationId, context: Context): Promise<{ messages: readonly Message[]; entries?: readonly EntryRecord[]; contributions?: readonly (readonly Message[])[] }>; history?(id: ConversationId, context: Context): Promise<readonly EntryRecord[]>; rootDeliveryReadable?(id: ConversationId, delivery: RootDelivery, context: Context): Promise<boolean> };

/** The conversation as it stood when the turn of `root` ended, from its whole record: its entries up to the next turn
 * of the user, with the edits made by then (a take-back omits what it took back) and without a compaction's summary,
 * whose turns are all there. Undefined when the record does not hold the turn. */
async function asOf(reader: ExperienceSource, id: ConversationId, context: Context, root: string): Promise<{ messages: Message[]; entries: readonly EntryRecord[] } | undefined> {
  const history = await reader.history?.(id, context).catch(() => undefined);
  if (!history) return undefined;
  const start = history.findIndex((entry) => entry.kind === "raqs.user" && (entry.data as { root?: string } | undefined)?.root === root);
  if (start < 0) return undefined;
  const next = history.findIndex((entry, index) => index > start && entry.kind === "raqs.user");
  const kept = (next < 0 ? history : history.slice(0, next)).filter((entry) => !entry.head);
  const edits = new Map<string, NonNullable<EntryRecord["edits"]>[number]>();
  for (const entry of kept) for (const edit of entry.edits ?? []) edits.set(String(edit.target), edit);
  const shown = kept.map((entry) => {
    const edit = edits.get(String(entry.id));
    return !edit ? entry : edit.action === "omit" ? { ...entry, model: [] } : { ...entry, model: edit.messages };
  });
  return { messages: shown.flatMap((entry) => entry.model ?? []), entries: shown };
}

/** How many conversations a capture covers: the work and the work it started, as deep as that went (platform design §43). */
async function count(reader: ExperienceSource, id: ConversationId, context: Context, depth: number): Promise<number> {
  if (depth >= MAX_NESTING) return 1;
  const [workDoc, helpersDoc, planDoc, plannerRunsDoc] = await Promise.all([
    reader.snapshot(WorkDoc, id, context),
    reader.snapshot(HelpersDoc, id, context),
    reader.snapshot(PlanDoc, id, context),
    reader.snapshot(PlannerRunsDoc, id, context),
  ]);
  const units = Object.values(workDoc?.units ?? {});
  const helpers = helpersDoc?.runs?.length ?? 0;
  const plannedKeys = new Set<string>([
    ...Object.values(planDoc?.plans ?? {}).flatMap((plan) => (plan.made?.by === "planner" ? [plan.made.run] : [])),
    ...(plannerRunsDoc?.runs ?? []).map((run) => run.conversation),
  ]);
  const below = await Promise.all(units.map((unit) => count(reader, conversationId(unit.conversation)!, context, depth + 1)));
  return 1 + helpers + plannedKeys.size + below.reduce((sum, value) => sum + value, 0);
}

// What a capture leaves out it says it left out, so learning never mistakes the capture's cut for the work's.
const tail = (text: string, budget: number) => (text.length > budget ? `…[earlier part omitted from this capture]…\n${text.slice(-budget)}` : text);
const head = (text: string, budget: number) => (text.length > budget ? `${text.slice(0, budget)}\n…[rest omitted from this capture]…` : text);
/** A user entry that skipped the agent's question (X1): it carries the platform's account of the skip, no words of theirs. */
const skippedQuestion = (entry: EntryRecord) => entry.kind === "raqs.user" && (entry.data as { skipped?: unknown } | undefined)?.skipped === true;
const SKIPPED_ACT = "[The user skipped the agent's question, with no words of their own.]";

/** `until` cuts the work at the end of one root request (platform design §39.3): the conversation as it stood before
 * the next turn of the user began, the units that turn and earlier ones started, and the model and assembly that turn ran
 * with. Without it, the work is captured as it stands now. */
export async function experience(reader: ExperienceSource, id: ConversationId, title: string, context: Context, until?: string): Promise<JsonObject> {
  // Each conversation gets an equal share for its process, answer and board, so a large piece of work still fits.
  const share = Math.floor(TOTAL_BUDGET / (await count(reader, id, context, 0)));
  return await project(reader, id, title, context, 0, Math.min(PROCESS_BUDGET, Math.floor(share * 0.7)), Math.floor(share * 0.3), until);
}

/** The process of the turn of `root` alone, from the user's message to its end, without its answer: what the turn
 * combined its results from. A late turn of a long conversation fits where the conversation up to it would not
 * (finding 166). Undefined when the turn is not found. */
export async function turnProcess(reader: ExperienceSource, id: ConversationId, context: Context, root: string, exact = false): Promise<string | undefined> {
  const entries = (await asOf(reader, id, context, root))?.entries ?? (await reader.context(id, context)).entries ?? [];
  const start = entries.findIndex((entry) => entry.kind === "raqs.user" && (entry.data as { root?: string } | undefined)?.root === root);
  if (start < 0) return undefined;
  const next = entries.findIndex((entry, index) => index > start && entry.kind === "raqs.user");
  const turn = (next < 0 ? entries.slice(start) : entries.slice(start, next)).filter((entry) => entry.conversationId === id).flatMap((entry) => entry.model ?? []);
  const trace = judgeTrace(turn, { shown: true, exact });
  return exact ? trace.process : tail(trace.process, PROCESS_BUDGET);
}

/** The conversation's context up to the end of the turn of `root`, and the roots of that turn and the turns before it. */
function cut(captured: { messages: readonly Message[]; entries?: readonly EntryRecord[] }, root: string): { messages: Message[]; entries: readonly EntryRecord[]; roots: Set<string>; found: boolean } {
  const entries = captured.entries ?? [];
  const rootOf = (entry: EntryRecord) => (entry.kind === "raqs.user" ? String((entry.data as { root?: string } | undefined)?.root ?? "") : "");
  const start = entries.findIndex((entry) => rootOf(entry) === root);
  if (start < 0) return { messages: [...captured.messages], entries, roots: new Set(entries.map(rootOf).filter(Boolean)), found: false };
  const next = entries.findIndex((entry, index) => index > start && entry.kind === "raqs.user");
  const kept = next < 0 ? entries : entries.slice(0, next);
  return { messages: kept.flatMap((entry) => entry.model ?? []), entries: kept, roots: new Set(kept.map(rootOf).filter(Boolean)), found: true };
}

async function project(reader: ExperienceSource, id: ConversationId, title: string, context: Context, depth: number, processBudget: number, answerBudget: number, until?: string): Promise<JsonObject> {
  // The conversation itself is read by the user; a unit's is read by the agent that started it, which gets its final answer.
  const whole = await reader.context(id, context);
  // A cut at a request reads the whole record as it stood then; the active context is compacted after it (finding 168).
  const then = until !== undefined && depth === 0 ? await asOf(reader, id, context, until) : undefined;
  const sliced = then ? { ...then, roots: new Set(then.entries.map((entry) => (entry.kind === "raqs.user" ? String((entry.data as { root?: string } | undefined)?.root ?? "") : "")).filter(Boolean)), found: true } : until !== undefined && depth === 0 ? cut(whole, until) : undefined;
  const captured = sliced ? { messages: sliced.messages, entries: sliced.entries } : whole;
  const trace = judgeTrace(captured.messages, { shown: depth === 0 });
  const original = judgeTrace(captured.messages, { shown: depth === 0, exact: true });
  const contributions = new Map((whole.entries ?? []).map((entry, index) => [Number(entry.id), whole.contributions?.[index]]));
  const completeFrame = Boolean(captured.entries && (then || captured.entries.every(entry => contributions.has(Number(entry.id)) && contributions.get(Number(entry.id)) !== undefined)));
  const operationFrom = depth === 0 ? (captured.entries ?? []).findLastIndex(entry => entry.conversationId === id && entry.kind === "raqs.user" && (until === undefined || (entry.data as { root?: string } | undefined)?.root === until)) : 0;
  const literalFrame: LiteralFramePart[] = completeFrame ? captured.entries!.map((entry, index) => ({ kind: entry.kind, ...(skippedQuestion(entry) ? { skipped: true } : {}), messages: then ? entry.model ?? [] : contributions.get(Number(entry.id))!, operations: entry.conversationId === id && operationFrom >= 0 && index >= operationFrom })) : [{ messages: captured.messages, operations: false }];
  const ownMessages = captured.entries?.filter((entry) => entry.conversationId === id).flatMap((entry) => entry.model ?? []);
  const inputs = ownMessages?.filter((message) => message.role === "user");
  const onlyInput = inputs?.length === 1 && typeof inputs[0]!.content === "string" ? inputs[0]!.content : undefined;
  // The conversation's first turn as it ran. A later turn depends on everything said before it, but the first runs again
  // alone: that is how a correction to it is replayed, whose capture holds the feedback and the redo after it.
  const firstRoot = depth === 0 && inputs && inputs.length > 1 ? String(((captured.entries ?? []).find((entry) => entry.conversationId === id && entry.kind === "raqs.user")?.data as { root?: string } | undefined)?.root ?? "") : "";
  const firstInput = firstRoot && typeof inputs![0]!.content === "string" && inputs![0]!.content.length <= Math.min(20_000, answerBudget) ? inputs![0]!.content : undefined;
  const first = firstInput ? { root: firstRoot, input: firstInput, ...(await turnExecution(reader, id, context, firstRoot)) } : undefined;
  // The user's own words in the work, verbatim and in order; the platform's messages to the agent are not among them.
  // A loss resting on the user's words rests on these, which a long process, shortened for size, may not show (G2-direct:
  // a study read the process's opening and missed the user asking for a member).
  // A skipped question is the user's act, said as such, never quoted as their words (X1).
  const words = depth === 0 ? (captured.entries ?? []).filter((entry) => entry.kind === "raqs.user" && entry.conversationId === id).map((entry) => (skippedQuestion(entry) ? SKIPPED_ACT : String((entry.data as { text?: string } | undefined)?.text ?? "").trim())).filter(Boolean) : [];
  const said = words.length > SAID_MESSAGES ? [`…[${words.length - SAID_MESSAGES} earlier messages omitted from this capture]…`, ...words.slice(-SAID_MESSAGES).map((text) => head(text, SAID_CHARS))] : words.map((text) => head(text, SAID_CHARS));
  // A study unit's first message is its study: what came after it (a review to write, a question) cannot change what the
  // study measured, so a replay of the study runs that message again (platform design §43).
  const studied = depth > 0 && inputs && inputs.length > 1 && typeof inputs[0]!.content === "string" && inputs[0]!.content.length <= Math.min(20_000, answerBudget) && (await reader.snapshot(BindingDoc, id, context))?.kind === "study" ? inputs[0]!.content : undefined;
  // A unit sent back after it had answered (work_send to a finished unit, the natural redo) ran its first input to its
  // end: that segment runs again alone, as it was handed (S1 on r70, finding 163). Input that arrived while it still
  // worked needs its original timing, so a unit steered mid-work has no such segment.
  // A report of its own units coming back is not a send-back, even after a note that it waits for them (§217).
  const reports = new Set(captured.entries?.filter((entry) => entry.kind === "raqs.work-report").flatMap((entry) => entry.model ?? []));
  const reopened = depth > 0 && inputs && inputs.length > 1 && !reports.has(inputs[1]!) && typeof inputs[0]!.content === "string" && inputs[0]!.content.length <= Math.min(20_000, answerBudget) ? settledBefore(ownMessages!, inputs[1]!, captured.entries) : false;
  const [team, work, info, binding] = await Promise.all([reader.snapshot(TeamDoc, id, context), reader.snapshot(WorkDoc, id, context), reader.snapshot(UnitInfoDoc, id, context), reader.snapshot(BindingDoc, id, context)]);
  // A cut keeps the units of the turns up to its root; those later turns started are not this work.
  // By the request each was started for: a unit sent back later still belongs to the turn that started it (finding 166).
  const roots = await Promise.all(Object.entries(work?.units ?? {}).map(async ([name, unit]) => {
    const found = await reader.snapshot(UnitInfoDoc, conversationId(unit.conversation)!, context);
    return [name, { started: found?.started ?? found?.root ?? null, now: found?.root ?? null }] as const;
  }));
  const rootOf = new Map(roots.map(([name, item]) => [name, item.started]));
  const servedNow = new Map(roots.map(([name, item]) => [name, item.now]));
  const units = Object.entries(work?.units ?? {}).filter(([name]) => !sliced?.found || sliced.roots.has(rootOf.get(name) ?? ""));
  const children =
    depth < MAX_NESTING
      ? await Promise.all(
          units.map(async ([name, unit]) => ({
            unit: name,
            conversation: unit.conversation,
            mode: unit.mode,
            status: unit.status,
            ...(unit.plan && unit.step ? { plan_step: { plan: unit.plan, step: unit.step, revision: unit.stepRevision ?? null } } : {}),
            // The root request it was started for: which turn of the conversation it belongs to; and the later request
            // that sent it back, when one did.
            root: rootOf.get(name) ?? null,
            ...(servedNow.get(name) && servedNow.get(name) !== rootOf.get(name) ? { sent_back_in: servedNow.get(name) } : {}),
            ...(unit.studyId ? { study: unit.studyId } : {}),
            ...(await project(reader, conversationId(unit.conversation)!, unit.title, context, depth + 1, processBudget, answerBudget)),
          })),
        )
      : [];
  // The plans of this work (platform design §49.14): a request's own, made in it or served by its units; every plan of
  // a unit's own conversation. Each step says who did it, what went along, what it was to hand back and when to come
  // back to the user, and each plan who made it; a plan the Planner made comes with what the Planner read and proposed.
  const planDoc = await reader.snapshot(PlanDoc, id, context);
  const served = new Set(units.map(([, unit]) => unit.plan).filter(Boolean));
  const plans = (planDoc?.order ?? []).map((key) => planDoc!.plans[key]!).filter((plan) => plan && (depth > 0 || !sliced?.found || plan.root === until || served.has(plan.id)));
  const accepted = await Promise.all(plans.map(async plan => {
    const receipt = currentAcceptance(plan);
    const readable = receipt ? await reader.rootDeliveryReadable?.(id, receipt.delivery, context) : undefined;
    return { plan: plan.id, receipt, readable };
  }));
  const activePlannerByRun = new Map(
    plans.flatMap((plan) => (plan.made?.by === "planner" ? [[plan.made.run, { plan, made: plan.made }] as const] : [])),
  );
  const recordedPlannerRuns = ((await reader.snapshot(PlannerRunsDoc, id, context))?.runs ?? []).filter(
    (run: PlannerRunRecord) => depth > 0 || !sliced?.found || (run.root !== undefined && sliced.roots.has(run.root)),
  );
  const recordedPlannerByRun = new Map<string, PlannerRunRecord>();
  const plannerRunOrder: string[] = [];
  const seenPlannerRuns = new Set<string>();
  for (const run of recordedPlannerRuns) {
    recordedPlannerByRun.set(run.conversation, run);
    if (!seenPlannerRuns.has(run.conversation)) {
      seenPlannerRuns.add(run.conversation);
      plannerRunOrder.push(run.conversation);
    }
  }
  for (const runKey of activePlannerByRun.keys()) {
    if (!seenPlannerRuns.has(runKey)) {
      seenPlannerRuns.add(runKey);
      plannerRunOrder.push(runKey);
    }
  }
  const planner =
    depth < MAX_NESTING
      ? await Promise.all(
          plannerRunOrder.map(async (runKey) => {
            const run = conversationId(runKey)!;
            const active = activePlannerByRun.get(runKey);
            const recorded = recordedPlannerByRun.get(runKey);
            const [read, turn, planning] = await Promise.all([
              reader.context(run, context),
              reader.snapshot(TurnDoc, run, context),
              reader.snapshot(PlannerDoc, run, context),
            ]);
            const asked = read.messages.find((message) => message.role === "user");
            const brief = typeof asked?.content === "string" ? asked.content : (asked?.content ?? []).flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
            const trace = judgeTrace(read.messages);
            const original = judgeTrace(read.messages, { exact: true });
            // The Planner hands its plan in rather than answering (§49.14): what it handed in is its answer, never "no
            // final answer", which a loss reader took for the coordinator's (found in §305's group-layer L2).
            const proposal = planning?.proposal;
            const handed = !proposal ? undefined : "none" in proposal ? `The Planner made no plan: ${proposal.none}` : "The Planner handed in its plan with plan_propose and writes no answer of its own; the plan is under plans.";
            const isNone = Boolean(proposal && "none" in proposal);
            const superseded = !active && !isNone && Boolean(recorded?.plan || proposal);
            const outcome = active ? undefined : isNone ? "none" : "superseded";
            // The caller's position the plan was checked against, and the steps kept as delivered: what planning again
            // from this brief needs (§49.14).
            return {
              _original: { ...original, conversation: String(run), ...(handed ? { answer: handed } : {}), input: brief },
              plan: active ? active.plan.id : null,
              playbook: active ? (active.made.playbook ?? null) : (recorded?.playbook ?? null),
              ...(outcome ? { outcome, superseded } : {}),
              input: head(brief, answerBudget),
              process: tail(trace.process, processBudget),
              answer: tail(handed ?? trace.answer, answerBudget),
              ...(turn?.execution ? { execution: turn.execution } : {}),
              ...(planning?.position ? { position: planning.position, kept: planning.kept ?? [] } : {}),
            };
          }),
        )
      : [];
  // The helpers it asked: what each was asked, how it read and what it answered, for going down into a step.
  // When sliced to a request root, exclude helper runs that carry a root outside the slice so later turns never leak.
  const helperRuns = ((await reader.snapshot(HelpersDoc, id, context))?.runs ?? []).filter(
    (run: HelperRun) => depth > 0 || !sliced?.found || !run.root || sliced.roots.has(run.root),
  );
  const helpers =
    depth < MAX_NESTING
      ? await Promise.all(
          helperRuns.map(async (run: HelperRun) => {
            const messages = (await reader.context(conversationId(run.conversation)!, context)).messages;
            const read = judgeTrace(messages);
            const original = judgeTrace(messages, { exact: true });
            return {
              _original: { ...original, conversation: run.conversation },
              helper: run.helper,
              task: run.task,
              ...(run.root ? { root: run.root } : {}),
              process: tail(read.process, processBudget),
              answer: tail(read.answer, answerBudget),
            };
          }),
        )
      : [];
  // Who did this work; for a unit also under which organization version and what passed between it and its starter,
  // as written.
  const starter = info?.name ? (await reader.snapshot(WorkDoc, conversationId(info.parent)!, context))?.units[info.name] : undefined;
  const handed = Math.floor(answerBudget / 2);
  // The agent above received the unit's final answer whole, which `answer` holds; the platform's record keeps only its
  // opening. A hand-back that was not the answer (a stopped unit's reason) is kept as written.
  const answered = starter?.summary !== undefined && trace.answer.trim().startsWith(starter.summary.trim().slice(0, 1900));
  const entry = team ? Math.max(500, Math.floor(answerBudget / Math.max(1, team.board.length))) : 0;
  return {
    _original: {
      ...original,
      conversation: String(id),
      ...(info?.name && info.parent && starter?.resultRef ? { publication: { owner: info.parent, unit: info.name, entry: starter.resultRef.entry } } : {}),
      ...(info?.start ? { start: structuredClone(info.start) } : {}),
      representation: "Exact observed text trace; non-text blocks retain their type markers, not inspected visual content",
      ...(onlyInput ? { input: onlyInput } : {}),
      ...(first ? { first } : reopened ? { first: { input: inputs![0]!.content as string, settled: true } } : {}),
      // Authentic entry boundaries & structured tool records locate sources; plain prose cannot fabricate tool calls/results (C4-TDD-RSI-07).
      boundaries: (captured.entries ?? []).map(entry => ({ entry: Number(entry.id), conversation: String(entry.conversationId), kind: entry.kind })),
      tool_results: (ownMessages ?? [])
        .filter((msg): msg is Extract<Message, { role: "toolResult" }> => msg.role === "toolResult")
        .map((msg) => ({
          tool: msg.toolName,
          isError: Boolean(msg.isError),
          text: msg.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
        })),
      tool_calls: (ownMessages ?? [])
        .filter((msg): msg is Extract<Message, { role: "assistant" }> => msg.role === "assistant")
        .flatMap((msg) =>
          msg.content
            .filter((block) => block.type === "toolCall")
            .map((block) => `TOOL CALL ${block.name} ${JSON.stringify(block.arguments ?? {})}`),
        ),
    },
    title,
    ...(inputs ? { input_count: inputs.length } : {}),
    ...(said.length ? { said } : {}),
    ...(onlyInput && onlyInput.length <= Math.min(20_000, answerBudget) ? { input: onlyInput } : {}),
    ...(first ? { first } : reopened ? { first: { input: inputs![0]!.content as string, settled: true } } : {}),
    ...(studied ? { study_input: studied } : {}),
    ...(info?.execution ? { execution: info.execution } : depth === 0 ? await turnExecution(reader, id, context, until) : {}),
    node: binding?.node ?? null,
    ...(starter?.agent ? { agent: starter.agent } : {}),
    ...(info?.organization !== undefined ? { organization: info.organization } : {}),
    ...(info?.brief ? { brief: { objective: head(info.brief.objective, handed), ...(info.brief.deliverable ? { deliverable: head(info.brief.deliverable, handed) } : {}), ...(info.brief.inputs?.length ? { inputs: info.brief.inputs.map((input) => ({ ...input, summary: head(input.summary, Math.floor(handed / 4)) })) } : {}) } } : {}),
    ...(info?.handoff ? { handoff: info.handoff } : {}),
    ...(info?.inputBinding ? { input_binding: info.inputBinding } : {}),
    ...(starter?.summary !== undefined && !answered ? { returned: head(starter.summary, handed) } : {}),
    process: tail(trace.process, processBudget),
    answer: tail(trace.answer, answerBudget),
    literal_facts: literalFacts(literalFrame, original.answer, completeFrame),
    ...(team?.question ? { team: {
      topology: team.topology, question: team.question, board: team.board.map((item) => ({ ...item, text: item.text.slice(0, entry) })),
      selection: team.selection ?? null, rounds: team.rounds,
      contributions: team.board.filter(item => item.kind === "result" || item.kind === "revision").map(item => ({
        phase: item.kind === "result" ? "candidate" : "revision", entry: item.id, by: item.by, publication: item.publication ?? null,
        revises: item.revises ?? null, selected: team.selection?.entry === item.id,
        checks: team.board.filter(check => check.verification?.target === item.id).map(check => check.id),
      })),
      ...(starter?.resultRef && info?.parent && info.name ? { synthesis: `work:${info.parent}/${info.name}@${starter.resultRef.entry}` } : {}),
      attribution: (() => {
        const candidates = eligibleTeamEntries(team);
        const rawScores = (team as { independentScores?: Parameters<typeof selectionAttribution>[2] }).independentScores;
        const derivedScores = rawScores ?? (() => {
          // Derive verified independent board evaluations when every eligible candidate has a verification verdict.
          const scores: { entry: string; sha256: string; score: number }[] = [];
          for (const cand of candidates) {
            const verifs = team.board.filter((b) => b.verification?.target === cand.id && b.by !== cand.by);
            if (!verifs.length) return undefined;
            const latest = verifs[verifs.length - 1]!;
            const numeric = latest.verification?.status === "verified" ? 1 : latest.verification?.status === "still_defective" ? 0 : 0.5;
            scores.push({ entry: cand.id, sha256: createHash("sha256").update(cand.text).digest("hex"), score: numeric });
          }
          const roundSummary = Array.isArray(team.rounds) ? team.rounds.length : Number(team.rounds ?? 0);
          return scores.length === candidates.length && scores.length > 0
            ? { evidence: `board-verification:rounds=${roundSummary}`, scores }
            : undefined;
        })();
        return selectionAttribution(candidates, team.selection?.entry, derivedScores);
      })(),
    } } : {}),
    ...(plans.length ? { plans: plans.map((plan, index) => planView(plan, handed, accepted[index]!.readable)) } : {}),
    ...(planner.length ? { planner } : {}),
    ...(children.length ? { units: children } : {}),
    ...(helpers.length ? { helpers } : {}),
  } as unknown as JsonObject;
}

/** Whether the work had ended before `input` came: the message before it is an answer that called nothing, and the input
 * is new work, not the answer to a question it was waiting on (the user's, or the platform's decision for them, §72).
 * Uses structured EntryRecord provenance when available so plain user text containing "Answer to your question"
 * never causes a false negative (C4-TDD-RSI-07). */
export function settledBefore(
  messages: readonly Message[],
  input: Message,
  entries?: readonly { kind: string; data?: unknown; model?: readonly Message[] }[],
): boolean {
  const before = messages[messages.indexOf(input) - 1];
  const matchedEntry = entries?.find((entry) => entry.model?.includes(input));
  if (matchedEntry) {
    const data = matchedEntry.data as { answering?: boolean; answered?: unknown; question?: unknown; source?: string } | undefined;
    if (
      matchedEntry.kind === "raqs.answer" ||
      matchedEntry.kind === "raqs.question-answer" ||
      data?.answering === true ||
      data?.answered !== undefined ||
      data?.question !== undefined
    ) {
      return false;
    }
    // Plain user / work-send entry with structured provenance: body text cannot spoof a question answer.
    if (matchedEntry.kind === "raqs.user" || matchedEntry.kind === "raqs.work-send") {
      return Boolean(
        before?.role === "assistant" &&
          !before.content.some((block) => block.type === "toolCall") &&
          before.content.some((block) => block.type === "text" && block.text.trim().length > 0),
      );
    }
  }
  const text = typeof input.content === "string" ? input.content : input.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
  if (/^Answer to (your question|the question your unit)/.test(text.trim())) return false;
  return before?.role === "assistant" && !before.content.some((block) => block.type === "toolCall") && before.content.some((block) => block.type === "text" && block.text.trim().length > 0);
}

const DOER: Record<Assignee["kind"], (assignee: Assignee) => string> = {
  self: () => "the agent itself",
  agent: (assignee) => (assignee as { agent: string }).agent,
  general: () => "a general work unit",
  team: (assignee) => `a ${(assignee as { topology: string }).topology} team`,
  study: () => "a study",
};

/** A plan as learning reads it: who made it, and each step's decision, status and the opening of what it delivered. */
function planView(plan: Plan, budget: number, readable?: boolean): JsonObject {
  return {
    _original: { definition: structuredClone(plan) },
    id: plan.id,
    goal: plan.goal,
    revision: plan.revision,
    state: plan.state,
    ...(currentAcceptance(plan) ? { root_acceptance: { receipt: currentAcceptance(plan), delivery_readable: readable ?? null } } : {}),
    ...(plan.issues ? { issues: plan.issues } : {}),
    // A plan the host made around one delegation (§231) is not one the agent planned (§308).
    made_by: !plan.made ? "the agent itself" : `${plan.made.by === "planner" ? "the Planner" : "a single delegation"}${plan.made.revised ? ", then revised by the agent" : ""}`,
    // The method entries it applied, at the versions read (§55): a wrong one is revised there.
    ...(plan.made?.by === "planner" && plan.made.methods.length ? { methods: plan.made.methods } : {}),
    steps: plan.steps.map((step) => ({
      id: step.id,
      title: step.title,
      // Preserve absence explicitly: mentioning a preceding result in prose creates no runtime edge.
      after: step.dependsOn,
      ...(step.assignee ? { doer: DOER[step.assignee.kind](step.assignee) } : {}),
      ...(step.inputs && Object.values(step.inputs).some((items) => items?.length) ? { goes_along: step.inputs } : {}),
      ...(step.deliverable ? { hands_back: step.deliverable } : {}),
      ...(step.check ? { check_back: step.check } : {}),
      status: step.status,
      ...(step.delivery ? { delivered: head(step.delivery.summary, Math.floor(budget / 4)) } : {}),
    })),
  } as unknown as JsonObject;
}

/** What the captured turn ran with: the cut root's own model and assembly, or the latest turn's when nothing is cut. */
async function turnExecution(reader: ExperienceSource, id: ConversationId, context: Context, until?: string): Promise<JsonObject> {
  const turn = await reader.snapshot(TurnDoc, id, context);
  const execution = until !== undefined ? (turn?.executions?.[until] ?? (turn?.root === until ? turn.execution : undefined)) : turn?.execution;
  return execution ? ({ execution } as unknown as JsonObject) : {};
}

/** The conversations a captured record covers: the work, every unit under it, and its Planner and helper runs. */
export function conversationsOf(record: JsonObject, root: string): string[] {
  const seen = new Set<string>([root]);
  const walk = (item: JsonObject): void => {
    for (const key of ["planner", "helpers"] as const) {
      for (const child of (Array.isArray(item[key]) ? item[key] : []) as JsonObject[]) {
        const orig = child._original && typeof child._original === "object" && !Array.isArray(child._original) ? (child._original as JsonObject) : undefined;
        if (typeof orig?.conversation === "string" && orig.conversation) seen.add(orig.conversation);
      }
    }
    for (const unit of (Array.isArray(item.units) ? item.units : []) as JsonObject[]) {
      if (typeof unit.conversation === "string" && unit.conversation) seen.add(unit.conversation);
      walk(unit);
    }
  };
  walk(record);
  return [...seen];
}

/** The studies the captured work itself ran, for the learning draft's source_tasks; studies it only read do not count. */
export function studiesOf(record: JsonObject): string[] {
  const units = (record.units ?? []) as JsonObject[];
  return [...new Set(units.flatMap((unit) => [...(typeof unit.study === "string" ? [unit.study] : []), ...studiesOf(unit)]))];
}

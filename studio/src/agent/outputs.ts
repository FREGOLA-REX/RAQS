// Outputs (platform design §46, §58; product design §15): what a conversation delivered, kept so that later work finds
// it in its project's catalog and reads it on demand, and the user finds it in Artifacts. The platform records outputs,
// never the model. One derivation reads a conversation's records and says which outputs it has now; the engine keeps
// that set and marks those no longer derived as `taken_back` or `replaced`, so reverts and revisions need no separate rule.
//
// The platform keeps what it measured; the agent submits what it wrote; the user can keep a reply (§58.2):
// - a research unit of the conversation keeps its report, as text and attached, keyed by the report's first version so
//   a revision is the same output's next version; a research team of the conversation keeps its result, the reports and
//   the ranking it made attached;
// - a ranking the conversation's own agent recorded keeps it as text, attached;
// - in the Strategy Researcher's conversation, each finished campaign of automatic research keeps its result; its round
//   units are the campaign's process;
// - what the agent submitted with output_submit: a file it wrote, the file itself as the main file, or a finished unit's
//   receipt, with what the submission attached;
// - a reply the user saved.
// Anything else a turn made (a strategy candidate, a dataset, a factor, a file nobody submitted) has its own page or stays
// in the workspace; a unit's answer and a plan step's delivery are process.

import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import { createHash } from "node:crypto";
import { type Message, Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineDoc, defineExtension, defineTool, type DocumentReader, type EntryRecord, type Harness, GenerationTask, hook, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { EngineClient, EvidenceLabel, ImprovementCampaign, JsonObject, JsonValue, OutputAttachment, OutputPublication, OutputSpec, OutputView, TakenBack } from "../engine/client.ts";
import { datasetName } from "../shared/names.ts";
import { bodyOf, bodyPath } from "../shared/file-version.ts";
import { errorFields, logger } from "../log.ts";
import { currentPath, FileHistoryDoc, WorkspaceFiles, type FileReadAccess, type FileReadVersion } from "../workspace/files.ts";
import { RequestError } from "../shared/errors.ts";
import { formatOf } from "../shared/formats.ts";
import { urlOf } from "../shared/pages.ts";
import { RESEARCHER } from "../strategies/researcher.ts";
import { readText, textReadFields, type TextReadArgs } from "./budget.ts";
import { evidenceOf } from "./compaction.ts";
import { BindingDoc, ConversationsDoc, conversationId, conversationKey, initialRequestRoot, visibleHistory } from "./documents.ts";
import { recordReviewRead } from "./plan.ts";
import type { FactSite, WorkFactsWriter } from "./facts.ts";
import { PlanDoc, type RootDelivery, type RootDeliveryRequest } from "./plan.ts";
import { parseWorkFileRef, parseWorkResultRef, workResultRef } from "../shared/work-result.ts";
import { storedText } from "./work-files.ts";
import {
  addDirectMemoryExposure,
  allExposureIds,
  exposureRefsForRoot,
  fetchMemorySanitization,
  isExposureRefInvalid,
  isRootMemoryTainted,
  MemoryExposureDoc,
  mergeExposureRefs,
  type MemoryExposureRef,
  pinScopesToProject,
  redactMemoryText,
  resolveOriginSanitizations,
  scopesOf,
} from "./memory.ts";
import { factSite, MAX_NESTING, readWorkResultInTx, readWorkResultPublication, type UnitRecord, UnitInfoDoc, userConversation, WorkDoc } from "./work.ts";
import { TeamDoc } from "../team/team.ts";

const log = logger("outputs");

/** Characters of an output's one-line summary. */
const SUMMARY = 300;
/** Evidence handles kept with a unit's output: the latest it produced. */
const EVIDENCE = 20;
const BODY_VERSION_BATCH = 5000;
/** How long changes settle before a conversation's outputs are sent. */
const SETTLE_MS = 800;

/** Replies the user kept as outputs, by entry. */
/** What a model named each reply kept as an output, by its entry: the user's message is often only a go-ahead or a
 * correction, which names nothing. */
export const ReplyTitlesDoc = defineDoc<{ titles: Record<string, string> }>({
  kind: "raqs.reply-titles",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ titles: {} }),
});

/** How a model names a reply kept as an output. */
export const REPLY_TITLE_PROMPT =
  "Name this result for the list of the user's research outputs: 2 to 8 words in English naming what it answers or what it made (for example \"SSE 50 Data Refreshed to 23 October\" or \"Company X's Moat\"). When the user's message only approves or corrects earlier work, name the work it set going, not the message. Reply with the name alone, no quotes or final period.";

export const SavedDoc = defineDoc<{ entries: Record<string, { at: number }> }>({
  kind: "raqs.saved",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ entries: {} }),
});

/** A recorded comparison as text: the ranking on the shared objective, the trials counted and the selection-bias
 * estimates, then its limitations. */
export function comparisonText(comparison: JsonObject): string {
  const ranking = (comparison.ranking ?? []) as JsonObject[];
  const metric = (value: unknown) => (typeof value === "number" ? value.toFixed(4) : "—");
  const lines = ranking.map((row, index) => {
    const metrics = (row.metrics ?? {}) as JsonObject;
    return `${index + 1}. ${String(row.candidate)} (study ${String(row.study_id)}, run ${String(row.run_id)}): net return ${metric(metrics.net_return)}, Sharpe ${metric(metrics.sharpe)}, max drawdown ${metric(metrics.max_drawdown)}${typeof row.leader_confidence === "number" ? `; the leader ahead in ${(row.leader_confidence * 100).toFixed(0)}% of paired resamples` : ""}`;
  });
  const diagnostics = (comparison.diagnostics ?? {}) as JsonObject;
  const dsr = (diagnostics.dsr ?? {}) as JsonObject;
  const pboValue = typeof diagnostics.pbo === "number" ? diagnostics.pbo : ((diagnostics.pbo as JsonObject | null)?.pbo ?? null);
  return [
    "Ranking on the shared objective (search split):",
    ...lines,
    `${String(comparison.trials ?? "—")} experiments counted as trials.`,
    diagnostics.status === "measured" ? `Overfitting probability (PBO) ${metric(pboValue)}; deflated Sharpe probability ${metric(dsr.probability)}.` : `Selection-bias estimates: ${String(diagnostics.detail ?? diagnostics.status ?? "not measured")}.`,
    ...((comparison.limitations ?? []) as string[]).map((item) => `- ${item}`),
  ].join("\n");
}

/** A research report as text: its conclusion, findings and limitations, and the figures the platform measured for its
 * nominated strategy, its holdout check included. The report page holds the rest (setup, curves, every run). */
/** A body's versions as the page lists them, newest first: a body rendered again from the same facts is one version
 * (§175), as the engine counts them. Of two platform writes in a row, the earlier stands under the later when the later
 * has the same content key, or its first key at all; an edit in between keeps both. */
export function shownVersions<V extends { tool?: string; content?: string }>(written: readonly V[]): V[] {
  const again = (version: V, next: V | undefined) => version.tool === "output" && next?.tool === "output" && next.content !== undefined && (version.content === undefined || version.content === next.content);
  return written.filter((version, index) => !again(version, written[index + 1])).reverse();
}

/** A cited handle's label as the Artifact page lists it: a dataset by the name every page gives it, with its dates. */
export function evidenceLabel(named: EvidenceLabel): string {
  if (!named.dataset || !named.source) return named.label;
  return `Dataset · ${datasetName(named.source)}${named.first && named.last ? ` · ${named.first} to ${named.last}` : ""}`;
}

/** JSON with its keys sorted, so equal facts give one digest whatever order they were built in. */
function canonicalJson(value: JsonValue | undefined): string {
  return JSON.stringify(value, (_key, item) => (item && typeof item === "object" && !Array.isArray(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item));
}

/** What a research output's body says, from its study's report: the facts `reportText` renders and the content key
 * of the body is taken from (§175), so a change of rendering alone is not a new version. */
export function reportContent(report: JsonObject): JsonObject {
  const narrative = (report.narrative ?? {}) as JsonObject;
  const strings = (items: unknown) => (Array.isArray(items) ? items.map(String) : []);
  // The strategy it nominated, or the only one it measured.
  const strategies = ((Array.isArray(report.runs) ? report.runs : []) as JsonObject[]).filter((run) => run.purpose !== "factor" && run.metrics);
  const nominated = strategies.find((run) => run.nominated) ?? (strategies.length === 1 ? strategies[0] : undefined);
  const metrics = (nominated?.metrics ?? {}) as JsonObject;
  const holdout = ((report.acceptance as JsonObject | null | undefined)?.metrics ?? null) as JsonObject | null;
  return {
    verdict: String(narrative.verdict ?? "—"),
    findings: strings(narrative.findings),
    measured: nominated ? { net_return: metrics.net_return ?? null, sharpe: metrics.sharpe ?? null, max_drawdown: metrics.max_drawdown ?? null, holdout_net_return: holdout ? holdout.net_return ?? null : null } : null,
    simulated: Boolean(((report.setup as JsonObject | undefined)?.data as JsonObject | undefined)?.simulated),
    limitations: strings(narrative.limitations),
    next_steps: strings(narrative.next_steps),
  };
}

/** A research output's body: the report's conclusion and what bounds it, as a document with its sections. */
export function reportText(report: JsonObject): string {
  const content = reportContent(report);
  const list = (items: unknown) => (items as string[]).map((item) => `- ${item}`);
  const percent = (value: unknown) => (typeof value === "number" ? `${(value * 100).toFixed(2)}%` : "—");
  const measured = content.measured as JsonObject | null;
  const section = (heading: string, lines: string[]) => (lines.length ? ["", `## ${heading}`, "", ...lines] : []);
  return [
    "## Conclusion",
    "",
    String(content.verdict),
    ...section("Findings", list(content.findings)),
    ...section("Measured", [
      ...(measured ? [`Measured by the platform for the nominated strategy: net return ${percent(measured.net_return)}, Sharpe ${typeof measured.sharpe === "number" ? measured.sharpe.toFixed(2) : "—"}, maximum drawdown ${percent(measured.max_drawdown)}${measured.holdout_net_return !== null ? `; on the holdout, net return ${percent(measured.holdout_net_return)}` : "; not yet checked on the holdout"}.`] : []),
      ...(content.simulated ? ["On simulated data: it shows the method, not a market result."] : []),
    ]),
    ...section("Limitations", list(content.limitations)),
    ...section("Next steps", list(content.next_steps)),
  ].join("\n");
}

/** A submitted file's one line as a reader takes it in: a table by its size and columns, other text by its words. */
export function fileSummary(path: string, text: string): string {
  if (formatOf(path) === "markdown") return markdownSummary(text);
  if (formatOf(path) !== "csv") return oneLine(text);
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  const columns = (lines[0] ?? "").split(",").map((cell) => cell.trim().replace(/^"|"$/g, ""));
  return oneLine(`A table of ${Math.max(0, lines.length - 1)} rows: ${columns.join(", ")}`);
}

/** A Markdown body's one line. One that opens with a table, alone or under a heading, is summed up as a CSV file is (its
 * rows and columns) when nothing follows it, and by what follows when something does: a table flattened into one line
 * reads as noise. */
export function markdownSummary(text: string): string {
  const blocks = text.split(/\n\s*\n/).map((block) => block.trim()).filter(Boolean);
  const heading = blocks[0] && /^#{1,6}\s/.test(blocks[0]) && !blocks[0].includes("\n") ? blocks[0] : undefined;
  const table = blocks[heading ? 1 : 0]?.split("\n").map((line) => line.trim());
  if (!table || table.length < 2 || !table.every((line) => line.startsWith("|")) || !/^\|?\s*:?-{3,}/.test(table[1]!)) return oneLine(plainText(text));
  const rest = blocks.slice(heading ? 2 : 1);
  if (rest.length) return oneLine(plainText([heading, ...rest].filter(Boolean).join("\n\n")));
  const columns = table[0]!.replace(/^\||\|$/g, "").split("|").map((cell) => plainText(cell).trim());
  const rows = `a table of ${table.length - 2} row${table.length - 2 === 1 ? "" : "s"}: ${columns.join(", ")}`;
  return oneLine(heading ? `${plainText(heading).trim()}: ${rows}` : rows.charAt(0).toUpperCase() + rows.slice(1));
}

/** An output's id, as the engine names a conversation's output by its key. */
export function outputIdOf(conversation: string, key: string): string {
  return `output-${createHash("sha256").update(["conversation", conversation, key].join("\x1f")).digest("hex").slice(0, 16)}`;
}

/** What derivation and reading need: documents, and conversations' records. */
export type OutputSource = DocumentReader & { history(id: ConversationId, context: Context): Promise<readonly EntryRecord[]> };

/** One output as its conversation's records say it is, before its body is written. `file` is a submitted main file: the
 * agent's file is the body, never a copy the platform writes. */
/** One output as the conversation's records give it. `content`: the facts a derived body renders, whose digest keys its
 * versions (§175); a body without it is keyed by its text. */
export type Derived = { key: string; title: string; text: string; content?: JsonValue; file?: string; attachments: string[]; source: JsonObject; evidence: string[]; at: number };

/** What derivation reads outside the conversation's own records. */
export type Lookups = {
  /** The evidence handles a unit produced. */
  evidence(unit: ConversationId): Promise<string[]>;
  /** The first version of a study's report, which keys its output. */
  studyRoot(study: string): Promise<string>;
  /** A study's report as text, the body of its research output, with the facts the text renders. */
  report(study: string): Promise<{ text: string; content: JsonObject }>;
  /** The finished campaigns of the automatic research run in this conversation. */
  campaigns(conversation: string): Promise<{ strategy: string; name: string; campaign: ImprovementCampaign }[]>;
};

export const oneLine = (text: string, limit = SUMMARY): string => {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > limit ? `${flat.slice(0, limit - 1)}…` : flat;
};

/** Markdown read as plain words, for a one-line summary: no emphasis marks, heading or list markers, link syntax,
 * code fences or table rules. */
export const plainText = (text: string): string =>
  text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^\s*\|?\s*:?-{3,}.*$/gm, " ")
    .replace(/^\s{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
    .replace(/\*\*|__|`/g, "")
    .replace(/^[ \t]*\||\|[ \t]*$/gm, "")
    .replace(/[ \t]*\|[ \t]*/g, " · ");

const textOf = (message: Message | undefined): string =>
  message?.role === "assistant" ? message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim() : "";

/** The assistant's reply in an entry, if it is one. */
export function replyText(entry: EntryRecord | undefined): string {
  return (entry?.model ?? []).map(textOf).filter(Boolean).join("\n\n");
}

/** What a conversation's reverts took back (§58.11): the units they discarded, the entries they omitted and the
 * requests those entries began, so the outputs no longer derived from them read as taken back, not as replaced. */
export async function takenBackOf(read: OutputSource, id: ConversationId, context: Context): Promise<TakenBack> {
  const entries = await read.history(id, context);
  const reverts = entries.filter((entry) => entry.kind === "raqs.revert");
  const omitted = new Set(reverts.flatMap((entry) => (entry.edits ?? []).filter((edit) => edit.action === "omit").map((edit) => Number(edit.target))));
  const units = reverts.flatMap((entry) => (entry.data as { units?: string[] } | undefined)?.units ?? []);
  const requests = entries.flatMap((entry) => {
    const root = entry.kind === "raqs.user" && omitted.has(Number(entry.id)) ? (entry.data as { root?: unknown } | undefined)?.root : undefined;
    return typeof root === "string" ? [root] : [];
  });
  return { units: [...new Set(units)], entries: [...omitted], requests: [...new Set(requests)] };
}

/** The studies and rankings made below a unit, however deep (platform design §43): the reports of the studies its work
 * ran and the rankings its teams made, as attachments of the unit's output. */
async function madeBelow(read: OutputSource, id: ConversationId, context: Context, depth = 1): Promise<string[]> {
  const [work, team] = await Promise.all([read.snapshot(WorkDoc, id, context), read.snapshot(TeamDoc, id, context)]);
  const made = new Set<string>();
  for (const comparison of [...(team?.stages ?? []).map((stage) => stage.comparison), team?.selection?.comparison]) if (comparison) made.add(`comparison:${comparison}`);
  for (const unit of Object.values(work?.units ?? {})) {
    if (unit.studyId) made.add(`study:${unit.studyId}`);
    const below = conversationId(unit.conversation);
    if (below && depth < MAX_NESTING) for (const ref of await madeBelow(read, below, context, depth + 1)) made.add(ref);
  }
  return [...made];
}

/** A tool result's JSON, when it succeeded and is JSON. */
function resultOf(message: Message): JsonObject | undefined {
  if (message.role !== "toolResult" || message.isError) return undefined;
  try {
    const value = JSON.parse(message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("")) as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : undefined;
  } catch {
    return undefined;
  }
}

/** What output_submit recorded (§58.3), in its result's details: the output's key, its title, its main file or unit, and
 * what it attached as references. */
export type Submission = { key: string; title: string; file?: string; unit?: string; attach: string[]; evidence?: string[]; request?: string; call?: string };

const submissionOf = (message: Message): Submission | undefined =>
  message.role === "toolResult" && !message.isError && message.toolName === "output_submit" ? ((message.details as { submission?: Submission } | undefined)?.submission ?? undefined) : undefined;

/** Entries that begin a turn the agent answers: the user's message, a unit's report coming back, a round's brief. */
const OPENS_TURN = new Set(["raqs.user", "raqs.work-report", "raqs.round"]);

/** One turn as shown now: the request it belongs to, its tool calls, the rankings it recorded and what it submitted. */
type Turn = { root?: string; asked?: string; messages: Message[]; calls: Set<string>; replies: Set<number>; rankings: { artifact: string; comparison: JsonObject; at: number }[]; submissions: { submission: Submission; entry: number; at: number }[] };

/** When an entry was written: its latest message's time. */
const stampOf = (entry: EntryRecord): number => Math.max(0, ...(entry.model ?? []).map((message) => message.timestamp ?? 0));

type FileVersions = Record<string, readonly { by: string; conversation?: string; call?: string; tool?: string; sha: string | null }[]>;

/** The conversation's own turns as shown now. A turn a unit's report or a round opened belongs to the request before it. */
function turnsOf(entries: readonly EntryRecord[], id: ConversationId): Turn[] {
  const shown = visibleHistory(entries);
  const turns: Turn[] = [];
  for (const entry of entries) {
    if (entry.conversationId !== id || !shown.has(Number(entry.id))) continue;
    if (OPENS_TURN.has(entry.kind) || !turns.length) {
      const asked = entry.kind === "raqs.user" ? (entry.data as { text?: string; root?: string } | undefined) : undefined;
      turns.push({ root: asked?.root ?? turns.at(-1)?.root ?? initialRequestRoot(id), asked: asked?.text ?? turns.at(-1)?.asked, messages: [], calls: new Set(), replies: new Set(), rankings: [], submissions: [] });
    }
    const turn = turns.at(-1)!;
    if (replyText(entry)) turn.replies.add(Number(entry.id));
    for (const message of entry.model ?? []) {
      turn.messages.push(message);
      if (message.role === "assistant") for (const block of message.content) if (block.type === "toolCall") turn.calls.add(block.id);
      const ranking = message.role === "toolResult" && message.toolName === "study_compare" ? resultOf(message) : undefined;
      if (ranking && typeof ranking.artifact_id === "string") turn.rankings.push({ artifact: ranking.artifact_id, comparison: ranking, at: stampOf(entry) });
      const submission = submissionOf(message);
      if (submission) turn.submissions.push({ submission, entry: Number(entry.id), at: stampOf(entry) });
    }
  }
  return turns;
}

/** Each output key's latest submission among the entries shown now: a taken-back one goes, and an earlier one of the same
 * main file comes back as it was. */
function submissionsOf(turns: readonly Turn[]): Map<string, Turn["submissions"][number]> {
  const latest = new Map<string, Turn["submissions"][number]>();
  for (const turn of turns) for (const item of turn.submissions) latest.set(item.submission.key, item);
  return latest;
}

/** Files this conversation's agent wrote in request `root` that are in none of its outputs, neither main file nor
 * attachment, and still exist: what the turn-end guard reminds the agent of (§58.5). An output's body it edited is
 * already that output, in its next version. */
export async function unsubmitted(read: OutputSource, id: ConversationId, root: string, context: Context): Promise<string[]> {
  const [entries, history] = await Promise.all([read.history(id, context), read.snapshot(FileHistoryDoc, context)]);
  const turns = turnsOf(entries, id);
  const calls = new Set(turns.filter((turn) => turn.root === root).flatMap((turn) => [...turn.calls]));
  const files = history?.files ?? {};
  const delivered = new Set([...submissionsOf(turns).values()].flatMap(({ submission }) => [...(submission.file ? [`file:${submission.file}`] : []), ...submission.attach]).map((ref) => (ref.startsWith("file:") ? `file:${currentPath(files, ref.slice(5))}` : ref)));
  const key = conversationKey(id);
  return Object.entries(files as FileVersions)
    .filter(([path, versions]) => versions.at(-1)?.sha !== null && !delivered.has(`file:${path}`) && !bodyOf(path) && versions.some((version) => version.by === "agent" && version.conversation === key && version.call !== undefined && calls.has(version.call)))
    .map(([path]) => path);
}

/**
 * The outputs a user conversation has now, as its records say (§58.2). Team members, the platform's own background work
 * and nested work keep none of their own: what they made reaches Artifacts attached to what this conversation keeps or
 * submits.
 */
export async function outputsOf(read: OutputSource, files: WorkspaceFiles, id: ConversationId, context: Context, lookups: Lookups): Promise<Derived[]> {
  const key = conversationKey(id);
  const [work, saved, conversations, named, history] = await Promise.all([read.snapshot(WorkDoc, id, context), read.snapshot(SavedDoc, id, context), read.snapshot(ConversationsDoc, context), read.snapshot(ReplyTitlesDoc, id, context), read.snapshot(FileHistoryDoc, context)]);
  // A submitted file is wherever it is now: a conversation moved into a project took its files along.
  const now = (ref: string) => (ref.startsWith("file:") ? `file:${currentPath(history?.files ?? {}, ref.slice(5))}` : ref);
  // Automatic research: each finished campaign is the output, with the researcher's conclusion in its last round; its
  // rounds are its process.
  if (conversations?.items[key]?.agent === RESEARCHER) {
    const units = Object.values(work?.units ?? {});
    return Promise.all(
      (await lookups.campaigns(key)).map(async ({ strategy, name, campaign }): Promise<Derived> => {
        const outcome = campaign.outcome!;
        const last = campaign.rounds.findLast((round) => round.study_id && units.some((unit) => unit.studyId === round.study_id && unit.status === "done"));
        const unit = last ? units.find((item) => item.studyId === last.study_id) : undefined;
        const below = unit ? conversationId(unit.conversation) : undefined;
        const concluded = below ? ((await read.snapshot(UnitInfoDoc, below, context))?.answer ?? "").trim() : "";
        return {
          key: `campaign:${campaign.id}`,
          title: `Automatic research on ${name}, campaign ${campaign.number}`,
          text: [campaignText(name, campaign, strategy), ...(concluded ? ["", `The researcher's conclusion in round ${last!.number}:`, "", concluded] : [])].join("\n"),
          content: { name, strategy, campaign: campaign as unknown as JsonValue, concluded },
          // A strategy's proposed version, or the study a question's search found its best configuration in.
          attachments: outcome.proposal_id ? [`strategy:${strategy}`] : outcome.result === "found" && outcome.study ? [`study:${outcome.study}`] : [],
          source: { campaign: campaign.id, strategy, result: outcome.result, rounds: campaign.used.rounds, ...(outcome.proposal_id ? { proposal: outcome.proposal_id } : {}) },
          evidence: [],
          at: campaign.ended ?? campaign.started,
        };
      }),
    );
  }
  const found = new Map<string, Derived>();
  const keep = (output: Derived) => {
    const earlier = found.get(output.key);
    if (!earlier || earlier.at <= output.at) found.set(output.key, output);
  };
  const units = Object.entries(work?.units ?? {});
  const plans = await read.snapshot(PlanDoc, id, context);
  const entries = await read.history(id, context);
  // A unit that delivered a `done` result keeps its output visible across follow-up `work_send` work until taken back,
  // discarded, or replaced by a newer delivered unit (§43.9, §58.2, CX-RA-12).
  const unitDelivered = (unit: UnitRecord): boolean =>
    !unit.takenBack && unit.status !== "discarded" && (unit.status === "done" || unit.deliveredRef !== undefined);
  // Work done again on the same question (§43.9): once the later one delivered, the earlier is no output of its own.
  const replaced = new Set(units.flatMap(([, unit]) => (unit.replaces && unitDelivered(unit) ? [unit.replaces] : [])));
  /** Where a unit's work came from, as an output records it. */
  const origin = async (name: string, unit: UnitRecord) => {
    const below = conversationId(unit.conversation);
    const info = below ? await read.snapshot(UnitInfoDoc, below, context) : undefined;
    const step = unit.plan && unit.step ? plans?.plans[unit.plan]?.steps.find((item) => item.id === unit.step) : undefined;
    const pubRef = unit.status === "done" ? unit.resultRef : unit.deliveredRef ?? unit.resultRef;
    let text = (info?.answer ?? unit.summary ?? "").trim();
    if (unit.status !== "done" && unit.deliveredRef && unit.deliveredRef.entry !== unit.resultRef?.entry) {
      const published = entries.find((entry) => entry.conversationId === id && Number(entry.id) === unit.deliveredRef!.entry && entry.kind === "raqs.work-result");
      const publishedText = (published?.data as { text?: unknown } | undefined)?.text;
      if (typeof publishedText === "string" && publishedText.trim()) text = publishedText.trim();
    }
    return {
      below,
      text,
      evidence: step?.delivery?.evidence.length ? [...step.delivery.evidence] : below ? await lookups.evidence(below) : [],
      source: {
        request: info?.root ?? null,
        unit: name,
        unit_conversation: unit.conversation,
        mode: unit.mode,
        ...(unit.agent ? { agent: { id: unit.agent.id, name: unit.agent.name } } : {}),
        ...(unit.plan ? { plan: unit.plan, step: unit.step ?? null } : {}),
        ...(pubRef ? { work: `work:${conversationKey(id)}/${name}@${pubRef.entry}` } : {}),
      } as JsonObject,
    };
  };
  // What the platform measured: each research unit's report, and each research team's result.
  for (const [name, unit] of units) {
    if (!unitDelivered(unit) || unit.silent || unit.member || replaced.has(name)) continue;
    const research = unit.mode === "research" || Boolean(unit.studyId);
    const below = conversationId(unit.conversation);
    if (research) {
      if (!unit.studyId) continue;
      // A learning study delivers a candidate the user decides on in Agents, not an output.
      if (below && (await read.snapshot(BindingDoc, below, context))?.studyKind === "learning") continue;
      const { text, evidence, source } = await origin(name, unit);
      // What research delivers is its report: the unit's last words may be about later work sent to it (a wording fix),
      // so the body is the report as text; the unit's own answer stays in its steps.
      const [root, report] = await Promise.all([lookups.studyRoot(unit.studyId), lookups.report(unit.studyId).catch(() => undefined)]);
      keep({ key: `study:${root}`, title: unit.title.slice(0, 200), ...(report ? { text: report.text, content: report.content } : { text }), attachments: [`study:${unit.studyId}`], source, evidence, at: unit.created / 1000 });
      continue;
    }
    // A research team's members are studies on one measurement and its selection is the platform's ranking (§43, §58.2).
    if (unit.mode === "team" && below) {
      const team = await read.snapshot(TeamDoc, below, context);
      if (team?.kind !== "research") continue;
      const { text, evidence, source } = await origin(name, unit);
      const sealed = team.selection?.sealed;
      const measured = [sealed?.comparison, ...(sealed?.members.map(member => member.artifact_id) ?? [])].filter((ref): ref is string => typeof ref === "string");
      if (text) keep({ key: `unit:${name}`, title: unit.title.slice(0, 200), text, attachments: await madeBelow(read, below, context), source, evidence: [...new Set([...measured, ...evidence])], at: unit.created / 1000 });
    }
  }
  const turns = turnsOf(entries, id);
  // Rankings the conversation's own agent recorded.
  for (const turn of turns) {
    for (const ranking of turn.rankings) {
      const count = Array.isArray(ranking.comparison.ranking) ? ranking.comparison.ranking.length : 0;
      keep({ key: `comparison:${ranking.artifact}`, title: oneLine(turn.asked || `Ranking of ${count} candidates`, 120), text: comparisonText(ranking.comparison), attachments: [`comparison:${ranking.artifact}`], source: { request: turn.root ?? null, ranking: ranking.artifact }, evidence: [ranking.artifact], at: ranking.at / 1000 });
    }
  }
  // What the agent submitted: a file it wrote, or a finished unit's receipt.
  for (const [outputKey, { submission, entry, at }] of submissionsOf(turns)) {
    if (submission.file) {
      const main = currentPath(history?.files ?? {}, submission.file);
      // A main file since deleted delivers nothing; restoring it brings the output back.
      if (files.read(main) === null) continue;
      keep({ key: outputKey, title: submission.title, text: "", file: main, attachments: submission.attach.map(now), source: { submitted: entry, file: main, ...(submission.request ? { request: submission.request } : {}), ...(submission.call ? { call: submission.call } : {}) }, evidence: submission.evidence ?? [], at: at / 1000 });
      continue;
    }
    const unit = submission.unit ? work?.units[submission.unit] : undefined;
    if (!unit || !unitDelivered(unit)) continue;
    const { below, text, evidence, source } = await origin(submission.unit!, unit);
    const attachments = [...new Set([...submission.attach.map(now), ...(below ? await madeBelow(read, below, context) : [])])];
    if (text) keep({ key: outputKey, title: submission.title, text, attachments, source: { ...source, submitted: entry, ...(submission.call ? { call: submission.call } : {}) }, evidence: submission.call ? submission.evidence ?? [] : [...new Set([...evidence, ...(submission.evidence ?? [])])], at: at / 1000 });
  }
  // Replies the user saved.
  const savedAt = new Map(Object.entries(saved?.entries ?? {}).map(([entry, item]) => [Number(entry), item.at]));
  const shown = visibleHistory(entries);
  for (const [entryId, at] of savedAt) {
    const reply = shown.get(entryId);
    const text = replyText(reply);
    if (!reply || reply.conversationId !== id || !text) continue;
    const turn = turns.find((item) => item.replies.has(entryId));
    keep({ key: `reply:${reply.id}`, title: oneLine(named?.titles[reply.id] || turn?.asked || text, 120), text, attachments: [], source: { entry: Number(reply.id), request: turn?.root ?? null, saved: true }, evidence: [], at: (stampOf(reply) || at || 0) / 1000 });
  }
  return [...found.values()];
}

/** A finished campaign's result in words: what it concluded, how its best did against the version in use on the test,
 * and how much it searched. */
/** "1 round", "3 rounds". */
const counted = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

export function campaignText(name: string, campaign: ImprovementCampaign, subject = campaign.strategy): string {
  const outcome = campaign.outcome!;
  const percent = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? `${(value * 100).toFixed(2)}%` : "—");
  // A question's search (§43.9) is measured against its baseline and proposes nothing.
  const question = Boolean(subject?.startsWith("line-"));
  const against = outcome.against ?? (question ? "the baseline" : "the version in use");
  const RESULT: Record<string, string> = {
    proposed: "It found a better version, which waits for your decision on the strategy's page.",
    found: `Its best configuration was also better than ${against} on the test. Keeping it as a strategy is yours to decide.`,
    not_confirmed: `Its best configuration did not hold up on the test, so ${question ? "nothing was found" : "nothing is proposed"}.`,
    nothing_qualified: `No configuration beat ${against} consistently across the search period, so nothing was tested.`,
    time_limit: "It ran out of time before its final test, so nothing is proposed.",
    stopped: "It was stopped before its final test, so nothing is proposed.",
    failed: "It could not finish.",
  };
  const test = outcome.test;
  const diagnostics = outcome.diagnostics;
  const controls = test ? [
    { name: test.baseline ?? (question ? "the recorded baseline" : "the version in use"), figures: test.in_use },
    ...(test.controls ?? []),
  ] : [];
  const diagStatusLabel =
    diagnostics?.status === "measured_ok"
      ? "multiple-testing checks passed"
      : diagnostics?.status === "adverse"
        ? "multiple-testing flagged overfitting risk"
        : diagnostics?.status === "uncomputable"
          ? "multiple-testing robustness uncomputable (additional proof required)"
          : null;
  const diagTrialsText = diagnostics
    ? `${diagnostics.trials_raw ?? diagnostics.trials} trials counted${
        typeof diagnostics.trials_effective === "number" && Number.isFinite(diagnostics.trials_effective)
          ? ` (${diagnostics.trials_effective.toFixed(1)} effective independent)`
          : ""
      }`
    : "";
  return [
    `Automatic research on ${name}, campaign ${campaign.number}: ${RESULT[outcome.result] ?? outcome.result}`,
    // The engine writes these as clauses; each line here stands alone, and a preview runs the lines together.
    ...(outcome.why ? ["", sentence(outcome.why)] : []),
    ...(outcome.reasons?.length ? ["", ...outcome.reasons.map((reason) => `- ${sentence(reason)}`)] : []),
    ...(test
      ? ["", `On the test (${test.window[0]} to ${test.window[1]}), after costs: the best configuration ${percent(test.candidate.net_return)}, ${controls.map(control => `${control.name} ${percent(control.figures?.net_return)}`).join("; ")}.`]
      : []),
    ...(test && (campaign.earlier_looks ?? 0) > 0 ? ["", `Earlier work had already looked at this test period (${campaign.earlier_looks} recorded looks). This is not a fresh independent validation.`] : []),
    "",
    `It ran ${counted(campaign.used.rounds, "round")} and ${counted(campaign.used.experiments, "backtest")}${diagnostics ? `; ${diagTrialsText}, overfitting probability ${percent(diagnostics.pbo)}, deflated Sharpe probability ${percent(diagnostics.deflated_sharpe)}${diagStatusLabel ? ` (${diagStatusLabel})` : ""}` : ""}.`,
  ].join("\n");
}

/** Keeps each user conversation's outputs with the engine, writing their bodies, and reads an output's body. */
/** The finished campaigns of the automatic research run in a conversation: the latest, which the status carries
 * whole, and the earlier ones it lists by outline. `finished` keeps campaigns that can no longer change. */
export async function finishedCampaigns(
  engine: Pick<EngineClient, "improvementLoops" | "improvementStatus" | "improvementCampaign">,
  conversation: string,
  finished: Map<string, ImprovementCampaign>,
): Promise<{ strategy: string; name: string; campaign: ImprovementCampaign }[]> {
  const loop = (await engine.improvementLoops()).find((item) => item.conversation === conversation);
  if (!loop) return [];
  const status = await engine.improvementStatus(loop.strategy);
  const latest = status.campaign?.ended && status.campaign.outcome ? [status.campaign] : [];
  const earlier = await Promise.all(
    status.campaigns
      .filter((entry) => entry.ended && entry.result)
      .map(async (entry) => {
        const campaign = finished.get(entry.id) ?? (await engine.improvementCampaign(loop.strategy, entry.id));
        if (campaign.outcome) finished.set(entry.id, campaign);
        return campaign;
      }),
  );
  return [...latest, ...earlier.filter((campaign) => campaign.outcome)].map((campaign) => ({ strategy: loop.strategy, name: status.name, campaign }));
}

type WorkPublication = Awaited<ReturnType<typeof readWorkResultPublication>>;
type PublicationMemoryCheck = (
  read: DocumentReader, recipient: ConversationId, context: Context,
) => (publication: WorkPublication) => Promise<readonly MemoryExposureRef[]>;

function workPublicationKeys(references: readonly unknown[]): string[] {
  const keys = new Set<string>();
  for (const reference of references) {
    if (typeof reference !== "string") continue;
    const ref = parseWorkFileRef(reference) ?? parseWorkResultRef(reference);
    if (ref) keys.add(workResultRef(ref.owner, ref.unit, ref.entry));
  }
  return [...keys];
}

export class OutputKeeper {
  private readonly sent = new Map<string, string>();
  private readonly syncedWorkRevision = new Map<string, number>();
  private readonly waiting = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly running = new Map<string, Promise<void>>();
  private backfillDone?: Promise<number>;
  /** A finished unit's evidence never changes: read once. Nor does a study's first version, nor a finished campaign. */
  private readonly handles = new Map<string, string[]>();
  private readonly roots = new Map<string, string>();
  private readonly finished = new Map<string, ImprovementCampaign>();

  private readonly engine: EngineClient;
  private readonly source: () => OutputSource | undefined;
  private readonly files: WorkspaceFiles;
  private readonly commit: Harness["commit"];
  private readonly publicationMemoryCheck?: PublicationMemoryCheck;
  private readonly memoryEnabled?: (root?: string) => boolean;
  /** Names a reply kept as an output, by a model, from the user's message, the reply and what it made. */
  private readonly name: ((asked: string, reply: string, made: readonly string[], site: FactSite, signal?: AbortSignal) => Promise<string | undefined>) | undefined;
  /** Replies being named, or whose naming failed in this process: each is asked for once. */
  private readonly naming = new Set<string>();
  private readonly namesPending = new Set<Promise<void>>();
  private readonly namingAbort = new AbortController();

  constructor(engine: EngineClient, source: () => OutputSource | undefined, files: WorkspaceFiles, commit: Harness["commit"], name?: (asked: string, reply: string, made: readonly string[], site: FactSite, signal?: AbortSignal) => Promise<string | undefined>, publicationMemoryCheck?: PublicationMemoryCheck, memoryEnabled?: (root?: string) => boolean) {
    this.engine = engine;
    this.source = source;
    this.files = files;
    this.commit = commit;
    this.name = name;
    this.publicationMemoryCheck = publicationMemoryCheck;
    this.memoryEnabled = memoryEnabled;
  }

  /** The engine owns record type: a shared artifact prefix is not proof of a measured comparison. */
  attachment(ref: string): Promise<OutputAttachment> {
    return this.engine.outputAttachment(ref);
  }

  /** Only answers actually present in the user's visible conversation can serve as the delivery. */
  async reply(id: ConversationId, entry: number, context: Context): Promise<string | null> {
    const entries = (await this.source()?.history(id, context)) ?? [];
    const found = visibleHistory(entries).get(entry);
    return found?.conversationId === id && found.kind === "pi.assistant" ? replyText(found) || null : null;
  }

  /** Finds a visible assistant reply in `id` after `afterEntry` (stopping before any subsequent user turn) for legacy Task migration. */
  async legacyReply(id: ConversationId, afterEntry: number, context: Context): Promise<{ entry: number; text: string; at: number } | null> {
    const entries = (await this.source()?.history(id, context)) ?? [];
    const shown = visibleHistory(entries);
    let candidate: { entry: number; text: string; at: number } | null = null;
    for (const [entryId, entry] of shown) {
      if (entryId <= afterEntry) continue;
      if (entry.conversationId === id && entry.kind === "raqs.user" && candidate) break;
      if (entry.conversationId === id && entry.kind === "pi.assistant") {
        const text = replyText(entry);
        if (text) candidate = { entry: entryId, text, at: stampOf(entry) };
      }
    }
    return candidate;
  }

  async rootDelivery(api: ToolExecutionApi, delivery: RootDeliveryRequest, context: Context): Promise<RootDelivery> {
    const id = api.conversationId;
    if (delivery.kind === "output") {
      const found = await this.ownPublication(id, delivery, context);
      return { kind: "output", output: found.id, publication: found.publication, sha256: found.body.sha256 };
    }
    const entries = (await this.source()?.history(id, context)) ?? [];
    const entry = delivery.entry ?? Number(entries.findLast(entry => entry.conversationId === id && entry.model?.some(message =>
      message.role === "assistant" && message.content.some(block => block.type === "toolCall" && block.id === api.callId)))?.id);
    const text = await this.reply(id, entry, context);
    if (!text) throw new RequestError("Put the actual answer text in the visible assistant message making this call, or name its exact visible entry");
    return { kind: "answer", entry, sha256: createHash("sha256").update(text).digest("hex") };
  }

  async ownPublication(id: ConversationId, reference: { output: string; publication: string }, context: Context) {
    await this.sync(id, context);
    const found = await this.publication(reference.output, reference.publication);
    if (!await this.readablePublication(id, found)) throw new RequestError("The exact Output publication is not a readable delivery of this conversation");
    return found;
  }

  async rootDeliveryReadable(id: ConversationId, delivery: RootDelivery, context: Context): Promise<boolean> {
    return (await this.rootDeliveryText(id, delivery, context)) !== null;
  }

  /** The accepted original, checked against its frozen identity before another reader uses its text. */
  async rootDeliveryText(id: ConversationId, delivery: RootDelivery, context: Context, model?: { reader: DocumentReader; evidence: readonly string[] }): Promise<string | null> {
    try {
      if (delivery.kind === "output") {
        const found = await this.publication(delivery.output, delivery.publication);
        if (found.body.sha256 !== delivery.sha256 || found.text === null || createHash("sha256").update(found.text).digest("hex") !== delivery.sha256 || !await this.readablePublication(id, found)) return null;
        if (model) {
          await this.validateBodyReferences(model.reader, id, [...model.evidence, found.source.work, ...found.evidence.map(item => item.ref)], found.body, context);
        }
        return found.text;
      }
      const found = await this.reply(id, delivery.entry, context);
      if (found === null || createHash("sha256").update(found).digest("hex") !== delivery.sha256) return null;
      if (model) await this.validateWorkReferences(model.reader, id, model.evidence, context);
      return found;
    } catch {
      return null;
    }
  }

  private async readablePublication(owner: ConversationId, found: OutputPublication & { text: string | null }): Promise<boolean> {
    if (found.conversation !== conversationKey(owner) || found.state === "taken_back" || !found.text?.trim() || found.attachments.some(item => item.missing)) return false;
    try {
      await Promise.all(found.attachments.flatMap((item, index) => item.kind === "study"
        ? [this.engine.publishedReport(found.id, found.publication, index)] : []));
      return true;
    } catch {
      return false;
    }
  }

  /** A publication reader uses only the captured manifest and content-addressed originals. */
  async publication(id: string, version: string): Promise<OutputPublication & { text: string | null; body_available: boolean }> {
    const published = await this.engine.outputPublication(id, version);
    const text = this.files.stored(published.body.sha256);
    return { ...published, text, body_available: text !== null, attachments: published.attachments.map(item =>
      item.kind === "file" && (!item.sha256 || !this.files.storedBytes(item.sha256)) ? { ...item, missing: true } : item) };
  }

  async preparePublication(api: ToolExecutionApi, submission: Submission, original: { text: string; source: JsonObject; evidence: string[]; attachments: string[] }, context: Context) {
    const id = api.conversationId;
    const key = conversationKey(id);
    const derived: Derived = { ...original, key: submission.key, title: submission.title, ...(submission.file ? { file: submission.file } : {}), at: Date.now() / 1000 };
    const spec = (await this.written(key, [derived], context))[0]!;
    const versions = Object.entries(spec.file_versions ?? {});
    if (spec.body && spec.body_digest) versions.push([spec.body, spec.body_digest]);
    const inherited = await this.bodyWorkKeys(api, versions.flatMap(([path, sha256]) =>
      sha256 ? [{ path, realPath: this.files.realPath(path), sha256 }] : []), context);
    const evidence = [...new Set([...original.evidence, ...inherited.flat()])];
    if (evidence.length > 40) throw new RequestError("An output records at most 40 selected evidence references");
    if (evidence.length) submission.evidence = evidence;
    spec.evidence = evidence;
    const binding = await this.source()?.snapshot(BindingDoc, id, context);
    return { spec, project: binding?.project ?? null };
  }

  async publish(api: ToolExecutionApi, prepared: { spec: OutputSpec; project: string | null }, context: Context): Promise<OutputPublication> {
    await this.validateWorkReferences(api, api.conversationId, [prepared.spec.source.work, ...prepared.spec.evidence], context);
    return this.engine.publishOutput(conversationKey(api.conversationId), prepared.project, String(api.callId), prepared.spec);
  }

  publishedFile(sha256: string): Buffer | null {
    return this.files.storedBytes(sha256);
  }

  checkWorkPublication(read: DocumentReader, recipient: ConversationId, publication: Awaited<ReturnType<typeof readWorkResultPublication>>, context: Context) {
    return this.publicationMemoryCheck?.(read, recipient, context)(publication);
  }

  /** Enforce source-conversation / root memory & project-scope checks on non-Work outputs (reply:N, file submissions, rankings)
   *  so move(alpha->beta) and memory_forget immediately block/hide outputs that relied on withdrawn or foreign-project memory (W3-RQ4-P1-03). */
  async checkOutputSourceMemory(
    read: DocumentReader,
    recipient: ConversationId,
    output: Pick<OutputView, "id" | "conversation" | "source" | "title" | "summary"> & { bodyText?: string },
    context: Context,
  ): Promise<{ allowed: boolean; memoryRefs: MemoryExposureRef[] }> {
    const sourceConvId = output.conversation ? conversationId(output.conversation) : undefined;
    if (sourceConvId === undefined) return { allowed: true, memoryRefs: [] };
    const sourceExposure = await read.snapshot(MemoryExposureDoc, sourceConvId, context);
    if (!sourceExposure || (allExposureIds(sourceExposure).size === 0 && !sourceExposure.forgotten.length)) {
      return { allowed: true, memoryRefs: [] };
    }
    const [sourceBinding, recipientBinding] = await Promise.all([
      read.snapshot(BindingDoc, sourceConvId, context),
      read.snapshot(BindingDoc, recipient, context),
    ]);
    const sourceRoot = typeof output.source?.request === "string" && output.source.request.trim()
      ? output.source.request.trim()
      : undefined;
    const enabled = this.memoryEnabled ? this.memoryEnabled(sourceRoot) : true;
    const pinnedSourceScopes = pinScopesToProject(scopesOf(sourceBinding), recipientBinding?.project);
    const sourceSan = await fetchMemorySanitization(this.engine, pinnedSourceScopes, enabled, sourceExposure);
    const originSanitization = await resolveOriginSanitizations(this.engine, recipientBinding, enabled, sourceExposure);
    const anyLookupFailed =
      sourceSan.lookupFailed || [...originSanitization.values()].some((s) => s.lookupFailed);
    if (anyLookupFailed) return { allowed: false, memoryRefs: [] };
    const textToCheck = [output.title, output.summary, output.bodyText ?? ""].filter(Boolean).join("\n");
    const validity = {
      ...sourceSan,
      exposure: sourceExposure,
      ...(originSanitization.size ? { originSanitization } : {}),
    };
    if (sourceRoot && isRootMemoryTainted(sourceRoot, textToCheck, validity)) {
      return { allowed: false, memoryRefs: [] };
    }
    const allEntries = [
      ...sourceSan.entries,
      ...[...originSanitization.values()].flatMap((s) => s.entries),
    ];
    const literalTargets = enabled ? allEntries.filter((e) => !e.active) : allEntries;
    if (literalTargets.length && textToCheck && redactMemoryText(textToCheck, literalTargets, "__RAQS_REDACTED__") !== textToCheck) {
      return { allowed: false, memoryRefs: [] };
    }
    const directRefs = sourceRoot ? exposureRefsForRoot(sourceExposure, sourceRoot, "direct") : [];
    if (!enabled && directRefs.length > 0) {
      return { allowed: false, memoryRefs: [] };
    }
    if (directRefs.some((ref) => isExposureRefInvalid(ref, validity))) {
      return { allowed: false, memoryRefs: [] };
    }
    const recipientScopeKey = JSON.stringify(scopesOf(recipientBinding));
    const sourceScopeKey = JSON.stringify(pinnedSourceScopes);
    const propagated = directRefs.map((ref) =>
      ref.originScopes?.length || sourceScopeKey === recipientScopeKey
        ? ref
        : { ...ref, originScopes: pinnedSourceScopes },
    );
    return { allowed: true, memoryRefs: propagated };
  }

  async visibleOutputs(read: DocumentReader, recipient: ConversationId, outputs: readonly OutputView[], context: Context): Promise<OutputView[]> {
    let candidates = [...outputs];
    if (this.publicationMemoryCheck) {
      const keys = candidates.map(output => workPublicationKeys([output.source.work, ...output.evidence]));
      const results = await this.workPublicationChecks(read, recipient, new Set(keys.flat()), context);
      candidates = candidates.filter((_, index) => keys[index]!.every(key => Array.isArray(results.get(key))));
    }
    const sourceChecks = await Promise.all(
      candidates.map((output) =>
        this.checkOutputSourceMemory(read, recipient, { ...output, bodyText: this.body(output) }, context),
      ),
    );
    return candidates.filter((_, index) => sourceChecks[index]!.allowed);
  }

  /** A path is an alternate reader of the same published bytes, including versions kept at a previous path. */
  checkBodyFiles: FileReadAccess = async (api, versions, context) => {
    const keys = await this.bodyWorkKeys(api, versions, context);
    const checks = await this.workPublicationChecks(api, api.conversationId, new Set(keys.flat()), context);
    // W3-RQ5-P1-07: Also enforce checkOutputSourceMemory for non-Work output files (reply:N, output_submit(file))
    // resolved via `.raqs-outputs/` bodyOf() or engine fileHolders() so agent read/files_find never bypasses memory checks.
    const history = (await api.snapshot(FileHistoryDoc, context))?.files ?? {};
    const movedFrom = new Map<string, string[]>();
    const pathSet = new Set(versions.flatMap(({ path, realPath }) => [path, realPath]));
    for (const [old, records] of Object.entries(history)) {
      if (!records.at(-1)?.moved) continue;
      const at = currentPath(history, old);
      if (pathSet.has(at)) movedFrom.set(at, [...(movedFrom.get(at) ?? []), old]);
    }
    const heldMap = versions.length ? await this.engine.fileHolders().catch(() => null) : {};
    const outputCache = new Map<string, OutputView | null>();
    const loadOutput = async (outId: string): Promise<OutputView | null> => {
      if (outputCache.has(outId)) return outputCache.get(outId)!;
      try {
        const out = await this.engine.output(outId, { current: true });
        outputCache.set(outId, out);
        return out;
      } catch {
        outputCache.set(outId, null);
        return null;
      }
    };
    const grants = new Map<string, MemoryExposureRef[]>();
    for (const [index, version] of versions.entries()) {
      const refs = keys[index]!.map(key => checks.get(key));
      if (!refs.every(Array.isArray)) continue;
      let merged = mergeExposureRefs(undefined, refs.flat());
      const names = new Set([version.path, version.realPath, ...(movedFrom.get(version.path) ?? []), ...(movedFrom.get(version.realPath) ?? [])]);
      const outputIds = new Set<string>();
      for (const name of names) {
        const bId = bodyOf(name);
        if (bId) outputIds.add(bId);
        if (heldMap) {
          for (const holder of heldMap[name] ?? []) {
            if (typeof holder.id === "string" && holder.id.startsWith("output-")) outputIds.add(holder.id);
          }
        }
      }
      if (heldMap === null && [...names].some((n) => Boolean(bodyOf(n)) || (history[n]?.some((r) => r.by === "agent")))) {
        // Fail closed when fileHolders lookup failed on an agent/output file.
        continue;
      }
      let blocked = false;
      for (const outId of outputIds) {
        const out = await loadOutput(outId);
        if (!out) {
          blocked = true;
          break;
        }
        const srcMem = await this.checkOutputSourceMemory(api, api.conversationId, { ...out, bodyText: this.body(out) }, context);
        if (!srcMem.allowed) {
          blocked = true;
          break;
        }
        if (srcMem.memoryRefs.length) merged = mergeExposureRefs(merged, srcMem.memoryRefs);
      }
      if (!blocked) grants.set(version.path, merged);
    }
    return {
      visible: new Set(grants.keys()),
      record: paths => recordOutputWorkRead(api, mergeExposureRefs(undefined, paths.flatMap(path => grants.get(path) ?? [])), context),
    };
  };

  private async bodyWorkKeys(read: DocumentReader, versions: readonly FileReadVersion[], context: Context): Promise<string[][]> {
    if (!versions.length) return [];
    const history = (await read.snapshot(FileHistoryDoc, context))?.files ?? {};
    const paths = new Set(versions.flatMap(({ path, realPath }) => [path, realPath]));
    const movedFrom = new Map<string, string[]>();
    for (const [old, records] of Object.entries(history)) {
      if (!records.at(-1)?.moved) continue;
      const at = currentPath(history, old);
      if (paths.has(at)) movedFrom.set(at, [...(movedFrom.get(at) ?? []), old]);
    }
    const wanted: { path: string; sha256: string }[] = [];
    const positions = new Map<string, number>();
    const groups = versions.map(({ path, realPath, sha256 }) => {
      const names = new Set([path, realPath, ...(movedFrom.get(path) ?? []), ...(movedFrom.get(realPath) ?? [])]);
      return [...names].map(name => {
        const key = `${sha256}:${name}`;
        const existing = positions.get(key);
        if (existing !== undefined) return existing;
        const index = wanted.push({ path: name, sha256 }) - 1;
        positions.set(key, index);
        return index;
      });
    });
    const references: string[][] = [];
    for (let start = 0; start < wanted.length; start += BODY_VERSION_BATCH) {
      const batch = await this.engine.outputBodyWorkReferences(wanted.slice(start, start + BODY_VERSION_BATCH), context.abortSignal);
      references.push(...batch.references);
    }
    return groups.map(group => workPublicationKeys(group.flatMap(index => references[index]!)));
  }

  async validateBodyReferences(read: DocumentReader, recipient: ConversationId, references: readonly unknown[], version: { path: string; sha256: string } | undefined, context: Context) {
    const keys = version ? (await this.bodyWorkKeys(read, [{ ...version, realPath: this.files.realPath(version.path) }], context))[0]! : [];
    return this.validateWorkReferences(read, recipient, [...references, ...keys], context);
  }

  /** Output grants preserve the exact Work original and its current Memory eligibility. */
  async validateWorkReferences(read: DocumentReader, recipient: ConversationId, references: readonly unknown[], context: Context): Promise<MemoryExposureRef[]> {
    if (!this.publicationMemoryCheck) return [];
    const keys = workPublicationKeys(references);
    const results = await this.workPublicationChecks(read, recipient, keys, context);
    let refs: MemoryExposureRef[] = [];
    for (const key of keys) {
      const result = results.get(key)!;
      if (result instanceof RequestError) throw result;
      refs = mergeExposureRefs(refs, result);
    }
    return refs;
  }

  private async workPublicationChecks(read: DocumentReader, recipient: ConversationId, keys: Iterable<string>, context: Context) {
    const refs = [...keys].map(key => [key, parseWorkResultRef(key)!] as const);
    const results = new Map<string, readonly MemoryExposureRef[] | RequestError>();
    if (!refs.length || !this.publicationMemoryCheck) return results;
    const publications = await this.commit(async tx => {
      const found = new Map<string, WorkPublication>();
      for (const [key, ref] of refs) {
        try {
          found.set(key, await readWorkResultInTx(tx, ref.owner, ref.entry, ref.unit));
        } catch (error) {
          if (!(error instanceof RequestError)) throw error;
          results.set(key, error);
        }
      }
      return found;
    }, context);
    const check = this.publicationMemoryCheck(read, recipient, context);
    await Promise.all([...publications].map(async ([key, publication]) => {
      try {
        results.set(key, await check(publication));
      } catch (error) {
        if (!(error instanceof RequestError)) throw error;
        results.set(key, error);
      }
    }));
    return results;
  }

  /** An Artifact grants reading only its selected immutable evidence, never control of another conversation's work. */
  async readEvidence(id: string, reference: string, args: TextReadArgs = {}, context: Context = BG, publication?: string, modelReader?: ToolExecutionApi): Promise<JsonObject> {
    const version = publication ? await this.engine.outputPublication(id, publication) : undefined;
    const originalRef = version?.evidence.find(item => item.ref === reference && !item.missing);
    if (version ? !originalRef : !(await this.engine.output(id)).evidence.includes(reference)) throw new RequestError("This reference is not recorded evidence of this output");
    const file = parseWorkFileRef(reference);
    const ref = file ?? parseWorkResultRef(reference);
    if (!ref) {
      if (publication && originalRef?.report) {
        const original = await this.engine.publishedEvidence(id, publication, reference);
        return readText(JSON.stringify(original, null, 2), args, { output: id, publication, evidence_ref: reference, section: "evidence" });
      }
      if (publication && originalRef?.sha256) {
        if (args.keyword !== undefined || args.from_line !== undefined || args.to_line !== undefined) throw new RequestError("Use offset pagination on the published engine evidence");
        const { content, ...page } = await this.engine.publishedEvidence(id, publication, reference, args.offset);
        return { ...page, output: id, publication, section: "evidence", text: content ?? "" };
      }
      throw new RequestError("Use its existing reader to open this exact evidence reference");
    }
    const original = await readWorkResultPublication({ commit: this.commit }, ref.owner, ref.entry, ref.unit, context);
    if (modelReader) {
      const refs = await this.checkWorkPublication(modelReader, modelReader.conversationId, original, context);
      await recordOutputWorkRead(modelReader, refs, context);
    }
    const text = file ? (original.files[file.file] ? storedText(this.files, original.files[file.file]!) ?? null : null) : original.text;
    if (text === null) throw new RequestError("That exact evidence file is unavailable or binary");
    return readText(text, args, { output: id, ...(publication ? { publication } : {}), section: "evidence", evidence_ref: reference, unit: original.unit, status: original.status });
  }

  private stopped = false;

  /** Nothing more is sent: the harness is closing. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.namingAbort.abort();
    for (const timer of this.waiting.values()) clearTimeout(timer);
    this.waiting.clear();
    await Promise.allSettled([this.backfillDone, ...this.running.values(), ...this.namesPending]);
  }

  /** Send a conversation's outputs once its changes settle; several changes in a moment send once. */
  schedule(id: ConversationId): void {
    if (this.stopped) return;
    const key = conversationKey(id);
    clearTimeout(this.waiting.get(key));
    this.waiting.set(key, setTimeout(() => {
      this.waiting.delete(key);
      void this.sync(id).catch((error: unknown) => log.warn("outputs not sent", { conversation: key, ...errorFields(error) }));
    }, SETTLE_MS));
  }

  /** Check whether durable WorkDoc changes (or cold-restart settled units) require a projection sync before reading. */
  private async workNeedsSync(id: ConversationId, context: Context = BG): Promise<boolean> {
    const read = this.source();
    if (!read) return false;
    const key = conversationKey(id);
    const [conversations, work] = await Promise.all([
      read.snapshot(ConversationsDoc, context),
      read.snapshot(WorkDoc, id, context),
    ]);
    if (!conversations?.items[key]) return false;
    const rev = work?.outputsRevision ?? 0;
    const synced = this.syncedWorkRevision.get(key);
    if (synced !== undefined) return rev > synced;
    if (rev > 0) return true;
    const hasDelivered = Object.values(work?.units ?? {}).some(
      (unit) => !unit.silent && !unit.member && !unit.takenBack && unit.status !== "discarded" && (unit.status === "done" || unit.deliveredRef !== undefined),
    );
    if (!hasDelivered) {
      this.syncedWorkRevision.set(key, rev);
      return false;
    }
    return true;
  }

  /** Send what a conversation has pending now, as a turn or API reader about to read its catalog needs. */
  async flush(id: ConversationId): Promise<void> {
    if (this.stopped) return;
    const key = conversationKey(id);
    for (let pass = 0; pass < 3; pass++) {
      const waiting = this.waiting.get(key);
      if (waiting) {
        clearTimeout(waiting);
        this.waiting.delete(key);
        await this.sync(id);
        continue;
      }
      const inflight = this.running.get(key);
      if (inflight) {
        await inflight;
        continue;
      }
      if (await this.workNeedsSync(id)) {
        await this.sync(id);
        continue;
      }
      return;
    }
  }

  /** Send a conversation's outputs now, one send at a time per conversation; an unchanged set sends nothing. */
  async sync(id: ConversationId, context: Context = BG): Promise<void> {
    if (this.stopped) return;
    const key = conversationKey(id);
    const before = this.running.get(key) ?? Promise.resolve();
    const next = before.catch(() => undefined).then(() => this.send(id, context));
    this.running.set(key, next);
    try {
      await next;
    } finally {
      if (this.running.get(key) === next) this.running.delete(key);
    }
  }

  /**
   * A conversation being removed: what it delivered stays, marked as from a removed conversation, since every output is
   * a deliberate submission, a user's save or a measured result (§58.7). Nothing is sent afterwards.
   */
  async release(id: ConversationId, context: Context = BG): Promise<void> {
    const read = this.source();
    if (!read) return;
    const key = conversationKey(id);
    clearTimeout(this.waiting.get(key));
    this.waiting.delete(key);
    await this.running.get(key)?.catch(() => undefined);
    const [derived, binding, back] = await Promise.all([outputsOf(read, this.files, id, context, this.lookups(read, context)), read.snapshot(BindingDoc, id, context), takenBackOf(read, id, context)]);
    await this.engine.syncOutputs(key, binding?.project ?? null, await this.written(key, derived, context), true, back);
    this.sent.delete(key);
    this.syncedWorkRevision.delete(key);
  }

  private lookups(read: OutputSource, context: Context): Lookups {
    return {
      evidence: (unit) => this.evidence(read, unit, context),
      studyRoot: (study) => this.studyRoot(study),
      report: async (study) => {
        const report = await this.engine.report(study);
        return { text: reportText(report), content: reportContent(report) };
      },
      campaigns: (conversation) => this.campaigns(conversation),
    };
  }

  private async send(id: ConversationId, context: Context): Promise<void> {
    if (this.stopped) return;
    const read = this.source();
    if (!read) return;
    const key = conversationKey(id);
    // A removed conversation's records outlive it in the store; its outputs were settled when it was removed.
    if (!(await read.snapshot(ConversationsDoc, context))?.items[key]) return;
    const workRev = (await read.snapshot(WorkDoc, id, context))?.outputsRevision ?? 0;
    const [derived, binding, back] = await Promise.all([outputsOf(read, this.files, id, context, this.lookups(read, context)), read.snapshot(BindingDoc, id, context), takenBackOf(read, id, context)]);
    if (this.stopped) return;
    const project = binding?.project ?? null;
    const outputs = await this.written(key, derived, context);
    const digest = createHash("sha256").update(JSON.stringify({ project, outputs, back })).digest("hex");
    if (this.sent.get(key) !== digest) {
      await this.engine.syncOutputs(key, project, outputs, false, back);
      this.sent.set(key, digest);
    }
    const prevRev = this.syncedWorkRevision.get(key) ?? -1;
    if (workRev > prevRev) this.syncedWorkRevision.set(key, workRev);
    if (this.name && !this.stopped) {
      const naming = this.nameReplies(id, derived, context)
        .catch((error: unknown) => { if (!this.stopped) log.warn("replies not named", { conversation: key, ...errorFields(error) }); })
        .finally(() => this.namesPending.delete(naming));
      this.namesPending.add(naming);
    }
  }

  /** Name each reply kept as an output once, then send again with the names. Until then it is titled by the user's
   * message. */
  private async nameReplies(id: ConversationId, derived: readonly Derived[], context: Context): Promise<void> {
    const read = this.source();
    if (!read || !this.name || this.stopped) return;
    const titles = (await read.snapshot(ReplyTitlesDoc, id, context))?.titles ?? {};
    const pending = derived.filter((output) => output.key.startsWith("reply:") && !titles[output.key.slice("reply:".length)] && !this.naming.has(`${conversationKey(id)}/${output.key}`));
    let named = false;
    for (const output of pending) {
      if (this.stopped) break;
      const key = `${conversationKey(id)}/${output.key}`;
      if (this.naming.has(key)) continue;
      this.naming.add(key);
      const site = await factSite(read, id, context);
      const root = typeof output.source.request === "string" ? output.source.request : `output-title:${conversationKey(id)}/${output.key}`;
      if (this.stopped) break;
      const title = await this.name(output.title, output.text.slice(0, 1500), output.attachments, { ...site, root }, this.namingAbort.signal).catch((error: unknown) => void log.warn("reply not named", { output: output.key, ...errorFields(error) }));
      if (this.stopped) break;
      if (!title) continue;
      await this.commit(async (tx) => void ((await tx.doc(ReplyTitlesDoc, id)).titles[output.key.slice("reply:".length)] = title), context);
      named = true;
    }
    if (named) this.schedule(id);
  }

  /** Write each body that is new or whose source text changed since the platform last wrote it, and say what the
   * engine keeps: the body's path and the digest of the file as it is now (an agent may have edited it). */
  private async written(key: string, derived: readonly Derived[], context: Context): Promise<OutputSpec[]> {
    const read = this.source();
    const history = read ? (await read.snapshot(FileHistoryDoc, context))?.files ?? {} : {};
    const writes: { path: string; sha: string; before: string | null; content: string }[] = [];
    const specs = derived.map((output): OutputSpec => {
      const file_versions = Object.fromEntries(output.attachments.flatMap(ref => ref.startsWith("file:") ? [[ref.slice(5), this.files.capture(ref.slice(5))]] : []));
      // A submitted file is its own body, captured in the workspace history without copying it into another file.
      if (output.file) {
        const sha = this.files.capture(output.file);
        const text = sha ? this.files.stored(sha) ?? "" : "";
        return { key: output.key, title: output.title, summary: fileSummary(output.file, text), body: output.file, body_digest: sha, attachments: output.attachments, file_versions, source: output.source, evidence: output.evidence, at: output.at };
      }
      const id = outputIdOf(key, output.key);
      const path = bodyPath(key, id);
      const wanted = createHash("sha256").update(output.text).digest("hex");
      // What the body says: the facts it renders, or its text; a new rendering of the same facts is the same version.
      const content = createHash("sha256").update(output.content === undefined ? output.text : canonicalJson(output.content)).digest("hex");
      const last = (history[path] ?? []).findLast((version) => version.tool === "output");
      if (output.text && (last?.sha !== wanted || this.files.read(path) === null)) {
        const before = this.files.capture(path);
        const sha = this.files.store(output.text);
        this.files.put(path, sha);
        writes.push({ path, sha, before, content });
      }
      const sha = output.text ? this.files.capture(path) : null;
      const text = sha ? this.files.stored(sha) ?? "" : "";
      return {
        key: output.key,
        title: output.title,
        summary: markdownSummary(text),
        body: text ? path : null,
        body_digest: sha,
        // The key says what the platform rendered: a body the agent edited since is versioned by its text.
        ...(text && text === output.text ? { content_key: content } : {}),
        attachments: output.attachments,
        file_versions,
        source: output.source,
        evidence: output.evidence,
        at: output.at,
      };
    });
    if (writes.length) {
      await this.commit(async (tx) => {
        for (const write of writes) await WorkspaceFiles.record(tx, write.path, { sha: write.sha, before: write.before, at: Date.now(), by: "agent", conversation: key, tool: "output", content: write.content });
      }, context);
    }
    return specs;
  }

  private async evidence(read: OutputSource, unit: ConversationId, context: Context): Promise<string[]> {
    const key = conversationKey(unit);
    const known = this.handles.get(key);
    if (known) return known;
    // A unit whose transcript is gone cites nothing; it must not keep its conversation's other outputs from being sent.
    const messages = await read.history(unit, context).then(entries => [...visibleHistory(entries).values()].flatMap(entry => entry.model ?? []), () => [] as readonly Message[]);
    const found = evidenceOf(messages).map(([handle]) => handle).slice(-EVIDENCE);
    this.handles.set(key, found);
    return found;
  }

  /** The output a research unit's report is kept as, for a submission that names that unit. */
  async studyOutput(conversation: string, study: string): Promise<string> {
    return outputIdOf(conversation, `study:${await this.studyRoot(study).catch(() => study)}`);
  }

  async currentPublication(id: string): Promise<string | null> {
    return (await this.engine.output(id, { current: true }).catch(() => undefined))?.publication ?? null;
  }

  private async studyRoot(study: string): Promise<string> {
    const known = this.roots.get(study);
    if (known) return known;
    const report = (await this.engine.report(study)) as { thread?: { versions?: { study_id: string }[] } };
    const root = report.thread?.versions?.[0]?.study_id ?? study;
    this.roots.set(study, root);
    return root;
  }

  private campaigns(conversation: string): Promise<{ strategy: string; name: string; campaign: ImprovementCampaign }[]> {
    return finishedCampaigns(this.engine, conversation, this.finished);
  }

  /** Every user conversation once, as at startup: outputs recorded before this existed, and any send that failed. */
  backfill(context: Context = BG): Promise<number> {
    if (this.stopped) return Promise.resolve(0);
    if (this.backfillDone) return this.backfillDone;
    const current = this.backfillOnce(context).finally(() => { if (this.backfillDone === current) this.backfillDone = undefined; });
    this.backfillDone = current;
    return current;
  }

  private async backfillOnce(context: Context): Promise<number> {
    const read = this.source();
    if (!read) return 0;
    const keys = Object.keys((await read.snapshot(ConversationsDoc, context))?.items ?? {});
    let sent = 0;
    for (const key of keys) {
      if (this.stopped) break;
      const id = conversationId(key);
      if (!id) continue;
      try {
        await this.sync(id, context);
        sent += 1;
      } catch (error) {
        log.warn("outputs not sent", { conversation: key, ...errorFields(error) });
      }
    }
    return sent;
  }

  /** An output's body: its file as it is now, or its summary while none was written. */
  body(output: OutputView): string {
    return this.bodyView(output).text;
  }

  bodyView(output: OutputView): { text: string; representation: "body_text" | "summary_only"; version?: { path: string; sha256: string } } {
    const bytes = output.body ? this.files.bytes(output.body) : null;
    return !output.body || bytes === null ? { text: output.summary, representation: "summary_only" } : {
      text: bytes.toString("utf8"), representation: "body_text", version: { path: output.body, sha256: createHash("sha256").update(bytes).digest("hex") },
    };
  }

  /** The title of the conversation an output came from, as the user named it. */
  async conversationTitle(key: string | null, context: Context = BG): Promise<string | null> {
    if (!key) return null;
    return (await this.source()?.snapshot(ConversationsDoc, context))?.items[key]?.title ?? null;
  }
}

/** What an output carries, in words: each by name when there are one or two (the file “plan.md”), else counted
 * ("3 research reports and 1 ranking"). */
export function attachmentsText(attachments: readonly Pick<OutputAttachment, "kind" | "title">[]): string {
  const NAMES: Record<string, [string, string]> = { study: ["research report", "research reports"], comparison: ["ranking", "rankings"], file: ["file", "files"], dataset: ["dataset", "datasets"], factor: ["factor", "factors"], strategy: ["strategy", "strategies"] };
  const join = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? ""));
  if (attachments.length <= 2) return join(attachments.map((item) => `the ${NAMES[item.kind]?.[0] ?? item.kind} “${item.title}”`));
  const counts = new Map<string, number>();
  for (const item of attachments) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return join([...counts].map(([kind, count]) => `${count} ${NAMES[kind]?.[count === 1 ? 0 : 1] ?? kind}`));
}

/** Where a path an agent names lands in the workspace: relative to its working folder, as `write` takes it, or the
 * workspace path a file's receipt gives (`workspace_path`), which the turn-end reminder names too. */
async function workspacePath(files: WorkspaceFiles, api: ToolExecutionApi, path: string, context: Context): Promise<string> {
  const resolved = api.env ? await api.env.absolutePath(path, context) : undefined;
  const relative = files.path(resolved?.ok ? resolved.value : path);
  return files.read(relative) === null && files.read(files.path(path)) !== null ? files.path(path) : relative;
}

/**
 * output_submit (§58.3): the agent the user talks to delivers a file it wrote, or a finished unit's receipt, as an output.
 * Nothing is recorded beyond the result: derivation reads the submissions in the entries shown now, so taking back the
 * turn takes the submission back.
 */
export function outputSubmitExtension(files: WorkspaceFiles, keeper: OutputKeeper, source: () => OutputSource | undefined) {
  type Prepared = Awaited<ReturnType<OutputKeeper["preparePublication"]>> & { submission: Submission; aside: string[] };
  async function publish(api: ToolExecutionApi, { submission, aside, ...prepared }: Prepared, context: Context) {
    const published = await keeper.publish(api, prepared, context);
    const output = published.id;
    return {
      output: [{ type: "text" as const, text: JSON.stringify({ output, publication: published.publication, reference: `${output}@${published.publication}`, link: urlOf({ page: "artifact", params: { id: output, publication: published.publication } }), main: submission.file ?? `the answer of ${submission.unit}`, carries: submission.attach, ...(aside.length ? { not_attached: aside, why: "a record section or ordinary evidence is cited in the text, by its handle; attach takes files, reports (study-…) and actual cohort rankings" } : {}), note: "Read the published body with output_read before adopting it as a self-executed step's output. Use its exact publication when it is the accepted Task delivery." }) }],
      details: { submission },
    };
  }
  const submit = defineTool({
    name: "output_submit",
    replay: "safe",
    // After the calls beside it: a file written in the same round exists when it is submitted.
    executionMode: "sequential",
    description:
      "Deliver to the user what you made for them: it becomes an output in their Artifacts, with its own page, versions " +
      "and export, and later work in the project finds it. Give its main file (a file you wrote, as write takes paths) or " +
      "a finished work unit of this conversation, whose answer becomes the main file; attach more files (paths), reports " +
      "(study-…) and rankings (their record ids). A research unit's report and a ranking you recorded are kept by the " +
      "platform already. Submitting the same main file or unit again changes its title and attachments; editing the file " +
      "makes its next version. A draft you are still working on is not submitted yet. Returns the output's id and the " +
      "link to its page, which you may give the user. Select evidence references actually read successfully in this request " +
      "to record the originals this output uses; reading or naming an unrelated reference does not attach it automatically.",
    parameters: Type.Object({
      title: Type.String({ minLength: 2, maxLength: 120, description: "What it delivers, in the user's words" }),
      file: Type.Optional(Type.String({ minLength: 1, maxLength: 400, description: "The main file: a file you wrote, by the path write took or the workspace_path it returned; or a file a work unit returned, by its exact work:…#file=N reference after reading it" })),
      unit: Type.Optional(Type.String({ pattern: "^u[0-9]+$", description: "A finished work unit of this conversation: its answer is the main file" })),
      attach: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { maxItems: 20, description: "Files (paths, or a work unit's returned work:…#file=N references after reading them), reports (study-…) and rankings (art-…) that go with it" })),
      evidence: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { maxItems: 40, description: "Exact evidence references successfully read in this request that this output uses; for a Work original use its immutable work:owner/unit@entry reference, never a mutable local unit name" })),
    }),
    execute: async (args, api, context) => {
      const saved = await api.memo<Prepared>("publication", context);
      if (saved) return await publish(api, saved, context);
      if (Boolean(args.file) === Boolean(args.unit)) throw new RequestError("Name its main file or a finished unit, one of them");
      // A private trial (a replay's arm) delivers nothing to the user's Artifacts: it is told what would be kept, and the
      // run goes on as the replayed turn did (cf on §305's L2).
      if ((await api.snapshot(BindingDoc, api.conversationId, context))?.trial) {
        const kept = { trial: true, kept: false, would_keep: { title: args.title, ...(args.file ? { main: args.file } : { unit: args.unit }), attach: args.attach ?? [], evidence: args.evidence ?? [] }, note: "This run is a trial: nothing was added to the user's Artifacts." };
        return { output: [{ type: "text" as const, text: JSON.stringify(kept) }] };
      }
      const key = conversationKey(api.conversationId);
      const read = source();
      const [history, work, records] = await Promise.all([api.snapshot(FileHistoryDoc, context), api.snapshot(WorkDoc, api.conversationId, context), read?.history(api.conversationId, context)]);
      const owned = async (path: string) => {
        const at = await workspacePath(files, api, path, context);
        if (files.read(at) === null) throw new RequestError(`${path} does not exist; write it first, or name a file you wrote`);
        // The user's material is never credited to an agent (§46.6): it shows under Used when it was read.
        if ((history?.files[at] ?? [])[0]?.by === "user") throw new RequestError(`${path} is the user's file: what the user brought is never an agent's output`);
        return at;
      };
      const entries = [...visibleHistory(records ?? []).values()];
      const successful = new Set(evidenceOf(entries.flatMap(entry => (entry.model ?? []).filter(message => message.role === "toolResult" && !message.isError))).map(([ref]) => ref));
      // A file a work unit returned is delivered at its handed-back version, never by copying its text (§203.1 step 5):
      // a read-only view over the same stored bytes, recorded with its original producer. Delivering it is the
      // coordinator's decision, so it reads the exact file first.
      const adopted: string[] = [];
      const adopt = async (reference: string): Promise<string | undefined> => {
        const ref = parseWorkFileRef(reference);
        if (!ref) return undefined;
        if (!successful.has(reference)) throw new RequestError(`Read ${reference} with work_result in this conversation before delivering it`);
        const publication = await readWorkResultPublication({ commit: (change, ctx) => api.commit(change, ctx) }, ref.owner, ref.entry, ref.unit, context);
        await keeper.checkWorkPublication(api, api.conversationId, publication, context);
        const file = publication.files[ref.file];
        if (!file) throw new RequestError("That published work result has no such returned file");
        const view = files.materialize(file);
        await api.commit(async (tx) => {
          if (!(await tx.doc(FileHistoryDoc)).files[view]?.some((version) => version.sha === file.sha256)) {
            await WorkspaceFiles.record(tx, view, { sha: file.sha256, before: null, at: Date.now(), by: "agent", ...(file.producer.conversation ? { conversation: file.producer.conversation } : {}), tool: "work_return", snapshot: file });
          }
        }, context);
        if (!adopted.includes(reference)) adopted.push(reference);
        return view;
      };
      let main: { file: string } | { unit: string };
      // An output's body is that output: an edit of it is its next version, and submitting it again would make a second
      // output of one text (R5 rerun on B07b: the study's report revised by body_path, then submitted as a new output).
      const body = args.file ? bodyOf(args.file) : undefined;
      if (body) throw new RequestError(`${args.file} is the body of ${body}: your edit is already its next version, and nothing is to be submitted. Say in your answer what changed, and link it as ${body}.`);
      if (args.file) main = { file: (await adopt(args.file)) ?? await owned(args.file) };
      else {
        const record = work?.units[args.unit!];
        if (!record) throw new RequestError(`No work unit ${args.unit} here; see work_status`);
        if (record.member) throw new RequestError(`${args.unit} is a team member: its team's result is its starter's to deliver`);
        if (record.studyId || record.mode === "research") {
          await keeper.sync(api.conversationId, context);
          const id = record.studyId ? await keeper.studyOutput(key, record.studyId) : undefined;
          const current = id ? await source()?.snapshot(ConversationsDoc, context).then(() => keeper.currentPublication(id)).catch(() => undefined) : undefined;
          throw new RequestError(`${args.unit} is a research unit: its report is kept already as ${id ?? "an output"}${current ? ` (publication ${current})` : ""}`);
        }
        if (record.status !== "done") throw new RequestError(`${args.unit} has not finished (${record.status}); submit its receipt once it has`);
        main = { unit: args.unit! };
      }
      // What this conversation's work made, or one of its tool calls read: what it may attach.
      const turns = turnsOf(entries, api.conversationId);
      const made = new Set([...(read ? await madeBelow(read, api.conversationId, context) : []), ...turns.flatMap((turn) => turn.rankings.map((ranking) => `comparison:${ranking.artifact}`))]);
      const attach: string[] = [];
      const evidence: string[] = [];
      const site = await factSite(api, api.conversationId, context);
      const consumed = new Set(evidenceOf(turns.filter(turn => turn.root === site.root).flatMap(turn => turn.messages).filter(message => message.role === "toolResult" && !message.isError)).map(([ref]) => ref));
      for (const ref of args.evidence ?? []) {
        // An output is a publication, as a factor is a definition (the engine's evidence_handle): what it rests on is cited.
        if (/^output-[0-9a-f]{16}$/.test(ref)) throw new RequestError(`${ref} names an output, not evidence: cite what it rests on (its study, runs or work references, which output_read lists), and say in the text which output you built on`);
        if (!consumed.has(ref)) throw new RequestError(`${ref} was not successfully read in this request; read its exact original before selecting it as evidence`);
        evidence.push(ref);
      }
      const used = (ref: string) => { if (successful.has(ref)) evidence.push(ref); };
      // A section of a record is cited in the text, not attached: it is set aside and said so, and the rest goes through
      // (S1 on r60, finding 154: two such pointers refused the whole submission, five good attachments with it).
      const aside: string[] = [];
      for (const ref of args.attach ?? []) {
        const view = await adopt(ref);
        if (view) {
          if (!attach.includes(`file:${view}`)) attach.push(`file:${view}`);
          continue;
        }
        if (/^(?:art|study)-[0-9a-f]+:/.test(ref)) {
          used(ref);
          aside.push(ref);
          continue;
        }
        const record = /^study-[0-9a-f]+$/.test(ref) ? `study:${ref}` : /^art-[0-9a-f]+$/.test(ref) ? `comparison:${ref}` : undefined;
        if (record && !made.has(record) && !successful.has(ref)) throw new RequestError(`${ref} is not this conversation's: attach reports and rankings its work made or a tool call here read`);
        if (record?.startsWith("comparison:") && (await keeper.attachment(record)).missing) {
          used(ref);
          aside.push(ref);
          continue;
        }
        const item = record ?? `file:${await owned(ref)}`;
        if (!attach.includes(item)) attach.push(item);
      }
      // The exact returned files it delivers are originals it uses.
      evidence.push(...adopted);
      const outputKey = "file" in main ? `file:${main.file}` : `unit:${main.unit}`;
      if (new Set(evidence).size > 40) throw new RequestError("An output records at most 40 selected evidence references");
      const submission: Submission = { key: outputKey, title: args.title.trim(), ...main, attach, request: site.root, call: String(api.callId), ...(evidence.length ? { evidence: [...new Set(evidence)] } : {}) };
      let prepared: Awaited<ReturnType<OutputKeeper["preparePublication"]>>;
      if ("file" in main) {
        prepared = await keeper.preparePublication(api, submission, { text: "", source: { file: main.file, request: site.root, call: submission.call! }, evidence: submission.evidence ?? [], attachments: attach }, context);
      } else {
        const unit = work!.units[main.unit]!;
        const below = conversationId(unit.conversation)!;
        const info = await api.snapshot(UnitInfoDoc, below, context);
        if (!unit.resultRef) throw new RequestError("This Work has no exact published handback");
        const handback = await readWorkResultPublication({ commit: (change, ctx) => api.commit(change, ctx) }, key, unit.resultRef.entry, main.unit, context);
        const ref = `work:${key}/${main.unit}@${unit.resultRef.entry}`;
        await keeper.checkWorkPublication(api, api.conversationId, handback, context);
        const sources: JsonObject = { request: info?.root ?? null, call: submission.call!, unit: main.unit, unit_conversation: unit.conversation, mode: unit.mode, work: ref,
          ...(unit.agent ? { agent: { id: unit.agent.id, name: unit.agent.name } } : {}),
          ...(unit.plan ? { plan: unit.plan, step: unit.step ?? null } : {}) };
        const reported = read ? await madeBelow(read, below, context) : [];
        submission.evidence = [...new Set([ref, ...(submission.evidence ?? [])])];
        prepared = await keeper.preparePublication(api, submission, { text: handback.text.trim(), source: sources, attachments: [...new Set([...attach, ...reported])], evidence: submission.evidence }, context);
      }
      return await publish(api, await api.memo("publication", { ...prepared, submission, aside }, context), context);
    },
  });
  return defineExtension({ name: "output-submit", tools: [submit] });
}

/**
 * How agents read outputs, and when a conversation's outputs are sent: after each response of a user conversation
 * (a unit's report arrives there as a message the agent answers, so its output follows that answer).
 */
async function recordOutputWorkRead(api: ToolExecutionApi, refs: readonly MemoryExposureRef[] | undefined, context: Context): Promise<void> {
  if (!refs?.length) return;
  const { root } = await factSite(api, api.conversationId, context);
  await api.commit(async tx => {
    addDirectMemoryExposure(await tx.doc(MemoryExposureDoc, api.conversationId), root, refs);
  }, context);
}

export function outputsExtension(engine: EngineClient, keeper: OutputKeeper, facts: WorkFactsWriter) {
  const projectNames = async (): Promise<Map<string, string>> => {
    const [active, archived] = await Promise.all([engine.projects().catch(() => []), engine.projects(true).catch(() => [])]);
    return new Map([...active, ...archived].map((project) => [project.id, project.name]));
  };
  /** What it carries, as an agent reads it: each attachment's kind, title and line, and how to open it. */
  const carried = (output: OutputView) =>
    output.attachments.map((item) => ({
      kind: item.kind,
      title: item.title,
      ...(item.line ? { line: item.line.slice(0, 200) } : {}),
      ...(item.kind === "study" ? { study: item.id, read: "study_inspect" } : item.kind === "file" ? { file: item.id, read: "read" } : item.kind === "dataset" ? { dataset: item.id, read: "data_describe" } : item.kind === "comparison" ? { ranking: item.id, read: "artifact_read" } : {}),
      ...(item.missing ? { missing: true } : {}),
    }));
  const read = defineTool({
    name: "output_read",
    description:
      "Read an output: what one piece of work delivered, as your project context lists under Outputs or output_find " +
      "finds, in this project or another (ids output-…). By default read its actual first body page with provenance; " +
      "use keyword with context, lines or offset for relevant omitted original text. section overview returns navigation " +
      "metadata only and does not establish what the unread body contains. Carry body_sha256 from a read to refuse a " +
      "changed body on continuation. Its body is a file (body_path) you may edit when the work calls for it; a report it carries is revised with " +
      "study_draft. section evidence with a recorded Work reference reads that exact cited publication without granting Work control. " +
      "Say which output you built on, and its project when it is another one.",
    parameters: Type.Object({
      id: Type.String({ pattern: "^output-[0-9a-f]{16}$" }),
      publication: Type.Optional(Type.String({ pattern: "^pub-[0-9a-f]{24}$", description: "Read one immutable publication and its own attachment and evidence versions" })),
      section: Type.Optional(Type.Union([Type.Literal("body"), Type.Literal("overview"), Type.Literal("evidence")])),
      reference: Type.Optional(Type.String({ minLength: 1, maxLength: 400, description: "With section evidence: an exact published Work reference recorded in this output's evidence" })),
      body_sha256: Type.Optional(Type.String({ pattern: "^[0-9a-f]{64}$", description: "Expected actual body identity from the preceding read; changed text is refused, never silently substituted" })),
      ...textReadFields,
    }),
    execute: async (args, api, context) => {
      const user = await userConversation(api, api.conversationId, context);
      await keeper.sync(user, context);
      // A project decides what a conversation sees by default, not what it may read (platform design §41).
      const output = await engine.output(args.id, { current: true });
      if (args.section === "evidence") {
        if ((await api.snapshot(BindingDoc, api.conversationId, context))?.kind === "study") throw new RequestError("Read study evidence through its frozen source grants; an output reference does not widen that scope");
        if (!args.reference || args.body_sha256) throw new RequestError("Choose a recorded evidence reference; body_sha256 applies to the output body");
        const srcMem = await keeper.checkOutputSourceMemory(api, api.conversationId, { ...output, bodyText: keeper.body(output) }, context);
        if (!srcMem.allowed) throw new RequestError("This output is unavailable because a memory source it relied on is no longer valid.");
        // W3-RQ5-P1-07: Validate output/publication `source.work` references BEFORE serving non-work: evidence
        // (e.g. study-... or art-...) so withdrawn Work memory cannot leak via `output_read(section="evidence")`.
        const pubObj = args.publication ? await keeper.publication(output.id, args.publication) : undefined;
        const workSrcRefs = await keeper.validateWorkReferences(
          api,
          api.conversationId,
          [output.source.work, pubObj?.source.work],
          context,
        );
        const combinedRefs = mergeExposureRefs(workSrcRefs, srcMem.memoryRefs);
        if (combinedRefs.length) await recordOutputWorkRead(api, combinedRefs, context);
        const page = await keeper.readEvidence(output.id, args.reference, args, context, args.publication, api);
        const supplied = typeof page.text === "string" && page.text.length > 0 || Array.isArray(page.hits) && page.hits.length > 0;
        const site = await factSite(api, api.conversationId, context);
        facts.record({ ...site, kind: supplied ? "read" : "listed", detail: { output: output.id, section: "evidence", evidence_ref: args.reference } });
        if (typeof page.text === "string" && page.text.length > 0) {
          const off = typeof page.offset === "number" ? page.offset : 0;
          const total =
            typeof page.total === "number"
              ? page.total
              : typeof page.total_chars === "number"
                ? page.total_chars
                : typeof page.length === "number"
                  ? page.length
                  : off + page.text.length;
          const rawNext = typeof page.next_offset === "number" ? page.next_offset : null;
          const endOffset = off + page.text.length;
          const exhausted = rawNext === null && endOffset >= total;
          const complete = off === 0 && exhausted;
          const nextOff = exhausted ? null : (rawNext ?? endOffset);
          // W3-RQ3-P1-04: Reading section='evidence' proves reading `args.reference` ONLY — never credit bare `output.id`.
          await recordReviewRead(api, [args.reference], page.text, context, {
            offset: off,
            endOffset,
            total,
            nextOffset: nextOff,
            complete,
            isOverview: false,
          }).catch(() => undefined);
        }
        return { output: [{ type: "text" as const, text: JSON.stringify(page) }], details: { output: output.id, ...(supplied ? { evidence_ref: args.reference } : {}) } };
      }
      if (args.reference) throw new RequestError("A reference is read with section evidence");
      if (args.publication) {
        const published = await keeper.publication(output.id, args.publication);
        const srcMem = await keeper.checkOutputSourceMemory(
          api,
          api.conversationId,
          { ...output, title: published.title, summary: published.summary, bodyText: published.text ?? "" },
          context,
        );
        if (!srcMem.allowed) throw new RequestError("This output is unavailable because a memory source it relied on is no longer valid.");
        const workRefs = await keeper.validateBodyReferences(api, api.conversationId, [published.source.work, ...published.evidence.map(item => item.ref)], published.body, context);
        const refs = mergeExposureRefs(workRefs, srcMem.memoryRefs);
        if (args.body_sha256 && args.body_sha256 !== published.body.sha256) throw new RequestError("The body SHA belongs to a different publication");
        const { text, ...metadata } = published;
        const evidence_ref = `${output.id}@${published.publication}`;
        const result = args.section === "overview" || text === null ? metadata : readText(text, args, { ...metadata, evidence_ref } as unknown as JsonObject);
        const read = "text" in result && typeof result.text === "string" && result.text.length > 0;
        await recordOutputWorkRead(api, refs, context);
        // W3-RQ3-P1-04 / W3-RQ4-P1-05: Record cryptographic ReadReceipt for `output_read(..., publication)`.
        // Only alias bare `output.id` when reading the current live publication; historical publications credit
        // ONLY `output.id@publication` so outdated versions never forge coverage of the current output.
        if (args.section !== "overview" && read && text !== null) {
          const resObj = result as JsonObject;
          const resText = resObj.text as string;
          const off = typeof resObj.offset === "number" ? resObj.offset : 0;
          const total = typeof resObj.total === "number" ? resObj.total : text.length;
          const rawNext = typeof resObj.next_offset === "number" ? resObj.next_offset : null;
          const endOffset = off + resText.length;
          const exhausted = rawNext === null && endOffset >= total;
          const complete = off === 0 && exhausted;
          const nextOff = exhausted ? null : (rawNext ?? endOffset);
          const isCurrentPublication =
            !output.not_current &&
            output.publication !== undefined &&
            published.publication === output.publication;
          const handles = isCurrentPublication ? [output.id, evidence_ref] : [evidence_ref];
          await recordReviewRead(api, handles, resText, context, {
            offset: off,
            endOffset,
            total,
            nextOffset: nextOff,
            complete,
            isOverview: false,
          }).catch(() => undefined);
        }
        return { output: [{ type: "text", text: JSON.stringify(result) }], details: { output: output.id, publication: published.publication, ...(read ? { evidence_ref } : {}) } };
      }
      const original = keeper.bodyView(output), body = original.text;
      const srcMem = await keeper.checkOutputSourceMemory(
        api,
        api.conversationId,
        { ...output, bodyText: body },
        context,
      );
      if (!srcMem.allowed) throw new RequestError("This output is unavailable because a memory source it relied on is no longer valid.");
      const workRefs = await keeper.validateBodyReferences(api, api.conversationId, [output.source.work, ...output.evidence], original.version, context);
      const refs = mergeExposureRefs(workRefs, srcMem.memoryRefs);
      const here = (await api.snapshot(BindingDoc, user, context))?.project ?? null;
      const from = output.projects[0] ?? null;
      const reply = (body: JsonObject) => ({ output: [{ type: "text" as const, text: JSON.stringify(body) }], details: { output: output.id } });
      const project: JsonObject = from ? { project: (await projectNames()).get(from) ?? from, in_this_project: from === here } : { project: null };
      const digest = createHash("sha256").update(body).digest("hex");
      if (args.body_sha256 && args.body_sha256 !== digest) throw new RequestError("The output body changed since the preceding read; reread its current original and reconcile before continuing");
      const metadata: JsonObject = {
          id: output.id,
          title: output.title,
          ...project,
          from: { conversation: await keeper.conversationTitle(output.conversation, context), agent: (output.source.agent as JsonObject | undefined)?.name ?? null, when: new Date(output.updated * 1000).toISOString().slice(0, 10) },
          summary: output.summary,
          ...(output.not_current ? { not_current: output.not_current } : {}),
          numbers: output.labels.includes("backtested") ? "measured by the platform" : "as written: follow its evidence before relying on a number",
          carries: carried(output),
          evidence: output.evidence,
          ...(output.body ? { body_path: output.body } : {}),
          publication: output.publication ?? null,
          versions: output.versions,
          body_sha256: digest,
          stored_body_digest: output.body_digest,
          length: body.length,
          representation: original.representation,
      };
      const site = await factSite(api, api.conversationId, context);
      const origin: JsonObject = { output: output.id, from_request: (output.source.request as string | null | undefined) ?? null, from_conversation: output.conversation, from_project: from, body_sha256: digest, output_version: output.versions };
      if (args.section === "overview") {
        if (args.offset !== undefined || args.keyword !== undefined || args.from_line !== undefined || args.to_line !== undefined || args.context !== undefined) throw new RequestError("Choose output overview or an original body selector, not both");
        await recordOutputWorkRead(api, refs, context);
        facts.record({ ...site, kind: "listed", detail: { ...origin, section: "overview" } });
        return reply({ ...metadata, read: "Read the original with output_read section body (the default); an overview does not establish that unread content lacks a field." });
      }
      const page = readText(body, args, { ...metadata, section: "body", reader: "output_read" });
      await recordOutputWorkRead(api, refs, context);
      const supplied = (typeof page.text === "string" && page.text.length > 0) || (Array.isArray(page.hits) && page.hits.length > 0);
      if (typeof page.text === "string" && page.text.length > 0) {
        const off = typeof page.offset === "number" ? page.offset : 0;
        const total = typeof page.total === "number" ? page.total : body.length;
        const rawNext = typeof page.next_offset === "number" ? page.next_offset : null;
        const endOffset = off + page.text.length;
        const exhausted = rawNext === null && endOffset >= total;
        const complete = off === 0 && exhausted;
        const nextOff = exhausted ? null : (rawNext ?? endOffset);
        await recordReviewRead(api, [output.id, ...(output.body ? [`file:${output.body}`] : [])], page.text, context, {
          offset: off,
          endOffset,
          total,
          nextOffset: nextOff,
          complete,
          isOverview: false,
        }).catch(() => undefined);
      }
      facts.record({ ...site, kind: supplied ? "read" : "listed", detail: { ...origin, section: "body", selector: args.keyword !== undefined ? "keyword" : args.from_line !== undefined || args.to_line !== undefined ? "lines" : "offset", ...(typeof page.offset === "number" ? { offset: page.offset } : {}), ...(typeof page.from_line === "number" ? { from_line: page.from_line } : {}), ...(typeof page.to_line === "number" ? { to_line: page.to_line } : {}), ...(typeof page.text === "string" ? { returned_chars: page.text.length } : {}), ...(Array.isArray(page.hits) ? { ranges: page.hits.map(hit => { const range = hit as JsonObject; return { from: range.text_offset ?? null, to: range.end_offset ?? null }; }) } : {}), ...(page.next_offset !== undefined ? { next_offset: page.next_offset } : {}) } });
      return reply(page);
    },
  });
  const find = defineTool({
    name: "output_find",
    description:
      "Find outputs in every project: what pieces of work delivered, each with what it carries (research reports, " +
      "rankings, files, data, strategies). With a query, those most about it first; matching is by words, so use the " +
      "words the outputs are written in (they are mostly English) or browse instead. Without a query, the newest, " +
      "optionally of one project (its name or id): use that to browse when a search finds nothing. Each line gives the " +
      "id for output_read, whether the platform measured its numbers, its project and conversation.",
    parameters: Type.Object({
      query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
      project: Type.Optional(Type.String({ minLength: 1, maxLength: 120, description: "A project's name or id" })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }),
    execute: async (args, api, context) => {
      const user = await userConversation(api, api.conversationId, context);
      await keeper.sync(user, context);
      const names = await projectNames();
      const wanted = args.project?.trim().toLowerCase();
      const project = wanted ? [...names].find(([id, name]) => id === args.project || name.toLowerCase() === wanted)?.[0] ?? [...names].find(([, name]) => name.toLowerCase().includes(wanted))?.[0] : undefined;
      if (wanted && !project) throw new RequestError(`No project named ${args.project}; projects: ${[...names.values()].join(", ") || "none"}`);
      // Searched for, a taken-back or replaced output is found too, labelled; browsing lists what is current (§58.11).
      const found = await engine.outputs({ ...(args.query ? { query: args.query, kept: true } : {}), ...(project ? { project } : {}), limit: args.limit ?? 8 });
      const visible = await keeper.visibleOutputs(api, api.conversationId, found.outputs, context);
      const lines = await Promise.all(visible.map(async output => ({
          id: output.id,
          ...(output.publication ? { publication: output.publication } : {}),
          title: output.title,
          ...(output.state !== "current" ? { state: output.state === "taken_back" ? "taken back with its request: use it only when the user asks" : "replaced by later work: use it only when the user asks" } : {}),
          summary: output.summary.slice(0, 200),
          measured: output.labels.includes("backtested"),
          ...(output.attachments.length ? { carries: attachmentsText(output.attachments) } : {}),
          project: output.projects[0] ? (names.get(output.projects[0]) ?? output.projects[0]) : null,
          conversation: await keeper.conversationTitle(output.conversation, context),
          when: new Date(output.updated * 1000).toISOString().slice(0, 10),
      })));
      const note = lines.length ? {} : { note: args.query ? "Nothing matches these words. Browse instead: call output_find without a query, with the project if you know it." : "No outputs here yet." };
      return { output: [{ type: "text" as const, text: JSON.stringify({ outputs: lines, total: found.total, ...note }) }], details: {} };
    },
  });
  return defineExtension({
    name: "outputs",
    tools: [read, find],
    hooks: [
      hook(GenerationTask, {
        afterResponse: async (_message, api, context) => {
          // A unit's own conversation is not the user's: its output is its starter's, sent when the starter answers.
          if ((await api.snapshot(UnitInfoDoc, api.conversationId, context))?.name) return;
          keeper.schedule(api.conversationId);
        },
      }),
    ],
  });
}

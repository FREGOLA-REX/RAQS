// A study unit: the frozen brief as a prompt section and the evidence-checked finish.

import { Type } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, defineTool, GenerationTask, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { type CatalogKind, type EngineClient, EngineError, type EngineTool, type JsonObject } from "../engine/client.ts";
import { BindingDoc, conversationId } from "./documents.ts";
import { toolName } from "./engine-tools.ts";
import { openPlans, outstandingIn, PlanDoc } from "./plan.ts";
import { LEARNING_WORKER, STUDY_WORKER } from "./prompts.ts";
import { UnitInfoDoc, WorkDoc } from "./work.ts";
import { failedBeside, type MessageReader } from "./ui.ts";

const TERMINAL = ["completed", "failed", "cancelled", "budget_exhausted"];
const FINAL = "This study is completed and its report is final: answer in one or two lines and end your turn. Its report is revised only when you are sent back to look into something.";
const REVISED = "Its report is revised for what you were sent back for: answer and end your turn.";

/** Where a finished study stands in its conversation (finding 117): sent back by a message after its finish (or its
 * finish compacted away), and whether the report was revised since that message. */
function afterFinish(messages: readonly Message[], state: string) {
  const finished = messages.findLastIndex((message) => message.role === "toolResult" && message.toolName === "study_finish" && !message.isError);
  const asked = messages.findLastIndex((message) => message.role === "user");
  const sentBack = state !== "completed" || asked > finished;
  const revised = messages.slice(asked + 1).some((message) => message.role === "toolResult" && message.toolName === "study_revise_report" && !message.isError);
  return { sentBack, revised };
}

const LEARNING_BRIEF_ASSETS_BUDGET = 10_000;

/** The brief changes only when the research definition freezes, so the cached prompt stays stable. */
export function renderBrief(brief: JsonObject): string {
  // Usage counters change on every experiment; the engine enforces the budget, the prompt keeps the limit.
  const { tools: _tools, experiments: _used, budget, bound_assets, ...rest } = brief;
  const limit = budget && typeof budget === "object" && !Array.isArray(budget) ? budget.experiments : undefined;
  let boundedAssets = bound_assets;
  // RQ-SUPPLY-P0-4: Bound total serialized bound_assets inside <study_brief> to <= 10K chars (preventing 12-20 bound
  // assets x 12K = 144K-240K prompt bloat in Learning Studies where assets_read is already resident).
  if (Array.isArray(bound_assets) && JSON.stringify(bound_assets).length > LEARNING_BRIEF_ASSETS_BUDGET) {
    let usedChars = 2; // opening + closing array brackets
    const kept: JsonObject[string][] = [];
    let omitted = 0;
    for (const entry of bound_assets) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
        const rawLen = JSON.stringify(entry).length + 1;
        if (usedChars + rawLen <= LEARNING_BRIEF_ASSETS_BUDGET - 120) {
          kept.push(entry);
          usedChars += rawLen;
        } else {
          omitted += 1;
        }
        continue;
      }
      const item = entry as JsonObject;
      const serialized = JSON.stringify(item);
      if (usedChars + serialized.length + 1 <= LEARNING_BRIEF_ASSETS_BUDGET - 120) {
        usedChars += serialized.length + 1;
        kept.push(item);
        continue;
      }
      const compact: JsonObject = {
        representation: "directory_handle",
        read_with: "assets_read",
      };
      for (const key of ["id", "version", "kind", "name", "scope", "content_ref", "candidate_ref"] as const) {
        if (item[key] !== undefined) {
          const val = item[key]!;
          compact[key] = typeof val === "string" && val.length > 160 ? `${val.slice(0, 159)}…` : val;
        }
      }
      const compactLen = JSON.stringify(compact).length + 1;
      if (usedChars + compactLen <= LEARNING_BRIEF_ASSETS_BUDGET - 120) {
        usedChars += compactLen;
        kept.push(compact);
      } else {
        omitted += 1;
      }
    }
    if (omitted > 0) {
      kept.push({
        representation: "directory_overflow",
        omitted_assets: omitted,
        read_with: "assets_list",
      });
    }
    boundedAssets = kept;
  }
  return `<study_brief>\n${JSON.stringify({ ...rest, ...(boundedAssets !== undefined ? { bound_assets: boundedAssets } : {}), experiment_budget: limit ?? null })}\n</study_brief>`;
}

const reportShape = Type.Object(
  {
    verdict: Type.String({ minLength: 1, maxLength: 800, description: "A concise direct answer with the qualification that changes its meaning. Supporting detail belongs in findings; the size limit is a ceiling, not a target." }),
    findings: Type.Array(Type.String({ maxLength: 600 }), { minItems: 1, maxItems: 8, description: "One finding per item: the result, decisive numbers with units, and what they mean. Markdown paragraphs and compact comparisons are supported. Do not restate the setup or fill the item limit." }),
    limitations: Type.Array(Type.String({ maxLength: 600 }), { maxItems: 8, description: "Material research boundaries and their consequences, one point per item. No repeated generic caveats." }),
    next_steps: Type.Array(Type.String({ maxLength: 400 }), { maxItems: 6, description: "Only useful actions that follow from the findings. Empty when the request is complete." }),
  },
  { description: "The report the user reads. No internal ids, hashes or field names: evidence handles go in `evidence`. The platform adds the setup, every number and the curves from the engine's receipts." },
);

export function studyExtension(engine: EngineClient, transcript?: MessageReader) {
  const catalogs = new Map<CatalogKind, Promise<EngineTool[]>>();
  /** Team members' studies told once to nominate their run. */
  const reminded = new Set<string>();
  // After a study finishes, its unit may be sent back to look into something: it can then correct or extend the
  // report on the evidence it has, as a new version of the report; its results stay as they were.
  const revise = defineTool({
    name: "study_revise_report",
    description:
      "Revise the report of this finished study on its existing evidence, when you were sent back to look into something: corrected conclusions, findings or limitations. Include new supporting evidence handles so the user can open them from the report. The earlier version and evidence stay in the record. No new experiment can run; a changed strategy or setup is a new study.",
    parameters: Type.Object({ reason: Type.String({ minLength: 1, maxLength: 2000, description: "What changed and why, for the record." }), report: reportShape, evidence: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 40, description: "New existing evidence from this study supporting the revision. The host checks its scope and adds it to the report's original evidence." })) }),
    execute: async (args, api, context) => {
      const binding = await api.snapshot(BindingDoc, api.conversationId, context);
      if (binding?.kind !== "study" || !binding.studyId) throw new Error("This conversation is not running a study");
      try {
        const record = await engine.reviseReport(binding.studyId, args.report, args.reason, args.evidence);
        return { output: [{ type: "text", text: JSON.stringify(record) }], details: { study_id: binding.studyId } };
      } catch (error) {
        if (error instanceof EngineError) throw new Error(`${error.code}: ${error.detail}`);
        throw error;
      }
    },
  });

  const finish = defineTool({
    name: "study_finish",
    // After the calls beside it: a candidate proposed in the same round lands before the study closes (finding 102).
    executionMode: "sequential",
    description:
      "Finish the study with an evidence-grounded answer: what was tested, actual results with their limits, " +
      "and what remains unknown. It runs after everything else in its round has returned, so a proposal made beside it " +
      "lands first. Every required plan step must be delivered, partial, blocked or dropped first. " +
      "The engine checks that each evidence handle exists in this study. candidate_run nominates the completed " +
      "search backtest run your verdict recommends: the report features it, and the platform evaluates it once on " +
      "the sealed acceptance window after you finish. Omit it when the verdict recommends none, because nothing " +
      "tradable came out or no candidate is established over the others; a research team's member always nominates the run that measured its brief, " +
      "since the team compares its members' nominations. The report covers the search; the " +
      "platform shows the acceptance check beside it (its result, or the way to run it), so do not describe that " +
      "check as pending or list it as a next step.",
    parameters: Type.Object({
      summary: Type.String({ minLength: 1, maxLength: 20000 }),
      evidence: Type.Array(Type.String(), { minItems: 1, maxItems: 40 }),
      candidate_run: Type.Optional(Type.String({ pattern: "^run-" })),
      report: reportShape,
    }),
    execute: async (args, api, context) => {
      const binding = await api.snapshot(BindingDoc, api.conversationId, context);
      if (binding?.kind !== "study" || !binding.studyId) throw new Error("This conversation is not running a study");
      const plans = await api.snapshot(PlanDoc, api.conversationId, context);
      const open = outstandingIn(plans);
      if (open.length) throw new Error(`Deliver or revise plan steps first: ${open.map((step) => step.id).join(", ")}`);
      const deliveries: JsonObject[] = openPlans(plans).flatMap((plan) => plan.steps.map((step) => ({
        plan: plan.id,
        step: step.id,
        status: step.status,
        summary: step.delivery?.summary ?? "",
        evidence: step.delivery?.evidence ?? [],
      })));
      // A team member's result reaches the comparison only as its nomination: one that finishes without it is told so
      // once (C1 on r47: the 60-day member left it out, "it cannot be declared better", and the team ended partial). A
      // member whose runs all failed finishes as it is the second time.
      if (!args.candidate_run && !reminded.has(binding.studyId)) {
        const info = await api.snapshot(UnitInfoDoc, api.conversationId, context);
        const parent = info?.name && info.parent ? conversationId(info.parent) : undefined;
        const member = parent ? (await api.snapshot(WorkDoc, parent, context))?.units[info!.name!]?.member : false;
        const mode = member ? ((await engine.brief(binding.studyId).catch(() => ({}))) as { request?: { research_mode?: string } }).request?.research_mode : undefined;
        if (member && mode !== "factor" && (await engine.study(binding.studyId)).experiments > 0) {
          reminded.add(binding.studyId);
          throw new Error("You are one member of a research team: nominate in candidate_run the completed run that measured your brief, whether or not it beats anything. The team compares its members' nominations on the same dates and picks; a result left out of candidate_run drops out of that comparison. If none of your runs completed, finish again as you are and say so.");
        }
      }
      try {
        const record = await engine.finish(binding.studyId, args.summary, args.evidence, deliveries, args.candidate_run, args.report);
        return { output: [{ type: "text", text: JSON.stringify(record) }], details: { study_id: record.study_id } };
      } catch (error) {
        if (error instanceof EngineError) throw new Error(`${error.code}: ${error.detail}`);
        throw error;
      }
    },
  });

  return defineExtension({
    name: "study",
    tools: [finish, revise],
    hooks: [
      // Held at the call too: with tools loaded on demand a finished study's catalog still names the revision, and a
      // model that loads it would otherwise reach it in a turn whose request removed it (94, under tiered tools).
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          if (call.name !== "study_revise_report" && call.name !== "study_finish") return undefined;
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          if (binding?.kind !== "study" || !binding.studyId) return undefined;
          const record = await engine.study(binding.studyId);
          if (!TERMINAL.includes(record.state)) {
            const failed = call.name === "study_finish" && transcript ? failedBeside(await transcript(api.conversationId, context), call.id) : [];
            return failed.length ? { block: `${[...new Set(failed)].join(", ")} failed in this same message, so the study is not finished: correct the call and make it again, or say in the report why it is left out, then finish.` } : undefined;
          }
          if (call.name === "study_finish") return { block: record.state === "completed" ? FINAL : `This study is ${record.state}; do not finish it again.` };
          if (record.state !== "completed") return { block: `This study is ${record.state}: explain the retained evidence and limitations without changing its terminal outcome.` };
          if (!transcript) return undefined;
          const { sentBack, revised } = afterFinish(await transcript(api.conversationId, context), record.state);
          return !sentBack ? { block: FINAL } : revised ? { block: REVISED } : undefined;
        },
      }),
      hook(GenerationTask, {
      beforeRequest: async (request, api, context) => {
        const binding = await api.snapshot(BindingDoc, api.conversationId, context);
        if (binding?.kind !== "study" || !binding.studyId) return;
        const record = await engine.study(binding.studyId);
        if (!TERMINAL.includes(record.state)) return;
        const kind = binding.studyKind ?? "research";
        let catalog = catalogs.get(kind);
        if (!catalog) { catalog = engine.catalog(kind).catch((error) => { catalogs.delete(kind); throw error; }); catalogs.set(kind, catalog); }
        // The report is revised only for a message that arrived after the finish, once per message (finding 117): an
        // offer on every request had a finished unit revise its own report 10-42 times in the turn that finished it.
        const messages = request.messages;
        const { sentBack, revised } = afterFinish(messages, record.state);
        const blocked = new Set((await catalog).filter((tool) => !sentBack || !tool.inspection).map((tool) => toolName(tool.name)));
        blocked.add("study_finish");
        if (record.state !== "completed" || !sentBack || revised) blocked.add("study_revise_report");
        const note = !sentBack
          ? FINAL
          : `This study is ${record.state}. You may inspect its frozen inputs and existing evidence and derive audits, within the same evidence grants and observation cutoffs. No new experiments, definitions or asset proposals are available. ${record.state !== "completed" ? "Explain the retained evidence and limitations without changing its terminal outcome." : revised ? REVISED : "If what you were sent back for changes the report, revise it once with study_revise_report; do not finish it again."}`;
        // With tools loaded on demand the tier's catalog names deferred tools; for this request it names none it removes.
        const sectionsOf = (message: (typeof messages)[number]) => (message.role === "system" ? (message as { sections?: Record<string, string> }).sections : undefined);
        const named = messages.map(sectionsOf).findLast((sections) => sections?.tool_catalog)?.tool_catalog;
        const unnamed = named ? named.split("\n").filter((line: string) => !blocked.has(/^- ([A-Za-z0-9_]+):/.exec(line)?.[1] ?? "")).join("\n") : undefined;
        return { messages: [...messages, {
          role: "system" as const,
          content: note,
          ...(unnamed !== undefined && unnamed !== named ? { sections: { tool_catalog: unnamed } } : {}),
          toolsRemoved: getCurrentTools(messages).filter((tool) => blocked.has(tool.name)).map((tool) => ({ name: tool.name })),
          timestamp: Date.now(),
        }] };
      },
    })],
    sections: [
      // A learning study learns from finished work; a research study computes under its frozen protocol.
      section(
        "role",
        async (input, context) => ((await input.read.snapshot(BindingDoc, input.conversationId, context))?.studyKind === "learning" ? LEARNING_WORKER : STUDY_WORKER),
        { tag: false },
      ),
      section(
        "brief",
        async (input, context) => {
          const binding = await input.read.snapshot(BindingDoc, input.conversationId, context);
          if (binding?.kind !== "study" || !binding.studyId) return undefined;
          return renderBrief(await engine.brief(binding.studyId));
        },
        { tag: false },
      ),
    ],
  });
}

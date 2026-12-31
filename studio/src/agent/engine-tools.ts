// Engine capabilities as pi tools. The Python registry is the single definition; this only adapts it.
//
// Each catalog kind becomes one extension, so a conversation selects exactly one engine scope. Calls are
// replay-safe: the engine records each call by a stable id and returns the recorded outcome on a rerun.

import type { TSchema } from "@earendil-works/pi-ai";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type Extension, section, type ToolExecutionApi, type ToolExecutionResult } from "@earendil-works/pi-durable";
import {
  type CatalogKind,
  type EngineClient,
  EngineError,
  type EngineScope,
  type EngineTool,
  type JsonObject,
  type JsonValue,
} from "../engine/client.ts";
import { fitResult } from "./budget.ts";
import { DATA_TOOLS, dataSecrets } from "../connectors/data-keys.ts";
import { liveConnectors, type GrantReader } from "../connectors/grants.ts";
import type { PluginSettings } from "../connectors/mcp.ts";
import { BUILDER } from "../agents/organization.ts";
import {
  enforceQuantICToolPolicy,
  PORTFOLIO_CONSTRUCTOR,
  QuantICPolicyError,
  type QuantICRuntimeGateContext,
  SEALED_OOS_TOOLS,
} from "../agents/quant-ic.ts";
import { isSkillKind } from "../shared/asset-kinds.ts";
import { type Binding, BindingDoc, conversationId as parseConversationId, conversationKey } from "./documents.ts";
import { type Plan, PlanDoc, recordReviewRead } from "./plan.ts";
import { backgroundRoot, engineOriginal, UnitInfoDoc, userConversation } from "./work.ts";

export const ENGINE_KINDS: readonly CatalogKind[] = ["workspace", "research", "learning"];

/** Provider tool names allow letters, digits, `_` and `-`; engine names use dots. */
export const toolName = (engineName: string): string => engineName.replaceAll(".", "_");
export const engineExtensionName = (kind: CatalogKind): string => `engine-${kind}`;
// Workspace reads that do not start measurements, fetch data, prepare 35KB+ drafts, or change user assets.
// Drafting tools (study_draft, learning_draft, improvement_draft — 51.5KB total) stay in full engineExtension.workspace
// and load on demand via `find` when tiered, preventing read-only/team_lead/subagent/sandbox prompt bloat.
export const WORKSPACE_READ_TOOLS = new Set([
  "workspace_overview", "data_describe", "study_list", "study_inspect", "result_view", "artifact_read", "account_audit",
  "selection_audit", "backtest_analyze",
  "assets_read", "resource_outline", "resource_read", "resource_search", "learning_candidates",
  "improvement_status", "improvement_brief", "improvement_outcomes", "factor_find", "factor_read", "strategy_records",
]);
export const READ_WORKSPACE_EXTENSION = "engine-workspace-read";
// Lean read-only discovery subset for Forge (agent & plugin builder): omits multi-dozen-KB research drafting/query
// schemas (study_draft, learning_draft, improvement_draft, factor_*, data_describe, result_view, account_audit) that
// dilute Forge builder tool selection and bloat initial prompt tokens.
export const FORGE_READ_TOOLS = new Set([
  "workspace_overview", "study_list", "study_inspect", "artifact_read",
  "assets_read", "resource_outline", "resource_read", "resource_search",
]);
export const FORGE_READ_EXTENSION = "engine-forge-read";

/** Resolve the exact data source before dispatch. Keys travel only with an authorized call to their source. */
export async function dataAccess(engine: EngineClient, tool: string, args: JsonObject, reader: GrantReader, context: Context, settings: PluginSettings | undefined): Promise<{ refused?: string; secrets?: Record<string, string> }> {
  if (!DATA_TOOLS.has(tool) && tool !== "data.prepare_example") return {};
  const source = tool === "data.prepare_example" ? "simulated-market"
    : tool === "data.refresh" ? (await engine.datasetRefreshSource(String(args.dataset))).connector
    : typeof args.source === "string" ? args.source : "a-share-market";
  const mounted = await liveConnectors(engine, reader, context, tool).catch(() => []);
  if (!mounted.some(item => item.id === source)) return { refused: `The ${source} data source's connector is not mounted on you. Tell the user it can be mounted on the Agents page; do not work around it.` };
  return { secrets: settings ? dataSecrets(settings, [source]) : {} };
}

/** Skills reach an agent where they are mounted, or handed along with its task, and are read with skill_read, which
 * keeps to that and records the read (platform design §34). A general read of an asset does not reach a skill; Agent
 * Builder browses skills to build agents. Learning studies read the assets bound to them with their own tool. */
function skillGate(result: JsonValue, binding: Binding): string | undefined {
  const kind = result && typeof result === "object" && !Array.isArray(result) ? (result.asset as { kind?: string } | undefined)?.kind : undefined;
  if (!isSkillKind(kind) || binding.node === BUILDER) return undefined;
  const id = (result as { id?: string }).id ?? "This";
  return `${id} is a skill. Read skills with skill_read: it reads the skills mounted on you and any handed to you for this work. A skill that is not mounted on you is not yours to use here; ask the agent that handed you the work to hand it along, or tell the user it can be mounted on the Agents page.`;
}

export function engineExtensions(engine: EngineClient, catalogs: Record<CatalogKind, EngineTool[]>, settings?: PluginSettings): Extension[] {
  const names = [...new Set(Object.values(catalogs).flat().map((tool) => tool.name))].sort((a, b) => b.length - a.length);
  // Descriptions refer to sibling capabilities by engine name; show the model the names it can call.
  const rename = (text: string) => names.reduce((value, name) => value.replaceAll(name, toolName(name)), text);
  // The web connector's capabilities are offered by Studio's web extension (web.ts), with their budgets and their rule.
  const own = (tools: EngineTool[]) => tools.filter((tool) => !tool.name.startsWith("web."));
  const selected = [...ENGINE_KINDS.map((kind) => ({ name: engineExtensionName(kind), tools: own(catalogs[kind]) })),
    { name: READ_WORKSPACE_EXTENSION, tools: catalogs.workspace.filter((tool) => WORKSPACE_READ_TOOLS.has(toolName(tool.name))) },
    { name: FORGE_READ_EXTENSION, tools: catalogs.workspace.filter((tool) => FORGE_READ_TOOLS.has(toolName(tool.name))) }];
  return selected.map(({ name, tools }) => {
    const deferred = tools.filter((tool) => tool.deferred);
    return defineExtension({
      name,
      tools: tools.map((tool) => engineTool(engine, tool, rename(tool.description), name !== engineExtensionName("learning") && tool.name === "assets.read", settings)),
      // RQ-SUPPLY-P1-7: Only emit <on_demand_tools> when the agent actually holds `tool_search` (and NOT `find`) AND
      // restrict the listing to deferred tools actually authorized on this agent (eliminates hallucinated tool_search
      // instructions on read-only subagents and narrow roles).
      sections: deferred.length
        ? [
            section("on_demand_tools", ({ agent }) => {
              if (agent.tools.some((tool) => tool.name === "find")) return undefined;
              if (!agent.tools.some((tool) => tool.name === "tool_search")) return undefined;
              const allowed = new Set(agent.deferred.map((tool) => tool.name));
              const visible = deferred.filter((tool) => allowed.has(toolName(tool.name)));
              return visible.length ? onDemand(visible, rename) : undefined;
            }),
          ]
        : [],
    });
  });
}

/** Whether a catalog kind has tools that load on demand, so its conversations also need tool_search. */
export const hasDeferred = (tools: EngineTool[]) => tools.some((tool) => tool.deferred);

function onDemand(tools: EngineTool[], rename: (text: string) => string): string {
  const lines = tools.map((tool) => `- ${toolName(tool.name)}: ${rename(tool.description).split(/(?<=[.!?])\s/)[0]}`);
  return `These specialist tools load on demand: call tool_search with words from their purpose when a step needs one.\n${lines.join("\n")}`;
}

function engineTool(engine: EngineClient, tool: EngineTool, description: string, skills = false, settings?: PluginSettings) {
  return defineTool({
    name: toolName(tool.name),
    description,
    parameters: tool.parameters as unknown as TSchema,
    replay: "safe",
    ...(tool.deferred ? { deferred: true as const } : {}),
    execute: async (args, api, context): Promise<ToolExecutionResult> => {
      const binding: Binding = (await api.snapshot(BindingDoc, api.conversationId, context)) ?? { kind: "workspace" };
      try {
        const mappedTool = toolName(tool.name);
        let icRuntimeContext: QuantICRuntimeGateContext | undefined;
        if (binding.node === PORTFOLIO_CONSTRUCTOR && SEALED_OOS_TOOLS.has(mappedTool)) {
          const activePlans: Plan[] = [];
          const ownPlanDoc = await api.snapshot(PlanDoc, api.conversationId, context);
          if (ownPlanDoc?.plans) activePlans.push(...Object.values(ownPlanDoc.plans));
          const unitInfo = await api.snapshot(UnitInfoDoc, api.conversationId, context);
          const parentId = unitInfo?.parent ? parseConversationId(unitInfo.parent) : undefined;
          if (parentId !== undefined && parentId !== api.conversationId) {
            const parentPlanDoc = await api.snapshot(PlanDoc, parentId, context);
            if (parentPlanDoc?.plans) activePlans.push(...Object.values(parentPlanDoc.plans));
          }
          const userId = await userConversation(api, api.conversationId, context);
          if (userId !== api.conversationId && userId !== parentId) {
            const userPlanDoc = await api.snapshot(PlanDoc, userId, context);
            if (userPlanDoc?.plans) activePlans.push(...Object.values(userPlanDoc.plans));
          }
          const rawStudyArg = (args as JsonObject).study_id;
          let effectiveStudyId =
            rawStudyArg !== undefined
              ? typeof rawStudyArg === "string" && rawStudyArg.trim()
                ? rawStudyArg.trim()
                : undefined
              : binding.kind === "study" && binding.studyId?.trim()
                ? binding.studyId.trim()
                : undefined;
          // W3-Q-P1-07: Resolve improvement_run study_id from the strategy's authoritative basis study.
          if (!effectiveStudyId && mappedTool === "improvement_run" && typeof (args as JsonObject).strategy_id === "string") {
            const stratId = String((args as JsonObject).strategy_id).trim();
            if (stratId) {
              try {
                const impStatus = (await engine.improvementStatus(stratId)) as unknown as Record<string, unknown>;
                const candidateStudy =
                  (typeof impStatus?.study_id === "string" ? impStatus.study_id : undefined) ??
                  (typeof (impStatus?.basis as Record<string, unknown> | undefined)?.study_id === "string"
                    ? String((impStatus.basis as Record<string, unknown>).study_id)
                    : undefined) ??
                  (typeof (impStatus?.campaign as Record<string, unknown> | undefined)?.study_id === "string"
                    ? String((impStatus.campaign as Record<string, unknown>).study_id)
                    : undefined);
                if (candidateStudy?.trim()) effectiveStudyId = candidateStudy.trim();
              } catch {
                // Fail closed if strategy basis study cannot be resolved.
              }
            }
          }
          icRuntimeContext = {
            plans: activePlans,
            studyId: effectiveStudyId,
          };
        }
        enforceQuantICToolPolicy(binding.node, mappedTool, icRuntimeContext);
        const access = await dataAccess(engine, tool.name, args as JsonObject, api, context, settings);
        if (access.refused) throw new Error(`connector_not_mounted: ${access.refused}`);
        const result = await callAs(engine, tool.name, args as JsonObject, binding, api, context, access.secrets);
        const notYours = skills ? skillGate(result, binding) : undefined;
        if (notYours) throw new Error(`skill_not_mounted: ${notYours}`);
        const { section: sourceSection, representation } = args as JsonObject;
        const originalRead = tool.name === "artifact.read" && typeof sourceSection === "string" && sourceSection !== "overview" && representation !== "json_text";
        const presented = present(tool.name, result, undefined, originalRead, args as JsonObject);
        // W3-Q-P0-05 / W3-RQ2-P1-06 / W3-RQ3-P1-04 / W3-RQ4-P1-05: Auto-record cryptographic ReadReceipts for
        // NON-OVERVIEW artifact_read / result_view, guarding against `fitResult` truncation (`details.shortened_from`
        // and `"_shortened"`), dict `parts` outlines, oversized-row offset resets, filtered/summary `result.view`,
        // and native row/char units so truncated/partial responses never forge complete whole-original coverage.
        if (tool.name === "artifact.read" || tool.name === "result.view") {
          const callObj = args as JsonObject;
          const isOverview =
            tool.name === "artifact.read" && (sourceSection === undefined || sourceSection === "overview");
          const isResultView = tool.name === "result.view";
          const resultViewSection =
            isResultView && typeof callObj.view === "string"
              ? callObj.view
              : isResultView && typeof callObj.section === "string"
                ? callObj.section
                : isResultView
                  ? "view"
                  : "";
          const isFilteredResultView =
            isResultView &&
            (resultViewSection !== "all" ||
              callObj.filter !== undefined ||
              callObj.where !== undefined ||
              callObj.columns !== undefined ||
              callObj.fields !== undefined ||
              callObj.limit !== undefined ||
              callObj.head !== undefined ||
              callObj.tail !== undefined ||
              callObj.sample !== undefined ||
              callObj.records !== undefined ||
              callObj.summary !== undefined);
          if (!isOverview) {
            const textBlock = (presented.output ?? []).find((b) => b.type === "text");
            const bodyText = textBlock && "text" in textBlock ? textBlock.text : JSON.stringify(result);
            const isSubSection =
              (tool.name === "artifact.read" && typeof sourceSection === "string" && sourceSection !== "all") ||
              isResultView;
            const handles = new Set<string>();
            const rawArtId = typeof callObj.artifact_id === "string" ? String(callObj.artifact_id).trim() : "";
            const requestedOffset = typeof callObj.offset === "number" ? Number(callObj.offset) : 0;
            let off = requestedOffset;
            let nextOff: number | null = null;
            let recordText = bodyText;
            let endOffset = off + bodyText.length;
            let total = bodyText.length;
            let complete = !isFilteredResultView;
            let unit: "chars" | "rows" = "chars";
            let skipRecording = false;
            const presentedDetails = presented.details as JsonObject | undefined;
            const presentedShortened = Boolean(
              presentedDetails?.shortened_from !== undefined ||
                bodyText.includes('"_shortened"') ||
                bodyText.includes('"shortened_from"') ||
                bodyText.includes('"truncated":true'),
            );
            if (result && typeof result === "object" && !Array.isArray(result)) {
              const rObj = result as JsonObject;
              const isPartsOutline = Array.isArray(rObj.parts) && rObj.content === undefined;
              const returnedSection = typeof rObj.section === "string" ? rObj.section : undefined;
              const normSource = typeof sourceSection === "string" ? sourceSection.replace(/^\/+/, "") : undefined;
              const normReturned = typeof returnedSection === "string" ? returnedSection.replace(/^\/+/, "") : undefined;
              const redirectedOversizedRow = Boolean(
                normSource &&
                  normReturned &&
                  normReturned !== normSource &&
                  normReturned.startsWith(`${normSource}/`),
              );
              if (isPartsOutline) {
                skipRecording = true;
              }
              if (rawArtId) {
                if (isResultView) {
                  handles.add(`${rawArtId}:result_view:${resultViewSection || "summary"}`);
                } else if (redirectedOversizedRow && returnedSection) {
                  handles.add(`${rawArtId}:${returnedSection}`);
                } else {
                  handles.add(isSubSection ? `${rawArtId}:${sourceSection}` : rawArtId);
                }
              }
              if (!isSubSection && !isResultView && !redirectedOversizedRow) {
                for (const key of ["evidence_ref", "artifact_id", "source_ref"] as const) {
                  const val = rObj[key];
                  if (typeof val === "string" && val.trim()) handles.add(val.trim());
                }
              } else if (typeof rObj.evidence_ref === "string" && rObj.evidence_ref.trim()) {
                const evRef = rObj.evidence_ref.trim();
                if (!isResultView || evRef !== rawArtId) handles.add(evRef);
              }
              const pageObj = (rObj.page && typeof rObj.page === "object" && !Array.isArray(rObj.page) ? rObj.page : rObj) as JsonObject;
              const returnedOffset = typeof pageObj.offset === "number" ? pageObj.offset : undefined;
              const offsetResetDetected =
                requestedOffset > 0 && returnedOffset === 0 && (redirectedOversizedRow || rObj.next_row_offset !== undefined);
              if (returnedOffset !== undefined && !offsetResetDetected) off = returnedOffset;
              if (typeof pageObj.next_offset === "number") nextOff = pageObj.next_offset;
              else if (typeof pageObj.next_row_offset === "number") nextOff = pageObj.next_row_offset;
              else if (typeof rObj.next_row_offset === "number") nextOff = rObj.next_row_offset;
              const isRowPage =
                typeof rObj.returned_items === "number" ||
                typeof pageObj.returned_items === "number" ||
                typeof rObj.total_items === "number" ||
                typeof pageObj.total_rows === "number" ||
                typeof rObj.total_rows === "number";
              const isTextPage =
                !isRowPage &&
                (typeof rObj.returned_chars === "number" ||
                  typeof pageObj.returned_chars === "number" ||
                  typeof pageObj.total_chars === "number" ||
                  typeof rObj.total_chars === "number" ||
                  typeof rObj.content === "string" ||
                  typeof pageObj.text === "string");
              if (isRowPage) {
                unit = "rows";
                const returnedRows =
                  typeof rObj.returned_items === "number"
                    ? rObj.returned_items
                    : typeof pageObj.returned_items === "number"
                      ? pageObj.returned_items
                      : Array.isArray(rObj.content)
                        ? rObj.content.length
                        : Array.isArray(rObj.rows)
                          ? rObj.rows.length
                          : 0;
                const totalRows =
                  typeof rObj.total_items === "number"
                    ? rObj.total_items
                    : typeof pageObj.total_rows === "number"
                      ? pageObj.total_rows
                      : typeof rObj.total_rows === "number"
                        ? rObj.total_rows
                        : typeof pageObj.total === "number"
                          ? pageObj.total
                          : off + returnedRows;
                endOffset = off + returnedRows;
                total = totalRows;
              } else if (isTextPage) {
                const rawSlice =
                  typeof rObj.content === "string"
                    ? rObj.content
                    : typeof pageObj.text === "string"
                      ? pageObj.text
                      : bodyText;
                recordText = presentedShortened ? bodyText : rawSlice;
                const returnedChars =
                  typeof rObj.returned_chars === "number"
                    ? rObj.returned_chars
                    : typeof pageObj.returned_chars === "number"
                      ? pageObj.returned_chars
                      : rawSlice.length;
                const totalChars =
                  typeof pageObj.total_chars === "number"
                    ? pageObj.total_chars
                    : typeof rObj.total_chars === "number"
                      ? rObj.total_chars
                      : typeof pageObj.total === "number"
                        ? pageObj.total
                        : off + returnedChars;
                endOffset = off + returnedChars;
                total = totalChars;
              } else {
                if (typeof pageObj.total_chars === "number") total = pageObj.total_chars;
                else if (typeof pageObj.total === "number") total = pageObj.total;
                endOffset = off + bodyText.length;
              }
              const abnormallyTruncated = Boolean(
                presentedShortened ||
                  isPartsOutline ||
                  isFilteredResultView ||
                  offsetResetDetected ||
                  redirectedOversizedRow ||
                  rObj.truncated ||
                  rObj.shortened_from !== undefined ||
                  pageObj.truncated ||
                  pageObj.shortened_from !== undefined,
              );
              const hasMore = Boolean(
                rObj.next_row_offset != null ||
                  pageObj.has_more ||
                  pageObj.next_row_offset != null ||
                  nextOff !== null ||
                  endOffset < total,
              );
              // Separate page exhaustion (true on final page of multi-page reads even when off > 0!)
              // from single-page completeness (off === 0 && exhausted) so multi-page reads merge cleanly (W3-RQ5-P1-03).
              const exhausted = !abnormallyTruncated && !hasMore;
              complete = off === 0 && exhausted;
              if (abnormallyTruncated) {
                if (nextOff === null) nextOff = endOffset;
                if (total <= endOffset) total = endOffset + 1;
              } else if (!exhausted && nextOff === null) {
                nextOff = endOffset;
              }
            } else {
              if (rawArtId) {
                handles.add(isResultView ? `${rawArtId}:result_view:${resultViewSection || "summary"}` : isSubSection ? `${rawArtId}:${sourceSection}` : rawArtId);
              }
              if (presentedShortened || isFilteredResultView) {
                complete = false;
                nextOff = off + bodyText.length;
                total = off + bodyText.length + 1;
              }
            }
            if (!skipRecording && handles.size > 0 && recordText.length > 0) {
              await recordReviewRead(api, [...handles], recordText, context, {
                unit,
                offset: off,
                endOffset,
                total,
                nextOffset: nextOff,
                complete,
                isOverview: false,
              }).catch(() => undefined);
            }
          }
        }
        return presented;
      } catch (error) {
        if (error instanceof QuantICPolicyError) throw new Error(`${error.code}: ${error.message}`);
        if (error instanceof EngineError) throw new Error(`${error.code}: ${error.detail}`);
        // The engine died while it computed this (R5 on B07b); its supervisor starts it again.
        if (error && typeof error === "object" && "code" in error && ["ECONNRESET", "EPIPE"].includes(String((error as { code: unknown }).code))) {
          throw new Error("engine_restarted: The engine stopped while this call ran and is starting again, so its result never arrived. Call it again: a measurement repeated as it was is the same run.");
        }
        throw error;
      }
    },
  });
}

/** One engine capability called as the calling agent's tool: in its study or workspace (and project), recorded under
 * its call and its user's conversation. */
export async function callAs(engine: EngineClient, name: string, args: JsonObject, binding: Binding, api: ToolExecutionApi, context: Context, secrets?: Record<string, string>): Promise<JsonValue> {
  const scope: EngineScope =
    binding.kind === "study" && binding.studyId
      ? { kind: "study", study_id: binding.studyId }
      : { kind: "workspace", ...(binding.project ? { project_id: binding.project } : {}) };
  // The user's conversation too: what the call produces for the user (a comparison) is that conversation's output.
  // Work no person asked for now (a schedule's request, an automatic round) says so, for the engine's rules that
  // depend on it (§222).
  const background = backgroundRoot((await api.snapshot(UnitInfoDoc, api.conversationId, context))?.root);
  const origin = { conversation: api.conversationId, call: api.callId, user: conversationKey(await userConversation(api, api.conversationId, context)), ...(background ? { background: true } : {}) };
  return await engine.call(name, args, scope, `${api.conversationId}/${api.callId}`, origin, context.abortSignal, secrets);
}

/** Results the page acts on as they are: a draft the user starts from its card is started as drafted, never as the
 * model's shortened view of it. */
const PAGE_ACTS_ON = new Set(["study.draft", "improvement.draft"]);

/** Model-facing content: compact JSON within the context budget, a verified image as its own block. Details carry UI
 * handles, and with `whole` the full result for the page. */
export function present(capability: string, result: JsonValue, whole = PAGE_ACTS_ON.has(capability), originalRead = false, callArgs?: JsonObject): ToolExecutionResult {
  const details: JsonObject = { capability, ...(whole ? { result } : {}) };
  // W3-RQ2-P1-11: Propagate authoritative resource/dataset/section/revision/offset locators from callArgs & result
  // so micro-compaction handle hints always point to real re-readable handles.
  if (callArgs) {
    for (const key of ["resource_id", "dataset_id", "dataset", "revision", "section", "page", "offset", "artifact_id", "run_id", "study_id"] as const) {
      const val = callArgs[key];
      if (typeof val === "string" || typeof val === "number") details[key] = val;
    }
  }
  if (result && typeof result === "object" && !Array.isArray(result)) {
    for (const key of ["evidence_ref", "artifact_id", "run_id", "study_id", "resource_id", "dataset_id", "dataset", "revision", "section", "page", "offset"]) {
      const value = result[key];
      if (typeof value === "string" || typeof value === "number") details[key] = value;
    }
    const image = result.image;
    if (image && typeof image === "object" && !Array.isArray(image) && typeof image.data === "string") {
      const { image: _image, ...rest } = result;
      return {
        output: [
          { type: "image", data: image.data, mimeType: String(image.mimeType ?? "image/png") },
          { type: "text", text: fitResult(rest).text },
        ],
        details,
      };
    }
  }
  const fitted = fitResult(result);
  if (fitted.trimmed) details.shortened_from = fitted.chars;
  if (originalRead && !fitted.trimmed && result && typeof result === "object" && !Array.isArray(result) && result.content !== undefined && typeof result.evidence_ref === "string") {
    const original = engineOriginal(result.evidence_ref);
    if (original && (!original.rows || original.section === result.section && original.rows.offset === result.offset && original.rows.limit === result.returned_items)) {
      details.original_evidence = result.evidence_ref;
    }
  }
  return { output: [{ type: "text", text: fitted.text }], details };
}

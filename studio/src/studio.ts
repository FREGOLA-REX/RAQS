// Composition root of the agent plane: engine, models, registry, durable harness and services.

import { existsSync, mkdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { isAbsolute, join, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
import { BACKGROUND_CONTEXT as BG, type Context } from "@earendil-works/chord/context";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import { type ConversationId, type ConversationCreateOptions, type Cursor, type EntryId, type EntryRecord, createRegistry, defineExtension, type Extension, GenerationTask, Harness, type HarnessSettings, ProviderDoc, type SubmissionRecord, type TaskId, hook, section, ToolTask } from "@earendil-works/pi-durable";
import { arrivalAt, forkBoundary, instructionEdits } from "./agent/fork.ts";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createToolSearchExtension } from "@earendil-works/pi-durable/tool-search";
import { engineExtensionName, engineExtensions, ENGINE_KINDS, FORGE_READ_EXTENSION, hasDeferred, READ_WORKSPACE_EXTENSION, WORKSPACE_READ_TOOLS } from "./agent/engine-tools.ts";
import { budgetedTurnGuard, referenceReminder, heldTools, inspectionSummary, STILL_STOPPED, stoppedEarly, toolContracts, TurnGuard, turnEvidence, turnEndGuard, type TurnEndRead, type Words } from "./agent/guard.ts";
import { compactText } from "./agent/budget.ts";
import { citationIdentities } from "./shared/citations.ts";
import { connectorVersion, McpConnectors, type McpServer, PluginSettings } from "./connectors/mcp.ts";
import { connectorExtension } from "./connectors/tools.ts";
import { createMcpTrialConnectorAdapters, TrialConnectorAccess, type TrialConnectorAdapters } from "./connectors/grants.ts";
import { asInput, isOpenConversationQuestion, PlanDoc, planExtension, type Plan, type PlanWork, type Step } from "./agent/plan.ts";
import { MAINTAINER, MAINTAINER_DEFINITION, MemoryMaintainer } from "./agent/maintainer.ts";
import { memoryBackfillExtension } from "./agent/memory-backfill.ts";
import { PLANNER, PLANNER_DEFINITION, PlannerDoc, plannerExtension, type PlanReviewMode } from "./agent/planner.ts";
import { verifyFinalDelivery } from "./agent/review.ts";
import { AgentPlatformPrompt, AgentWritingPrompt, CopilotPrompt, GeneralUnitPrompt } from "./agent/prompts.ts";
import { todayLine } from "./shared/today.ts";
import { fallbackExtension } from "./models/fallback.ts";
import { keyFactsExtension } from "./agent/keyfacts.ts";
import { toolName } from "./agent/engine-tools.ts";
import { studyExtension } from "./agent/study.ts";
import { uiExtension } from "./agent/ui.ts";
import { recordsExportExtension } from "./workspace/exports.ts";
import { WorkFactsWriter, type FactSite } from "./agent/facts.ts";
import { workReturnExtension } from "./agent/work-files.ts";
import { type AgentRef, backgroundRoot, decisionSetting, factSite, MAX_NESTING, MAX_NUDGES, originalUnitAnswer, readWorkResultPublication, validateWorkUnitScope, type UnitSetup, UnitInfoDoc, unitInstructions, WorkDoc, migrateDelegations, workExtension, type WorkReplay, workResultRef } from "./agent/work.ts";
import { playbookId, playbookText, Roster } from "./agents/roster.ts";
import { ForgeDoc, forgeControls, forgeExtension, SANDBOX_STUDIO_BLOCKED, type TrialEvidence } from "./agents/forge.ts";
import { distillExtension } from "./agents/distill.ts";
import { agentsTools } from "./agents/tools.ts";
import { computeTaintedDerivedArtifacts, fetchMemorySanitization, isRootMemoryTainted, loadConversationSanitization, MemoryExposureDoc, type MemoryExposureRef, memoryExtension, type MemoryPolicy, memoryRecallExtension, type MemoryRecallStrategy, memorySanitizeOnlyExtension, redactMemoryText, replayPendingExposureReceipts, resolveOriginSanitizations, sanitizeConversationView, sanitizeGuardPromptTextWith, sanitizeKeyFactsForMemory, sanitizePlanView, unitRecall, type MethodsSwitch, scopesOf } from "./agent/memory.ts";
import { compactionExtension, evidenceOf } from "./agent/compaction.ts";
import { planModeGate } from "./agent/modes.ts";
import { probeExtension } from "./learning/probe.ts";
import { DAILY_RUNS, LearningSpend } from "./learning/spend.ts";
import { subagentExtension } from "./agent/subagents.ts";
import { projectExtension } from "./agent/project.ts";
import { OutputKeeper, outputSubmitExtension, outputsExtension, REPLY_TITLE_PROMPT, reportText, unsubmitted } from "./agent/outputs.ts";
import { dedupeMountRefs, skillsExtension } from "./agent/skills.ts";
import { SkillHintsDeriver } from "./agent/skill-hints.ts";
import { boardRefs, teamDeadline, teamExtensions } from "./team/team.ts";
import { learningExtension } from "./learning/learning.ts";
import { Conversations, shortName } from "./conversations.ts";
import { EngineError, type CatalogKind, type EngineClient, type EngineTool, type JsonObject, type ProposalItem } from "./engine/client.ts";
import { autoFollowups, clearFollowups } from "./agent/aside.ts";
import { BindingDoc, ConversationsDoc, conversationId, conversationKey, type ExecutionSnapshot, TurnDoc } from "./agent/documents.ts";
import { judgeTrace } from "./agent/trace.ts";
import { type Handoff, type NodeView, ROOT } from "./agents/organization.ts";
import { EngineProcess } from "./engine/process.ts";
import { RunningClock, type RunningClockOptions } from "./clock.ts";
import { errorFields, logger } from "./log.ts";
import { RequestError } from "./shared/errors.ts";
import { createStudioModels, type ModelChoice } from "./models/index.ts";
import { installationId, Logins } from "./models/login.ts";
import { Summaries } from "./resources/summaries.ts";
import { FigureNotes } from "./resources/notes.ts";
import { ProposalChecks, REVISIONS, type ReplayPlan } from "./learning/checks.ts";
import { CuratorDoc, type EnvironmentFingerprint, LearningCurator, rulerFor } from "./learning/curator.ts";
import { Judgments } from "./learning/judgment.ts";
import { buildProbeInvariantVerifierManifest, StudioVerifierRegistry } from "./learning/verifiers.ts";
import { compareRsiInterventionRoi, evaluateFourArmAblation } from "./learning/subtraction-rsi.ts";
import { freshAssembly, readPlanExecution, planPairRecipe, planReplayRuns, plannerReplayInput, rebriefed, replayWorkInput, unmountedSkill, type CapturedPlanExecution, type PlanPairRecipe, type PlanRead } from "./learning/plan-replay.ts";
import { explainedRoots, JUDGE_VERSION, type PlanArm, type Planning, type ReplayDependencies, replayCandidate, replayJoint, rerunOriginal, type SandboxInput, type SandboxResult } from "./learning/replay.ts";
import { agreementNeeded, barKey, conservativeJudgeNoiseUpperBound, JudgeBarDoc, judgeModel, MIN_AA } from "./learning/calibration.ts";
import { playIndependentProbes, type ProbePlaybackInput } from "./learning/probe-playback.ts";
import type { Cost } from "./learning/gate.ts";
import { MODEL_RETRIES } from "./shared/model-errors.ts";
import { stepChecker } from "./agent/steps.ts";
import { episodesExtension, scrubStoredEpisodes } from "./agent/episodes.ts";
import { pageindexExtension } from "./agent/pageindex.ts";
import { analyticalExtension } from "./agent/analytical.ts";
import { type SchedulesApi, schedulesExtension } from "./schedules/schedules.ts";
import { StrategyImprovement } from "./strategies/improvement.ts";
import { RESEARCHER, RESEARCHER_DEFINITION } from "./strategies/researcher.ts";
import { QUANT_IC_DEFINITIONS } from "./agents/quant-ic.ts";
import { ensureBuiltins } from "./agents/builtin.ts";
import { StrategyTracking } from "./strategies/tracking.ts";
import { Settings, storedSwitches } from "./settings.ts";
import { setCodexSwitches } from "./models/codex.ts";
import { MODEL_NODES, type NodeName } from "./runtime/catalog.ts";
import { RuntimeControl } from "./runtime/control.ts";
import { recallText } from "./agent/recall.ts";
import { webExtension } from "./agent/web.ts";
import { type Recommendations, type TierRole, type ToolScorer, type ToolShadow, tierExtension } from "./agent/tiers.ts";
import { importEarlier, RuntimeStore } from "./runtime/store.ts";
import { LocalSpeech } from "./speech.ts";
import { LocalTranscriber, type TranscriberOptions } from "./transcription.ts";
import { workFolder } from "./shared/file-version.ts";
import { asText, WorkspaceEnv, WorkspaceFiles, workFilesExtension, workspaceFindExtension, workspaceReadExtension, workspaceWriteExtension } from "./workspace/files.ts";
import { captureModelBudgetScope, ModelBudgetScope } from "./models/budget-scope.ts";
import { backgroundModelSite, installModelBudgets, modelBudgetBinding, modelBudgetDay, ModelBudgetError, ModelScopeError, modelBudgetFailure, modelCallSite, releaseModelBudgets, withModelBudgetScope, type ModelCallSite } from "./models/budgets.ts";

/** What a learning study reads when group learning is off (platform design §61.3). */
const MEMBER_LEARNING_ONLY =
  "Group learning is off in this workspace. Place what you learn only in the assets of the agent whose own work showed the defect: its Playbook, its skills, the memory it reads. How work was split, handed on or routed, who is a member, and the Planner's and the Memory Maintainer's Playbooks are not learned here; when the cause lies there, say so in the diagnosis and propose nothing for it.";

const log = logger("studio");

export const CURRENT_STUDIO_SQLITE_USER_VERSION = 1;

const STUDIO_CORE_TABLE_REQUIRED_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  durable_schema: ["singleton", "version"],
  durable_metadata: ["singleton", "next_id", "next_seq"],
  conversations: ["id", "record"],
  entries: ["id", "conversation_id", "commit_seq", "record"],
  tasks: ["id", "conversation_id", "kind", "status", "record"],
  documents: ["id", "kind", "scope_kind", "owner_id", "record"],
};

/**
 * Read-only pre-open SQLite schema/version guard for Studio `agent.sqlite` (W1-DEFECT-01).
 * Inspects `PRAGMA user_version`, `durable_schema.version`, and core table columns via read-only URI
 * BEFORE `openNodeSqliteStorage` runs `PRAGMA journal_mode = WAL` or DDL, guaranteeing 0 bytes modified
 * and 0 residual `-wal`/`-shm` files on rejection (including `0444`/`0555` read-only dirs and active WALs).
 */
export function assertCompatibleStudioSqlite(dbPath: string): { userVersion: number; durableVersion: number | null } {
  if (!existsSync(dbPath)) return { userVersion: 0, durableVersion: null };
  let size = 0;
  try {
    size = statSync(dbPath).size;
  } catch (error) {
    throw new Error(`incompatible_sqlite_schema: agent.sqlite has <unreadable_schema> (zero bytes modified): ${error instanceof Error ? error.message : String(error)}`);
  }
  if (size === 0) return { userVersion: 0, durableVersion: null };

  const walPath = `${dbPath}-wal`;
  const shmPath = `${dbPath}-shm`;
  let hasActiveWal = false;
  try {
    hasActiveWal = existsSync(walPath) && statSync(walPath).size > 0;
  } catch {
    hasActiveWal = existsSync(walPath);
  }
  const hadShm = existsSync(shmPath);

  const fileUrl = pathToFileURL(resolvePath(dbPath)).href;
  const uri = hasActiveWal ? `${fileUrl}?mode=ro` : `${fileUrl}?mode=ro&immutable=1`;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(uri, { readOnly: true });
    const uvRow = db.prepare("PRAGMA user_version").get() as { user_version?: unknown } | undefined;
    const rawUv = uvRow?.user_version;
    if (typeof rawUv !== "number" || !Number.isSafeInteger(rawUv) || rawUv < 0) {
      throw new Error(`incompatible_sqlite_schema: agent.sqlite has invalid PRAGMA user_version=${String(rawUv)}; refusing to open (zero bytes modified)`);
    }
    if (rawUv > CURRENT_STUDIO_SQLITE_USER_VERSION) {
      throw new Error(
        `incompatible_sqlite_schema: agent.sqlite PRAGMA user_version=${rawUv} is newer than supported version ${CURRENT_STUDIO_SQLITE_USER_VERSION}; upgrade RAQS before opening (zero bytes modified)`,
      );
    }
    const tableRows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as { name?: unknown }[];
    const existingTables = new Set(tableRows.map((row) => String(row.name ?? "")).filter(Boolean));
    for (const [tableName, requiredCols] of Object.entries(STUDIO_CORE_TABLE_REQUIRED_COLUMNS)) {
      if (!existingTables.has(tableName)) continue;
      const colRows = db.prepare(`PRAGMA table_info("${tableName}")`).all() as { name?: unknown }[];
      const actualCols = new Set(colRows.map((row) => String(row.name ?? "")).filter(Boolean));
      const missing = requiredCols.filter((col) => !actualCols.has(col));
      if (missing.length > 0) {
        throw new Error(
          `incompatible_sqlite_schema: agent.sqlite table '${tableName}' has <unreadable_schema> (missing required columns ${missing.join(", ")}); refusing to open (zero bytes modified)`,
        );
      }
    }
    let durableVersion: number | null = null;
    if (existingTables.has("durable_schema")) {
      const schemaRow = db.prepare("SELECT version FROM durable_schema WHERE singleton = 1").get() as { version?: unknown } | undefined;
      if (schemaRow !== undefined) {
        const rawVer = schemaRow.version;
        if (typeof rawVer !== "number" || !Number.isSafeInteger(rawVer) || rawVer < 0) {
          throw new Error(`incompatible_sqlite_schema: agent.sqlite durable_schema.version=${String(rawVer)} is invalid; refusing to open (zero bytes modified)`);
        }
        if (rawVer > CURRENT_SQLITE_SCHEMA_VERSION) {
          throw new Error(
            `incompatible_sqlite_schema: agent.sqlite durable_schema.version=${rawVer} is newer than supported version ${CURRENT_SQLITE_SCHEMA_VERSION}; upgrade RAQS before opening (zero bytes modified)`,
          );
        }
        durableVersion = rawVer;
      }
    }
    return { userVersion: rawUv, durableVersion };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("incompatible_sqlite_schema:")) throw error;
    throw new Error(`incompatible_sqlite_schema: agent.sqlite has <unreadable_schema> (zero bytes modified): ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try {
      db?.close();
    } catch {}
    if (hasActiveWal && !hadShm && existsSync(shmPath)) {
      try {
        unlinkSync(shmPath);
      } catch {}
    }
  }
}

function stampStudioSqliteUserVersion(dbPath: string, version: number): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(`PRAGMA busy_timeout = 5000; PRAGMA user_version = ${Math.trunc(version)};`);
  } finally {
    db.close();
  }
}

export type StudioOptions = {
  /** Repository directory holding the Python engine package. */
  projectDir: string;
  /** Whether work left unfinished when Studio last stopped goes on (default true). A measurement opens a copy of a
   * stopped run with false, so nothing runs but what it calls: a resumed turn would move the work it measures (D6 on
   * r76: a clone kept working and compacted the conversation it judged). The background loops follow their switches. */
  resume?: boolean;
  /** Workspace state: engine data, agent transcripts, logs. */
  root: string;
  python: string;
  profile: string;
  credentials: string;
  model: ModelChoice;
  /** Injected model catalog, for tests with a scripted provider. */
  models?: MutableModels;
  /** Trusted integration adapters for bounded external Forge trials. */
  trialConnectorAdapters?: TrialConnectorAdapters;
  /** Wire the default read-only MCP trial connector adapters in production (`main.ts`, GAP-R-07). */
  enableDefaultTrialConnectorAdapters?: boolean;
  /** Use an engine that is already running instead of starting one. */
  engine?: EngineClient;
  /** This process's switch values over the workspace's (platform design §61): background loops, the Planner and the other
   * mechanisms measured on and off. Unset ones take the workspace's settings, then their defaults. */
  switches?: Record<string, string>;
  /** Optional running-clock options for deterministic timeout tests (unset in production). */
  clock?: RunningClockOptions;
  /** Optional curator idle loop interval override for tests (defaults to 30s in production). */
  curatorIdleMs?: number;
  /** The local speech-to-text server for voice input (§240); voice input is unavailable without it. */
  transcription?: TranscriberOptions;
};

/** Ends a coordinator's planning turn run alone at its first hand-on, keeping the plan it had set then (§305): what a
 * plan case runs again from when the coordinator planned itself. `stops`: that plan, by the run's conversation. */
function planOnlyExtension() {
  const stops = new Map<string, JsonObject>();
  const extension = defineExtension({
    name: "plan-only-stop",
    hooks: [hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        if (call.name !== "work_start" && call.name !== "team_start") return undefined;
        const key = String(api.conversationId);
        if (!stops.has(key)) {
          const plans = await api.snapshot(PlanDoc, api.conversationId, context);
          // The plan in force: one this turn set and did not cancel.
          const plan = plans?.order.map((id) => plans.plans[id]).filter((item) => item?.state === "active").at(-1);
          if (plan) stops.set(key, { goal: plan.goal, steps: plan.steps.filter((step) => step.status !== "dropped").map(asInput) } as unknown as JsonObject);
        }
        return { block: "This run replays your planning only: the plan you have set is what it reads. End your turn now, without doing the work." };
      },
    })],
  });
  return { extension, stops };
}

export type Extensions = {
  requestContext: Extension;
  /** ask_user in the user's own conversation (§191); a conversation made before it gets it on its next message. */
  askUser: Extension;
  /** What day it is, in every agent's assembly (finding 167). */
  today: Extension;
  /** The fallback model when the model service fails (§78), in every assembly. */
  modelFallback: Extension;
  /** Key facts of a user's conversation (§76). */
  keyFacts: Extension;
  /** The MCP servers installed plugins bring, and the settings they were given (platform design §56). */
  mcp: { connectors: McpConnectors; settings: PluginSettings };
  find(name: string): Extension | undefined;
  sandboxGuard: Extension;
  /** A research study's step run again as a replay: its study tools on the replay, nothing else that changes work. */
  replayGuard: Extension;
  engine: Record<CatalogKind, Extension>;
  /** Host-side unit controls behind the product's buttons. */
  work: ReturnType<typeof workExtension>["controls"];
  /** What the Planner reads about a caller, which a replay rebuilds under each arm's configuration (§305). */
  plannerBrief: ReturnType<typeof plannerExtension>["brief"];
  /** A coordinator's planning turn run alone, stopped at its first hand-on (§305). */
  planOnly: ReturnType<typeof planOnlyExtension>;
  /** Whether the turn-end guard is still reading a conversation's last answer, which may continue its request. */
  turnEnd: Omit<ReturnType<typeof turnEndGuard>, "extension">;
  /** A team draft started from its card. */
  teams: { start: ReturnType<typeof teamExtensions>["start"] };
  /** Scheduled work (§73): the schedules and their runs, behind the Schedules page. */
  schedules: SchedulesApi;
  /** What a user conversation with the default copilot runs with. */
  copilot: Extension[];
  /** What a conversation or unit running one exact agent version runs with. */
  agent(agent: Pick<AgentRef, "capabilities">, mode: "conversation" | "unit", delegates?: boolean): Extension[];
  /** What a work unit runs with, as Work assembles it; a replay assembles a plan's new step so (§305). */
  unit(setup: UnitSetup): Extension[];
  resolveAgent(ref: string, preview?: string): Promise<AgentRef | undefined>;
  /** The Research Assistant's Playbook as its conversations' instructions, when it has one. */
  assistant(): Promise<{ playbook: { id: string; version: string }; instructions: string } | undefined>;
  /** What a Forge (agent build) conversation runs with, and the task that smoke-tests its drafts. */
  forge: Extension[];
  /** What a read-only sandbox run (a draft's smoke test, a candidate's replay) runs with: reading tools, nothing
   * written, no study started. */
  sandbox: Extension[];
  smoke: ReturnType<typeof forgeExtension>["Smoke"];
  editProposal: ReturnType<typeof distillExtension>["editProposal"];
  forgeConfiguration: ReturnType<typeof forgeExtension>["configuration"];
  /** What a plugin build (§210.4) runs with, and its trials' configuration. */
  pluginForge: Extension[];
  pluginForgeConfiguration: ReturnType<typeof forgeExtension>["pluginConfiguration"];
  authorizeForgeTrials: ReturnType<typeof forgeExtension>["authorizeTrials"];
  /** The adopted agents, read from the engine's asset plane. */
  roster: Roster;
  /** Where facts about agent work go (platform design §30). */
  facts: WorkFactsWriter;
  /** What agents produced, kept with the engine per conversation (platform design §41). */
  outputs: OutputKeeper;
  /** Who reads each memory entry, kept by the Memory Maintainer (platform design §49.9). */
  maintainer: MemoryMaintainer;
};

const VERSION = "0.5.0";
/** How long a sandbox run (a candidate's replay) may take before it is stopped. */
const SANDBOX_MS = 8 * 60_000;
/** A research study's step runs as the study again: as long as a unit's own default wall-clock budget. */
const STUDY_REPLAY_MS = 60 * 60_000;

export class Studio {
  readonly harness: Harness;
  readonly models: MutableModels;
  readonly engine: EngineClient;
  readonly extensions: Extensions;
  readonly conversations: Conversations;
  readonly settings: Settings;
  /** The workspace's runtime control: switches resolved from the store and this process's overrides (§61.7). */
  readonly runtime: RuntimeControl;
  /** The settings plugins were given at installation, and the MCP servers they bring (platform design §56). */
  readonly pluginSettings: PluginSettings;
  readonly mcp: McpConnectors;
  readonly speech: LocalSpeech;
  readonly transcriber: LocalTranscriber;
  readonly logins: Logins;
  readonly summaries: Summaries;
  readonly figureNotes: FigureNotes;
  readonly skillHints: SkillHintsDeriver;
  readonly checks: ProposalChecks;
  readonly curator: LearningCurator;
  readonly judgments: Judgments;
  /** Controlled OS-sandboxed negative-guard verifier registry wired into Judgments.settle(). */
  readonly probeVerifiers: StudioVerifierRegistry;
  /** Production entrypoints for 4-arm Subtraction RSI ablation & unified full-cost ROI evaluation. */
  readonly evaluateRuleAblation = evaluateFourArmAblation;
  readonly evaluateRsiRoi = compareRsiInterventionRoi;
  /** The day's extra runs of learning: replays, probes and reruns (§44.3 item 6). */
  readonly spend: LearningSpend;
  readonly tracking: StrategyTracking;
  readonly improvement: StrategyImprovement;
  readonly files: WorkspaceFiles;
  readonly forge: ReturnType<typeof forgeControls>;
  readonly roster: Roster;
  readonly options: StudioOptions;
  private readonly process: EngineProcess | undefined;
  readonly clock: RunningClock;
  private engineVersion: string;

  private constructor(
    options: StudioOptions,
    harness: Harness,
    models: MutableModels,
    engine: EngineClient,
    extensions: Extensions,
    process: EngineProcess | undefined,
    files: WorkspaceFiles,
    clock: RunningClock,
    runtime: RuntimeControl,
    settings: Settings,
    engineVersion: string,
  ) {
    this.runtime = runtime;
    this.clock = clock;
    this.engineVersion = engineVersion;
    this.files = files;
    this.roster = extensions.roster;
    this.forge = forgeControls(harness, extensions.smoke, engine, extensions.roster, extensions.forgeConfiguration, extensions.pluginForgeConfiguration, extensions.authorizeForgeTrials);
    this.options = options;
    this.harness = harness;
    this.models = models;
    this.engine = engine;
    this.extensions = extensions;
    this.process = process;
    this.settings = settings;
    this.pluginSettings = extensions.mcp.settings;
    this.mcp = extensions.mcp.connectors;
    this.speech = new LocalSpeech(join(options.root, "speech"));
    this.transcriber = new LocalTranscriber(options.transcription ?? { binary: "", model: "" });
    this.logins = new Logins(models, { getDeviceId: () => installationId(join(options.root, "installation-id")), agentName: "RAQS Studio" });
    this.summaries = new Summaries(engine, models, () => this.modelFor("summaries"));
    if (this.runtime.on("background_summaries")) this.summaries.start();
    // Notes on figures and tables (§75), by the same model and under the same switch as the summaries.
    this.figureNotes = new FigureNotes(engine, models, () => this.modelFor("summaries"));
    if (this.runtime.on("background_summaries")) this.figureNotes.start();
    // Version-keyed Skill routing hints (triggers + compact boundaries), under the same background lifecycle.
    this.skillHints = new SkillHintsDeriver(engine, models, () => this.modelFor("summaries"), () => this.runtime.on("skill_routing_hints"));
    if (this.runtime.on("background_summaries")) this.skillHints.start();
    this.spend = new LearningSpend(harness);
    this.probeVerifiers = new StudioVerifierRegistry();
    const probeManifest = buildProbeInvariantVerifierManifest();
    const probeReg = this.probeVerifiers.register(probeManifest);
    this.probeVerifiers.authorize(probeManifest.id, "raqs-studio-runtime", probeReg.manifestSha256);
    this.checks = new ProposalChecks(
      engine,
      models,
      () => this.modelFor("review"),
      (proposal, objective) => this.refine(proposal, objective),
      (proposal, capture, role, partner) => {
        if (!partner) return replayCandidate(this.replays(proposal.source), proposal, capture, role);
        // A joint pair: the member's change runs under the organization's.
        const [member, group] = proposal.asset.kind === "organization" ? [partner, proposal] : [proposal, partner];
        return replayJoint(this.replays(member.source), member, group, capture, role);
      },
      (proposal) => this.replayPlan(proposal),
      () => this.agreement(),
      (needed) => this.spend.fits(needed),
      () => runtime.on("cross_layer_reevaluation"),
      async (proposal) => {
        if (!modelBudgetBinding(this.models)) return this.models;
        // A known engine-only study has no native request to inherit. A recorded native host still requires its
        // exact work record; unavailable or ambiguous authority is never replaced with a fresh allowance.
        const source = proposal.source.startsWith("study-")
          ? await this.engine.study(proposal.source).catch(() => { throw new ModelBudgetError("budget_scope_missing", "The proposal's initiating study could not be confirmed"); })
          : undefined;
        const site = source && source.conversation !== null
          ? await this.studyBudgetSite(proposal.source, "proposal_review")
          : backgroundModelSite("proposal_review", proposal.id);
        return withModelBudgetScope(this.models, site);
      },
      // C4-TDD-RSI-06: Play independent frozen CuratorDoc.probes on single-candidate replays as monotonic negative guardrail.
      async (proposal, outputs) => {
        const doc = await this.harness.snapshot(CuratorDoc, BG);
        if (!doc?.probes || !Object.keys(doc.probes).length) return { vetoed: false, reasons: [] };
        const played = await playIndependentProbes({
          probes: doc.probes,
          excludeStudyKey: proposal.source,
          evaluateTarget: (probe): ProbePlaybackInput[] | null => {
            if (probe.verifier_kind === "judge" || !outputs.length) return null;
            const neg = probe.negative_case.trim();
            const forbiddenPatterns = probe.forbidden_patterns?.length
              ? probe.forbidden_patterns
              : neg.startsWith("forbidden:")
                ? [neg.slice("forbidden:".length).trim()].filter(Boolean)
                : [];
            const req = probe.expected_invariant.trim();
            const requiredInvariants = probe.required_invariants?.length
              ? probe.required_invariants
              : req.startsWith("require:")
                ? [req.slice("require:".length).trim()].filter(Boolean)
                : [];
            if (!forbiddenPatterns.length && !requiredInvariants.length) return null;
            return outputs.map((o) => ({
              probeId: probe.id,
              caseId: o.caseId,
              candidateOutput: o.answer,
              forbiddenPatterns,
              requiredInvariants,
            }));
          },
          upstreamVerdict: "proven",
          registry: this.probeVerifiers,
        });
        const vetoed = played.summary.vetoedProbeIds.length > 0 || played.summary.errorBlockedProbeIds.length > 0;
        return { vetoed, reasons: played.decision.reasons };
      },
    );
    this.tracking = new StrategyTracking(engine);
    if (this.runtime.on("background_tracking")) this.tracking.start();
    this.conversations = new Conversations(this);
    this.judgments = new Judgments({
      harness: this.harness,
      engine,
      replays: () => this.replays(undefined, true, "learning_replay"),
      place: withPlaybook,
      judge: () => { const choice = this.modelFor("replay_judge"); return `${choice.provider}/${choice.modelId}@${JUDGE_VERSION}`; },
      ruler: () => rulerFor(this.modelFor("learning_evaluator")),
      cumulative: () => runtime.on("cumulative_protection"),
      environment: () => this.currentEnvironment(),
      probeVerifierRegistry: this.probeVerifiers,
    });
    this.curator = new LearningCurator({
      harness: this.harness,
      engine,
      models,
      evaluator: () => this.modelFor("learning_evaluator"),
      background: () => this.modelFor("feedback_check"),
      ...(options.curatorIdleMs !== undefined ? { idleMs: options.curatorIdleMs } : {}),
      reader: () => ({
        snapshot: this.harness.snapshot.bind(this.harness),
        snapshotAsOf: this.harness.snapshotAsOf.bind(this.harness),
        context: async (id, context) => (await this.harness.conversation(id, context))!.context(context),
        history: (id, context) => wholeRecord(this.harness, id, context),
      }),
      facts: this.extensions.facts,
      start: (conversation, origin, request, root) => this.extensions.work.start(this.harness, conversation, origin, request, BG, undefined, root),
      rerun: (capture, node, shortfall) => rerunOriginal(this.replays(), capture, node, shortfall),
      spend: this.spend,
      turnEndReading: (conversation) => this.extensions.turnEnd.reading(conversation),
      stamp: (root) => runtime.recorded(root),
      groupLearning: runtime.value("group_learning"),
      shadow: (record) => runtime.shadow({ key: "group_learning", ...record }),
      crossLayer: (root) => runtime.recordedValue("cross_layer_reevaluation", root) === "on",
      packageRevision: () => runtime.value("package_revision"),
      // Judgments of configurations on the regression cases, in learning's idle rounds (§220): the cumulative check, and
      // a package's judgment while package revision runs (§302).
      judgments: () => this.judgments.checkOnce(),
    });
    this.improvement = new StrategyImprovement(this, engine);
    if (this.runtime.on("background_improvement")) this.improvement.start();
    // In shadow it runs too, and changes nothing (§61.7).
    if (this.runtime.value("memory_maintainer") !== "off") extensions.maintainer.start();
    extensions.maintainer.attachBackfillObserver(this.harness);
    // Calls from pages and agents alike make background work due: newer data can be measured and searched, and
    // automatic research started or changed is looked at now.
    engine.onCall = (name) => {
      if (name === "data.refresh") {
        this.tracking.nudge();
        this.improvement.nudge();
      }
      if (name.startsWith("improvement.")) this.improvement.nudge();
    };
  }

  static async open(options: StudioOptions): Promise<Studio> {
    const agentDbPath = join(options.root, "agent.sqlite");
    const sqliteCompat = assertCompatibleStudioSqlite(agentDbPath);
    mkdirSync(options.root, { recursive: true });
    // Switches are settled before anything starts: an unknown name or value refuses to open (platform design §61).
    // The runtime control is settled before anything starts: an unknown name or value refuses to open (§61.7). Switches a
    // workspace set in its settings.json before the store existed become its first revision.
    const store = new RuntimeStore(options.root);
    importEarlier(store, storedSwitches(join(options.root, "settings.json")));
    const runtime = new RuntimeControl(store, options.switches);
    setCodexSwitches(() => {
      const rl = runtime.value("reply_language");
      return {
        argumentsNote: runtime.on("arguments_json_note"),
        replyLanguage: rl === "on" ? true : rl === "off" ? false : "match_user",
        sharedShapes: runtime.on("shared_shapes"),
        streaming: runtime.on("codex_streaming"),
      };
    });
    log.info("runtime control", { revision: runtime.opened.revision, changed: runtime.stamp().changed });
    let process: EngineProcess | undefined;
    let engine = options.engine;
    if (!engine) {
      process = new EngineProcess({
        python: options.python,
        projectDir: options.projectDir,
        root: options.root,
        profile: options.profile,
      });
      await process.start();
      engine = process.client;
    }
    const clock = RunningClock.open(join(options.root, "running-clock.json"), options.clock);
    try {
      // The retrieval core ranks as the workspace's switch says, for this process (§61.1, §69).
      await engine.setRetrieval(runtime.value("retrieval"));
      const catalogs = Object.fromEntries(
        await Promise.all(ENGINE_KINDS.map(async (kind) => [kind, await engine.catalog(kind)] as const)),
      ) as Record<CatalogKind, EngineTool[]>;
      // Switch group_learning off (§61.3): learning studies are not offered changes to the organization or new members.
      if (!runtime.on("group_learning")) catalogs.learning = catalogs.learning.filter((tool) => tool.name !== "organization.propose" && tool.name !== "member.propose");
      const pluginSettings = new PluginSettings(join(options.root, "plugin-settings.json"));
      const engineByKind = Object.fromEntries(
        engineExtensions(engine, catalogs, pluginSettings).map((extension) => [extension.name, extension]),
      );
      const engineExtension = Object.fromEntries(
        ENGINE_KINDS.map((kind) => [kind, engineByKind[engineExtensionName(kind)]!]),
      ) as Record<CatalogKind, Extension>;
      const study = studyExtension(engine, (id, context) => transcriptOf(id, context));
      const toolSearch = createToolSearchExtension();
      const files = new WorkspaceFiles(join(options.root, "workspace"), join(options.root, "workspace-history"));
      // Agents the user talks to keep files for the user; a work unit reads them, and makes files only in its own working
      // folder for whoever handed it the work to deliver (§203.1).
      const memoryPolicy: MemoryPolicy = {
        enabled: (root?: string) => runtime.on("memory_recall", root),
        strategy: (root?: string) => runtime.value("memory_recall_strategy", root) as MemoryRecallStrategy,
      };
      let harnessRef: Harness | undefined;
      // Earlier parts of a user's conversation (from normal compaction or soft restart), found and read again (§70, roadmap §3.4).
      const episodes = episodesExtension(engine, { harness: () => harnessRef, memoryPolicy });
      // Scheduled work (§73): its runners reach the Studio when they wake, after it is open.
      const scheduled = schedulesExtension({ studio: () => studioRef! });
      // A work unit allowed to write files makes and revises them only in its own working folder, and names what it
      // delivers with work_return; its Supervisor settles those exact versions (§203.1).
      const workReturn = workReturnExtension(files, async (api, context) => {
        const info = await api.snapshot(UnitInfoDoc, api.conversationId, context);
        if (info?.name) return { name: info.name, parent: info.parent };
        // A Builder trial runs the draft as it would run handed work (§208): its declaration is checked as any unit's
        // and stays in the trial's record for the judge; no Supervisor takes it anywhere.
        return (await api.snapshot(BindingDoc, api.conversationId, context))?.trial ? { name: "trial", parent: String(api.conversationId) } : undefined;
      }, (api, reference, context) => work.returnedFile(api, reference, context));
      const workFiles = [workFilesExtension(files), workReturn, recordsExportExtension(files, (result, query, origin) => engine.resultExport(result, query, origin), "work")];
      const mcp = new McpConnectors(async () => ((await engine.packages("GET", "plugins")) as { plugins?: { mcp?: McpServer[] }[] }).plugins?.flatMap((plugin) => plugin.mcp ?? []) ?? [], pluginSettings);
      // An agent reaches the MCP connectors mounted on it, conversation or unit.
      const resolvedTrialAdapters =
        options.trialConnectorAdapters ?? (options.enableDefaultTrialConnectorAdapters ? createMcpTrialConnectorAdapters(mcp) : undefined);
      const trialConnectors = new TrialConnectorAccess(engine, resolvedTrialAdapters, id => mcp.server(id).then(connectorVersion), async (tx, link) => {
        const owner = await tx.doc(ForgeDoc, link.owner);
        if (owner.phase !== "smoke" || owner.currentSmoke !== link.trialId || owner.draftVersion !== link.version || owner.draftRevision !== link.revision) return false;
        const attempt = await tx.task(link.trialId as TaskId);
        return attempt?.state.status === "running" && (attempt.state.checkpoint as { phase?: string } | null)?.phase === "run";
      });
      const facts = new WorkFactsWriter(engine);
      const connectors = connectorExtension(engine, mcp, (id, context) => harnessRef!.conversation(id, context), trialConnectors, facts);
      const roster = new Roster(engine);
      const AgentsTools = agentsTools(roster);
      // A request's words as every recall reads them: its own, and English search words when they are in another
      // script (recall.ts, §65).
      const recallWords = recallText(() => studioRef!.models, () => studioRef!.modelFor("recall_words"), (root) => runtime.on("recall_translation", root));
      const skills = skillsExtension(engine, facts, recallWords, (root) => runtime.on("skill_routing_hints", root));
      // The web connector's tools, beside the engine's workspace tools wherever an agent has them (§67).
      const web = webExtension(engine, () => studioRef!.models, () => studioRef!.modelFor("web_extraction"));
      // PageIndex L1 tree reasoning + Coverage Auditor over RAQS's single section tree (roadmap §3.2 L1; default on).
      const pageindexEnabled = runtime.value("document_tree_navigation") === "on";
      const pageindex = pageindexExtension(engine, () => studioRef!.models, () => studioRef!.modelFor("summaries"), {
        mode: (root?: string) => runtime.value("document_tree_navigation", root),
      });
      // L0 read-only in-process DuckDB analytical SQL over pre-filtered authorized RAQS views (roadmap §3.6; default on).
      const analyticalEnabled = runtime.value("analytical_query") === "on";
      const analytical = analyticalExtension(engine, {
        enabled: (root?: string) => runtime.on("analytical_query", root),
      });
      let teamRef: ReturnType<typeof teamExtensions> | undefined;
      // Capturing experience and keeping outputs read other conversations' records, which only the harness can.
      const records = () => ({
        snapshot: harnessRef!.snapshot.bind(harnessRef!),
        snapshotAsOf: harnessRef!.snapshotAsOf.bind(harnessRef!),
        context: async (id: ConversationId, context: Context) => (await harnessRef!.conversation(id, context))!.context(context),
        history: (id: ConversationId, context: Context) => wholeRecord(harnessRef!, id, context),
        rootDeliveryReadable: (id: ConversationId, delivery: import("./agent/plan.ts").RootDelivery, context: Context) => keeper.rootDeliveryReadable(id, delivery, context),
      });
      // What agents produced in a conversation goes to the engine as the conversation's records say it is now (§41).
      // A reply kept as an output is named by the documents model, as conversations are, when that background work runs.
      const nameReply = runtime.on("background_summaries")
        ? (asked: string, reply: string, made: readonly string[], site: FactSite, signal?: AbortSignal) => shortName(withModelBudgetScope(studioRef!.models, modelCallSite(site, "output_titles")), studioRef!.modelFor("titles"), REPLY_TITLE_PROMPT, `The user's message:\n${asked}\n\nThe reply's opening:\n${reply}${made.length ? `\n\nWhat it made: ${made.join(", ")}` : ""}`, signal)
        : undefined;
      const keeper = new OutputKeeper(
        engine, () => (harnessRef ? records() : undefined), files, (write, context) => harnessRef!.commit(write, context), nameReply,
        (read, recipient, context) => work.fromTool.publicationMemoryCheck(read, recipient, context),
        (root?: string) => runtime.on("memory_recall", root),
      );
      const workspaceRead = workspaceReadExtension(files, keeper.checkBodyFiles);
      const workspaceFind = workspaceFindExtension(files, keeper.checkBodyFiles, async query => (await engine.searchFiles(query)).matches);
      const workspaceWrite = workspaceWriteExtension(files, keeper.checkBodyFiles);
      const workspace = [workspaceRead, workspaceFind, workspaceWrite];
      const outputs = outputsExtension(engine, keeper, facts);
      // Whoever may write the user's files delivers by submitting them (§58.3).
      // A run's records go into a file the platform writes, which the agent delivers like any other (platform design §62).
      const conversationFiles = [...workspace, outputSubmitExtension(files, keeper, () => (harnessRef ? records() : undefined)), recordsExportExtension(files, (result, query, origin) => engine.resultExport(result, query, origin))];
      // A conversation in a project sees its instructions, measurement and catalog each turn.
      const project = projectExtension(engine, files, keeper);
      // What the user said that lasts: agents in conversations save and recall it; work units recall it and never save.
      // Method entries (§55) under switch method_entries, shadow recording what a turn would have been shown (§61.7).
      const methods = { mode: (root?: string) => runtime.value("method_entries", root), shadow: (record: Parameters<NonNullable<MethodsSwitch["shadow"]>>[0]) => runtime.shadow({ key: "method_entries", ...record }) };
      const memory = memoryExtension(
        engine,
        () => harnessRef,
        facts,
        methods,
        recallWords,
        memoryPolicy,
        async (convId, scopes, context) => {
          await Promise.all([
            scrubStoredEpisodes(engine, harnessRef, conversationKey(convId), convId, scopes, context),
            clearFollowups(harnessRef, convId, context),
          ]);
        },
      );
      const memoryRecall = memoryRecallExtension(engine, facts, methods, recallWords, memoryPolicy, () => harnessRef);
      const memorySanitizeOnly = memorySanitizeOnlyExtension(engine, memoryPolicy, () => harnessRef);
      // A conversation's messages, for the tools and hooks that read the transcript they run in.
      const transcriptOf = async (id: ConversationId, context: Context, at?: EntryId) =>
        (await (await harnessRef!.conversation(id, context))!.context(context, at === undefined ? undefined : { at })).messages;
      // Platform helpers an agent hands focused reading to, in their own context with strictly read-only tools.
      // RQ-SUPPLY-P1-7: Mount READ_WORKSPACE_EXTENSION (zero write/mutation or 35KB+ draft tools) in addition to per-helper offered filtering.
      // Helpers spawn `workspace` child conversations without `studyId`, so `analytical` is intentionally excluded here.
      const subagents = subagentExtension({
        extensions: () => [engineByKind[READ_WORKSPACE_EXTENSION]!, ...(pageindexEnabled ? [pageindex] : []), workspaceRead, workspaceFind, TurnGuard],
        messages: transcriptOf,
      });
      // Showing a deliverable reads the message that asked for it, to end the turn when that message is the answer.
      const ui = uiExtension(transcriptOf, files);
      // Capturing experience reads other conversations' transcripts, which only the harness can.
      const learning = learningExtension(engine, records, facts);
      let studioRef: Studio | undefined;
      let storageRef: Awaited<ReturnType<typeof openNodeSqliteStorage>> | undefined;
      // Memory-sanitized projection helpers for TurnGuard & unit end reading (prevents withdrawn/disabled/out-of-scope
      // memories — including paraphrased parent Work delegations — from leaking through inspector prompts or reminders).
      const loadGuardSanitization = async (
        conversation: ConversationId,
        root: string | undefined,
        context: Context,
        extraDelegationRefs?: readonly MemoryExposureRef[],
      ) => {
        if (!harnessRef) return undefined;
        return await loadConversationSanitization({ engine, harness: harnessRef, memoryPolicy }, conversation, root, context, extraDelegationRefs);
      };
      type LoadedGuardProjection = NonNullable<Awaited<ReturnType<typeof loadGuardSanitization>>>;
      const sanitizeGuardAnswerWith = (loaded: LoadedGuardProjection, root: string | undefined, text: string): string => {
        if (!text.trim()) return text;
        const { sanitization, exposure, enabled, delegationMemoryRefs, delegationSanitization, originSanitization } = loaded;
        const delegOriginMap = new Map(originSanitization ?? []);
        const rootTainted = isRootMemoryTainted(root, text, {
          ...sanitization,
          exposure,
          ...(delegOriginMap.size ? { originSanitization: delegOriginMap } : {}),
          extraDirectRefs: delegationMemoryRefs.filter((r) => !delegationSanitization || Boolean(r.originScopes?.length)),
        });
        const delegTainted =
          delegationSanitization !== undefined &&
          delegationMemoryRefs.length > 0 &&
          (delegationSanitization.lookupFailed ||
            !enabled ||
            isRootMemoryTainted(undefined, text, {
              ...delegationSanitization,
              exposure,
              ...(delegOriginMap.size ? { originSanitization: delegOriginMap } : {}),
              extraDirectRefs: delegationMemoryRefs,
            }));
        if (rootTainted || delegTainted) {
          return sanitization.lookupFailed || delegationSanitization?.lookupFailed
            ? "[Assistant answer omitted because memory withdrawal status could not be verified.]"
            : enabled
              ? "[Assistant answer omitted because it relied on a memory that has since been withdrawn.]"
              : "[Assistant answer omitted because cross-conversation memory recall is turned off.]";
        }
        const entries = [
          ...sanitization.entries,
          ...(delegationSanitization?.entries ?? []),
          ...[...(originSanitization?.values() ?? [])].flatMap((s) => s.entries),
        ];
        if (!entries.length) return text;
        const marker = sanitization.lookupFailed
          ? "[memory omitted: withdrawal status unavailable]"
          : enabled
            ? "[withdrawn memory omitted]"
            : "[memory omitted while recall is off]";
        return redactMemoryText(text, entries, marker);
      };
      const sanitizeGuardBundle = async (
        conversation: ConversationId,
        root: string | undefined,
        inputs: { answer: string; view: Awaited<ReturnType<NonNullable<Awaited<ReturnType<Harness["conversation"]>>>["context"]>>; asked: Words },
        context: Context,
      ) => {
        const loaded = await loadGuardSanitization(conversation, root, context);
        if (!loaded) return inputs;
        const promptOpts = {
          ...loaded.sanitization,
          exposure: loaded.exposure,
          delegationMemoryRefs: loaded.delegationMemoryRefs,
          ...(loaded.delegationSanitization ? { delegationSanitization: loaded.delegationSanitization } : {}),
          ...(loaded.originSanitization?.size ? { originSanitization: loaded.originSanitization } : {}),
        };
        const cleanAsked: Words = {
          ...(inputs.asked.asked !== undefined ? { asked: sanitizeGuardPromptTextWith(inputs.asked.asked, promptOpts) } : {}),
          ...(inputs.asked.earlier !== undefined ? { earlier: sanitizeGuardPromptTextWith(inputs.asked.earlier, promptOpts) } : {}),
        };
        return {
          answer: sanitizeGuardAnswerWith(loaded, root, inputs.answer),
          view: sanitizeConversationView(loaded, inputs.view),
          asked: cleanAsked,
        };
      };
      const requestContext = defineExtension({ name: "request-context", hooks: [hook(GenerationTask, { beforeRequest: async (request, api, context) => { await studioRef?.conversations.beginRequest(api.conversationId, request.messages, context); return undefined; } })] });
      // A compacted context keeps the evidence, numbers and decisions the work rests on (§39.7), enforces withdrawn-memory
      // hard penetration, and archives clean main-conversation parts verbatim into Episodes (roadmap §3.4 Slice 1).
      const compaction = compactionExtension(
        () => studioRef?.modelFor("compaction") ?? options.model,
        async (api, context) => {
          // BeforeRequest follows threshold compaction. Only active native inputs enter this view; queued inputs wait.
          const conversation = await harnessRef!.conversation(api.conversationId, context);
          if (conversation) await studioRef!.conversations.beginRequest(api.conversationId, (await conversation.context(context)).messages, context);
          await captureModelBudgetScope(api, context); // The SDK fallback keeps this same persisted session binding.
          return modelCallSite(await factSite(api, api.conversationId, context), "compaction");
        },
        {
          engine,
          memoryPolicy,
          harness: () => harnessRef,
          episodes: {
            mode: (root?: string) => runtime.value("episodes", root),
            model: () => studioRef?.modelFor("episodes") ?? options.model,
            harness: () => harnessRef,
            shadow: (record) => runtime.shadow({ key: "episodes", ...record }),
          },
        },
      );
      // A learning study may test a hypothesis on the work it was given before it proposes (§39.11, M4).
      const probe = probeExtension(engine, (study) => studioRef!.replays(study), async (conversation, at) => {
        const found = await harnessRef?.conversation(conversationId(conversation)!, BG);
        return found ? (await found.context(BG, { at: at as EntryId })).messages : undefined;
      });
      // An agent's own text is its conversation's instructions; its capabilities choose the shared extensions. An agent
      // that may delegate hands work to its direct reports and starts teams wherever it runs (platform design §43); a
      // sandbox run of a draft never starts work.
      // With tool_loading=tiered (§63), each assembly also selects its role's tier extension: built below, once every
      // extension's tools are known, and read here when a conversation or unit is assembled.
      let tiers: Record<TierRole, Extension> | undefined;
      const tier = (role: TierRole): Extension[] => (tiers ? [tiers[role]] : []);
      // What day it is, in every agent's assembly (finding 167).
      const today = defineExtension({ name: "today", sections: [section("today", () => todayLine(), { tag: false })] });
      // Key facts of a user's conversation, word for word in every request (§76), subject to Memory withdrawal hard penetration.
      const keyFacts = keyFactsExtension(async (read, conversation, factsList, context) => {
        await replayPendingExposureReceipts(engine, harnessRef, context, conversationKey(conversation));
        const [binding, exposure, turn] = await Promise.all([
          read.snapshot(BindingDoc, conversation, context),
          read.snapshot(MemoryExposureDoc, conversation, context),
          read.snapshot(TurnDoc, conversation, context),
        ]);
        const enabled = memoryPolicy.enabled(turn?.root);
        const [sanitization, originSanitization] = await Promise.all([
          fetchMemorySanitization(engine, scopesOf(binding), enabled, exposure),
          resolveOriginSanitizations(
            engine,
            binding,
            enabled,
            exposure,
            factsList.flatMap((fact) => fact.memoryRefs ?? []),
          ),
        ]);
        const taintedDerived = await computeTaintedDerivedArtifacts(
          read,
          conversation,
          { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
          context,
          engine,
        );
        return sanitizeKeyFactsForMemory(factsList, {
          ...sanitization,
          exposure,
          ...(originSanitization.size ? { originSanitization } : {}),
          ...taintedDerived,
        });
      });
      // A fallback model when the model service fails (§78), in every assembly as the date is.
      const modelFallback = fallbackExtension({ studio: () => studioRef!, fallback: () => studioRef?.settings.fallback });
      const agentSet = (agent: Pick<AgentRef, "capabilities">, mode: "conversation" | "unit", delegates = true, tierOverride?: TierRole): Extension[] => {
        const caps = new Set(agent.capabilities);
        const isReadOnlyReviewer =
          mode === "unit" &&
          caps.has("read_research") &&
          !caps.has("research") &&
          !caps.has("delegate") &&
          !caps.has("files");
        const resolvedTier: TierRole =
          tierOverride ??
          (mode === "conversation"
            ? "conversation"
            : caps.has("delegate") && delegates
              ? "coordinator"
              : isReadOnlyReviewer
                ? "readonly_reviewer"
                : "agent_unit");
        return [
          requestContext,
          today,
          modelFallback,
          // A unit's assembly carries it too; its section and tool answer only in the user's conversation.
          keyFacts,
          // After the request context, whose hook names the request that the tier's hooks read their switches for.
          ...tier(resolvedTier),
          AgentPlatformPrompt,
          // A unit's final answer is shown to the user as its work's result (§46), so units write as conversations do.
          AgentWritingPrompt,
          ...(caps.has("research") ? [engineExtension.workspace] : caps.has("read_research") ? [engineByKind[READ_WORKSPACE_EXTENSION]!] : []),
          ...(pageindexEnabled && (caps.has("research") || caps.has("read_research")) ? [pageindex] : []),
          ...(analyticalEnabled && (caps.has("research") || caps.has("read_research")) ? [analytical] : []),
          ...(caps.has("research") || caps.has("web") ? [web] : []),
          // Every agent sees the catalog of skills mounted on it and reads them when needed.
          skills,
          project,
          outputs,
          subagents.extension,
          ...(caps.has("files") ? (mode === "conversation" ? conversationFiles : [workspaceRead, workspaceFind, ...workFiles]) : caps.has("read_files") ? [workspaceRead, workspaceFind] : []),
          plan,
          work.handoffReader,
          // Units ask whoever handed them the work; the user's own conversation asks the user (§191).
          ...(mode === "unit" || mode === "conversation" ? [work.unitControls] : []),
          ...(caps.has("delegate") && delegates ? [work.extension, ...planning, AgentsTools, team.starter] : [work.reader]),
          ...(caps.has("pages") && mode === "conversation" ? [ui] : []),
          ...(mode === "conversation" ? [distill.extension, turnEnd.extension, memoryBackfill] : []),
          // W3-RQ-M01: Place memory AFTER plan & work.extension AND strictly BEFORE compaction so memory sanitization
          // scrubs tainted [Plan]/[Work units]/toolResult cues BEFORE >=200K outbound micro-compaction runs.
          mode === "conversation" ? memory : memoryRecall,
          compaction,
          // RQ-SUPPLY-P1-8: Mount episodes on specialist agents too so compacted summaries never cite unavailable episode_find/episode_read.
          episodes,
          connectors,
          TurnGuard,
          // The user's conversation holds what its mode holds (§191.6), whichever agent answers in it.
          ...(mode === "conversation" ? [planModeGate] : []),
        ];
      };
      const resolveAgent = async (ref: string, preview?: string): Promise<AgentRef | undefined> => {
        const entry = await roster.resolve(ref, preview);
        if (!entry) return undefined;
        return {
          id: entry.id,
          version: entry.version,
          name: entry.definition.name,
          capabilities: entry.definition.capabilities,
          instructions: await roster.instructions(entry),
          playbook: entry.playbook,
          // With agent_models=roles (§61.7) the agent runs on the workspace's roles, whatever its definition names.
          ...(entry.definition.model && runtime.value("agent_models") === "definition" ? { model: entry.definition.model } : {}),
        };
      };
      // A research study's step replayed for learning runs its own study tools, on the replay the engine keeps out of
      // every ledger; workspace changes and handing work on stay blocked, as in any sandbox (platform design §43).
      const studyTools = new Set([...catalogs.research.map((tool) => toolName(tool.name)), ...WORKSPACE_READ_TOOLS]);
      const engineCatalog = Object.values(catalogs).flat();
      const engineTools = new Set(engineCatalog.map((tool) => toolName(tool.name)));
      const engineInspections = new Set(engineCatalog.filter((tool) => tool.inspection).map((tool) => tool.name));
      // With group_learning off (§61.3), a learning study is told so, and the Planner's and the Maintainer's Playbooks,
      // which are the group's planning and memory, are refused to it.
      const memberLearning = defineExtension({
        name: "member-learning-only",
        sections: [section("member_learning", () => MEMBER_LEARNING_ONLY)],
        hooks: [hook(ToolTask, { beforeTool: (call) => (call.name === "playbook_propose" && [PLANNER, MAINTAINER].includes(String((call.arguments as { agent?: unknown } | undefined)?.agent ?? "")) ? { block: "Group learning is off in this workspace: the Planner's and the Memory Maintainer's Playbooks are not learned here." } : undefined) })],
      });
      const replayGuard = defineExtension({
        name: "study-replay-guard",
        hooks: [hook(ToolTask, { beforeTool: (call) => ((engineTools.has(call.name) && !studyTools.has(call.name)) || SANDBOX_STUDIO_BLOCKED.has(call.name) ? { block: `${call.name} is not available in this sandbox test; say what you would do with it instead.` } : undefined) })],
      });
      const recallTrial = unitRecall(engine, methods, recallWords, memoryPolicy);
      const trialEvidence: TrialEvidence = async (reader, conversation, messages, context) => {
        // A frozen trial's recall uses the same task and asset snapshot. Its injected note is outside the transcript.
        const recalled = await recallTrial(reader, conversation, messages, context).catch(() => "");
        const written = files.list(workFolder(conversationKey(conversation))).map(file => ({
          path: file.path, text: asText(readFileSync(join(files.root, file.path))) ?? null,
        }));
        const inspections = new Set<string>();
        for (const message of messages) {
          if (message.role !== "toolResult" || message.isError) continue;
          const capability = (message.details as { capability?: unknown } | undefined)?.capability;
          if (typeof capability === "string" && engineInspections.has(capability)) inspections.add(toolName(capability));
        }
        return { files: written, memory: recalled ? [recalled] : [], inspections: [...inspections] };
      };
      const forge = forgeExtension({
        engine,
        roster,
        // Sandbox runs of a draft get its capabilities but can never start more work; skill trials use the lean skill_trial tier.
        sandbox: (definition) => agentSet(definition, "unit", false, definition.skillTrial ? "skill_trial" : undefined),
        judge: () => studioRef?.modelFor("agent_builder_judge") ?? options.model,
        engineTools,
        ownModels: () => runtime.value("agent_models") === "definition",
        connectors: async (node) => Promise.all(((await engine.organizationNode(node).catch(() => undefined))?.connectors ?? []).filter((item) => item.mcp).map(async (item) => ({
          id: item.id, name: item.name, version: await mcp.server(item.id).then(connectorVersion, () => "unavailable"),
        }))),
        trialEvidence,
        trialConnectors,
        // The user's own text file, never a Work's private file or a frozen view, at the version it has now: the path as
        // the build's reader takes it (relative to its folder), else as a workspace path.
        workspaceTexts: async (paths, cwd, api, context) => {
          const candidates = (path: string) => {
            for (const candidate of [...(cwd && !isAbsolute(path) ? [join(cwd, path)] : []), path]) {
              try {
                const at = files.readable(candidate, "");
                const realPath = files.realPath(at), bytes = files.bytes(realPath);
                if (bytes === null) continue;
                const text = asText(bytes);
                return text === undefined ? undefined : { path: at, realPath, text, sha256: files.store(bytes) };
              } catch {
                continue;
              }
            }
            return undefined;
          };
          const originals = paths.flatMap(path => {
            const found = candidates(path);
            return found ? [[path, found] as const] : [];
          });
          if (!originals.length) return new Map();
          const grant = await keeper.checkBodyFiles(api, originals.map(([, found]) => found), context);
          const visible = originals.filter(([, found]) => grant.visible.has(found.path));
          if (visible.length === paths.length) await grant.record(visible.map(([, found]) => found.path));
          return new Map(visible.map(([path, found]) => [path, { path: found.path, text: found.text, sha: found.sha256 }]));
        },
      });
      const distill = distillExtension({
        engine,
        roster,
        sandbox: (definition) => agentSet(definition, "unit", false),
        sandboxGuard: forge.sandboxGuard,
        judge: () => studioRef?.modelFor("agent_builder_judge") ?? options.model,
        trialEvidence,
        harness: () => harnessRef,
      });
      const unitExtensions = (setup: UnitSetup): Extension[] => {
        // A team lead runs its topology; its plan is the team's stages, kept by the platform. It writes the summary the
        // user reads and the answer its starter reads, under the platform's rules as every other agent does.
        // It writes no files of its own; it forwards the ones its members returned (§203.1).
        if (setup.mode === "team") {
          const may = (capability: string) => !setup.limits || setup.limits.includes(capability);
          const research = may("research") || may("read_research") ? [engineByKind[READ_WORKSPACE_EXTENSION]!] : [];
          return [today, modelFallback, ...tier("team_lead"), team.lead, AgentPlatformPrompt, AgentWritingPrompt,
            ...research, ...(may("web") || may("research") ? [web] : []), skills, project, outputs, memoryRecall,
            work.reader, work.handoffReader, work.unitControls, workReturn, compaction, TurnGuard];
        }
        const own = ((): Extension[] => {
          // W3-Q-P0-05: When a named agent holding "research" (e.g. Quant IC Factor Researcher / Portfolio Constructor)
          // runs an admitted study (`setup.mode === "research"`), mount study + engineExtension[setup.studyKind] instead
          // of short-circuiting to workspace-only `agentSet`.
          if (setup.agent && setup.mode !== "research") return agentSet(setup.agent, "unit");
          // A general work unit (no agent named) is the platform's general worker, with no more than the agent that
          // started it may do; the Research Assistant may do everything.
          const may = (capability: string) =>
            setup.agent
              ? setup.agent.capabilities.includes(capability)
              : !setup.limits || setup.limits.includes(capability);
          // Studies stay inside their admitted protocol/grants. Their outer conversation coordinates other work.
          // Workspace general units can split work or use their starter's permitted reports.
          const delegation = setup.mode !== "research" ? may("delegate") ? [work.extension, ...planning] : [work.reader] : [];
          // A research study and other work use the skills mounted on the node that started them; a learning study
          // reads the assets it may change on its own.
          const research = [...(may("research") ? [engineExtension.workspace] : may("read_research") ? [engineByKind[READ_WORKSPACE_EXTENSION]!] : []), ...(pageindexEnabled && (may("research") || may("read_research")) ? [pageindex] : []), ...(analyticalEnabled && (may("research") || may("read_research")) ? [analytical] : []), ...(may("research") || may("web") ? [web] : [])];
          const role =
            setup.mode === "research" ? [...(setup.agent ? [AgentPlatformPrompt, AgentWritingPrompt] : []), study, engineExtension[setup.studyKind], ...(setup.studyKind === "research" ? [...(analyticalEnabled ? [analytical] : []), skills, project, outputs] : [probe, ...(runtime.on("group_learning") ? [] : [memberLearning])])] : [GeneralUnitPrompt, ...research, skills, project, outputs, subagents.extension];
          const unitMemory = setup.mode === "research" && setup.studyKind !== "research" ? [] : [memoryRecall];
          const kind = setup.mode === "research" ? setup.studyKind : "workspace";
          // With tool_loading=tiered, find loads what the catalog names, and tool_search is not offered (§63.2).
          const discovery = !tiers && hasDeferred(catalogs[kind]) ? [toolSearch] : [];
          const files = setup.mode === "research" ? [workspaceRead] : may("files") ? [workspaceRead, workspaceFind, ...workFiles] : may("read_files") ? [workspaceRead, workspaceFind] : [];
          const unitTier: TierRole = setup.mode === "research" ? (setup.studyKind === "learning" ? "learning_study" : "research_study") : may("delegate") ? "coordinator" : "agent_unit";
          return [today, modelFallback, ...tier(unitTier), ...role, ...discovery, ...files, plan, work.handoffReader, work.unitControls, ...delegation, ...unitMemory, compaction, episodes, connectors, TurnGuard];
        })();
        // Team members read the board and decide with stated assumptions instead of asking the user; their tier is a
        // member's.
        const isTier = (extension: Extension) => Boolean(tiers && Object.values(tiers).includes(extension));
        return setup.member ? [...tier("team_member"), ...own.filter((extension) => extension !== work.unitControls && !isTier(extension)), team.member] : own;
      };
      // The documents model's reading of a final answer, for a conversation's turn and for a unit's result alike.
      const inspectTurn = stoppedEarly(() => studioRef!.models, () => studioRef?.modelFor("turn_end_reading") ?? options.model);
      // The reading judges a parent by the results as delivered to it, which is what it read (§138.1).
      const readTurnEnd: TurnEndRead = async (inputs, signal) => {
        signal?.throwIfAborted();
        let scope = inputs.evidenceScope;
        if (!scope && inputs.budgetSite?.conversation) {
          const binding = await harnessRef!.snapshot(BindingDoc, conversationId(inputs.budgetSite.conversation)!, BG);
          scope = binding?.kind === "study" && binding.studyId ? { kind: "study", study_id: binding.studyId } : { kind: "workspace" };
        }
        const identities = await citationIdentities(inputs.answer, evidenceOf((inputs.messages ?? []).filter(message => message.role === "toolResult" && !message.isError)).map(([reference]) => reference), references => engine.evidenceIdentities(references, scope ?? { kind: "workspace" }, signal));
        signal?.throwIfAborted();
        if (inputs.referencesOnly && !identities.some(item => item.status === "unknown")) return { ended: "comes_back_to_the_user", why: "No unknown candidate citation identity needs a role reading" };
        return inspectTurn({ ...inputs, citationIdentities: identities }, signal);
      };
      const work = workExtension({
        engine,
        commitDecisionMode: (id, apply, context) => studioRef!.conversations.commitDecisionMode(id, apply, context, true),
        memoryEnabled: (root) => memoryPolicy.enabled(root),
        loadSanitization: loadGuardSanitization,
        clock,
        files,
        ownPublication: async (id, reference, context) => (await keeper.ownPublication(id, reference, context)).text!,
        boardRefs: (read, member, context) => boardRefs(read, member, context),
        readOriginalAnswer: (conversation, entry, context) => originalUnitAnswer(harnessRef!, conversation, entry, context),
        endReading: async (answer, asked, root, view, signal, site, delegationMemoryRefs) => {
          const mode = runtime.value("turn_end_reading", root);
          if (mode === "off") return undefined;
          const unitConvId = site?.conversation ? conversationId(site.conversation) : undefined;
          // Single atomic authorization projection shared across `view`, `answer`, and `asked` (with versioned delegation provenance).
          const loaded = unitConvId !== undefined ? await loadGuardSanitization(unitConvId, root, BG, delegationMemoryRefs) : undefined;
          const cleanView = loaded ? sanitizeConversationView(loaded, view) : view;
          const cleanAnswer = loaded ? sanitizeGuardAnswerWith(loaded, root, answer) : answer;
          const cleanAsked =
            loaded && asked
              ? sanitizeGuardPromptTextWith(asked, {
                  ...loaded.sanitization,
                  exposure: loaded.exposure,
                  delegationMemoryRefs: loaded.delegationMemoryRefs,
                  ...(loaded.delegationSanitization ? { delegationSanitization: loaded.delegationSanitization } : {}),
                  ...(loaded.originSanitization?.size ? { originSanitization: loaded.originSanitization } : {}),
                })
              : asked;
          const evidence = turnEvidence(cleanView, true);
          const unitConv = unitConvId !== undefined ? await harnessRef?.conversation(unitConvId, BG).catch(() => undefined) : undefined;
          const unitDeferred = unitConv ? (await unitConv.agent(BG).catch(() => undefined))?.deferred.filter((tool) => tool.name !== "tool_search") : undefined;
          const inputs = { ...(site ? { budgetSite: modelCallSite(site, "unit_end_reading") } : {}), answer: cleanAnswer, asked: { asked: cleanAsked }, open: [], goals: "", unsubmitted: [], holds: heldTools(evidence.messages, unitDeferred), contracts: toolContracts(evidence.messages, unitDeferred), calls: evidence.calls, outcomes: evidence.outcomes, received: evidence.received, messages: evidence.messages };
          const verdict = await studioRef!.extensions.turnEnd.inspect(inputs, signal);
          if (mode !== "shadow" || !verdict) return verdict;
          const logged = { ...verdict };
          delete logged.unbackedQuote;
          if (logged.invalidReference) logged.invalidReference = { ...logged.invalidReference, quote: "[authored claim retained in the native record]" };
          runtime.shadow({ key: "turn_end_reading", root: root ?? null, would: { verdict: logged, unit: true }, inputs: inspectionSummary(inputs) });
          return undefined;
        },
        unitToolsLine: (root) => runtime.on("unit_tools_line", root),
        forkPoint: async (id, context) => {
          const parent = await harnessRef?.conversation(id, context);
          return parent ? forkBoundary(await parent.context(context)) : undefined;
        },
        unitExtensions,
        replayPolicy: root => runtime.recorded(root).pinned,
        replayStarted: allowance => studioRef!.spend.ran(allowance.study, allowance.key),
        replayExtensions: execution => {
          const selected = execution.extensions.map(name => studioRef?.extensions.find(name));
          return studioRef && selected.every((entry): entry is Extension => Boolean(entry)) ? [...selected, studioRef.extensions.sandboxGuard] : undefined;
        },
        resolveAgent: (ref) => resolveAgent(ref),
        identity: { harness: "pi-durable@1.3.0", studio: VERSION, agent: "copilot" },
        facts,
        messages: async (id, context) => (await (await harnessRef!.conversation(id, context))?.context(context))?.messages ?? [],
        learningModel: () => studioRef?.modelFor("learning_study") ?? options.model,
        generalModel: () => studioRef?.runtime.model("general_unit") as ModelChoice | undefined,
        teamRecord: (reader, conversation, context) => teamRef?.record(reader, conversation, context) ?? Promise.resolve(undefined),
        teamDeadline,
        plannedTeam: (plan, step, dispatch, origin) => teamRef!.prepare({
          title: step.title.slice(0, 120),
          question: dispatch.objective,
          topology: step.assignee?.kind === "team" ? step.assignee.topology : "",
          kind: dispatch.study_draft || dispatch.rule_drafts ? "research" : "work",
          plan: plan.id,
          step: step.id,
          ...(dispatch.budget ? { budget: dispatch.budget } : {}),
        }, dispatch, origin),
        teamResumed: (scope, lead, context) => teamRef?.resumed(scope, lead, context) ?? Promise.resolve(),
        teamMemberSettled: (tx, lead) => teamRef?.wakeSettle(tx, lead) ?? Promise.resolve(),
        onOutputsChanged: (id) => keeper.schedule(id),
        starterPlaybook: async (node) => {
          if (node === ROOT) {
            const found = await roster.assistant();
            return found ? { ...found.ref, name: "the Research Assistant", text: found.instructions } : undefined;
          }
          const entry = await roster.resolve(node);
          return entry?.playbook ? { ...entry.playbook, name: entry.definition.name, text: entry.definition.instructions, agentVersion: entry.version } : undefined;
        },
      });
      // What an agent may do: its capabilities, or undefined for the Research Assistant, who may do everything.
      const capabilitiesOf = async (node: string) => (node === ROOT ? undefined : ((await roster.resolve(node))?.definition.capabilities ?? []));
      // One check of a plan's steps, for plan_set and for the Planner's proposals (steps.ts).
      const planWork: PlanWork = {
        ...work.planWork,
        callerUnit: async (read, conversation, context) => {
          const info = await read.snapshot(UnitInfoDoc, conversation, context);
          if (!info?.name) return undefined;
          return {
            name: info.name,
            parent: info.parent,
            agentId: info.start?.agent?.id,
          };
        },
        workUnits: async (read, conversation, context) =>
          (await read.snapshot(WorkDoc, conversation, context))?.units,
        checkSteps: stepChecker({ engine, capabilities: capabilitiesOf, resolveAgent: async (ref) => (await roster.resolve(ref))?.id }), seen: (id) => workSeen(harnessRef, id), messages: transcriptOf,
        readRootDelivery: (api, delivery, context) => keeper.rootDelivery(api, delivery, context),
        checkRootAcceptance: async (api, plan, context) => {
          const [info, workState, plans] = await Promise.all([
            api.snapshot(UnitInfoDoc, api.conversationId, context),
            api.snapshot(WorkDoc, api.conversationId, context),
            api.snapshot(PlanDoc, api.conversationId, context),
          ]);
          if (info?.question && isOpenConversationQuestion(plans, info.question) && (!info.question.plan || info.question.plan === plan.id)) {
            throw new RequestError("This Task still needs the user's answer");
          }
          if (Object.values(workState?.units ?? {}).some(unit => unit.plan === plan.id && !unit.takenBack && ["running", "waiting_input", "paused"].includes(unit.status))) throw new RequestError("A current Task Work has not finished or stopped");
          const evidence = [...new Set(plan.steps.flatMap(step => step.status === "delivered" || step.status === "partial" ? step.delivery?.evidence ?? [] : []))];
          await planWork.pinEvidence?.(api, evidence, context);
          for (const ref of evidence.filter(ref => ref.includes("#file="))) files.snapshotBytes(await work.returnedFile(api, ref, context));
        },
        prepareFinalVerify: async (api, context) => {
          const site = await factSite(api, api.conversationId, context);
          const mode = runtime.value("plan_final_verify", site.root);
          if (mode !== "shadow" && mode !== "observe") return undefined;
          const studio = studioRef;
          if (!studio) return undefined;
          const turn = await api.snapshot(TurnDoc, api.conversationId, context);
          const ran = turn?.execution
            ? { provider: turn.execution.model.provider, modelId: turn.execution.model.modelId, thinking: turn.execution.thinking as ModelChoice["thinking"] }
            : undefined;
          const choice = (runtime.model("plan_final_verify") as ModelChoice | undefined) ?? ran ?? studio.settings.model;
          return { mode, site, choice: { provider: choice.provider, modelId: choice.modelId, thinking: choice.thinking } };
        },
        verifyAccepted: async (reader, job, context) => {
          const studio = studioRef;
          if (!studio) return undefined;
          // Deduplicate by acceptanceId before calling the verifier model (idempotent across restart/replay).
          if (job.mode === "observe") {
            const existing = (await reader.snapshot(PlanDoc, reader.conversationId, context))?.plans[job.plan];
            if (existing?.finalObservations?.some((item) => item.acceptanceId === job.acceptanceId)) return undefined;
          } else if (
            runtime.shadows({ key: "plan_final_verify" }).some(
              (item) =>
                item.conversation === conversationKey(reader.conversationId) &&
                (item.would as { acceptanceId?: string } | undefined)?.acceptanceId === job.acceptanceId,
            )
          ) {
            return undefined;
          }
          const evidence = job.input.steps.flatMap(step => [...(step.evidence ?? []), ...(step.items?.map(item => item.ref) ?? [])]);
          const deliveryText = await keeper.rootDeliveryText(reader.conversationId, job.delivery, context, { reader, evidence });
          if (!deliveryText) return undefined;
          const loaded = await loadGuardSanitization(reader.conversationId, job.site.root, context);
          if (!loaded || loaded.taintedPlanIds?.has(job.plan)) return undefined;
          const input = { ...job.input, deliveryText };
          const inputText = [
            input.goal, input.conclusion, ...input.limitations, deliveryText,
            ...input.steps.flatMap(step => [step.title, step.summary ?? "", ...(step.items?.map(item => item.summary) ?? [])]),
            ...input.issues.flatMap(issue => [issue.summary, issue.resolution ?? ""]),
          ].join("\n");
          if (loaded.sanitization.lookupFailed || sanitizeGuardAnswerWith(loaded, job.site.root, inputText) !== inputText) return undefined;
          const signal = context.abortSignal ? AbortSignal.any([reader.signal, context.abortSignal]) : reader.signal;
          const choice: ModelChoice = {
            provider: job.choice.provider,
            modelId: job.choice.modelId,
            thinking: job.choice.thinking as ModelChoice["thinking"],
          };
          let verified;
          try {
            const budgeted = withModelBudgetScope(studio.models, modelCallSite(job.site, "plan_final_verify"));
            verified = await verifyFinalDelivery(budgeted, choice, input, signal);
          } catch (error) {
            if (signal.aborted) throw error;
            log.warn("final delivery verification failed; acceptance stands untouched", errorFields(error));
            return undefined;
          }
          if (signal.aborted) return undefined;
          if (!verified) {
            log.info("final delivery verification unavailable", { plan: job.plan, acceptance: job.acceptanceId });
            return undefined;
          }
          if (job.mode === "shadow") {
            runtime.shadow({
              key: "plan_final_verify",
              root: job.site.root,
              conversation: conversationKey(reader.conversationId),
              would: { acceptanceId: job.acceptanceId, revision: job.input.revision, ok: verified.ok, notes: verified.notes, model: verified.model },
              inputs: { plan: job.plan, ...input },
            });
            return undefined;
          }
          return {
            acceptanceId: job.acceptanceId,
            revision: job.input.revision,
            ok: verified.ok,
            notes: verified.notes,
            model: verified.model,
            at: Date.now(),
          };
        },
        sanitizePlan: async (reader, ownerConvId, planObj, context) => {
          const turn = await reader.snapshot(TurnDoc, ownerConvId, context);
          const ownerLoaded = harnessRef
            ? await loadConversationSanitization(
                { engine, harness: harnessRef, memoryPolicy },
                ownerConvId,
                turn?.root,
                context,
              )
            : await (async () => {
                const [binding, exposure] = await Promise.all([
                  reader.snapshot(BindingDoc, ownerConvId, context),
                  reader.snapshot(MemoryExposureDoc, ownerConvId, context),
                ]);
                const enabled = memoryPolicy.enabled(turn?.root);
                const sanitization = await fetchMemorySanitization(engine, scopesOf(binding), enabled, exposure);
                const originSanitization = await resolveOriginSanitizations(engine, binding, enabled, exposure);
                const taintedDerived = await computeTaintedDerivedArtifacts(
                  reader,
                  ownerConvId,
                  { ...sanitization, exposure, ...(originSanitization.size ? { originSanitization } : {}) },
                  context,
                  engine,
                );
                return {
                  sanitization,
                  exposure,
                  enabled,
                  delegationMemoryRefs: [],
                  ...(originSanitization.size ? { originSanitization } : {}),
                  taintedUnitNames: taintedDerived.taintedUnitNames,
                  taintedPlanIds: taintedDerived.taintedPlanIds,
                };
              })();
          const failClosedRevSan = () => ({
            enabled: true,
            sanitization: { enabled: true, entries: [], lookupFailed: true },
            exposure: undefined,
            delegationMemoryRefs: [],
            taintedUnitNames: new Set<string>(),
            taintedPlanIds: new Set<string>(),
          });
          return await sanitizePlanView(
            planObj,
            ownerLoaded,
            async (revConvStr) => {
              if (!harnessRef) return failClosedRevSan();
              const revCid = conversationId(revConvStr);
              if (revCid === undefined) return failClosedRevSan();
              return await loadConversationSanitization(
                { engine, harness: harnessRef, memoryPolicy },
                revCid,
                turn?.root,
                context,
              ).catch(failClosedRevSan);
            },
            { stripSealed: false },
          );
        },
      };
      const plan = planExtension(planWork);
      // A stalled conversation is reminded once per verified progress boundary (findings 87, 173).
      const turnEnd = turnEndGuard({
        awaits: work.awaits,
        read: readTurnEnd,
        remind: async (conversation, root, text, completed) => {
          // The same request, idle, with new successful work since its last reminder. The journal's request id makes
          // delivery idempotent at this progress boundary, including two readings settling together.
          const studio = studioRef;
          if (!studio || !root || (await studio.harness.snapshot(TurnDoc, conversation, BG))?.root !== root) return;
          if (await studio.conversations.busy(conversationKey(conversation), BG)) return;
          const view = await studio.harness.conversation(conversation, BG);
          if (!view) return;
          let previous: { root: string; completed: number } | undefined;
          const claimed = await studio.harness.commit(async (tx) => {
            const turn = await tx.doc(TurnDoc, conversation);
            if (turn.root !== root || (turn.endNotice?.root === root && turn.endNotice.completed >= completed)) return false;
            // Re-check ForgeDoc.phase & editor inside the commit so an in-flight async guard reading can never
            // nudge a cancelled, published, smoking, or editor-locked Forge build (W3-RQ9-P2-01).
            const convEntry = (await tx.doc(ConversationsDoc)).items[conversationKey(conversation)];
            if (convEntry?.agent === "forge") {
              const fdoc = await tx.doc(ForgeDoc, conversation);
              if (fdoc.phase === "cancelled" || fdoc.phase === "published" || fdoc.phase === "smoke" || fdoc.editor) {
                return false;
              }
            }
            previous = turn.endNotice ? { ...turn.endNotice } : undefined;
            turn.endNotice = { root, completed };
            return true;
          }, BG);
          if (!claimed) return;
          try {
            await view.submit({ type: "input", content: text, whenBusy: "followUp", requestId: `turn-guard:${root}:${completed}`, entry: { kind: "raqs.turn-guard", data: { root, completed } } }, BG);
          } catch (error) {
            await studio.harness.commit(async (tx) => {
              const turn = await tx.doc(TurnDoc, conversation);
              if (turn.root !== root || turn.endNotice?.completed !== completed) return;
              if (previous) turn.endNotice = previous;
              else delete turn.endNotice;
            }, BG);
            throw error;
          }
        },
        notify: async (conversation, root, completed) => {
          const studio = studioRef;
          if (!studio || (await studio.harness.snapshot(TurnDoc, conversation, BG))?.root !== root) return;
          const claimed = await studio.harness.commit(async (tx) => {
            const turn = await tx.doc(TurnDoc, conversation);
            if (turn.root !== root || (turn.endTold?.root === root && turn.endTold.completed >= completed)) return false;
            turn.endTold = { root, completed };
            // CODEX-UX-W3-V6-FORGE-P1: Persist explicit non-silent failure state on ForgeDoc when drafting stalls
            // after turn-guard retry so neither ForgeCard nor /forge polling hangs indefinitely at working=false.
            const convEntry = (await tx.doc(ConversationsDoc)).items[conversationKey(conversation)];
            if (convEntry?.agent === "forge") {
              const fdoc = await tx.doc(ForgeDoc, conversation);
              if (fdoc.phase === "draft" && !fdoc.draft && !fdoc.plugin && !fdoc.editor) {
                fdoc.draftError = "No structured draft was saved after automatic retry. Check model connectivity or click Retry to generate the draft again.";
              }
            }
            return true;
          }, BG);
          if (!claimed) return;
          const view = await studio.harness.conversation(conversation, BG);
          await view?.submit({ type: "write", entry: { kind: "raqs.notice", data: { text: STILL_STOPPED } } }, BG);
        },
        asked: async (conversation, root) => (root ? requestWords(harnessRef, conversation, root) : {}),
        unsubmitted: (conversation, root) => unsubmitted(records(), conversation, root, BG),
        view: async (conversation, context) => (await harnessRef!.conversation(conversation, context))!.context(context),
        deferred: async (conversation, context) => {
          const conv = await harnessRef?.conversation(conversation, context);
          return conv ? (await conv.agent(context).catch(() => undefined))?.deferred.filter((tool) => tool.name !== "tool_search") : undefined;
        },
        sanitize: (conversation, root, inputs, context) => sanitizeGuardBundle(conversation, root, inputs, context),
        mode: (root) => runtime.value("turn_end_reading", root),
        shadow: (record) => runtime.shadow({ key: "turn_end_reading", ...record }),
        // A conversation set to decide with the recommendation (§72): a choice put to the user is no ending.
        recommended: async (reader, conversation, context) => (await decisionSetting(reader, conversation, context)).mode === "auto",
        // Suggested next steps after a reply that came back to the user (§192): the user's own requests only, on the
        // turn-end reading's model, behind their switch; a failure only means none this time.
        settled: (conversation, root) => {
          const studio = studioRef;
          if (!studio || backgroundRoot(root) || !runtime.on("auto_followups", root)) return;
          void autoFollowups(studio, conversationKey(conversation), studio.modelFor("turn_end_reading"), root).catch((error: unknown) => log.warn("suggested next steps not made", { conversation: String(conversation), ...errorFields(error) }));
        },
      });
      // One Planner every node that hands work on may call (platform design §49): it reads the caller's position and
      // sets a plan for it; it never runs one.
      const planner = plannerExtension({
        engine,
        visibleOutputs: (read, recipient, items, context) => keeper.visibleOutputs(read, recipient, items, context),
        methods,
        memoryPolicy,
        work: planWork,
        facts,
        planner: async () => {
          const entry = await roster.resolve(PLANNER);
          const own = runtime.model("planner") ?? (entry?.definition.model && runtime.value("agent_models") === "definition" ? entry.definition.model : undefined);
          return entry?.playbook ? { text: entry.definition.instructions, version: entry.playbook.version, ...(own ? { model: own } : {}) } : undefined;
        },
        capabilities: capabilitiesOf,
        // RQ-SUPPLY-P1-7: Planner only reads `study_inspect` from the engine; mount lean FORGE_READ_EXTENSION (no 35KB+ draft schemas).
        reading: [engineByKind[FORGE_READ_EXTENSION]!, outputs, memoryRecall, skills],
        messages: transcriptOf,
        words: recallWords,
        // Its plans reviewed before they are set (§74), on the Planner's tier unless the node is set apart.
        review: {
          mode: (root) => runtime.value("plan_review", root) as PlanReviewMode,
          shadow: (record) => runtime.shadow({ key: "plan_review", ...record }),
          models: () => studioRef!.models,
          model: (ran) => (runtime.model("plan_review") as ModelChoice | undefined) ?? ran ?? studioRef?.modelFor("planner") ?? options.model,
          asked: async (conversation, root) => (await requestWords(harnessRef, conversation, root)).asked,
        },
      });
      // Where agents that hand work on are offered it.
      const planning = runtime.on("planner") ? [planner.caller] : [];
      const planOnly = planOnlyExtension();
      // One Memory Maintainer for the organization: owns both background scope governance (§49.9) and batched backfill discovery & admission (§3.5).
      const maintainer = new MemoryMaintainer({
        engine,
        harness: () => harnessRef,
        agent: async () => {
          const entry = await roster.resolve(MAINTAINER);
          const own = (runtime.model("maintainer") as ModelChoice | undefined) ?? (entry?.definition.model && runtime.value("agent_models") === "definition" ? (entry.definition.model as ModelChoice) : undefined);
          return entry?.playbook ? { text: entry.definition.instructions, ...(own ? { model: own } : {}) } : undefined;
        },
        model: () => studioRef?.modelFor("maintainer") ?? options.model,
        guard: TurnGuard,
        mode: () => runtime.value("memory_maintainer"),
        shadow: (record) => runtime.shadow({ key: "memory_maintainer", ...record }),
        backfill: {
          mode: (root?: string) => (root ? runtime.recordedValue("memory_backfill", root) : runtime.value("memory_backfill")),
          memoryRecallEnabled: (root?: string) => memoryPolicy.enabled(root),
          reconcileFence: (convKey: string) => studioRef?.conversations.reconcileConversationFence(convKey, BG) ?? Promise.resolve(),
          scanSubmissions: async (convId: ConversationId, context: Context) => {
            if (!storageRef) return [];
            const items: SubmissionRecord[] = [];
            let cursor: Cursor | undefined;
            while (true) {
              const page = await storageRef.scanSubmissions({ conversationId: convId, order: "ascending" }, 500, cursor, context);
              items.push(...page.items);
              if (!page.next) break;
              cursor = page.next;
            }
            return items;
          },
          exportedShadowIds: () =>
            runtime
              .shadows({ key: "memory_backfill", limit: 5_000 })
              .flatMap((item) => {
                const sid = (item.would as { shadow_id?: unknown } | undefined)?.shadow_id;
                return typeof sid === "string" && sid ? [sid] : [];
              }),
          models: (batchKey: string) => withModelBudgetScope(studioRef!.models, backgroundModelSite("memory_backfill", batchKey)),
          model: () => studioRef?.modelFor("memory_backfill") ?? options.model,
          shadow: (record) => runtime.shadow({ key: "memory_backfill", ...record }),
          processedKeys: () =>
            runtime
              .shadows({ key: "memory_backfill", limit: 5_000 })
              .flatMap((item) => {
                const would = item.would as {
                  watermark_advanced?: unknown;
                  source?: { source_key?: unknown };
                  turns?: { source_key?: unknown }[];
                } | undefined;
                if (!would) return [];
                if (Array.isArray(would.turns)) {
                  if (would.watermark_advanced !== true) return [];
                  return would.turns
                    .map((t) => t.source_key)
                    .filter((value): value is string => typeof value === "string");
                }
                return typeof would.source?.source_key === "string" ? [would.source.source_key] : [];
              }),
        },
      });
      const memoryBackfill = memoryBackfillExtension();
      const team = teamExtensions({ engine, engineTools, work: work.fromTool, controls: work.controls, originalText: work.originalText, judge: () => studioRef?.modelFor("team_judge") ?? options.model, clock });
      teamRef = team;
      const extensions: Extensions = {
        requestContext,
        askUser: work.unitControls,
        today,
        modelFallback,
        keyFacts,
        mcp: { connectors: mcp, settings: pluginSettings },
        find: (name) => registry.snapshot().extension(name),
        sandboxGuard: forge.sandboxGuard,
        replayGuard,
        engine: engineExtension,
        work: work.controls,
        editProposal: distill.editProposal,
        plannerBrief: planner.brief,
        planOnly,
        turnEnd: { reading: turnEnd.reading, stop: turnEnd.stop, inspect: turnEnd.inspect, closed: turnEnd.closed },
        teams: { start: team.start },
        schedules: scheduled.schedules,
        // W3-RQ-M01: Place memory strictly BEFORE compaction in copilot too so memory sanitization scrubs tainted
        // cues in toolResults / notes BEFORE >=200K outbound micro-compaction runs.
        copilot: [requestContext, today, modelFallback, keyFacts, CopilotPrompt, engineExtension.workspace, ...(pageindexEnabled ? [pageindex] : []), ...(analyticalEnabled ? [analytical] : []), web, skills, project, outputs, subagents.extension, ...conversationFiles, plan, ...planning, work.extension, work.handoffReader, work.unitControls, team.starter, learning, distill.extension, AgentsTools, ui, turnEnd.extension, memoryBackfill, memory, compaction, connectors, episodes, scheduled.extension, TurnGuard, planModeGate],
        agent: agentSet,
        unit: unitExtensions,
        resolveAgent,
        assistant: async () => {
          const found = await roster.assistant();
          return found ? { playbook: found.ref, instructions: playbookText(found.instructions) } : undefined;
        },
        // RAQS-FORGE-PLUGIN-BUILDER-01 / W3-RQ2-P1-11: Keep Forge tool surface ultra-lean while mounting
        // sanitize-only memory scrubbing strictly BEFORE compaction so withdrawn memories read via output_read/work_result
        // are scrubbed before >=200K micro-compaction previews.
        forge: [requestContext, today, modelFallback, keyFacts, memorySanitizeOnly, compaction, forge.extension, engineByKind[FORGE_READ_EXTENSION]!, outputs, work.reader, AgentsTools, work.unitControls, turnEnd.extension, TurnGuard],
        sandbox: [...agentSet({ capabilities: ["research"] }, "unit", false), forge.sandboxGuard],
        smoke: forge.Smoke,
        forgeConfiguration: forge.configuration,
        // A plugin build reads the user's files to take references from them; it writes none.
        pluginForge: [requestContext, today, modelFallback, keyFacts, memorySanitizeOnly, compaction, forge.pluginExtension, engineByKind[FORGE_READ_EXTENSION]!, workspaceRead, workspaceFind, outputs, work.reader, work.unitControls, turnEnd.extension, TurnGuard],
        pluginForgeConfiguration: forge.pluginConfiguration,
        authorizeForgeTrials: forge.authorizeTrials,
        roster,
        facts,
        outputs: keeper,
        maintainer,
      };
      const registry = createRegistry();
      const installed = [requestContext, ModelBudgetScope, today, modelFallback, keyFacts, probe, web, ...(pageindexEnabled ? [pageindex] : []), ...(analyticalEnabled ? [analytical] : []), CopilotPrompt, GeneralUnitPrompt, AgentPlatformPrompt, AgentWritingPrompt, study, plan, turnEnd.extension, memoryBackfill, connectors, planner.caller, planner.run, maintainer.run, work.extension, work.reader, work.handoffReader, work.unitControls, ui, toolSearch, TurnGuard, ...conversationFiles, ...workFiles, AgentsTools, skills, project, memory, memoryRecall, memorySanitizeOnly, compaction, team.starter, team.lead, team.member, learning, distill.extension, outputs, forge.extension, forge.pluginExtension, planOnly.extension, forge.sandboxGuard, replayGuard, subagents.extension, ...subagents.prompts, episodes, ...(runtime.on("group_learning") ? [] : [memberLearning]), scheduled.extension, planModeGate];
      const allExtensions = [...installed, ...Object.values(engineByKind)];
      // Tiered tools (§63): one tier extension per role, built over every tool installed here, selected by assembly.
      if (runtime.value("tool_loading") === "tiered") {
        const tools = allExtensions.flatMap((extension) => extension.tools ?? []);
        const roles: TierRole[] = ["conversation", "coordinator", "agent_unit", "readonly_reviewer", "research_study", "learning_study", "team_lead", "team_member", "forge", "skill_trial"];
        const lookup = runtime.value("material_lookup") as "resident" | "named";
        const recommend: Recommendations = {
          on: (name: "asset_recommendations" | "material_recommendations", root?: string) => runtime.on(name, root),
          words: recallWords,
          earlierWork: async (query, read, recipient, context) => {
            const { outputs } = await engine.outputs({ query, limit: 3, quick: true }, AbortSignal.timeout(1_500));
            return await keeper.visibleOutputs(read, recipient, outputs, context);
          },
        };
        // find ranks tools by its BM25 unless tool_ranking asks for the retrieval core (§69.11), which needs hybrid; in
        // shadow it ranks by BM25 and records what the core would have chosen (maintainer, 10-25: keep the arm, off or shadow).
        const ranking = runtime.value("retrieval") === "hybrid" ? runtime.value("tool_ranking") : "bm25";
        const core: ToolScorer = async (query, documents) => await engine.rankTools(query, documents);
        const score: ToolScorer | undefined = ranking === "core" ? core : undefined;
        const shadow: ToolShadow | undefined = ranking === "shadow" ? { score: core, record: ({ conversation, query, chosen, would }) => runtime.shadow({ key: "tool_ranking", conversation, would: { query, bm25: chosen, core: would }, inputs: { query } }) } : undefined;
        tiers = Object.fromEntries(roles.map((role) => [role, tierExtension(role, tools, { lookup, recommend, score, shadow })])) as Record<TierRole, Extension>;
        allExtensions.push(...Object.values(tiers));
        extensions.copilot.splice(extensions.copilot.indexOf(requestContext) + 1, 0, tiers.conversation);
        // RQ-SUPPLY-P1-5: extensions.sandbox was evaluated before `tiers` initialized; splice tiers.agent_unit so
        // sandbox trials stay lean (~20 core tools, ~28KB) instead of shipping all 57 tools / 104KB.
        if (!extensions.sandbox.includes(tiers.agent_unit)) {
          extensions.sandbox.splice(extensions.sandbox.indexOf(requestContext) + 1, 0, tiers.agent_unit);
        }
        // Progressive disclosure for Forge & PluginForge: keep only direct Forge tools resident (~6-7 tools); workspace reads load on demand via `find`.
        if (!extensions.forge.includes(tiers.forge)) {
          extensions.forge.splice(extensions.forge.indexOf(requestContext) + 1, 0, tiers.forge);
        }
        if (!extensions.pluginForge.includes(tiers.forge)) {
          extensions.pluginForge.splice(extensions.pluginForge.indexOf(requestContext) + 1, 0, tiers.forge);
        }
      }
      const guard = budgetedTurnGuard(allExtensions, { deadline: teamDeadline, now: () => clock.now() });
      for (const extension of allExtensions) registry.install(extension.name === TurnGuard.name ? guard : extension);
      const models = options.models ?? createStudioModels(options.credentials);
      const settings: HarnessSettings = {
        // Conversations select their extensions explicitly; nothing is selected by default.
        extensions: [],
        toolExecution: "parallel",
        followUpMode: "one-at-a-time",
        retry: { ...MODEL_RETRIES },
      };
      const storage = await openNodeSqliteStorage(agentDbPath);
      storageRef = storage;
      if (sqliteCompat.userVersion < CURRENT_STUDIO_SQLITE_USER_VERSION) {
        stampStudioSqliteUserVersion(agentDbPath, CURRENT_STUDIO_SQLITE_USER_VERSION);
      }
      const harness = await Harness.open(
        storage,
        {
          models,
          registry,
          settings,
          // Every tool call works inside the user's workspace and nowhere else, from the conversation's folder.
          env: (target) => new WorkspaceEnv(files.root, target.cwd),
          onReport: (error) => log.warn("harness report", errorFields(error)),
        },
        BG,
      );
      harnessRef = harness;
      const modelSettings = new Settings(join(options.root, "settings.json"), { model: options.model });
      installModelBudgets(models, {
        engine,
        limits: () => modelSettings.modelLimits,
        initializeSession: async key => {
          const id = conversationId(key);
          if (!id) throw new ModelBudgetError("budget_scope_missing", "The native conversation identity is invalid");
          return await harness.commit(async tx => {
            const provider = await tx.doc(ProviderDoc, id);
            provider.sessionId ??= randomUUID();
            return provider.sessionId;
          }, BG);
        },
        resolveScope: async site => {
          const id = site.conversation ? conversationId(site.conversation) : undefined;
          if (id) {
            try {
              if (site.purpose === "generation") await work.validateExecution(harness, id, BG);
              else await validateWorkUnitScope(harness, id, BG);
            }
            catch (error) { if (error instanceof RequestError) throw new ModelScopeError(error.message); throw error; }
          }
          if (!site.request_root.startsWith("round:")) return site;
          const brief = await engine.roundBrief(site.request_root.slice("round:".length)).catch(() => undefined);
          if (!brief?.campaign_id) throw new ModelBudgetError("budget_scope_missing", "The round's immutable campaign identity is unavailable");
          return { ...site, campaign: brief.campaign_id };
        },
      });
      log.info("studio ready", { root: options.root, tools: Object.values(catalogs).flat().length });
      // Install built-in assets & playbooks concurrently, then apply only changed organization roles sequentially.
      await ensureBuiltins(engine, [
        { id: RESEARCHER, definition: RESEARCHER_DEFINITION },
        { id: PLANNER, definition: PLANNER_DEFINITION },
        { id: MAINTAINER, definition: MAINTAINER_DEFINITION },
        ...Object.entries(QUANT_IC_DEFINITIONS).map(([id, definition]) => ({ id, definition })),
      ]);
      const engineVersion = await engine.health(AbortSignal.timeout(2_000)).then((h) => h.source_version || "unavailable").catch(() => "unavailable");
      studioRef = new Studio(options, harness, models, engine, extensions, process, files, clock, runtime, modelSettings, engineVersion);
      await migrateDelegations(harness, BG, async (owner, name, unit, plan, context) => {
        // Output backfill runs after migration in normal startup. The legacy reader runs it once for a
        // completed delegation or pre-§231 plan so a readable formal publication or visible reply restores its root acceptance.
        await keeper.sync(owner, context);
        const outputs = await engine.outputs({ conversation: String(owner), limit: 200 });
        const currentOutputs = outputs.outputs.filter((item) => item.body_digest && item.state !== "taken_back" && item.publication);
        const output = name
          ? currentOutputs.find((item) => (item.source && typeof item.source.unit === "string" && item.source.unit === name) || Boolean(unit?.studyId && item.attachments.some((att) => att.kind === "study" && att.id === unit.studyId)))
          : currentOutputs.find((item) => item.source && typeof item.source.plan === "string" && item.source.plan === plan.id);
        if (output?.publication) {
          const publication = await engine.outputPublication(output.id, output.publication);
          const atMs = publication.at > 1e12 ? publication.at : Math.round(publication.at * 1000);
          return {
            delivery: { kind: "output", output: publication.id, publication: publication.publication, sha256: publication.body.sha256 },
            at: atMs,
            ...(output.summary ? { conclusion: output.summary } : {}),
          };
        }
        if (unit?.answerRef) {
          const answer = await keeper.reply(owner, unit.answerRef.entry, context);
          if (answer) {
            return {
              delivery: { kind: "answer", entry: unit.answerRef.entry, sha256: createHash("sha256").update(answer).digest("hex") },
            };
          }
        }
        const afterReport = unit ? Math.max(unit.anchor ?? 0, ...(unit.reported ?? [])) : 0;
        const foundReply =
          (await keeper.legacyReply(owner, afterReport, context))
          ?? (unit && afterReport > (unit.anchor ?? 0) ? await keeper.legacyReply(owner, unit.anchor ?? 0, context) : null);
        if (foundReply) {
          const lead = foundReply.text.replace(/```[\s\S]*?```/g, " ").replace(/^\s*#+\s+/gm, "").replace(/\*\*|__|`/g, "").replace(/\s+/g, " ").trim().slice(0, 260);
          return {
            delivery: { kind: "answer", entry: foundReply.entry, sha256: createHash("sha256").update(foundReply.text).digest("hex") },
            ...(foundReply.at > 0 ? { at: foundReply.at } : {}),
            ...(lead ? { conclusion: lead } : {}),
          };
        }
        // Automatic research / single-delegation conversation whose formal result is a campaign output with no assistant turn after it.
        if (name && currentOutputs.length === 1 && currentOutputs[0]!.publication) {
          const publication = await engine.outputPublication(currentOutputs[0]!.id, currentOutputs[0]!.publication!);
          const atMs = publication.at > 1e12 ? publication.at : Math.round(publication.at * 1000);
          return {
            delivery: { kind: "output", output: publication.id, publication: publication.publication, sha256: publication.body.sha256 },
            at: atMs,
            ...(currentOutputs[0]!.summary ? { conclusion: currentOutputs[0]!.summary } : {}),
          };
        }
        return undefined;
      });
      // W3-RQ-RSI-01: Await LearningSpend.recoverBoot() BEFORE starting background learning/review ticks.
      await studioRef.spend.recoverBoot().catch((error: unknown) => log.warn("recovering learning spend failed", errorFields(error)));
      if (runtime.on("background_reviews")) studioRef.checks.start();
      if (runtime.on("background_learning")) studioRef.curator.start();
      // Reconcile exclusive `Conversations` control-plane fences AND replay durable Engine exposure receipts
      // BEFORE resuming harness tasks or launching background backfill recovery!
      await studioRef.conversations.reconcileFences(BG).catch((error: unknown) => log.warn("reconciling conversation fences failed", errorFields(error)));
      await replayPendingExposureReceipts(engine, harness, BG).catch((error: unknown) => log.warn("replaying pending exposure receipts failed", errorFields(error)));
      if (runtime.value("memory_backfill") !== "off") extensions.maintainer.recoverPendingBackfill();
      if (options.resume !== false) harness.resume();
      void studioRef.recordStudyStarts().catch((error: unknown) => log.warn("recording where studies started failed", errorFields(error)));
      // Outputs of work done before they were kept, and any send that failed: each user conversation once.
      void keeper.backfill().catch((error: unknown) => log.warn("keeping outputs failed", errorFields(error)));
      // Signals measured before the factor library existed are recorded once, off the start's path (platform §47).
      void engine.backfillFactors().catch((error: unknown) => log.warn("recording earlier factors failed", errorFields(error)));
      if (runtime.on("background_summaries")) void studioRef.conversations.titleEarlier().catch((error: unknown) => log.warn("naming earlier conversations failed", errorFields(error)));
      return studioRef;
    } catch (error) {
      clock.close();
      await process?.stop();
      throw error;
    }
  }

  /** What replays, reruns and probes run with: the read-only sandbox and learning's evaluator as their judge. Each run
   * counts toward the day's extra runs, and toward `study` when it serves one (§44.3 item 6); a calibration of the
   * judges is the platform's own measurement, not learning's spend, and passes `counted` false. */
  /** A learning/check's owner is the initiating study's real unit, never its captured source task. */
  private async studyBudgetSite(study: string, purpose: string): Promise<ModelCallSite> {
    const host = (await this.engine.study(study).catch(() => undefined))?.conversation;
    const id = host ? conversationId(host) : undefined;
    if (!id) throw new ModelBudgetError("budget_scope_missing", "The initiating study has no recorded host conversation");
    const matches: ConversationId[] = [];
    const seen = new Set<ConversationId>();
    const walk = async (current: ConversationId) => {
      if (seen.has(current)) return;
      seen.add(current);
      const units = Object.values((await this.harness.snapshot(WorkDoc, current, BG))?.units ?? {});
      for (const unit of units) {
        const child = conversationId(unit.conversation);
        if (!child) continue;
        if (unit.studyId === study) matches.push(child);
        await walk(child);
      }
    };
    await walk(id);
    if (matches.length !== 1) throw new ModelBudgetError("budget_scope_missing", "The initiating study's exact work record is unavailable or ambiguous");
    return modelCallSite(await factSite(this.harness, matches[0]!, BG), purpose);
  }

  replays(study?: string, counted = true, purpose?: "learning_replay" | "judge_calibration"): ReplayDependencies {
    const resolvedPurpose = purpose ?? (counted ? "learning_replay" : "judge_calibration");
    const budgeted = Boolean(modelBudgetBinding(this.models));
    const origin = !budgeted ? Promise.resolve(undefined) : study ? this.studyBudgetSite(study, "learning_replay") : Promise.resolve(backgroundModelSite(resolvedPurpose, modelBudgetDay()));
    // The explicit scope can be awaited by dispatch; observe rejection even if isolation refuses before any model call.
    void origin.catch(() => undefined);
    let baseline: Promise<string> | undefined;
    const preview = () => (baseline ??= this.engine.trial([], {}));
    const freeze = async (execution: ExecutionSnapshot, candidate?: ProposalItem): Promise<ExecutionSnapshot> => {
      const binding = execution.binding;
      let base = binding.preview;
      if (!base) {
        const refs = dedupeMountRefs(binding.mounts ?? [], binding.handed?.refs);
        const versions = Object.fromEntries(refs.filter(ref => ref.includes("@")).map(ref => ref.split("@", 2)));
        base = await preview();
        if (Object.keys(versions).length) base = await this.engine.trial([], versions, base);
      }
      const id = candidate ? await this.engine.trial([candidate.id], {}, base) : base;
      if (id === binding.preview) return execution;
      return { ...execution, binding: { ...execution.binding, preview: id } };
    };
    const sandbox: ReplayDependencies["sandbox"] = async (execution, task, candidate, trial, planning) => {
      if (this.extensions.turnEnd.closed()) return undefined;
      const site = await origin;
      if (this.extensions.turnEnd.closed()) return undefined;
      const assembly = await freeze(execution, candidate);
      if (counted) await this.spend.ran(study);
      return this.sandboxRun(assembly, task, candidate, trial, planning, site);
    };
    return { engine: this.engine, models: budgeted ? withModelBudgetScope(this.models, async () => (await origin)!) : this.models, judge: () => this.modelFor("replay_judge"), preview, sandbox, assemble: async (agent, handoff) => this.assemble(agent, handoff, await preview()), planner: async (record, plan, execution, input, planning, arms, capture) => {
      // Uncounted, a judgment's pair (§304): its runs are the judgment's own allowance, not learning's daily one.
      const read = readPlanExecution(record, plan);
      if ("reason" in read) return read;
      const source = read.value;
      if (!this.runtime.recorded(source.parent.root).pinned) return { reason: "The source request's frozen runtime policy is unavailable; current settings were not substituted." };
      if (source.parent.execution.binding.kind !== "workspace" || source.parent.execution.context) return { reason: "The captured parent cannot synthesize an isolated ordinary workspace delivery." };
      const maximum = planReplayRuns(source);
      if (maximum > DAILY_RUNS) return { reason: "The complete captured pair exceeds learning's daily extra-run bound; no prefix was started." };
      const key = `planner:${createHash("sha256").update(JSON.stringify([arms.map((arm) => [arm.candidate?.id ?? null, arm.candidate?.candidate_version ?? null, arm.label ?? null]), capture, plan])).digest("hex")}`;
      const site = (await origin) ?? backgroundModelSite("learning_replay", key);
      if (counted && !(await this.spend.reserve(key, maximum, study))) throw new ModelBudgetError("budget_learning_exhausted", "The complete Planner pair cannot reserve its remaining runs today");
      const run = async (assembly: ExecutionSnapshot, task: string, overlay?: ProposalItem, planning?: Planning, existing?: string, planOnly = false) => {
        const frozen = await freeze(assembly, overlay);
        if (counted) await this.spend.ran(study, key);
        return await this.sandboxRun(frozen, task, overlay, undefined, planning, site, existing ? conversationId(existing) : undefined, source.parent.root, planOnly);
      };
      // Each arm dresses what runs as its configuration does: the Planner, each step's agent and the parent (§304).
      const dressed = async (arm: PlanArm, assembly: ExecutionSnapshot, node: string) => (arm.dress ? await arm.dress(assembly, node) : assembly);
      // Under a group change each arm plans from the brief its own configuration gives the caller (§305): the captured
      // request, goal and plan stay; the caller's position (its routing, reports, their hand-backs and the methods recall
      // gives) is the arm's. A Planner candidate's pair keeps the captured brief, which is its exactness (§96).
      const parentNode = source.parent.execution.binding.node ?? ROOT;
      const briefOf = async (arm: PlanArm): Promise<{ input: string; planning: Planning | undefined }> => {
        const cut = input.indexOf("\n\nThe caller: ");
        if (!planning || !arm.dress || rebriefed(input, "") === undefined) return { input, planning };
        const caller = (await arm.dress(source.parent.execution, parentNode)).binding;
        const conversation = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: source.parent.execution.model, thinkingLevel: source.parent.execution.thinking as ModelChoice["thinking"], instructions: source.parent.execution.instructions, extensions: [] }, init: async (tx, id) => {
          Object.assign(await tx.doc(BindingDoc, id), structuredClone(caller), { trial: true });
          (await tx.doc(TurnDoc, id)).root = source.parent.root;
        } }, BG);
        const head = input.slice(0, cut);
        const reader = { conversationId: conversation.id, snapshot: (doc: never, id: ConversationId, context: Context) => this.harness.snapshot(doc, id, context) } as unknown as Parameters<Extensions["plannerBrief"]>[0];
        const made = await this.extensions.plannerBrief(reader, head.replace(/^The request: /, ""), BG);
        return { input: rebriefed(input, made.text)!, planning: { ...planning, position: made.position } };
      };
      try {
        const [left, right] = arms;
        const [one, two] = left.dress && right.dress ? [await briefOf(left), await briefOf(right)] : [{ input, planning }, { input, planning }];
        // A plan the coordinator set itself is planned again by its own turn under the arm, up to its first hand-on (§305).
        const plan = async (arm: PlanArm, brief: { input: string; planning: Planning | undefined }) => brief.planning
          ? await run(await dressed(arm, execution, PLANNER), plannerReplayInput(source, brief.input), arm.candidate, brief.planning)
          : await run(await dressed(arm, source.parent.execution, parentNode), plannerReplayInput(source, source.parent.input), arm.candidate, undefined, undefined, true);
        const before = await plan(left, one), after = await plan(right, two);
        if (!before?.plan || !after?.plan || before.limited || after.limited) return { reason: "Both captured planning executions must complete within the same read-only scope." };
        const recipe = planPairRecipe(source, before.plan, after.plan);
        if ("reason" in recipe) return recipe;
        // What the plans can run is held before any step: a step given to an agent with recorded nested work, or a new
        // one, may need more than every recorded step once in each arm.
        if (counted && recipe.value.runs > maximum) return { reason: "The two plans need more runs than the pair could hold; no step ran." };
        const frozenArm = (arm: PlanArm): PlanArm => ({ ...arm, dress: arm.dress ?? (execution => freeze(execution)), step: arm.step ?? (async assembly => ({ start: assembly.start, execution: await freeze(assembly.execution) })) });
        const frozen = [frozenArm(left), frozenArm(right)] as const;
        const made = await this.newSteps(source, recipe.value, frozen);
        if ("reason" in made) return made;
        const allowance = counted ? { key, ...(study ? { study } : {}) } : undefined;
        const first = await this.plannerArm(source, recipe.value, "before", site, allowance, frozen[0], made.value);
        if ("reason" in first) return first;
        const second = await this.plannerArm(source, recipe.value, "after", site, allowance, frozen[1], made.value);
        if ("reason" in second) return second;
        const combinedOne = await run(await dressed(left, source.parent.execution, parentNode), first.value.synthesis, undefined, undefined, first.value.parent), combinedTwo = await run(await dressed(right, source.parent.execution, parentNode), second.value.synthesis, undefined, undefined, second.value.parent);
        if (!combinedOne || !combinedTwo || combinedOne.limited || combinedTwo.limited) return { reason: "The matched parent delivery executions could not complete in the captured read-only scope." };
        // Each arm's cost is all of it: its planning, the steps that ran again and its combining (§305's L2).
        const total = (...parts: (Cost | undefined)[]): Cost => parts.reduce<Cost>((sum, part) => ({ ms: sum.ms + (part?.ms ?? 0), calls: sum.calls + (part?.calls ?? 0), tools: sum.tools + (part?.tools ?? 0), tokens: (sum.tokens ?? 0) + (part?.tokens ?? 0) }), { ms: 0, calls: 0, tools: 0, tokens: 0 });
        return { value: { before: { answer: combinedOne.answer, process: [before.process, first.value.process, combinedOne.process].join("\n\n"), cost: total(before.cost, first.value.cost, combinedOne.cost) }, after: { answer: combinedTwo.answer, process: [after.process, second.value.process, combinedTwo.process].join("\n\n"), cost: total(after.cost, second.value.cost, combinedTwo.cost) }, runs: Math.max(maximum, recipe.value.runs) } };
      } finally { if (counted) await this.spend.release(key); }
    } };
  }

  /** How a roster agent would run a handed task now: its instructions, model and the extensions of a unit, its node's
   * exact mounts, routing and reports, and the line's handoff. A replay gives it recorded work this way. */
  private async assemble(id: string, handoff: Handoff | null, preview: string): Promise<ExecutionSnapshot | undefined> {
    const agent = await this.extensions.resolveAgent(id, preview);
    const view = agent ? await this.engine.organizationNode(id, preview).catch(() => undefined) : undefined;
    if (!agent || !view) return undefined;
    const model = agent.model ?? this.settings.model;
    return {
      model: { provider: model.provider, modelId: model.modelId },
      thinking: model.thinking,
      instructions: unitInstructions(agent.instructions, "replay", handoff),
      extensions: this.extensions.agent(agent, "unit").map((entry) => entry.name),
      binding: { kind: "workspace", node: id, preview, mounts: view.mounts.map((item) => item.ref), toolsOff: view.tools_off, ...(view.routing ? { routing: view.routing } : {}), ...(view.reports.length ? { reports: view.reports } : {}) },
    };
  }

  /** Authoritative environment fingerprint assembled from active model, judge, evaluator rules, engine version, and runtime switches (RSI-HIST-01). */
  async currentEnvironment(): Promise<EnvironmentFingerprint> {
    if (!this.engineVersion || this.engineVersion === "unavailable") {
      this.engineVersion = await this.engine.health(AbortSignal.timeout(1_500)).then((h) => h.source_version || "unavailable").catch(() => "unavailable");
    }
    const primary = this.settings.model;
    const judgeChoice = this.modelFor("replay_judge");
    const evalChoice = this.modelFor("learning_evaluator");
    const rulerVersion = [...rulerFor(evalChoice)].sort().join(",");
    const regimeTag = `retrieval=${this.runtime.value("retrieval")}|tool_loading=${this.runtime.value("tool_loading")}|plan_review=${this.runtime.value("plan_review")}`;
    return {
      modelId: `${primary.provider}/${primary.modelId}`,
      judgeId: `${judgeChoice.provider}/${judgeChoice.modelId}@${JUDGE_VERSION}`,
      rulerVersion,
      engineVersion: this.engineVersion || "unavailable",
      regimeTag,
    };
  }

  /** A model node's model (§61.7): the one the runtime control sets apart for it, else its role's. A node that inherits
   * (general units) has no role model of its own; its caller decides. */
  modelFor(node: NodeName): ModelChoice {
    const set = this.runtime.model(node) as ModelChoice | undefined;
    if (set) return set;
    const role = MODEL_NODES[node].role;
    return role === "documents" ? this.settings.documents : role === "evaluator" ? this.evaluator() : this.settings.model;
  }

  /** Learning's evaluator (settings), or the main model when its provider does not offer that model. By default it is
   * the main provider's, so it needs no other sign-in; one the user chose elsewhere waits for that sign-in. */
  evaluator(): ModelChoice {
    const choice = this.settings.evaluator;
    return this.models.getModel(choice.provider, choice.modelId) ? choice : this.settings.model;
  }

  /** Replay the captured model and assembly through the same registered extensions; a candidate is a read-only
   * overlay through the engine's canonical skill readers, never an installed asset or an operational use fact. */
  private async sandboxRun(execution: ExecutionSnapshot, task: SandboxInput, candidate?: ProposalItem, trial?: string, planning?: Planning, origin?: ModelCallSite, existing?: ConversationId, controlRoot?: string, planOnly = false): Promise<SandboxResult | undefined> {
    // Captured before execution modes, a general unit's role was the extension "task-worker-prompt".
    const selected = execution.extensions.map((name) => this.extensions.find(name === "task-worker-prompt" ? "general-unit-prompt" : name));
    if (selected.some((entry) => !entry)) return undefined;
    const sourceId = execution.context ? conversationId(execution.context.conversation) : undefined;
    const source = sourceId ? await this.harness.conversation(sourceId, BG) : undefined;
    if (execution.context && !source) return undefined;
    // A step that combined its members' reports runs from the moment the last arrived, that report submitted again (§217).
    const arrival = typeof task === "string" ? undefined : await arrivalAt(source, execution.context, task.again, BG);
    if (typeof task !== "string" && !arrival) {
      log.warn("a replay's fork point does not lead to the input it submits again", { conversation: execution.context?.conversation ?? null, at: execution.context?.at ?? null, again: task.again });
      return undefined;
    }
    const input = typeof task === "string" ? task : arrival!.text;
    const binding = structuredClone(execution.binding);
    binding.trial = true;
    // Its questions are settled as the captured work's were: decided at once, or waiting for the user (§213).
    if (execution.decisions) binding.decisions = execution.decisions;
    // A research study's step runs as that study again, on a replay the engine keeps out of every ledger: no trial
    // counted, no holdout read, no output kept (platform design §43). Each arm measures afresh.
    const studied = binding.kind === "study" && binding.studyKind !== "learning" && binding.studyId ? binding.studyId : undefined;
    if (studied) {
      const runtime = { harness: "pi-durable@1.3.0", studio: VERSION, agent: "replay", model: `${execution.model.provider}/${execution.model.modelId}`, thinking: execution.thinking };
      const replay = await this.engine.replayStudy(studied, runtime).catch((error: unknown) => {
        log.warn("a study replay could not be admitted", { study: studied, ...errorFields(error) });
        return undefined;
      });
      if (!replay) return undefined;
      await this.engine.begin(replay.study_id, replay.runtime);
      binding.studyId = replay.study_id;
    }
    let instructions = execution.instructions;
    // What the candidate reads as: a Playbook, or a plugin agent's own instructions (§211), in place of the text it
    // replaces; a memory entry in the memory this run recalls; a skill among the exact mounts.
    const reads: string[] = [];
    if (candidate?.asset.kind === "playbook") {
      instructions = withPlaybook(execution.instructions, candidate);
    } else if (candidate?.asset.kind === "memory_entry") {
      // A method entry is shown to a turn that hands work on, with the methods (§55; found in §304's mapping: asked
      // without them, a method candidate never counted as shown).
      const method = (candidate.asset.content as { type?: unknown }).type === "method";
      const shown = await this.engine.recallMemory(input.slice(0, 2000), scopesOf(binding), undefined, binding.preview, method).catch(() => undefined);
      // Shown in full to the run is used as much as a resident Playbook is; only listed, it counts once the run reads it.
      if (shown?.memories.some((card) => card.asset_id === candidate.asset_id) || shown?.methods?.some((card) => card.id === candidate.asset_id)) reads.push(`${candidate.asset_id}@${candidate.candidate_version}`);
    } else if (candidate) {
      const candidateRef = `${candidate.asset_id}@${candidate.candidate_version}`;
      binding.mounts = [...(binding.mounts ?? []).filter((ref) => ref.split("@")[0] !== candidate.asset_id), candidateRef];
      if (binding.handed?.refs.some((ref) => ref.split("@")[0] === candidate.asset_id)) {
        binding.handed = {
          by: binding.handed.by,
          refs: binding.handed.refs.map((ref) => (ref.split("@")[0] === candidate.asset_id ? candidateRef : ref)),
        };
      }
    }
    if (trial) instructions = `${instructions}\n\n${trial}`;
    // A fork reads instructions other than its history's where the conversation's stood from its start, as the asset
    // is read, not as a change just before the report (§217): a candidate's, or a configuration's (§220). Empty
    // instructions were none: the captured turn had no section for them.
    const placed = arrival ? instructionEdits(arrival.view, instructions || undefined) : [];
    const options: ConversationCreateOptions = {
        ownership: { kind: "ownerless" },
        agent: { model: execution.model, thinkingLevel: execution.thinking as ModelChoice["thinking"], extensions: [...(planOnly ? [this.extensions.planOnly.extension] : []), ModelBudgetScope, ...selected.filter((entry): entry is Extension => Boolean(entry)), studied ? this.extensions.replayGuard : this.extensions.sandboxGuard], ...(instructions ? { instructions } : {}), ...(execution.cwd ? { cwd: execution.cwd } : {}) },
        init: async (tx, id) => {
          if (origin) Object.assign(await tx.doc(TurnDoc, id), { root: controlRoot ?? origin.request_root });
          const current = await tx.doc(BindingDoc, id);
          for (const key of Object.keys(current)) delete (current as unknown as Record<string, unknown>)[key];
          Object.assign(current, binding);
          // A fork keeps the plans the reports arrived to; any other run starts without any.
          if (!existing && !arrival) Object.assign(await tx.doc(PlanDoc, id), { plans: {}, order: [], next: 1 });
          if (placed.length) await tx.appendEntry(id, { kind: "raqs.trial-instructions", data: { candidate: candidate?.id ?? null, trial: Boolean(trial) }, model: [], edits: placed });
          // A planning run plans against the caller's position as it stood when the plan was made (§49.14).
          if (planning) Object.assign(await tx.doc(PlannerDoc, id), planning);
          const unit = await tx.doc(UnitInfoDoc, id); unit.name = ""; delete unit.question;
          if (origin && controlRoot) unit.budgetRoot = origin.request_root;
        },
      };
    const kept = existing ? await this.harness.conversation(existing, BG) : undefined;
    if (existing && !kept) return undefined;
    if (kept) {
      await kept.configure({ ...options.agent, instructions, tools: null, modelTools: null }, BG);
      await this.harness.commit(async tx => { await options.init?.(tx, kept.id); }, BG);
    }
    const conversation = kept ?? (source && execution.context ? await source.fork(execution.context.at as EntryId, options, BG) : await this.harness.createConversation(options, BG));
    const began = Date.now();
    let submitted = await conversation.submit({ type: "input", content: arrival?.content ?? input, requestId: `sandbox:${conversationKey(conversation.id)}`, ...(arrival ? { entry: { kind: arrival.kind, data: arrival.data } } : {}) }, BG);
    const timer = new AbortController(), ending = new AbortController();
    const deadline = Date.now() + (studied ? STUDY_REPLAY_MS : SANDBOX_MS);
    const expired = delay(Math.max(0, deadline - Date.now()), "timeout" as const, { signal: timer.signal, ref: false }).then(value => { ending.abort(new Error("The sandbox deadline expired")); return value; });
    let timedOut = false;
    // What the turn-end reading found of the answer's references (undefined when it did not read), and how often it
    // reminded the run (§220: a judgment's host check and forbidden item).
    let unresolved: string | null | undefined;
    let reminders = 0;
    try {
      for (let nudges = 0; ; nudges++) {
        const outcome = await Promise.race([submitted.wait(BG), expired]);
        if (outcome === "timeout" || Date.now() >= deadline) { timedOut = true; break; }
        if (this.extensions.turnEnd.closed()) return undefined;
        const frame = await conversation.context(BG);
        const own = frame.entries.filter(entry => entry.conversationId === conversation.id).flatMap(entry => entry.model ?? []);
        const answer = own.findLast(message => message.role === "assistant");
        const text = answer?.role === "assistant" ? answer.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : "";
        const mode = this.runtime.value("turn_end_reading", controlRoot ?? origin?.request_root);
        if (mode === "off" || !text) break;
        const evidence = turnEvidence(frame, true);
        const inspection = this.extensions.turnEnd.inspect({ answer: text, asked: { asked: input }, open: [], goals: "", unsubmitted: [], messages: own, calls: evidence.calls, outcomes: evidence.outcomes, received: evidence.received, ...(origin ? { budgetSite: origin } : {}), evidenceScope: binding.kind === "study" && binding.studyId ? { kind: "study", study_id: binding.studyId } : { kind: "workspace" }, referencesOnly: true }, ending.signal);
        const verdict = await Promise.race([inspection, expired]);
        if (verdict === "timeout" || Date.now() >= deadline) { timedOut = true; break; }
        if (!verdict || this.extensions.turnEnd.closed()) return undefined;
        // The final answer is read too, after the last reminder: whether a reference it gives still does not resolve.
        unresolved = verdict.invalidReference?.reference ?? null;
        if (!verdict.invalidReference) break;
        if (mode === "shadow") { this.runtime.shadow({ key: "turn_end_reading", root: controlRoot ?? origin?.request_root ?? null, would: { reference: verdict.invalidReference.reference, sandbox: true }, inputs: { answer_chars: text.length } }); break; }
        if (nudges >= MAX_NUDGES) break;
        reminders += 1;
        submitted = await conversation.submit({ type: "input", content: referenceReminder(verdict.invalidReference.reference), requestId: `sandbox-reference:${conversationKey(conversation.id)}:${nudges}`, entry: { kind: "raqs.turn-guard", data: { reference: verdict.invalidReference.reference } } }, BG);
      }
    } finally { timer.abort(); ending.abort(); }
    if (timedOut) {
      await conversation.abort(BG);
      if (studied) await this.engine.stop(binding.studyId!, "cancelled", "The replay ran past its time").catch(() => undefined);
      return undefined;
    }
    // Inherited reads prove only the earlier work. Trial use must come from this new execution.
    const messages = (await conversation.context(BG)).entries.filter((entry) => entry.conversationId === conversation.id).flatMap((entry) => entry.model ?? []);
    const last = messages.findLast(message => message.role === "assistant");
    const budgetFailure = last?.role === "assistant" ? modelBudgetFailure(last) : undefined;
    if (budgetFailure) throw budgetFailure;
    const text = last?.role === "assistant" ? last.content.flatMap(part => part.type === "text" ? [part.text] : []).join("\n") : "";
    // A question the captured work's setting leaves to the user stops the run, answered or not: nobody answers it in a
    // replay, and a step that took the user's answer in its original is not replayed at all (§213).
    const question = (await this.harness.snapshot(UnitInfoDoc, conversation.id, BG))?.question;
    const waiting = question && !question.answered ? question.text : undefined;
    if (waiting) {
      if (studied) await this.engine.stop(binding.studyId!, "cancelled", "The replay waited for the user").catch(() => undefined);
      return { ...judgeTrace(messages), reads, limited: true, waiting, ...(arrival ? { asked: arrival.asked } : {}), reminders, conversation: conversationKey(conversation.id) };
    }
    // A planning run hands its plan in rather than answering with it (§49.14): its plan is what it completed, whether or
    // not it wrote a last word (found in §304's L2: the Planner proposed in both arms and stopped without one, so the
    // pair was dropped as incomplete).
    // A coordinator's planning turn run alone ends at its first hand-on with the plan it had set then (§305).
    const stopped = planOnly ? this.extensions.planOnly.stops.get(String(conversation.id)) : undefined;
    this.extensions.planOnly.stops.delete(String(conversation.id));
    const planned = (await this.harness.snapshot(PlannerDoc, conversation.id, BG))?.proposal ?? stopped;
    // Earlier progress and the trace's display placeholder are not a completed sandbox answer.
    if (!text.trim() && !planned) return undefined;
    let limited = false;
    let refusedCalls = 0;
    const toolCalls: string[] = [];
    for (const message of messages) {
      if (message.role === "assistant") {
        for (const block of message.content) {
          if (block.type === "toolCall") {
            toolCalls.push(`TOOL CALL ${block.name} ${JSON.stringify(block.arguments ?? {})}`);
          }
        }
        continue;
      }
      if (message.role !== "toolResult") continue;
      const text = message.content.flatMap((block) => block.type === "text" ? [block.text] : []).join("\n");
      // The hand-on a planning turn run alone stops at is where it was meant to end, not a limit of the sandbox.
      const sandboxRefusal = text.includes("not available in this sandbox");
      if (sandboxRefusal && !stopped) limited = true;
      if (message.isError && !sandboxRefusal) refusedCalls += 1;
      if (!message.isError && ["skill_read", "skill_run", "memory_read"].includes(message.toolName)) {
        try {
          const read = JSON.parse(text);
          if (typeof read.skill === "string") reads.push(read.skill);
          if (message.toolName === "memory_read" && typeof read.id === "string") reads.push(`${read.id}@${read.version}`);
        } catch { /* The trace keeps any unreadable result; it proves no asset use. */ }
      }
    }
    const trace = judgeTrace(messages);
    // A replayed study answers with its report, as the study it replays did; a study that wrote none answers with its
    // last words.
    const report = studied ? await this.engine.report(binding.studyId!).then(reportText, () => undefined) : undefined;
    // What the run cost (§302): its time, model and tool calls, and the tokens its provider reported.
    const tokens = messages.reduce((sum, message) => sum + (message.role === "assistant" && message.usage ? message.usage.input + message.usage.output : 0), 0);
    const cost = { ms: Date.now() - began, calls: messages.filter((message) => message.role === "assistant").length, tools: messages.filter((message) => message.role === "toolResult").length, ...(tokens ? { tokens } : {}) };
    return { ...trace, ...(report ? { answer: report } : {}), reads, limited, refusedCalls, toolCalls, ...(studied ? { replay: binding.studyId! } : {}), ...(planned ? { plan: planned as unknown as JsonObject } : {}), ...(arrival ? { asked: arrival.asked } : {}), ...(unresolved !== undefined ? { unresolved } : {}), reminders, conversation: conversationKey(conversation.id), cost };
  }

  /** A bounded private Plan/Work branch, with actual publications and the ordinary dependency reader (§96). */
  /** The steps only an arm's plan has (§305), each assembled as its caller would start it now under that arm's
   * organization, for both arms before either runs: one that cannot be leaves the case out with its reason. */
  private async newSteps(source: CapturedPlanExecution, recipe: PlanPairRecipe, arms: readonly [PlanArm, PlanArm]): Promise<PlanRead<Map<string, WorkReplay>>> {
    const made = new Map<string, WorkReplay>();
    const parent = source.parent.execution, caller = parent.binding.node ?? ROOT;
    for (const [index, arm] of (["before", "after"] as const).entries()) {
      const steps = recipe[arm].steps.filter((step) => recipe.fresh.has(`${arm}/${step.id}`));
      if (!steps.length) continue;
      // The caller's place as the arm holds it: the arm's organization reaches it through its trial (§304).
      const configuration = arms[index]!;
      const preview = configuration.dress ? (await configuration.dress(parent, caller)).binding.preview : parent.binding.preview;
      const above = await this.engine.organizationNode(caller, preview).catch(() => undefined);
      if (!above) return { reason: "The caller's place in the organization could not be read to assemble a new step." };
      for (const step of steps) {
        const assembled = await this.newStep(source, recipe[arm], step, above, preview);
        if ("reason" in assembled) return assembled;
        made.set(`${arm}/${step.id}`, assembled.value);
      }
    }
    return { value: made };
  }

  /** One new step's doer resolved as Work resolves a start (work.ts startUnit): a roster agent its caller hands work to,
   * a plugin agent offered to it, or a general unit with no more than the caller may do. */
  private async newStep(source: CapturedPlanExecution, plan: Plan, step: Step, above: NodeView, preview: string | undefined): Promise<PlanRead<WorkReplay>> {
    const parent = source.parent.execution, caller = above.node;
    const starter = caller === ROOT ? undefined : await this.extensions.resolveAgent(caller, preview);
    if (caller !== ROOT && !starter) return { reason: `New step ${step.id}'s caller is absent from this arm's roster.` };
    const limits = parent.binding.limits ?? starter?.capabilities;
    const named = step.assignee?.kind === "agent" ? step.assignee.agent : undefined;
    const agent = named ? await this.extensions.resolveAgent(named, preview) : undefined;
    if (named && !agent) return { reason: `New step ${step.id} names ${named}, who is absent from this arm's roster.` };
    if (agent && !above.reports.some((report) => report.id === agent.id)) return { reason: `New step ${step.id} hands work to ${agent.name}, whom its caller cannot hand work to in this arm's organization.` };
    const view = agent ? await this.engine.organizationNode(agent.id, preview).catch(() => undefined) : above;
    if (!view) return { reason: `New step ${step.id}'s doer has no place in the organization to be assembled from.` };
    const extensions = this.extensions.unit({ mode: agent ? "agent" : "general", studyKind: "research", depth: 1, ...(agent ? { agent } : { ...(limits ? { limits } : {}) }) }).map((entry) => entry.name);
    // A general unit runs on the general units' model, else its caller's; an agent on its own, else its caller's.
    const chosen = agent ? agent.model : (this.runtime.model("general_unit") as ModelChoice | undefined);
    const made = freshAssembly(source, plan, step, { ...(agent ? { agent } : { ...(limits ? { limits } : {}) }), above, view, extensions, model: chosen ? { provider: chosen.provider, modelId: chosen.modelId } : parent.model, thinking: chosen?.thinking ?? parent.thinking });
    if (preview) made.execution.binding.preview = preview;
    const skill = unmountedSkill(step, made.execution);
    if (skill) return { reason: `New step ${step.id} hands along ${skill}, which its doer does not mount.` };
    return { value: made };
  }

  private async plannerArm(source: CapturedPlanExecution, recipe: PlanPairRecipe, arm: "before" | "after", origin: ModelCallSite, allowance: { key: string; study?: string } | undefined, configuration: PlanArm = {}, made: ReadonlyMap<string, WorkReplay> = new Map()): Promise<PlanRead<{ process: string; synthesis: string; parent: string; cost: Cost }>> {
    const plan = structuredClone(recipe[arm]);
    const originals = new Map(source.steps.map(item => [item.step.id, item]));
    const results = new Map<string, { text: string; ref: string }>();
    for (const step of plan.steps.filter(item => item.status !== "dropped")) {
      if (step.assignee?.kind === "self") { step.status = "pending"; delete step.delivery; continue; }
      if (recipe.affected.has(step.id)) {
        step.status = "pending"; delete step.delivery;
        // The private branch names each doer as its recorded start does: a plan names a plugin agent by its name, the
        // record by its identity, and both the plan's and the replay's checks then read the same one (§304's L2).
        const recorded = (recipe.assemblies.get(`${arm}/${step.id}`) ?? made.get(`${arm}/${step.id}`))?.start.agent?.id;
        if (step.assignee?.kind === "agent" && recorded) step.assignee = { ...step.assignee, agent: recorded };
        continue;
      }
      const original = originals.get(step.id)!;
      if (!original.publication) return { reason: `Step ${step.id} has no immutable result to preserve.` };
      const pub = original.publication;
      const kept = await readWorkResultPublication(this.harness, pub.owner, pub.entry, pub.unit, BG);
      if (kept.status !== "done" || kept.conversation !== original.conversation) return { reason: `Step ${step.id}'s published result does not match its completed source execution.` };
      const ref = workResultRef(pub.owner, pub.unit, pub.entry);
      results.set(step.id, { text: kept.text, ref });
      step.status = "delivered";
      step.delivery = { summary: kept.text.slice(0, 2000), evidence: [ref], revision: step.revision, at: Date.now() };
    }
    const parent = await this.harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: source.parent.execution.model, thinkingLevel: source.parent.execution.thinking as ModelChoice["thinking"], instructions: source.parent.execution.instructions, extensions: [] }, init: async (tx, id) => {
      Object.assign(await tx.doc(BindingDoc, id), structuredClone(source.parent.execution.binding), { trial: true });
      (await tx.doc(TurnDoc, id)).root = source.parent.root;
      (await tx.doc(UnitInfoDoc, id)).budgetRoot = origin.request_root;
      Object.assign(await tx.doc(PlanDoc, id), { order: [plan.id], next: 2, plans: { [plan.id]: plan } });
    } }, BG);
    const processes: string[] = [];
    // What the steps that ran cost, in both arms alike: each step's time, and every model call, tool call and token of its
    // Work and the nested Work under it (§302's cost, for whole requests: §305's L2).
    const cost: Cost = { ms: 0, calls: 0, tools: 0, tokens: 0 };
    while (true) {
      const current = (await this.harness.snapshot(PlanDoc, parent.id, BG))!.plans[plan.id]!;
      const pending = current.steps.filter(step => step.status !== "dropped" && step.status !== "delivered" && step.assignee?.kind !== "self");
      if (!pending.length) break;
      const ready = pending.find(step => step.dependsOn.every(id => current.steps.find(item => item.id === id)?.status === "delivered"));
      if (!ready) return { reason: "The trial has no executable step with completed source inputs." };
      const logical = originals.get(ready.id);
      // A new step runs from its contract; its dependencies' results reach it as any step's do (§305).
      const fresh = made.get(`${arm}/${ready.id}`);
      const assembly = recipe.assemblies.get(`${arm}/${ready.id}`) ?? fresh!;
      const input = fresh ? { value: fresh.start.request.objective } : replayWorkInput(source, ready, results);
      if ("reason" in input) return input;
      const stepBegan = Date.now();
      const started = await this.extensions.work.start(this.harness, parent, `plan-trial:${ready.id}`, {
        title: ready.title, objective: input.value, plan: plan.id, step: ready.id,
        // The doer as its recorded start names it: a plan names a plugin agent by its name (§304's L2).
        ...(ready.assignee?.kind === "agent" ? { agent: assembly.start.agent?.id ?? ready.assignee.agent } : {}),
        ...(logical?.start.request.budget ? { budget: logical.start.request.budget } : {}), silent: true,
      }, BG, undefined, origin.request_root, { unit: assembly.unit, root: assembly.root, ...(configuration.step ? await configuration.step({ unit: assembly.unit, start: assembly.start, execution: assembly.execution }) : { start: assembly.start, execution: assembly.execution }), children: assembly.children ?? [], ...(allowance ? { allowance } : {}) });
      // Public progress enables the new supervisor; ordinary idle alone excludes its background ownership.
      await parent.waitForIdle(BG);
      const until = Date.now() + SANDBOX_MS;
      let result = (await this.harness.snapshot(WorkDoc, parent.id, BG))!.units[started.name]!;
      while (result.status === "running" && Date.now() < until) {
        await delay(50);
        result = (await this.harness.snapshot(WorkDoc, parent.id, BG))!.units[started.name]!;
      }
      if (result.status === "running") {
        await this.extensions.work.stop(this.harness, parent, started.name, "cancel", BG);
        return { reason: `Step ${ready.id} did not finish within the read-only trial's time allowance.` };
      }
      const traces: string[] = [];
      const inspect = async (id: ConversationId): Promise<boolean> => {
        const child = (await this.harness.conversation(id, BG))!;
        const observed = (await child.context(BG)).messages;
        for (const message of observed) {
          if (message.role === "assistant") { const stopped = modelBudgetFailure(message); if (stopped) throw stopped; }
          if (message.role !== "toolResult") continue;
          const stop = message.toolName === "work_start" ? (message.details as { modelBudgetStop?: { code?: string; message?: string } } | undefined)?.modelBudgetStop : undefined;
          if (stop?.code?.startsWith("budget_learning_")) throw new ModelBudgetError(stop.code, stop.message ?? "The complete paired allowance stopped this nested Work");
          if (message.isError && message.content.some(block => block.type === "text" && block.text.includes("not available in this sandbox"))) return false;
        }
        traces.push(`Work conversation ${id}:\n${judgeTrace(observed, { exact: true }).process}`);
        for (const message of observed) {
          if (message.role === "assistant") { cost.calls++; cost.tokens! += message.usage ? message.usage.input + message.usage.output : 0; }
          else if (message.role === "toolResult") cost.tools++;
        }
        for (const nested of Object.values((await this.harness.snapshot(WorkDoc, id, BG))?.units ?? {})) if (!(await inspect(conversationId(nested.conversation)!))) return false;
        return true;
      };
      if (!(await inspect(conversationId(started.conversation)!))) return { reason: `Step ${ready.id} required an operation outside its captured read-only execution scope.` };
      cost.ms += Date.now() - stepBegan;
      if (result.status !== "done" || !result.resultRef) return { reason: `Step ${ready.id} ended ${result.status}; an incomplete arm is not effect evidence.` };
      const accepted = await readWorkResultPublication(this.harness, String(parent.id), result.resultRef.entry, started.name, BG);
      const ref = workResultRef(String(parent.id), started.name, result.resultRef.entry);
      results.set(ready.id, { text: accepted.text, ref });
      processes.push(`Step ${ready.id}${fresh ? " (new in this arm's plan, with no recorded counterpart: its doer assembled as this arm would start it now)" : ""}:\n${traces.join("\n\n")}`);
      await this.harness.commit(async tx => {
        const target = (await tx.doc(PlanDoc, parent.id)).plans[plan.id]!.steps.find(step => step.id === ready.id)!;
        target.status = "delivered";
        target.delivery = { summary: accepted.text.slice(0, 2000), evidence: [ref], revision: target.revision, at: Date.now() };
      }, BG);
    }
    await this.harness.commit(async tx => {
      (await tx.doc(UnitInfoDoc, parent.id)).brief = { objective: source.parent.input, inputs: [...results].map(([step, result]) => ({ plan: plan.id, step, title: plan.steps.find(item => item.id === step)!.title, status: "delivered", summary: result.text.slice(0, 2000), evidence: [result.ref] })) };
    }, BG);
    // Each handback is cited as any work result is: read with work_result first, as its report says in a live request
    // (found in §305's L2: citing one only shown here was refused, in both arms).
    const synthesis = [source.parent.input, "The plan's work has returned. Finish the requested delivery from these actual handbacks, preserving their qualifications. Do not start another experiment or delegate more work. Each is published at the reference shown; read details with work_result before you cite it, as with any work result.", ...[...results].map(([step, result]) => `Step ${step}, published original ${result.ref}:\n${compactText(result.text, `work_result unit=${result.ref} section=answer`, 11000)}`)].join("\n\n");
    return { value: { process: processes.join("\n\n"), synthesis, parent: String(parent.id), cost } };
  }

  /** What a candidate is replayed on: what the curator's study for it read, held out and was protected by, found through
   * the revisions it may be; for a study started otherwise, such as the user asking an agent to learn, the work it read
   * and was protected by, nothing held out, grounded in the user's asking. */
  /** How many replays must show a fix before a learned candidate passes, from the replay judge's noise measured by real
   * A/A on its model and prompt (platform design §44.3); null until it is measured. */
  /** Single-source live calibration: feeds conservative 95% Wilson upper bound uniformly to ProposalChecks & Judgments (C4-TDD-RSI-03). */
  private async agreement(): Promise<number | "unfit" | null> {
    const choice = this.modelFor("replay_judge");
    const [barDoc, curatorDoc] = await Promise.all([
      this.harness.snapshot(JudgeBarDoc, BG),
      this.harness.snapshot(CuratorDoc, BG),
    ]);
    const bar = barDoc?.bars[barKey(judgeModel(choice), JUDGE_VERSION)];
    const judgeKey = `${choice.provider}/${choice.modelId}@${JUDGE_VERSION}`;
    const curatorNoise = curatorDoc?.noise?.[judgeKey];
    const nBar = bar && bar.n >= MIN_AA ? bar.n : 0;
    const nCurator = curatorNoise && curatorNoise.readings >= MIN_AA ? curatorNoise.readings : 0;
    if (!nBar && !nCurator) return null;
    // Prefer the larger/more conservative live sample using the exact same 95% Wilson upper bound `wilson(k, n)[1]`.
    const upper =
      nBar && nCurator
        ? Math.max(
            conservativeJudgeNoiseUpperBound(bar!.called_fixed, bar!.n),
            conservativeJudgeNoiseUpperBound(curatorNoise!.differ, curatorNoise!.readings),
          )
        : nBar
          ? conservativeJudgeNoiseUpperBound(bar!.called_fixed, bar!.n)
          : conservativeJudgeNoiseUpperBound(curatorNoise!.differ, curatorNoise!.readings);
    const available = 4; // up to 3 source replays + 1 held-out replay
    return agreementNeeded(upper, available) ?? "unfit";
  }

  private async replayPlan(proposal: ProposalItem): Promise<ReplayPlan> {
    // A revision is replayed where the candidate it revises was learned, on that candidate's own work.
    let origin = proposal;
    // The work whose failure a revision was told: a held-out case it saw fail is development evidence now, so it is
    // replayed as a check beside the sources, never as the validation (§50, after the RSI design's math framework §10).
    const told = new Set<string>();
    for (let hops = 0; hops <= REVISIONS; hops++) {
      const found = await this.curator.legOf(origin.source);
      // A joint study's candidate is replayed on the work of the mechanism it is for (platform design §44.5).
      const leg = found?.joint ? await this.curator.legOf(origin.source, (await explainedRoots(this.engine, origin)) ?? []) : found;
      if (leg) {
        const seen = leg.held !== null && told.has(leg.held);
        return { sources: seen ? [leg.held!, ...leg.read] : leg.read, held: seen ? null : leg.held, protect: leg.protect, grounded: leg.grounded, ...(seen ? { told: [leg.held!] } : {}) };
      }
      const revised = ((await this.engine.brief(origin.source).catch(() => undefined)) as { request?: { revises?: string[] } } | undefined)?.request?.revises?.[0];
      const earlier = revised ? (await this.engine.proposals("superseded").catch(() => [])).find((item) => item.id === revised) : undefined;
      if (!earlier) break;
      for (const replay of earlier.replays ?? []) if (replay.role === "held_out" && replay.status === "not_corrected" && replay.capture) told.add(replay.capture);
      origin = earlier;
    }
    const request = ((await this.engine.brief(proposal.source)) as { request?: { feedback_refs?: string[]; protect_refs?: string[] } }).request;
    // Feedback can include host history/rerun annotations; only actual captured work is a replay sample.
    const capturedOnly = async (refs: readonly string[]) => (await Promise.all(refs.map(async ref => {
      try { await this.engine.experience(ref); return ref; }
      catch (error) { if (error instanceof EngineError && error.code === "experience_kind") return undefined; throw error; }
    }))).filter((ref): ref is string => ref !== undefined);
    return { sources: await capturedOnly(request?.feedback_refs ?? []), held: null, protect: await capturedOnly(request?.protect_refs ?? []), grounded: true };
  }

  private async refine(proposal: ProposalItem, objective?: string): Promise<boolean> {
    const host = (await this.engine.study(proposal.source)).conversation;
    // What automatic learning proposed is revised where it learned, out of the user's sight, as it was made.
    const desk = (await this.harness.snapshot(CuratorDoc, BG))?.desk;
    const silent = Boolean(host && host === desk);
    if (!host || (!silent && !(await this.harness.snapshot(ConversationsDoc, BG))?.items[host])) return false;
    const brief = (await this.engine.brief(proposal.source)) as { request?: { feedback_refs?: string[]; protect_refs?: string[]; source_tasks?: string[] } };
    const drafted = (await this.engine.call(
      "learning.draft",
      { objective: objective ?? `Refine "${proposal.asset.name}" so it answers every note of the platform's review, keeping what the work taught.`, feedback_refs: brief.request?.feedback_refs ?? [], protect_refs: brief.request?.protect_refs ?? [], source_tasks: brief.request?.source_tasks ?? [], revises: [proposal.id, ...(proposal.joint?.kind === "pair" ? proposal.joint.members : [])] },
      { kind: "workspace" },
      `checks/${proposal.id}`,
      { checks: proposal.id },
    )) as { request: JsonObject };
    const conversation = silent ? await this.curator.desk() : await this.conversations.conversation(host);
    await this.extensions.work.start(this.harness, conversation, `refine-${proposal.id}`, { title: `Refining ${proposal.asset.name}`, mode: "research", objective: "Refine the candidate before the user decides on it.", study_request: drafted.request, ...(silent ? { silent: true } : {}) }, BG, undefined, silent ? `learning:refine-${proposal.id}` : undefined);
    return true;
  }

  /**
   * Complete where each study was started: walked down from the user's conversations through their units, each study
   * belongs to the user's conversation it was started under. Studies admitted before the engine kept this, or recorded
   * from a nested unit's own conversation, get it once; repeating it changes nothing.
   */
  async recordStudyStarts(): Promise<number> {
    const index = (await this.harness.snapshot(ConversationsDoc, BG))?.items ?? {};
    const starts: Record<string, string> = {};
    const walk = async (id: ConversationId, root: string, depth: number): Promise<void> => {
      for (const unit of Object.values((await this.harness.snapshot(WorkDoc, id, BG))?.units ?? {})) {
        if (unit.studyId) starts[unit.studyId] ??= root;
        const below = conversationId(unit.conversation);
        if (below && depth < MAX_NESTING) await walk(below, root, depth + 1);
      }
    };
    for (const key of Object.keys(index)) await walk(conversationId(key)!, key, 1);
    return Object.keys(starts).length ? (await this.engine.recordStarts(starts)).changed.length : 0;
  }

  async close(): Promise<void> {
    this.speech.close();
    this.transcriber.close();
    await this.mcp.stop();
    const summarized = this.summaries.stop();
    const noted = this.figureNotes.stop();
    const hinted = this.skillHints.stop();
    const titled = this.conversations.stop();
    const checked = this.checks.stop();
    const curated = this.curator.stop();
    const tracked = this.tracking.stop();
    const improved = this.improvement.stop();
    const maintained = this.extensions.maintainer.stop();
    const kept = this.extensions.outputs.stop();
    await Promise.allSettled([summarized, noted, hinted, titled, kept]);
    const closing = this.harness.close(BG);
    await Promise.all([this.engine.interruptAll(), this.extensions.turnEnd.stop()]);
    await closing;
    await Promise.all([maintained, checked, curated, tracked, improved]);
    releaseModelBudgets(this.models);
    // Shutdown itself can settle work and emit its final facts; drain after their producers have stopped.
    await this.extensions.facts.flush();
    await this.process?.stop();
    this.clock.close();
  }
}

/** A run's instructions with a candidate Playbook in place of the one it replaces: the agent's header stays, and the
 * Research Assistant's first Playbook follows the platform's role. */
export function withPlaybook(current: string, candidate: ProposalItem): string {
  const before = String((candidate.parent?.content as { instructions?: string } | null | undefined)?.instructions ?? "");
  const after = String((candidate.asset.content as { instructions?: string }).instructions ?? "");
  if (before && current.includes(before)) return current.replace(before, after);
  if (candidate.asset_id === playbookId(ROOT)) return playbookText(after);
  // The Planner's instructions are its Playbook and nothing else (§49.14).
  if (candidate.asset_id === playbookId(PLANNER)) return after;
  const cut = current.indexOf("\n\n");
  return `${cut >= 0 ? current.slice(0, cut) : current}\n\n${playbookText(after)}`;
}

/** A conversation's whole record, oldest first: what the active context no longer shows once compacted. */
export async function wholeRecord(harness: Harness, id: ConversationId, context: Context): Promise<EntryRecord[]> {
  const conversation = await harness.conversation(id, context);
  const entries: EntryRecord[] = [];
  let cursor: Parameters<NonNullable<typeof conversation>["entries"]>[2];
  while (conversation) {
    const page = await conversation.entries({ order: "ascending" }, 500, cursor, context);
    entries.push(...page.items);
    if (!page.next) break;
    cursor = page.next;
  }
  return entries;
}

/** What a conversation's work was given and found, as text, over its whole record, compacted or not: every message but
 * its own words (tool results with their details, the user's words, unit reports, the inputs it was handed), and what
 * its calls named (a file it read). */
async function workSeen(harness: Harness | undefined, id: ConversationId): Promise<string> {
  const conversation = await harness?.conversation(id, BG);
  const parts: string[] = [];
  let cursor: Parameters<NonNullable<typeof conversation>["entries"]>[2];
  for (let pages = 0; conversation && pages < 20; pages++) {
    const page = await conversation.entries({ order: "ascending" }, 200, cursor, BG);
    for (const message of page.items.flatMap((entry) => entry.model ?? [])) {
      if (message.role === "assistant") {
        // A delivery's own citing is not what the work found, or a refused handle would pass when cited again.
        parts.push(...message.content.flatMap((block) => (block.type === "toolCall" && block.name !== "plan_deliver" ? [JSON.stringify(block.arguments)] : [])));
        continue;
      }
      const content = typeof message.content === "string" ? message.content : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      parts.push(content, ...(message.role === "toolResult" && message.details ? [JSON.stringify(message.details)] : []));
    }
    if (!page.next) break;
    cursor = page.next;
  }
  return parts.join("\n");
}

/** The user's words of one request in a conversation and of the request before it: their `raqs.user` entries, searched
 * back over its latest entries. */
async function requestWords(harness: Harness | undefined, id: ConversationId, root: string): Promise<Words> {
  const conversation = await harness?.conversation(id, BG);
  const textOf = (entry: EntryRecord) => String((entry.data as { text?: unknown } | undefined)?.text ?? "");
  let cursor: Parameters<NonNullable<typeof conversation>["entries"]>[2];
  let asked: string | undefined;
  for (let pages = 0; conversation && pages < 5; pages++) {
    const page = await conversation.entries({ order: "descending" }, 200, cursor, BG);
    for (const entry of page.items) {
      if (entry.kind !== "raqs.user") continue;
      if (asked !== undefined) return { asked, earlier: textOf(entry) };
      if ((entry.data as { root?: unknown } | undefined)?.root === root) asked = textOf(entry);
    }
    if (!page.next) break;
    cursor = page.next;
  }
  return asked !== undefined ? { asked } : {};
}

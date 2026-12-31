// In-chat one-sentence capability distillation: turns a method, checklist, convention or specialist workflow from any
// ordinary conversation into a sandbox-verified Proposal (`kind: "skill"` by default, `kind: "agent"` when isolated
// context, restricted permissions, dedicated model, or explicit user request requires a member). Runs sandbox Smoke
// trials + independent quality review + up to 2 background self-repair rounds before offering the Proposal card.

import { createHash, randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import {
  configure,
  defineDoc,
  defineExtension,
  defineTask,
  defineTool,
  type Extension,
  type Harness,
  type ConversationId,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { BindingDoc, conversationId, conversationKey, ConversationsDoc, TurnDoc } from "../agent/documents.ts";
import { plain } from "../agent/plan.ts";
import { factSite, UnitInfoDoc } from "../agent/work.ts";
import { EngineError, type EngineClient, type JsonObject, type ProposalItem } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import { modelCallSite, withModelBudgetScope } from "../models/budgets.ts";
import type { ModelChoice } from "../models/index.ts";
import { RequestError } from "../shared/errors.ts";
import { judgeRun, type TrialEvidence } from "./forge.ts";
import { ROOT } from "./organization.ts";
import { SKILL_TRIAL } from "./plugin-build.ts";
import { type AgentDefinition, agentId, CAPABILITIES, type Capability, checkDefinition, INSTRUCTIONS_LIMIT, type Roster } from "./roster.ts";

const log = logger("distill");

const MAX_REPAIR_ROUNDS = 2;
const SMOKE_WALL_MS = 10 * 60_000;
const TRIAL_FILE_CHARS = 12_000;

export type DistillStatus = "verifying" | "repairing" | "ready" | "not_offered" | "failed";

export type DistillItem = {
  buildId: string;
  proposalId: string;
  assetId: string;
  kind: "skill" | "agent";
  mode: "new" | "update";
  name: string;
  summary: string;
  rationale: string;
  status: DistillStatus;
  round: number;
  maxRounds: number;
  taskId?: number;
  trials?: { task: string; passed: boolean; reasons: string }[];
  reviewPassed?: boolean;
  error?: string;
  createdAt: number;
  updatedAt: number;
};

export const DistillDoc = defineDoc<{ items: Record<string, DistillItem> }>({
  kind: "raqs.distill",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ items: {} }),
});

type VerifyInput = {
  buildId: string;
  proposalId: string;
  assetId: string;
  kind: "skill" | "agent";
  mode: "new" | "update";
  parentVersion: string | null;
  name: string;
  description: string;
  instructions: string;
  rationale: string;
  samples: string[];
  conversationTitle: string;
  manualEdit?: true;
  mountOn?: string[];
  agentSpec?: {
    owns: string[];
    notOwns: string[];
    capabilities: Capability[];
    mounts: string[];
    mounts_remove?: string[];
    tags: string[];
    basis: Awaited<ReturnType<EngineClient["buildBasis"]>>;
  };
};

type PrepareEdit = {
  current: VerifyInput;
  replacement: Parameters<EngineClient["proposeBuild"]>[0];
};

function verificationItem(doc: { items: Record<string, DistillItem> } | null | undefined, current: VerifyInput, taskId: number): DistillItem | undefined {
  const item = doc?.items[current.buildId];
  return item?.taskId === taskId && item.proposalId === current.proposalId ? item : undefined;
}

const finishedVerification = { status: "terminal", outcome: { status: "completed", result: null } } as const;

type VerifyState =
  | { phase: "smoke"; round: number; current: VerifyInput }
  | { phase: "run"; round: number; current: VerifyInput; sandboxes: string[]; trialId?: string }
  | { phase: "judge"; round: number; current: VerifyInput; sandboxes: string[]; trialId?: string };

function slugify(name: string): string {
  const words = name.trim().replace(/\s+/g, " ");
  const ascii = words.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  if (/^[\x00-\x7F]*$/.test(words) && ascii) return ascii;
  const tag = createHash("sha256").update(words.toLowerCase()).digest("hex").slice(0, 8);
  return ascii ? `${ascii.slice(0, 31)}-${tag}` : tag;
}

const QUALITY_PROMPT = `You review a distilled capability (a reusable Skill or a specialist Agent) before it is offered to the user on a quantitative research platform.
Pass it UNLESS it has a concrete fixable defect:
- It leaks one-case handles (art-..., run-..., study-..., workspace paths) or specific numbers from a single run as universal rules instead of writing a reusable method.
- Its instructions are vague platitudes ("be careful", "check everything") rather than concrete steps, checks, or domain rules.
- Its description/when-to-use is unclear or contradicts its instructions.
- It tells agents to fabricate figures or bypass platform evidence rules.
Record your verdict with record_quality_review.`;

const QUALITY_SCHEMA = Type.Object({
  passed: Type.Boolean(),
  reasons: Type.String({ maxLength: 1000 }),
});

const REPAIR_PROMPT = `You repair a drafted capability (Skill or specialist Agent) whose sandbox trial or quality review found concrete issues.
Keep the user's intended capability, scope, and reusable method intact while fixing every reported issue:
- Remove any single-case artifact IDs, study IDs, or private file paths from instructions.
- Make instructions concrete, second-person, and executable in a read-only sandbox trial.
- The original sample tasks and their sources stay fixed across repair. Improve the reusable instructions so the sandbox can answer those same tasks with the mounted capabilities.
Call repair_capability with the repaired fields.`;

const REPAIR_SCHEMA = Type.Object({
  description: Type.String({ minLength: 10, maxLength: 300 }),
  instructions: Type.String({ minLength: 80, maxLength: INSTRUCTIONS_LIMIT }),
});

export type DistillDependencies = {
  engine: EngineClient;
  roster: Roster;
  sandbox(definition: Pick<AgentDefinition, "capabilities">): Extension[];
  sandboxGuard: Extension;
  judge(): ModelChoice;
  trialEvidence: TrialEvidence;
  harness(): Harness | undefined;
};

export function distillExtension(deps: DistillDependencies) {
  const { engine, roster } = deps;

  const VerifyCapability = defineTask<VerifyInput, VerifyState, { passed: boolean; proposalId: string } | null>({
    name: "raqs.capability-verify",
    version: 1,
    initial: (input) => ({ phase: "smoke", round: 0, current: input }),
    phases: {
      smoke: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "smoke") return;
        const { round, current } = task.state.checkpoint;
        if (!verificationItem(await runtime.snapshot(DistillDoc, runtime.conversationId, context), current, Number(task.id))) return void (await runtime.commit(() => finishedVerification, context));
        const choice = deps.judge();
        const budgetSite = await factSite(runtime, runtime.conversationId, context);
        const trialInstructions =
          current.kind === "agent"
            ? await roster.instructions({
                version: current.proposalId.slice(-16),
                definition: {
                  name: current.name,
                  role: { owns: current.agentSpec!.owns, notOwns: current.agentSpec!.notOwns },
                  instructions: current.instructions,
                  capabilities: current.agentSpec!.capabilities,
                  card: { summary: current.description, tags: current.agentSpec!.tags },
                  samples: current.samples,
                },
              })
            : SKILL_TRIAL;
        const trialCaps: Capability[] = current.kind === "agent" ? current.agentSpec!.capabilities : ["read_research", "read_files"];
        const node = current.kind === "agent" ? current.assetId.replace(/^playbook-/, "") : undefined;
        let snapshot: { trial_id: string; mounts: string[] };
        try {
          if (node && current.agentSpec) {
            snapshot = await engine.freezeBuild(node, current.agentSpec.basis, current.agentSpec.mounts, current.proposalId, current.agentSpec.mounts_remove);
          } else {
            const draft = (await engine.proposals("draft")).find(item => item.id === current.proposalId);
            if (!draft) return await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
            snapshot = { trial_id: await engine.trial([current.proposalId], {}), mounts: [`${current.assetId}@${draft.candidate_version}`] };
          }
        } catch (error) {
          if (!(error instanceof EngineError) || error.status !== 422) throw error;
          return await runtime.commit(async tx => {
            const item = verificationItem(await tx.doc(DistillDoc, runtime.conversationId), current, Number(task.id));
            if (item) {
              item.status = "failed";
              item.error = error.detail;
              item.updatedAt = Date.now();
            }
            return { status: "terminal", outcome: { status: "completed", result: null } };
          }, context);
        }

        await runtime.commit(async (tx) => {
          const item = verificationItem(await tx.doc(DistillDoc, runtime.conversationId), current, Number(task.id));
          if (!item) return finishedVerification;
          item.status = round > 0 ? "repairing" : "verifying";
          item.round = round;
          item.updatedAt = Date.now();

          const ids: string[] = [];
          for (let i = 0; i < current.samples.length; i++) {
            const child = await tx.createConversation({ ownership: { kind: "task", taskId: task.id } });
            Object.assign(await tx.doc(TurnDoc, child.id), { root: budgetSite.root });
            Object.assign(await tx.doc(BindingDoc, child.id), {
              kind: "workspace",
              trial: true,
              mounts: snapshot.mounts,
              toolsOff: [],
              preview: snapshot.trial_id,
              ...(node ? { node } : {}),
            });
            await configure(tx, child.id, {
              model: { provider: choice.provider, modelId: choice.modelId },
              thinkingLevel: choice.thinking,
              extensions: [...deps.sandbox({ capabilities: trialCaps }), deps.sandboxGuard],
              tools: null,
              modelTools: null,
              instructions: `${trialInstructions}\n\nThis is a sandbox test run of your draft. Files you write stay in this trial's own working folder; other actions with side effects (fetching data, sealed evaluation, starting work, connectors) are refused, so work from what you can read and say what you would do with what was refused.`,
            });
            ids.push(conversationKey(child.id));
          }
          return { status: "running" as const, checkpoint: { phase: "run" as const, round, current, sandboxes: ids, trialId: snapshot.trial_id } };
        }, context);
      },

      run: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "run") return;
        const { round, current, sandboxes, trialId } = task.state.checkpoint;
        if (!verificationItem(await runtime.snapshot(DistillDoc, runtime.conversationId, context), current, Number(task.id))) return void (await runtime.commit(() => finishedVerification, context));
        const deadline = runtime.now() + SMOKE_WALL_MS;
        await Promise.all(
          sandboxes.map(async (key, index) => {
            const sandbox = await runtime.conversation(conversationId(key)!, context);
            if (!sandbox) return;
            const submitted = await sandbox.submit({ type: "input", content: current.samples[index]!, requestId: `distill-smoke:${task.id}:${round}:${index}` }, context);
            const outcome = await Promise.race([submitted.wait(context), runtime.sleep(deadline, context).then(() => "timeout" as const)]);
            if (outcome === "timeout") await sandbox.abort(context);
          }),
        );
        await runtime.commit(() => ({ status: "running" as const, checkpoint: { phase: "judge" as const, round, current, sandboxes, ...(trialId ? { trialId } : {}) } }), context);
      },

      judge: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "judge") return;
        const { round, current, sandboxes, trialId } = task.state.checkpoint;
        const stillCurrent = async () => verificationItem(await runtime.snapshot(DistillDoc, runtime.conversationId, context), current, Number(task.id));
        if (!await stillCurrent()) return void (await runtime.commit(() => finishedVerification, context));
        const choice = deps.judge();
        const scopedModels = withModelBudgetScope(runtime.models, modelCallSite(await factSite(runtime, runtime.conversationId, context), "forge_judge"));
        const trials: { task: string; passed: boolean; reasons: string }[] = [];

        for (const [index, key] of sandboxes.entries()) {
          const messages = (await runtime.context(conversationId(key)!, context)).messages;
          const sampleTask = current.samples[index]!;
          const judgeAs =
            current.kind === "agent"
              ? { name: current.name, role: { owns: current.agentSpec!.owns, notOwns: current.agentSpec!.notOwns } }
              : { name: `A general agent with the skill ${current.name} mounted`, role: { owns: [current.description], notOwns: [] } };
          const focus =
            current.kind === "skill"
              ? `The skill under test is ${current.name} (${current.assetId}): ${current.description}. Pass only if the transcript shows the agent read it with skill_read and its answer follows it, besides doing the task well. The skill's text:\n${current.instructions.slice(0, TRIAL_FILE_CHARS)}`
              : undefined;
          try {
            const evidence = await deps.trialEvidence(runtime, conversationId(key)!, messages, context);
            const verdict = await judgeRun(scopedModels, choice, judgeAs, sampleTask, messages, context, { ...evidence, ...(focus ? { focus } : {}) });
            trials.push({ task: sampleTask, passed: verdict.passed, reasons: verdict.reasons });
          } catch (error) {
            context.abortSignal?.throwIfAborted();
            log.warn("distill trial review failed", errorFields(error));
            trials.push({ task: sampleTask, passed: false, reasons: "The independent trial review was unavailable." });
          }
        }

        // Independent quality check on instructions & scope
        let qualityPassed = false;
        let qualityReasons = "The independent quality reviewer did not return a verdict.";
        const model = scopedModels.getModel(choice.provider, choice.modelId);
        if (model) {
          try {
            const qReply = await scopedModels.completeSimple(
              model,
              {
                systemPrompt: QUALITY_PROMPT,
                messages: [
                  {
                    role: "user",
                    content: `Kind: ${current.kind}\nName: ${current.name}\nDescription: ${current.description}\nRationale: ${current.rationale}\n\nInstructions:\n${current.instructions}`,
                    timestamp: Date.now(),
                  },
                ],
                tools: [{ name: "record_quality_review", description: "Record quality review verdict.", parameters: QUALITY_SCHEMA }],
              },
              { reasoning: choice.thinking === "off" ? undefined : choice.thinking, signal: context.abortSignal },
            );
            const qCall = qReply.content.find((b) => b.type === "toolCall" && b.name === "record_quality_review") as { arguments?: { passed?: unknown; reasons?: unknown } } | undefined;
            if (qCall?.arguments) {
              qualityPassed = qCall.arguments.passed === true;
              qualityReasons = String(qCall.arguments.reasons ?? qualityReasons).slice(0, 1000);
            }
          } catch (error) {
            log.warn("distill quality review skipped on error", errorFields(error));
          }
        }

        const allPassed = trials.every((t) => t.passed) && qualityPassed;
        const reviewer = `sandbox verifier (${choice.provider}/${choice.modelId}; ${trials.length} trial${trials.length === 1 ? "" : "s"})`;
        const findings: JsonObject[] = [
          ...trials.map((t, idx) => ({ aspect: `trial_${idx + 1}`, task: t.task, passed: t.passed, verdict: t.passed ? "passed" : "not passed", reasons: t.reasons })),
          { aspect: "quality", passed: qualityPassed, verdict: qualityPassed ? "passed" : "needs repair", reasons: qualityReasons },
        ];

        if (!await stillCurrent()) return void (await runtime.commit(() => finishedVerification, context));
        try {
          await engine.reviewProposal(current.proposalId, { reviewer, findings, passed: allPassed, ...(trialId ? { trial_id: trialId } : {}) });
        } catch (error) {
          if (!(error instanceof EngineError) || error.code !== "proposal_terminal") throw error;
          return void (await runtime.commit(() => finishedVerification, context));
        }
        if (allPassed) {
          await runtime.commit(async (tx) => {
            const item = verificationItem(await tx.doc(DistillDoc, runtime.conversationId), current, Number(task.id));
            if (!item) return finishedVerification;
            item.status = "ready";
            item.round = round;
            item.trials = plain(trials);
            item.reviewPassed = true;
            item.updatedAt = Date.now();
            return { status: "terminal" as const, outcome: { status: "completed" as const, result: { passed: true, proposalId: current.proposalId } } };
          }, context);
          return;
        }

        // Repair the capability against the same case and editing base.
        if (!current.manualEdit && round < MAX_REPAIR_ROUNDS && model) {
          const failureSummary = [
            ...trials.filter((t) => !t.passed).map((t) => `- Sandbox trial failed ("${t.task.slice(0, 140)}"): ${t.reasons}`),
            ...(!qualityPassed ? [`- Quality check failed: ${qualityReasons}`] : []),
          ].join("\n");

          let repaired: { description: string; instructions: string } | undefined;
          try {
            const rReply = await scopedModels.completeSimple(
              model,
              {
                systemPrompt: REPAIR_PROMPT,
                messages: [
                  {
                    role: "user",
                    content: `Capability (${current.kind}): ${current.name}\nCurrent description: ${current.description}\nCurrent samples:\n${current.samples.map((s, i) => `${i + 1}. ${s}`).join("\n")}\n\nCurrent instructions:\n${current.instructions}\n\nVerification failures to fix:\n${failureSummary}`,
                    timestamp: Date.now(),
                  },
                ],
                tools: [{ name: "repair_capability", description: "Submit repaired capability draft.", parameters: REPAIR_SCHEMA }],
              },
              { reasoning: choice.thinking === "off" ? undefined : choice.thinking, signal: context.abortSignal },
            );
            const rCall = rReply.content.find((b) => b.type === "toolCall" && b.name === "repair_capability") as { arguments?: { description?: unknown; instructions?: unknown } } | undefined;
            if (rCall?.arguments && typeof rCall.arguments.instructions === "string" && rCall.arguments.instructions.trim().length >= 80) {
              repaired = {
                description: typeof rCall.arguments.description === "string" && rCall.arguments.description.trim().length >= 10 ? rCall.arguments.description.trim() : current.description,
                instructions: rCall.arguments.instructions.trim().slice(0, INSTRUCTIONS_LIMIT),
              };
            }
          } catch (error) {
            log.warn("distill auto-repair call failed", errorFields(error));
          }

          if (repaired) {
            try {
              if (!await stillCurrent()) return void (await runtime.commit(() => finishedVerification, context));
              const nextInput: VerifyInput = { ...current, ...repaired };
              const record: JsonObject = { distilled: true, conversation: conversationKey(runtime.conversationId), title: current.conversationTitle, samples: nextInput.samples, round: round + 1 };
              let nextProposalId = current.proposalId;
              if (current.kind === "skill") {
                const placement = current.mode === "new" && current.mountOn?.length ? { nodes: current.mountOn, reason: current.rationale.slice(0, 300) } : undefined;
                const proposed = await engine.proposeBuild({
                  build_id: `${current.buildId}-r${round + 1}`,
                  asset_id: current.assetId,
                  asset: { kind: "skill", name: current.name, scope: nextInput.description, content: { instructions: nextInput.instructions } },
                  record,
                  rationale: current.rationale,
                  parent_version: current.parentVersion,
                  ...(placement ? { placement } : {}),
                  supersedes: current.proposalId,
                });
                nextProposalId = proposed.proposal_id;
              } else {
                const spec = current.agentSpec!;
                const basis = spec.basis;
                const { asset, playbook, role } = await roster.buildPayload({
                  name: current.name,
                  role: { owns: spec.owns, notOwns: spec.notOwns },
                  instructions: nextInput.instructions,
                  capabilities: spec.capabilities,
                  card: { summary: nextInput.description, tags: spec.tags },
                  samples: nextInput.samples,
                }, current.assetId, current.parentVersion, { inheritModel: true });
                const proposed = await engine.proposeBuild({
                  build_id: `${current.buildId}-r${round + 1}`,
                  asset_id: current.assetId,
                  asset,
                  playbook,
                  role,
                  basis,
                  mounts: spec.mounts,
                  ...(spec.mounts_remove?.length ? { mounts_remove: spec.mounts_remove } : {}),
                  record,
                  rationale: current.rationale,
                  parent_version: current.parentVersion,
                  supersedes: current.proposalId,
                });
                nextProposalId = proposed.proposal_id;
              }
              nextInput.proposalId = nextProposalId;
              await runtime.commit(async (tx) => {
                const item = verificationItem(await tx.doc(DistillDoc, runtime.conversationId), current, Number(task.id));
                if (!item) return finishedVerification;
                item.proposalId = nextProposalId;
                item.summary = nextInput.description;
                item.status = "repairing";
                item.round = round + 1;
                item.trials = plain(trials);
                item.updatedAt = Date.now();
                return { status: "running" as const, checkpoint: { phase: "smoke" as const, round: round + 1, current: nextInput } };
              }, context);
              return;
            } catch (error) {
              log.warn("distill repair proposal submission failed", errorFields(error));
            }
          }
        }

        // The failed reviewed candidate stays out of the ready queue.
        await runtime.commit(async (tx) => {
          const item = verificationItem(await tx.doc(DistillDoc, runtime.conversationId), current, Number(task.id));
          if (!item) return finishedVerification;
          item.status = "not_offered";
          item.round = round;
          item.trials = plain(trials);
          item.reviewPassed = false;
          item.updatedAt = Date.now();
          return { status: "terminal" as const, outcome: { status: "completed" as const, result: { passed: false, proposalId: current.proposalId } } };
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  async function enqueueVerification(tx: Tx, owner: ConversationId, current: VerifyInput) {
    const doc = await tx.doc(DistillDoc, owner);
    const now = Date.now();
    const task = await tx.createTask(VerifyCapability, current, { ownership: { kind: "conversation" }, conversationId: owner, background: true });
    doc.items[current.buildId] = {
      buildId: current.buildId, proposalId: current.proposalId, assetId: current.assetId,
      kind: current.kind, mode: current.mode, name: current.name, summary: current.description,
      rationale: current.rationale, status: "verifying", round: 0,
      maxRounds: current.manualEdit ? 0 : MAX_REPAIR_ROUNDS, taskId: Number(task),
      createdAt: doc.items[current.buildId]?.createdAt ?? now, updatedAt: now,
    };
  }

  const PrepareCapabilityEdit = defineTask<PrepareEdit, { phase: "prepare" }, { proposal_id: string } | { error: string }>({
    name: "raqs.prepare-capability-edit",
    version: 1,
    initial: () => ({ phase: "prepare" }),
    phases: {
      prepare: async (task, runtime, context) => {
        const { current, replacement } = task.input;
        let proposed;
        try {
          proposed = await engine.proposeBuild(replacement);
        } catch (error) {
          context.abortSignal?.throwIfAborted();
          const message = error instanceof Error ? error.message : String(error);
          await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: { error: message } } }), context);
          return;
        }
        await runtime.commit(async tx => {
          const doc = await tx.doc(DistillDoc, runtime.conversationId);
          const existing = doc.items[current.buildId];
          if (proposed.state === "draft" && (!existing || existing.proposalId === current.proposalId)) {
            await enqueueVerification(tx, runtime.conversationId, { ...current, proposalId: proposed.proposal_id });
          }
          return { status: "terminal", outcome: { status: "completed", result: { proposal_id: proposed.proposal_id } } };
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  async function editProposal(proposal: ProposalItem, patch: { name: string; scope: string; instructions?: string; role?: ProposalItem["role"] }) {
    const harness = deps.harness()!;
    const kind = proposal.asset.kind;
    const agent = kind === "agent";
    const playbook = kind === "playbook";
    const body = proposal.asset.content as JsonObject;
    const from = proposal.learned_from?.[0];
    const source = from && conversationId(from.conversation);
    const owner = source && await harness.conversation(source, BG) ? source : (await harness.root(BG)).id;
    const record = await harness.snapshot(DistillDoc, owner, BG);
    const oldItem = Object.values(record?.items ?? {}).find(item => item.proposalId === proposal.id);
    const actor = playbook ? await roster.resolve(proposal.asset_id.replace(/^playbook-/, "")) : undefined;
    if (playbook && !actor) throw new RequestError("Open this Playbook's owning Agent to validate working instructions against its assembly");
    let samples = agent && Array.isArray(body.samples) ? body.samples : actor?.definition.samples;
    if (!samples?.length) {
      const evidence = (await engine.proposalEvidence(proposal.id)).find(item => item.kind === "build" && !item.shortened);
      if (evidence) {
        const build = JSON.parse(evidence.content) as { samples?: JsonObject[] | string[] };
        if (Array.isArray(build.samples)) samples = build.samples;
      }
    }
    const trials = (samples ?? []).filter((task): task is string => typeof task === "string" && task.trim().length > 0);
    if (!trials.length) throw new RequestError("This candidate has no verified trial tasks. Edit it in its authoring flow with a concrete test case.");
    const instructions = patch.instructions ?? (agent ? proposal.playbook : typeof body.instructions === "string" ? body.instructions : undefined);
    if (!instructions) throw new RequestError("The edited capability needs working instructions for its sandbox trial");
    const basis = agent ? proposal.build_basis ?? await engine.buildBasis(proposal.asset_id) : undefined;
    const trialBasis = actor ? await engine.buildBasis(actor.id) : basis;
    const role = (agent ? patch.role ?? proposal.role ?? basis?.node?.role : actor?.definition.role) as { owns: string[]; notOwns: string[] } | undefined;
    const placed = agent ? proposal.build_mounts ?? proposal.placement?.mounts : undefined;
    const mounts = placed ? (await roster.mounts(placed)).map(card => card.ref) : (trialBasis?.skills ?? []).filter(card => card.sources?.includes("direct")).map(card => card.ref);
    const removals = agent && proposal.build_mounts_remove?.length ? { mounts_remove: proposal.build_mounts_remove } : {};
    const card = body.card as { tags?: string[] } | undefined;
    const capabilities = agent && Array.isArray(body.capabilities) ? body.capabilities as Capability[] : actor?.definition.capabilities ?? [];
    const description = patch.scope;
    const asset: JsonObject = {
      kind, name: patch.name, scope: description,
      content: agent ? { ...body, card: { ...card, summary: description } } : { ...body, instructions },
    };
    const buildId = `build-edit-${createHash("sha256").update(JSON.stringify([proposal.id, asset, instructions, role ?? null, mounts, trials, ...(removals.mounts_remove ? [removals] : [])])).digest("hex").slice(0, 24)}`;
    const replacement: PrepareEdit["replacement"] = {
      build_id: buildId, asset_id: proposal.asset_id, asset, supersedes: proposal.id,
      record: { editedFrom: proposal.id, title: from?.title ?? patch.name, samples: trials, ...(source ? { conversation: String(source) } : {}) },
      rationale: proposal.rationale, parent_version: proposal.parent_version,
      ...(agent ? { playbook: instructions, basis: basis!, mounts, ...removals, ...(role ? { role } : {}) } : {}),
      ...(proposal.placement ? { placement: proposal.placement as unknown as JsonObject } : {}),
    };
    const current: VerifyInput = {
      buildId: oldItem?.buildId ?? buildId, proposalId: proposal.id, assetId: proposal.asset_id,
      kind: agent || playbook ? "agent" : "skill", mode: proposal.parent_version ? "update" : "new",
      parentVersion: proposal.parent_version, name: actor?.definition.name ?? patch.name, description, instructions,
      rationale: proposal.rationale, samples: trials, conversationTitle: from?.title ?? patch.name, manualEdit: true,
      ...(trialBasis ? { agentSpec: { owns: role?.owns ?? [description], notOwns: role?.notOwns ?? ["Work outside this scope"], capabilities, mounts, ...removals, tags: card?.tags ?? [], basis: trialBasis } } : {}),
    };
    const task = await harness.commit(async tx => {
      let cursor;
      do {
        const tasks = await tx.scanTasks({ conversationId: owner, kind: PrepareCapabilityEdit.definition.name, order: "descending" }, 100, cursor);
        const prior = tasks.items.find(item => (item.input as PrepareEdit).replacement.build_id === buildId && item.state.status !== "terminal");
        if (prior) return prior.id as TaskId<{ proposal_id: string } | { error: string }>;
        cursor = tasks.next;
      } while (cursor);
      return tx.createTask(PrepareCapabilityEdit, { current, replacement }, { ownership: { kind: "conversation" }, conversationId: owner, background: true });
    }, BG);
    const settled = await harness.waitForTask(task, BG);
    const outcome = settled.state.outcome;
    if (outcome?.status !== "completed") throw new RequestError("The edit could not be queued for verification");
    if ("error" in outcome.result) throw new RequestError(outcome.result.error);
    return outcome.result;
  }

  const proposeTool = defineTool({
    name: "capability_propose",
    description:
      "Propose, create or add a reusable skill or a new specialist agent (team member / role) for the user's organization from this conversation, verified in a sandbox for one-click adoption. " +
      "Skill-first rule: default to kind 'skill' for procedures, checklists, conventions and verification rules. Choose kind 'agent' ONLY when the work requires isolated context (long-document reading), restricted capabilities (such as a read-only data check or audit specialist), a dedicated model, or when the user explicitly asks for an agent/specialist/member. " +
      "When updating an Agent, omit owns, not_owns and capabilities unless the user wants to change those fields. Leave them out when the user asks to preserve the existing scope, including in a Playbook or mount edit. " +
      "Never put single-run artifact handles (art-..., run-..., study-...) or workspace paths inside instructions; write general, second-person instructions and 1 to 3 self-contained sample tasks.",
    parameters: Type.Object({
      kind: Type.Union([Type.Literal("skill"), Type.Literal("agent")], { description: "Default 'skill'; use 'agent' only for isolated context, restricted permissions, dedicated model, or explicit user request" }),
      mode: Type.Optional(Type.Union([Type.Literal("new"), Type.Literal("update")])),
      target_id: Type.Optional(Type.String({ description: "Existing skill-... or agent-... id when mode is 'update'" })),
      name: Type.String({ minLength: 2, maxLength: 40, description: "Clear title-case name, e.g. 'Footnote Cost Audit' or 'Broker Hypothesis Auditor'" }),
      description: Type.String({ minLength: 10, maxLength: 300, description: "One sentence: what it produces and when to use it" }),
      instructions: Type.String({ minLength: 80, maxLength: INSTRUCTIONS_LIMIT, description: "Reusable working instructions in the second person (SKILL.md body or Agent Playbook)" }),
      rationale: Type.String({ minLength: 10, maxLength: 2000, description: "Plain-language summary for the user: what evolved from this conversation and what effect it has" }),
      samples: Type.Array(Type.String({ minLength: 15, maxLength: 2000 }), { minItems: 1, maxItems: 3, description: "1 to 3 unsolved requests with available inputs. Refer to existing engine artifacts by exact ref and name mounted Skills separately from any Plugin that provides them. These samples stay fixed across repair." }),
      mount_on: Type.Optional(Type.Array(Type.String(), { maxItems: 10, description: "For a new skill: agent ids to mount it on (defaults to research-assistant)" })),
      owns: Type.Optional(Type.Array(Type.String(), { maxItems: 6, description: "For an Agent: its responsibilities. Omit on update to keep the exact existing responsibilities." })),
      not_owns: Type.Optional(Type.Array(Type.String(), { maxItems: 6, description: "For an Agent: duties it leaves to others. Omit on update to keep the exact existing boundaries." })),
      capabilities: Type.Optional(Type.Array(Type.String(), { description: `For kind 'agent': subset of ${CAPABILITIES.join(", ")}` })),
      mounts: Type.Optional(Type.Array(Type.String(), { description: "For kind 'agent': adopted Skill identities or exact refs, and exact installed Plugin refs. Omit to retain current mounts." })),
      mounts_remove: Type.Optional(Type.Array(Type.String(), { maxItems: 400, description: "When updating an Agent, exact IDs of existing mounts to detach, including Plugins." })),
      tags: Type.Optional(Type.Array(Type.String(), { maxItems: 6 })),
    }),
    execute: async (args, api, context) => {
      const [binding, unitInfo, conversations] = await Promise.all([
        api.snapshot(BindingDoc, api.conversationId, context),
        api.snapshot(UnitInfoDoc, api.conversationId, context),
        api.snapshot(ConversationsDoc, context),
      ]);
      if (binding?.trial || unitInfo?.name) throw new RequestError("Capabilities are proposed from the user's conversation, not inside a background unit or sandbox trial");

      const mode = args.mode ?? (args.target_id ? "update" : "new");
      if (args.mounts_remove?.length && (args.kind !== "agent" || mode !== "update")) throw new RequestError("Detach mounts only when updating their existing Agent");
      const buildId = `build-distill-${randomUUID().slice(0, 12)}`;
      const convKey = conversationKey(api.conversationId);
      const convTitle = conversations?.items[convKey]?.title ?? "Conversation";
      const name = args.name.trim();
      const description = args.description.trim();
      const instructions = args.instructions.trim();
      const rationale = args.rationale.trim();
      const samples = args.samples.map((s) => s.trim()).filter(Boolean);
      if (!samples.length) throw new RequestError("Give 1 to 3 self-contained sample tasks so the platform can verify the capability in a sandbox");

      let assetId: string;
      let parentVersion: string | null = null;
      let proposalId: string;
      let verifyInput: VerifyInput;

      if (args.kind === "skill") {
        if (mode === "update") {
          if (!args.target_id) throw new RequestError("Name target_id of the existing skill to update");
          const history = await engine.assetHistory(args.target_id).catch(() => undefined);
          if (!history?.active) throw new RequestError(`No active skill ${args.target_id} found to update`);
          assetId = args.target_id;
          parentVersion = history.active;
        } else {
          const baseId = `skill-${slugify(name)}`;
          const existing = await engine.assetHistory(baseId).catch(() => undefined);
          assetId = existing?.active ? `${baseId}-${randomUUID().slice(0, 6)}` : baseId;
        }
        const mountOn = args.mount_on?.length ? args.mount_on : [ROOT];
        const placement = mode === "new" ? { nodes: mountOn, reason: rationale.slice(0, 300) } : undefined;
        const proposed = await engine.proposeBuild({
          build_id: buildId,
          asset_id: assetId,
          asset: { kind: "skill", name, scope: description, content: { instructions } },
          record: { distilled: true, conversation: convKey, title: convTitle, samples },
          rationale,
          parent_version: parentVersion,
          ...(placement ? { placement } : {}),
        });
        proposalId = proposed.proposal_id;
        verifyInput = {
          buildId,
          proposalId,
          assetId,
          kind: "skill",
          mode,
          parentVersion,
          name,
          description,
          instructions,
          rationale,
          samples,
          conversationTitle: convTitle,
          mountOn,
        };
      } else {
        const agentSamples = samples.length >= 2 ? samples : [...samples, `Apply ${name} to a second bounded check within its scope.`];
        const currentRoster = await roster.list();

        let existing: AgentDefinition | undefined;
        if (mode === "update") {
          if (!args.target_id) throw new RequestError("Name target_id of the existing agent to update");
          const target = await roster.resolve(args.target_id);
          if (!target) throw new RequestError(`No active agent ${args.target_id} on the roster`);
          assetId = target.id;
          existing = target.definition;
        } else {
          assetId = agentId(name);
        }

        const owns = (args.owns ?? existing?.role.owns ?? [description]).map((s) => s.trim()).filter(Boolean);
        const notOwns = (args.not_owns ?? existing?.role.notOwns ?? ["Work outside this specialist scope"]).map((s) => s.trim()).filter(Boolean);
        const capabilities = (args.capabilities ?? existing?.capabilities ?? ["read_research", "read_files"]).filter((c): c is Capability => (CAPABILITIES as readonly string[]).includes(c));
        const checked = checkDefinition(
          {
            name,
            role: { owns, notOwns },
            instructions,
            capabilities,
            card: { summary: description, tags: (args.tags ?? existing?.card.tags ?? []).slice(0, 6) },
            samples: agentSamples,
          },
          currentRoster,
          mode === "update" ? assetId : undefined,
        );
        const basis = await engine.buildBasis(assetId);
        const removed = args.mounts_remove?.slice().sort() ?? [];
        const removals = removed.length ? { mounts_remove: removed } : {};
        const mountItems = await roster.mounts(args.mounts ?? (basis.skills ?? []).filter(card => card.sources?.includes("direct") && !removed.includes(card.id)).map(card => card.ref));
        const pinnedMounts = mountItems.map((item) => item.ref);
        if (mode === "new" && basis.agent !== null) throw new RequestError(`An agent named ${name} already exists; use mode 'update' with target_id ${assetId} or choose a distinct name`);
        parentVersion = basis.agent;
        const { asset, playbook, role } = await roster.buildPayload(checked, assetId, parentVersion, { inheritModel: true });
        const proposed = await engine.proposeBuild({
          build_id: buildId,
          asset_id: assetId,
          asset,
          playbook,
          role,
          basis,
          mounts: pinnedMounts,
          ...removals,
          record: { distilled: true, conversation: convKey, title: convTitle, samples: agentSamples },
          rationale,
          parent_version: parentVersion,
        });
        proposalId = proposed.proposal_id;
        verifyInput = {
          buildId,
          proposalId,
          assetId,
          kind: "agent",
          mode,
          parentVersion,
          name: checked.name,
          description: checked.card.summary,
          instructions: checked.instructions,
          rationale,
          samples: agentSamples,
          conversationTitle: convTitle,
          agentSpec: {
            owns: checked.role.owns,
            notOwns: checked.role.notOwns,
            capabilities: checked.capabilities,
            mounts: pinnedMounts,
            ...removals,
            tags: checked.card.tags,
            basis,
          },
        };
      }

      await api.commit(tx => enqueueVerification(tx, api.conversationId, verifyInput), context);

      return {
        output: [
          {
            type: "text" as const,
            text: `Proposed ${args.kind} "${name}" (${proposalId}). Sandbox verification is running in the background and the live card in this conversation (and on the Agents page) will offer one-click Adopt as soon as trials pass.`,
          },
        ],
        details: { buildId, proposalId, assetId, kind: args.kind, mode, name, summary: description },
      };
    },
  });

  const extension = defineExtension({
    name: "distill",
    tools: [proposeTool],
    tasks: [VerifyCapability, PrepareCapabilityEdit],
  });

  return { extension, VerifyCapability, editProposal };
}

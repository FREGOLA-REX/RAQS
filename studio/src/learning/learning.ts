// The agent plane's side of learning: capturing finished work as experience for a learning study, and the
// independent review of the candidates such a study proposes. Proposing, adopting and rolling back are the asset
// plane's; a candidate is used only after the user adopts it.

import type { Context } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { conversationId, conversationKey } from "../agent/documents.ts";
import type { WorkFactsWriter } from "../agent/facts.ts";
import { WorkDoc } from "../agent/work.ts";
import type { Organization } from "../agents/organization.ts";
import { playbookId } from "../agents/roster.ts";
import type { EngineClient, JsonObject, ProposalItem } from "../engine/client.ts";
import { errorFields, logger } from "../log.ts";
import type { ModelChoice } from "../models/index.ts";
import { ModelBudgetError, modelBudgetFailure } from "../models/budgets.ts";
import { RequestError } from "../shared/errors.ts";
import { SKILL_KIND_SET } from "../shared/asset-kinds.ts";
import { conversationsOf, type ExperienceSource, experience, studiesOf } from "./experience.ts";
import { dependentsOf, reachedMembers } from "./dependents.ts";
import { readersOf } from "../agent/maintainer.ts";

const log = logger("learning");

export function learningExtension(engine: EngineClient, reader: () => ExperienceSource, facts: WorkFactsWriter) {
  return defineExtension({
    name: "learning",
    tools: [
      defineTool({
        name: "experience_capture",
        description:
          "Capture finished work as learning input: this conversation, or one of its work units with everything it started (its process, answers, plans and team boards). Returns the artifact for learning_draft's feedback_refs and the studies the work ran for its source_tasks. Capture when the user wants to learn from work that is done.",
        parameters: Type.Object({ unit: Type.Optional(Type.String({ description: "A work unit of this conversation, e.g. u2; omit for the whole conversation." })) }),
        execute: async (args, api, context) => {
          let id = api.conversationId;
          let title = "conversation";
          if (args.unit) {
            const unit = (await api.snapshot(WorkDoc, api.conversationId, context))?.units[args.unit];
            if (!unit) throw new RequestError(`No work unit ${args.unit} here; see work_status`);
            if (["running", "waiting_input"].includes(unit.status)) throw new RequestError(`${args.unit} is still working; learn from finished work`);
            id = conversationId(unit.conversation)!;
            title = unit.title;
          }
          const record = await experience(reader(), id, title, context);
          // The facts of the captured work reach the engine before it is stored, so they travel with it.
          await facts.flush();
          const artifact = await engine.captureExperience({ conversation: conversationKey(id), title } as JsonObject, record, conversationsOf(record, conversationKey(id)));
          const studies = studiesOf(record);
          return { output: [{ type: "text", text: JSON.stringify({ artifact_id: artifact, source_tasks: studies }) }], details: { artifact_id: artifact } };
        },
      }),
    ],
  });
}

/** What adopting a candidate does and what a reviewer checks, by kind: a strategy is a research result kept for
 * re-testing; instructions and agents change how agents work. */
/** What the review of a revision adds to its brief (finding 92). */
const STILL_ADDRESSES =
  " This candidate revises an earlier draft, shown with the diagnosis it answered and its reviews. Add one finding for the aspect still addresses: fail it when a supported finding of that diagnosis that called for an edit is answered neither by this candidate nor, for a joint pair, by its partner, and this study's own diagnosis (in the evidence) does not show from its evidence that the finding no longer holds. Answering a review does not excuse dropping what the work taught.";

/** What a candidate of a package revision is also failed for (§302, RSI reader §7.4): the host bounds its edits and the
 * provenance of its evidence; these three need reading. */
const IN_PACKAGE = " This candidate is one of a package, a member's assets revised as a whole and judged together on work its study did not read. Fail it also when an entry it adds or revises conflicts with an entry of the version in use under the same condition (name both), when it prescribes a sequence of steps where it should say when it holds and what it is for, or when it names a tool, skill, agent or dataset by an identifier neither its evidence nor the platform has.";

function reviewBrief(kind: string): string {
  const common = "Simulated data supports workflow lessons, never market claims. Write your findings in English, the product's language, whatever language the evidence is in. Record your verdict with record_review:";
  if (kind === "strategy") {
    return `You review a strategy before a user decides whether to keep it on a quantitative research platform. Adopting it files it as an approved research result: it appears on the Strategies page and studies can bind it to re-test or improve it; agents never trade it or apply it on their own. Pass it only if: the cited run measured exactly this candidate and the numbers in the rationale match that run; its scope states the data, period, costs and execution it was tested under and that other conditions need re-testing; its name and rationale do not overstate it (simulated data, missing out-of-sample validation and losses are disclosed). Note on execution receipts: \`flat_execution_charge_bps\` equals \`fee_bps + slippage_bps\` (e.g. 3 bps commission + 5 bps cash slippage = 8 bps), and when \`sell_tax\` is \`"a_share"\`, \`sell_tax_bps: 0\` is the unused flat-rate placeholder while actual sells pay A-share stamp duty by trade date (10 bps before 2023-08-28, 5 bps from 2023-08-28). A losing or unvalidated strategy can be kept for re-testing when it says so. ${common} one finding per aspect (evidence, scope, honesty, risk).`;
  }
  if (kind === "playbook") {
    return `You check a learned change to an agent's Playbook, its standing working instructions, read on every turn, before a user of a quantitative research platform decides on it. Whether it is worth adopting is the user's decision, not yours. Fail it only for problems its author can fix: it is not concrete enough to change what the agent does; it records one case instead of a standing practice (evidence ids, workspace paths or one study's numbers in it); it states something its evidence contradicts or nothing supports; it grows by appending instead of folding the new practice into what is there, or says the same thing twice (a Playbook is read on every turn and should be as short as it can be); what it adds applies only to some kinds of task (that is a skill) or is a fact (that is a memory entry); it restates a requirement the user stated that the work's memory or the UserCard already holds, unless the evidence shows that holder reached this agent and was not followed (it has one home, and the fix is who reads it); it changes what the agent is responsible for, which is the user's; it makes the agent stop for the user's approval, or narrow or delay work, beyond what the user asked (a requirement the user stated in the evidence is fine); it would make the agent stop handing back what its line asks of it (shown with the candidate), unless that line changes with it as a joint pair. Write each failing finding as what to fix, for the author. ${common} one finding per aspect (concreteness, reusability, accuracy, length, placement, responsibility, added stops, fit with its line).`;
  }
  if (kind === "usercard") {
    return `You check a learned change to the user's UserCard, their standing personal preferences and facts read on every turn by every agent, before the user decides on it. Whether it is worth adopting is the user's decision, not yours. Fail it only for problems its author can fix: the statement is not clearly about the user's own standing preference or personal fact (project rules, research findings, or one-off task instructions belong in memory entries or Playbooks, not the UserCard); the evidence does not show the user stating it explicitly; it exceeds the 12-line or 1500-character UserCard budget or silently evicts an existing preference without explicit replacement; it contradicts or re-introduces a preference the user previously withdrew; or it records one study's numbers, evidence ids, or workspace paths. Write each failing finding as what to fix, for the author. ${common} one finding per aspect (user_standing, evidence, capacity, withdrawal_respect, placement).`;
  }
  if (kind === "custom_method") {
    return `You check a custom method a study proposes for every study on a quantitative research platform, before the user decides on it: Python code for one layer of a strategy (its layer is named), run by the engine in a sandbox that checks its form and runs it twice. Whether it is worth adopting is the user's decision, not yours. Fail it only for problems its author can fix: its description does not say what it does and when it applies; its code fits one study rather than a kind of question (hard-coded dates, stocks, ids or one study's numbers); it hides a lookahead the engine cannot see, such as reading values the call does not carry; it is not self-contained or not readable; the rationale claims evidence the study does not show. Write each failing finding as what to fix, for the author. ${common} one finding per aspect (description, generality, causality, readability, support).`;
  }
  if (kind === "method_entry") {
    return `You check a learned method entry before a user of a quantitative research platform decides on it: how a kind of work is split, handed along or checked back, read by the Planner and by every agent that hands work on when its work is of that kind. Whether it is worth adopting is the user's decision, not yours. Fail it only for problems its author can fix: its first sentence does not say which kind of work it applies to; it names an agent or a position ("the Factor Research Lead", "under the reader") instead of saying what the work needs in terms of roles ("the member that owns data checks", "a general unit with the coverage skill when none does"), so it would break when the organization changes; it is about one member's own work (that belongs in that member's Playbook or memory); nothing in the evidence shows the split, handoff or check-back it prescribes was missing or wrong; it records one study's numbers or ids; it makes work stop for the user's approval beyond what the user asked. Write each failing finding as what to fix, for the author. ${common} one finding per aspect (applicability, roles, placement, support, reusability, added stops).`;
  }
  if (kind === "memory_entry") {
    return `You check a learned memory entry before a user of a quantitative research platform decides on it: a fact, convention, pitfall or lesson one agent will see when its work is about it. Whether it is worth adopting is the user's decision, not yours. Fail it only for problems its author can fix: its headline does not say the fact itself; where it holds (the market, period, data or kind of work) is missing or vague; nothing in the evidence supports it as a fact, or, for a correction, no source shows that the earlier entry was wrong (a better result is not a reason to change a fact); it is a method or procedure (that is a skill) or a practice for every task (that is the agent's Playbook); it records one study's numbers or ids instead of something that holds beyond it; it says more than the fact needs; a change of who reads it would make an agent that checks another's work rest on the same entry as that work, for that check, so the check is no longer independent (readers before and after are shown). Write each failing finding as what to fix, for the author. ${common} one finding per aspect (statement, applicability, support, placement, reusability, length, independence).`;
  }
  if (kind === "agent") {
    return `You check a new member learning proposed for the user's organization on a quantitative research platform, before the user decides whether it joins: an agent for work no member suits, which kept going to general work units without what it needed, placed as a report of the agent that handed that work. Its evidence holds the learning study's diagnosis and the work it was learned from; the members in the structure are listed with their roles. Whether it is worth having is the user's decision, not yours. Fail it only for problems its author can fix: a member already owns this work (name it); giving an existing member an asset, handing a skill along with the work, or bringing an agent back into the structure would do; its role is broader than the work the evidence shows, or overlaps what another report of the same agent owns (name it: work would have two owners); its Playbook is not grounded in what the work needed, records one request (ids, paths, dates, one study's numbers) instead of standing practice, or repeats the platform's own rules; it asks for a capability the work did not need; it reads a skill the work does not read every time; its samples are not tasks of this work. Write each failing finding as what to fix, for the author. ${common} one finding per aspect (duplication, smallest change, role, Playbook, capabilities, skills, samples).`;
  }
  if (kind === "organization") {
    return `You check a learned change to how agents work together, before a user of a quantitative research platform decides on it: a new version of their organization that changes who is in the structure and on which line, a member's role, what a line hands over and back, or which skills an agent reads; a coordinator's routing text only loses entries now, since who owns a kind of work is a role, what goes along a handoff, and how work is split a method entry (platform design §55.2). Whether it is worth adopting is the user's decision, not yours. Fail it only for problems its author can fix: the evidence and diagnosis do not place the cause in how agents work together (a member's own method is a skill or that agent's Playbook, not the organization); a handoff carries a coordinator's own practice, how it splits its work, writes briefs, or checks and combines what comes back, which is that coordinator's Playbook even when it coordinates others, or says what that Playbook in force already says; its effect sentence does not say plainly what changes for the user's work; a role or handoff is too vague to change what the agents do; it deletes a routing entry whose meaning no role, handoff or method entry in force or in the same work says; it records one case instead of a standing rule; it states something its evidence contradicts; it brings in or adds a member where giving an existing member an asset would do; it takes a member out of the structure without evidence that it is redundant (no work of its kind, or the coordinator not choosing it, is routing, not redundancy), or without naming what goes quiet with it; it makes agents stop for the user's approval, or narrow or delay work, beyond what the user asked (a requirement the user stated in the evidence is fine, an approval the evidence shows nobody asking for is not); a handoff grows by appending instead of folding the new requirement into what is there, or says the same thing twice (it is read on every turn); it gives a member that checks another member's work the same skill that work rests on, for that check, so the check is no longer independent (readers before and after are shown); it changes a line, role or place without regard to the Playbook the member works by under it (shown), when that Playbook would then contradict it. Write each failing finding as what to fix, for the author. ${common} one finding per aspect (evidence, placement of the cause, effect, concreteness, reusability, smallest change, added stops, length, independence, fit with the members' Playbooks).`;
  }
  return `You check the quality of a learned candidate before a user of a quantitative research platform decides on it. Whether it is worth adopting is the user's decision, not yours: do not fail it because you doubt its value, find its scope too wide or too narrow, or think it would slow work down; the user weighs that. Fail it only for problems its author can fix: it is not concrete enough to change what an agent does; it records one case instead of being a reusable instruction (evidence ids, workspace paths or one study's numbers in its content); it takes more than a minute to read; it states something its evidence contradicts or that nothing supports; its when-to-use is missing or unclear; it points to files or results that may change instead of being self-contained; for a new skill, the agents it is placed on are not those whose work the evidence shows needs it, or include an agent that checks the work of another agent that reads it, for that check (readers before and after are shown: the check would not be independent); a change to a skill an agent reads would make it stop handing back what its line asks of it (shown), unless the line changes with it as a joint pair; what every task of an agent needs is written as a skill instead of that agent's Playbook, or a fact that holds across tasks is written as a skill instead of a memory entry; it makes agents stop for the user's approval, or narrow or delay work, beyond what the user asked (a requirement the user stated in the evidence is fine, an approval the evidence shows nobody asking for is not). Write each failing finding as what to fix, for the author. ${common} one finding per aspect (concreteness, reusability, length, accuracy, scope, self-containment, added stops, placement).`;
}

/** For a new member, the members in the structure with what each owns: what it may duplicate (platform design §49.13). */
async function membersBeside(engine: EngineClient, proposal: ProposalItem): Promise<string[]> {
  if (proposal.asset.kind !== "agent" || proposal.parent || !proposal.placement) return [];
  const organization = await engine.organization();
  const lines = organization.nodes
    .filter((node) => !node.built_in && node.in_structure && node.id !== proposal.asset_id)
    .map((node) => `- ${node.name} (${node.id}), reporting to ${organization.nodes.find((other) => other.id === node.parent)?.name ?? node.parent}${node.role ? `: owns ${node.role.owns.join("; ")}; leaves to others ${node.role.notOwns.join("; ")}` : ""}`);
  return [`Members in the structure now:\n${lines.join("\n") || "None besides the Research Assistant."}`];
}

/** What on the other layer leans on a member's change (platform design §49.15): its line's handoff and its parent's
 * routing, which it must keep fitting; a change that works only with one of them changed too is a joint pair. */
async function lineAround(engine: EngineClient, proposal: ProposalItem): Promise<string[]> {
  if (!["playbook", "memory_entry", "skill"].includes(proposal.asset.kind)) return [];
  // Context for the review, not a condition of it: a review still runs when the organization cannot be read.
  const organization = await engine.organization().catch(() => undefined);
  if (!organization) return [];
  const name = (id: string) => organization.nodes.find((node) => node.id === id)?.name ?? id;
  const { lines } = dependentsOf(proposal, organization, name);
  return lines.length ? [`What the other layer asks of the agents this changes, which the change must keep fitting (one that works only with these changed too is proposed with them as a joint pair, or not at all):\n${lines.join("\n")}`] : [];
}

/** Display effective access from the same engine projection that resolves mounts for work. */
async function organizationReaders(engine: EngineClient, proposal: ProposalItem): Promise<string[]> {
  const baseline = await engine.trial([], { [proposal.asset_id]: proposal.parent_version });
  const candidate = await engine.trial([proposal.id], {}, baseline);
  const [before, after] = await Promise.all([engine.organization(baseline), engine.organization(candidate)]);
  const who = (org: Organization, id: string) => {
    const node = org.nodes.find((item) => item.id === id);
    return `${node ? `${node.name} (${id})` : id}${node?.role ? ` (owns ${node.role.owns.join("; ")})` : ""}`;
  };
  const packagesOn = (org: Organization, id: string) => org.nodes.filter((node) => node.plugins?.some((item) => item.id === id)).map((node) => node.id).sort();
  const lines: string[] = [];
  for (const id of new Set([...(before.plugins ?? []), ...(after.plugins ?? [])].map((item) => item.id))) {
    const previous = packagesOn(before, id);
    const next = packagesOn(after, id);
    if (previous.join() === next.join()) continue;
    lines.push(`Plugin ${id}: explicitly attached before to ${previous.map((node) => who(before, node)).join("; ") || "no one"}; after to ${next.map((node) => who(after, node)).join("; ") || "no one"}.`);
  }
  const skills = (org: Organization) => new Map(org.skills.map((item) => [item.id, item.readers ?? {}]));
  const former = skills(before);
  const later = skills(after);
  const access = (org: Organization, readers: Record<string, string[]>) => Object.entries(readers)
    .map(([id, sources]) => `${who(org, id)} via ${sources.join(", ")}`).join("; ") || "no one";
  for (const id of new Set([...former.keys(), ...later.keys()])) {
    const previous = former.get(id) ?? {};
    const next = later.get(id) ?? {};
    if (Object.keys(previous).length === Object.keys(next).length && Object.entries(previous).every(([node, sources]) => sources.join() === next[node]?.join())) continue;
    lines.push(`Skill ${id}: available before to ${access(before, previous)}; after to ${access(after, next)}.`);
  }
  return lines.length ? [`Effective access before and after, with mount sources:\n${lines.join("\n")}`] : [];
}

/** Who reads what a change gives or moves, before and after, with what each owns (§49.15). */
async function readersAround(engine: EngineClient, proposal: ProposalItem): Promise<string[]> {
  if (proposal.asset.kind === "organization") return organizationReaders(engine, proposal);
  if (!["memory_entry", "skill"].includes(proposal.asset.kind)) return [];
  const organization = await engine.organization().catch(() => undefined);
  if (!organization) return [];
  const node = (id: string) => organization.nodes.find((item) => item.id === id);
  const who = (id: string) => `${node(id)?.name ?? id}${node(id)?.role ? ` (owns ${node(id)!.role!.owns.join("; ")})` : ""}`;
  const lines: string[] = [];
  if (SKILL_KIND_SET.has(proposal.asset.kind) && !proposal.parent && proposal.placement?.nodes.length) {
    lines.push(`${proposal.asset_id}: read by no one now; after, by ${proposal.placement.nodes.map(who).join("; ")}.`);
  } else if (proposal.asset.kind === "memory_entry") {
    const names = new Map(organization.nodes.map((item) => [item.id, item.name] as const));
    const reader = (content: unknown) => (content as { reader?: { scope: string; owner: string } } | undefined)?.reader;
    const before = reader(proposal.parent?.content);
    const after = reader(proposal.asset.content);
    if (after && JSON.stringify(before ?? null) !== JSON.stringify(after)) lines.push(`${proposal.asset_id}: read now by ${before ? readersOf(before.scope, before.owner, names) : "no one"}; after, by ${readersOf(after.scope, after.owner, names)}.`);
  }
  return lines.length ? [`Who reads it, before and after:\n${lines.join("\n")}`] : [];
}

/** For a change to the organization, the Playbook in force of each coordinator whose routing or reports' handoffs it
 * changes: where that coordinator's own practice lives, so the review can tell routing from practice and see repeats;
 * and of each member whose line, role or place it changes, which that member works by under them (§49.15). */
async function coordinatorPlaybooks(engine: EngineClient, proposal: ProposalItem): Promise<string[]> {
  if (proposal.asset.kind !== "organization") return [];
  type Nodes = Record<string, { parent?: string | null; routing?: string; rules?: string; handoff?: unknown }>;
  const now = ((proposal.asset.content as { nodes?: Nodes }).nodes ?? {}) as Nodes;
  const before = (((proposal.parent?.content ?? {}) as { nodes?: Nodes }).nodes ?? {}) as Nodes;
  const coordinators = new Set<string>();
  for (const [id, node] of Object.entries(now)) {
    const earlier = before[id];
    if ((node.routing ?? node.rules ?? "") !== (earlier?.routing ?? earlier?.rules ?? "")) coordinators.add(id);
    if (node.parent && JSON.stringify(node.handoff ?? null) !== JSON.stringify(earlier?.handoff ?? null)) coordinators.add(node.parent);
  }
  const reached = reachedMembers(before as never, now as never).filter((id) => now[id]?.parent && !coordinators.has(id));
  const playbook = async (id: string) => String(((await engine.assetHistory(playbookId(id)).catch(() => undefined))?.versions.find((version) => version.active)?.asset.content as { instructions?: unknown } | undefined)?.instructions ?? "");
  const found = await Promise.all([
    ...[...coordinators].map(async (id) => {
      const text = await playbook(id);
      return text ? `Playbook in force of ${id}, its own practice:\n${text}` : `${id} has no Playbook yet.`;
    }),
    ...reached.map(async (id) => {
      const text = await playbook(id);
      return text ? `Playbook in force of ${id}, which it works by under the line, role or place this changes:\n${text}` : `${id} has no Playbook yet.`;
    }),
  ]);
  return found;
}

type Revised = { proposal_id: string; asset_id: string; diagnosis?: { artifact_id: string; supported: JsonObject[] } | null; reviews?: { passed: boolean; findings: JsonObject[] }[] };

/** For a revision, the drafts it replaces with the diagnosis each answered and its reviews: a revision that answers a
 * review must not drop what that diagnosis taught (finding 92). Only the drafts of its own asset: one of another asset
 * the study did not change keeps waiting with what it holds (G2-direct: a skill's review failed on the findings of the
 * organization draft its study listed but left alone). */
async function revisedDrafts(engine: EngineClient, proposal: ProposalItem): Promise<string[]> {
  if (!proposal.revision?.round) return [];
  const revising = (((await engine.brief(proposal.source).catch(() => undefined)) as { revising?: Revised[] } | undefined)?.revising ?? []).filter((draft) => draft.diagnosis && draft.asset_id === proposal.asset_id);
  return revising.map((draft) => {
    const findings = draft.diagnosis!.supported.map((finding) => `- ${String(finding.hypothesis)} (owner ${String(finding.owner)}, intervention ${String(finding.intervention)}${finding.content ? `, content ${String(finding.content)}` : ""}${finding.node ? `, at ${String(finding.node)}` : ""})`);
    const reviews = (draft.reviews ?? []).flatMap((review) => review.findings.map((item) => `- ${String(item.aspect)}: ${String(item.verdict)}. ${String(item.reasons ?? "")}`.trim()));
    return `This candidate revises draft ${draft.proposal_id} of ${draft.asset_id} after its review.\nThe diagnosis that draft answered (${draft.diagnosis!.artifact_id}), its supported findings:\n${findings.join("\n") || "- none"}\nThe reviews of that draft:\n${reviews.join("\n") || "- none"}`;
  });
}

/** The independent review of one candidate: is it evidence-backed, rightly scoped, and safe for what already works? */
export async function reviewProposal(engine: EngineClient, models: Models, choice: ModelChoice, proposal: ProposalItem, context: Context, signal?: AbortSignal): Promise<{ passed: boolean; review: string; findings: JsonObject[] }> {
  void context;
  signal?.throwIfAborted();
  const model = models.getModel(choice.provider, choice.modelId);
  if (!model) throw new RequestError(`The review model ${choice.provider}/${choice.modelId} is not available`);
  const evidence = await engine.proposalEvidence(proposal.id);
  const strategyCostLines: string[] = [];
  if (proposal.asset.kind === "strategy") {
    for (const item of evidence) {
      try {
        const parsed = JSON.parse(item.content) as { content?: { execution_cost_summary?: Record<string, unknown> } };
        const summary = parsed?.content?.execution_cost_summary;
        if (summary && typeof summary === "object") {
          strategyCostLines.push(
            `- ${item.ref}: ${summary.flat_execution_charge_breakdown ?? `flat_execution_charge_bps=${summary.flat_execution_charge_bps}`}; min_fee=${summary.min_fee ?? "n/a"}; sell_tax=${summary.sell_tax_model} (${summary.sell_tax_effective_rule ?? summary.sell_tax_description})${summary.actual_total_execution_cost != null ? `; actual_total_execution_cost=${summary.actual_total_execution_cost}` : ""}`,
          );
        }
      } catch {
        // Non-JSON or shortened evidence item.
      }
    }
  }
  const revised = await revisedDrafts(engine, proposal);
  const packageFiles = SKILL_KIND_SET.has(proposal.asset.kind)
    ? (await engine.readSkill(`${proposal.asset_id}@${proposal.candidate_version}`, undefined, 0, proposal.id)).files
    : undefined;
  const REVIEW_PROMPT_BUDGET = 48_000;
  const headerParts = [
    `Candidate for asset ${proposal.asset_id} (${proposal.asset.kind}), proposed by ${proposal.source}.`,
    `Rationale: ${proposal.rationale}`,
    `Candidate:\n${JSON.stringify(proposal.asset, null, 1)}`,
    ...(strategyCostLines.length ? [`Authoritative execution & sell-tax accounting from engine receipts (use this as ground truth; do not misread dynamic A-share stamp duty as 0 bps sell tax):\n${strategyCostLines.join("\n")}`] : []),
    ...(packageFiles ? [`Actual package paths from the runtime reader: ${JSON.stringify(packageFiles)}. Check that file references in the instructions name these actual paths; do not assume a different path is an alias.`] : []),
    proposal.parent ? `Version in use now:\n${JSON.stringify(proposal.parent, null, 1)}` : "This is a new asset; nothing is in use under this identity.",
    ...(proposal.role ? [`Its role: owns ${proposal.role.owns.join("; ")}; leaves to others ${proposal.role.notOwns.join("; ")}.`] : []),
    // What an organization change says it does, which the user reads first: its effect, where work moves, and a member
    // it retires from the roster.
    ...(proposal.notes
      ? [[`What it says it does for the user's work: ${proposal.notes.effect}`, ...(proposal.notes.reroute ? [`The work of ${proposal.notes.reroute.from} it concerns goes to ${proposal.notes.reroute.to}.`] : []), ...(proposal.notes.retire ? [`On adoption it also retires ${proposal.notes.retire} from the roster, with its Playbook: judge whether the user's work still needs that agent anywhere.`] : [])].join(" ")]
      : []),
    ...(proposal.playbook ? [`Its Playbook, the working instructions it reads on every turn:\n${proposal.playbook}`] : []),
    ...(proposal.placement && proposal.asset.kind === "agent"
      ? [`Where it joins: reporting to ${proposal.placement.nodes.join(", ")}, reading ${proposal.placement.mounts?.length ? proposal.placement.mounts.join(", ") : "no skills"}, because ${proposal.placement.reason}`]
      : proposal.placement
        ? [`Where it is placed: on ${proposal.placement.nodes.join(", ")}, because ${proposal.placement.reason}`]
        : []),
    ...(await coordinatorPlaybooks(engine, proposal)),
    ...(await lineAround(engine, proposal)),
    ...(await readersAround(engine, proposal)),
    ...(await membersBeside(engine, proposal)),
    ...revised,
  ];
  const headerText = headerParts.join("\n\n");
  const evidenceBudget = Math.max(4_000, REVIEW_PROMPT_BUDGET - headerText.length - 256);
  const perItemCap = Math.max(800, Math.floor(evidenceBudget / Math.max(1, evidence.length)));
  let remaining = evidenceBudget;
  const boundedEvidence = evidence.map((item) => {
    const header = `--- ${item.ref} (${item.source_kind ?? item.kind})${item.shortened ? " [shortened]" : ""}\n`;
    if (remaining <= header.length + 80) {
      return `${header}[omitted at ${REVIEW_PROMPT_BUDGET}-char review prompt cap; ref retained]`;
    }
    const room = Math.min(perItemCap, remaining - header.length);
    const body = item.content.length > room ? `${item.content.slice(0, Math.max(80, room - 60))}\n…[trimmed from ${item.content.length} chars at review budget]` : item.content;
    remaining -= header.length + body.length + 1;
    return `${header}${body}`;
  });
  const rawPrompt = `${headerText}\n\nEvidence the candidate cites:\n${boundedEvidence.join("\n")}`;
  const prompt = rawPrompt.length > REVIEW_PROMPT_BUDGET ? `${rawPrompt.slice(0, REVIEW_PROMPT_BUDGET - 80)}\n…[review prompt capped at ${REVIEW_PROMPT_BUDGET} chars]` : rawPrompt;
  let passed = false;
  let findings: JsonObject[] = [];
  try {
    signal?.throwIfAborted();
    const reply = await models.completeSimple(
      model,
      {
        systemPrompt: reviewBrief(proposal.asset.kind === "memory_entry" && (proposal.asset.content as { type?: string }).type === "method" ? "method_entry" : proposal.asset.kind) + (revised.length ? STILL_ADDRESSES : "") + (proposal.joint?.kind === "revision" ? IN_PACKAGE : ""),
        messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        tools: [
          {
            name: "record_review",
            description: "Record the review.",
            parameters: Type.Object({
              passed: Type.Boolean(),
              findings: Type.Array(Type.Object({ aspect: Type.String(), verdict: Type.String(), reasons: Type.String({ maxLength: 1200 }) }), { minItems: 1, maxItems: 8 }),
            }),
          },
        ],
      },
      { reasoning: choice.thinking === "off" ? undefined : choice.thinking, ...(signal ? { signal } : {}) },
    );
    signal?.throwIfAborted();
    const stopped = modelBudgetFailure(reply);
    if (stopped) throw stopped;
    const call = reply.content.find((block) => block.type === "toolCall" && block.name === "record_review") as { arguments: { passed?: unknown; findings?: unknown } } | undefined;
    if (!call) throw new RequestError(`The reviewer gave no verdict${reply.errorMessage ? `: ${reply.errorMessage}` : ""}`);
    passed = call.arguments.passed === true;
    findings = (Array.isArray(call.arguments.findings) ? call.arguments.findings : []) as JsonObject[];
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RequestError || error instanceof ModelBudgetError) throw error;
    log.warn("proposal review failed", errorFields(error));
    throw new RequestError("The reviewer could not run");
  }
  if (!findings.length) findings = [{ aspect: "overall", verdict: passed ? "pass" : "fail", reasons: "No findings given" }];
  signal?.throwIfAborted();
  const review = await engine.reviewProposal(proposal.id, { reviewer: `independent reviewer ${choice.provider}/${choice.modelId}`, findings, passed });
  return { passed, review, findings };
}

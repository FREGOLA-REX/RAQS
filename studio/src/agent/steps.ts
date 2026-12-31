// One check of a plan's steps against the conversation that will hold the plan: who may do each step, and what can go
// along with it. plan_set and the Planner's plan_propose both make it, so a plan the Planner hands in is never refused
// by its caller afterwards, and plan_set refuses a doer the caller may not start (C1 r52, findings 126 and 127).

import type { Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader } from "@earendil-works/pi-durable";
import { BUILDER, type DispatchTarget, dispatchableTargets, type GatedTarget, type MountCard, type NodeView, ROOT } from "../agents/organization.ts";
import { EngineError, type EngineClient } from "../engine/client.ts";
import { TOPOLOGIES } from "../team/team.ts";
import { type Binding, BindingDoc, conversationId } from "./documents.ts";
import { scopesOf } from "./memory.ts";
import type { StepInput } from "./plan.ts";
import { dedupeMountRefs } from "./skills.ts";
import { UnitInfoDoc, WorkDoc } from "./work.ts";

/** What a plan's owner may hand work to: its authorized dispatch targets (direct reports plus ROOT cross-layer
 * specialists), the team topologies it may start (none for a general unit, which starts no teams), whether it runs
 * studies, and the skills it reads, which may go along with a step. */
export type Position = {
  caller: string;
  reports: string[];
  directReports?: string[];
  dispatchTargets?: DispatchTarget[];
  gatedTargets?: GatedTarget[];
  skills: string[];
  topologies: string[];
  studies: boolean;
};

export type StepCheckDependencies = {
  engine: EngineClient;
  /** What an agent may do: its capabilities, or undefined for the Research Assistant, who may do everything. */
  capabilities(node: string): Promise<readonly string[] | undefined>;
  /** Resolve an agent name or qualified plugin name ("plugin:agent") to its canonical roster id. */
  resolveAgent?(ref: string): Promise<string | undefined>;
};

/** The position of the conversation `conversation`, with what it is read from. */
export async function positionOf(deps: StepCheckDependencies, read: DocumentReader, conversation: ConversationId, context: Context): Promise<{ position: Position; binding: Binding | undefined; node: NodeView; skills: MountCard[]; general: boolean }> {
  const binding = await read.snapshot(BindingDoc, conversation, context);
  const caller = binding?.node ?? ROOT;
  // A trial plans against the organization its configuration holds (§304).
  const [node, capabilities, info] = await Promise.all([deps.engine.organizationNode(caller, binding?.preview), deps.capabilities(caller), read.snapshot(UnitInfoDoc, conversation, context)]);
  // A general unit hands work to general units and its starter's reports; teams are started by agents (§38).
  const general = info?.name ? (await read.snapshot(WorkDoc, conversationId(info.parent)!, context))?.units[info.name]?.mode === "general" : false;
  // A unit hands along the skills it holds, at the versions it started with; a conversation, its node's.
  const skills = binding?.mounts ? await deps.engine.skillCards(dedupeMountRefs(binding.mounts, binding.handed?.refs), undefined, binding.preview) : node.mounts;
  const dispatchTargets = dispatchableTargets(node);
  const directReports = node.reports.filter((report) => report.id !== BUILDER).map((report) => report.id);
  const gatedTargets = node.gated ?? [];
  const position: Position = {
    caller,
    // Agent Builder builds agents with the user and is handed no work.
    reports: dispatchTargets.map((target) => target.id),
    directReports,
    dispatchTargets,
    gatedTargets,
    skills: skills.map((card) => card.id),
    topologies: general ? [] : Object.keys(TOPOLOGIES),
    studies: !capabilities || capabilities.includes("research"),
  };
  return { position, binding, node, skills, general };
}

/** Where steps depart from what their owner may start; empty when they keep to it. `owner` names the owner as the
 * reader of the problems knows it: "you" for plan_set, "the caller" for the Planner. */
export function departures(steps: readonly StepInput[], position: Position, owner = "the caller"): string[] {
  const problems: string[] = [];
  for (const step of steps) {
    const who = step.assignee;
    const slug = who?.kind === "agent" && who.agent.includes(":") ? `agent-${who.agent.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}` : undefined;
    if (who?.kind === "agent" && !position.reports.includes(who.agent) && (!slug || !position.reports.includes(slug))) {
      const gated = position.gatedTargets?.find((target) => target.id === who.agent || (slug !== undefined && target.id === slug));
      if (gated) {
        problems.push(`step ${step.id}: ${who.agent} cannot be dispatched directly because ${gated.via_name} (${gated.via}) gates its reports; assign ${gated.via} instead`);
      } else {
        problems.push(`step ${step.id}: ${who.agent} is not one of ${owner === "you" ? "your" : `${owner}'s`} reports (${position.reports.join(", ") || "none"})`);
      }
    }
    if (who?.kind === "team" && !position.topologies.includes(who.topology)) problems.push(position.topologies.length ? `step ${step.id}: ${who.topology} is no team topology; the topologies are ${position.topologies.join(", ")}` : `step ${step.id}: ${owner} ${owner === "you" ? "do" : "does"} not start teams`);
    if (who?.kind === "study" && !position.studies) problems.push(`step ${step.id}: ${owner} ${owner === "you" ? "do" : "does"} not run studies`);
  }
  return problems;
}

/** The whole check of steps for the conversation that will hold them: departures, then what goes along. A step's inputs
 * are ids its doer reads by their own route; anything else is refused with where it belongs. */
export function stepChecker(deps: StepCheckDependencies) {
  return async (read: DocumentReader, conversation: ConversationId, steps: readonly StepInput[], context: Context, owner = "you"): Promise<string[]> => {
    const { position, binding, skills } = await positionOf(deps, read, conversation, context);
    const normalized = await Promise.all(
      steps.map(async (step) => {
        if (step.assignee?.kind !== "agent" || position.reports.includes(step.assignee.agent)) return step;
        const slug = step.assignee.agent.includes(":")
          ? `agent-${step.assignee.agent.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`
          : undefined;
        let resolved: string | undefined;
        if (slug && position.reports.includes(slug)) {
          resolved = slug;
        } else if (deps.resolveAgent) {
          const candidate = await deps.resolveAgent(step.assignee.agent);
          if (candidate && (position.reports.includes(candidate) || position.gatedTargets?.some((target) => target.id === candidate))) {
            resolved = candidate;
          }
        }
        if (resolved) {
          if (position.reports.includes(resolved) && !Object.isFrozen(step.assignee)) {
            step.assignee.agent = resolved;
          }
          return { ...step, assignee: { ...step.assignee, agent: resolved } };
        }
        return step;
      }),
    );
    const problems = departures(normalized, position, owner);
    const elsewhere = (id: string) =>
      id.startsWith("res-") ? `${id} is a Library source, which every unit reads with resource_outline and resource_read: name it in the work instead.`
      : id.startsWith("data-") ? `${id} is a dataset, which every unit reads with data_describe: name it in the work instead.`
      : undefined;
    // Only the engine saying no refuses a plan; an engine that cannot answer leaves the check to the doer.
    const refused = (call: Promise<unknown>) => call.then(() => false, (error: unknown) => error instanceof EngineError);
    for (const step of steps) {
      for (const id of step.inputs?.memories ?? []) {
        const placed = elsewhere(id);
        if (placed) problems.push(`step ${step.id}: ${placed}`);
        // A line of the user's card is read by every agent with every turn: nothing to hand along (finding 126).
        else if (id.startsWith("u-")) problems.push(`step ${step.id}: ${id} is one of the user's preferences, which every agent reads already: leave it out of memories.`);
        else if (await refused(deps.engine.readMemory(id, scopesOf(binding), binding?.preview))) problems.push(`step ${step.id}: ${id} is no remembered entry ${owner} can read; memories takes entry ids from memory's index or memory_search.`);
      }
      for (const id of step.inputs?.outputs ?? []) {
        const placed = elsewhere(id);
        if (placed) problems.push(`step ${step.id}: ${placed}`);
        else if (await refused(deps.engine.output(id))) problems.push(`step ${step.id}: ${id} is no output; outputs take ids from output_find or the catalog.`);
      }
      // A team or a study reads what its request binds, so its step's skills are not handed along (finding 115).
      if (step.inputs?.skills?.length && step.assignee?.kind !== "team" && step.assignee?.kind !== "study") {
        const unknown = step.inputs.skills.filter((id) => !skills.some((card) => card.id === id || card.name.toLowerCase() === id.trim().toLowerCase()));
        if (unknown.length) problems.push(`step ${step.id}: ${unknown.join(", ")} ${unknown.length === 1 ? "is not a skill" : "are not skills"} ${owner} can read (${skills.map((card) => card.id).join(", ") || "none"}).`);
      }
    }
    return problems;
  };
}

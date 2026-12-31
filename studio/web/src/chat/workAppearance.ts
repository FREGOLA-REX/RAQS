// Original visual defaults over existing identities. These values never identify or route execution.
import { actionKind, workKind, type ActionKind, type WorkState } from "../../../src/shared/work-view.ts";
import { work as copy } from "../i18n/work.ts";
import { localizeAgentName } from "../ui/builtinAgents.ts";
export type FigureWork = { name?: string; conversation?: string; mode?: string; studyKind?: string; agent?: { id: string } };
/** A bounded branch working for its starter; this is not a new roster identity. */
export const TEMPORARY_HELPER = copy.kinds.helper;
export const generalWorkLabel = (mode: string): string => mode === "general" ? TEMPORARY_HELPER : copy.kinds.work;

export type ConversationActor = { id: string; name: string };
/** A subject/title is not an actor. Unresolved custom agents never inherit the default portrait. */
export function conversationActor(value: { agent?: string; agentName?: string } | undefined): ConversationActor | undefined {
  if (!value) return undefined;
  if (value.agent === "forge") return { id: "agent-builder", name: localizeAgentName("agent-builder", value.agentName ?? copy.who.agentBuilder) };
  if (value.agent === "copilot") return { id: "research-assistant", name: localizeAgentName("research-assistant", value.agentName ?? copy.who.researchAssistant) };
  if (value.agent) return value.agentName ? { id: value.agent, name: localizeAgentName(value.agent, value.agentName) } : undefined;
  return { id: "research-assistant", name: localizeAgentName("research-assistant", value.agentName ?? copy.who.researchAssistant) };
}

const LIVE_ACTIVITY: Record<ActionKind, string> = copy.live;
export const liveActivityLabel = (tool: string): string => LIVE_ACTIVITY[actionKind(tool)];

export function figureVariant(identity: string): number {
  let hash = 2166136261;
  for (const letter of identity) hash = Math.imul(hash ^ letter.codePointAt(0)!, 16777619) >>> 0;
  return hash % 4;
}

/** Expression describes observed work; a partly delivered or ended unit never gets the finished pose. */
export function figurePose(state: WorkState, portrait = false): "ready" | "reading" | "attentive" | "finished" {
  if (portrait) return "ready";
  if (state === "running") return "reading";
  if (state === "needs_you") return "attentive";
  if (state === "done") return "finished";
  return "ready";
}

/** A roster member keeps its identity; temporary work uses its known parent/name, shared by its source record. */
export function workAppearance(owner: string | undefined, unit: FigureWork): number {
  return figureVariant(unit.agent?.id ?? (owner && unit.name ? `${owner}/${unit.name}` : unit.conversation ?? unit.name ?? "work"));
}

/** Roster identities may repeat. Identified temporary executions are never merged just because they share a kind. */
export function workFaceGroups<T extends FigureWork>(units: readonly T[]) {
  const seen = new Map<string, { key: string; unit: T; count: number }>();
  for (const unit of units) {
    const key = unit.agent?.id ? `agent:${unit.agent.id}` : unit.conversation && unit.name ? `work:${unit.conversation}/${unit.name}` : `kind:${workKind({ ...unit, mode: unit.mode ?? "general" })}`;
    const found = seen.get(key);
    if (found) found.count += 1;
    else seen.set(key, { key, unit, count: 1 });
  }
  return [...seen.values()];
}

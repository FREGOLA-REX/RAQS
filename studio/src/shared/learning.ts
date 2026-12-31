// What a learned change touches, in the parts a user knows (platform design §34.4, §40.7): an agent's own assets (its
// instructions, which are its Playbook, and what it knows); a skill, including which agents read it; and how agents work
// together, in two parts: routing (who gets which work, and what each handoff carries) and structure (who is in the
// structure, on which line, and each member's role). The organization stays one asset; only its parts are shown apart.
// The user's standing preferences (the UserCard, platform design §39.1) are their own part: learning suggests a line,
// and the user's adoption is what confirms it.

import { ROOT } from "../agents/organization.ts";
import { LEARNED_KINDS } from "./asset-kinds.ts";

export type LearnedPart = "agent" | "skill" | "routing" | "structure" | "preference";

/** The asset kinds learning proposes; every other kind comes from elsewhere. "agent" is kept for the record: before
 * Playbooks (platform design §39.1), learning improved an agent's definition. Plugin agents are migrated into first-class
 * roster agents + Playbooks. */
export { LEARNED_KINDS };

type NodeBody = { parent?: string | null; role?: unknown; routing?: string; handoff?: unknown; mounts?: readonly string[]; gate_reports?: boolean };

// Versions stored before 2026-10-21 called the routing `rules` (platform design §40.7), as the engine reads them.
const nodesOf = (content: unknown): Record<string, NodeBody> =>
  Object.fromEntries(Object.entries((content as { nodes?: Record<string, NodeBody & { rules?: string }> } | null | undefined)?.nodes ?? {}).map(([id, { rules, ...node }]) => [id, { ...node, routing: node.routing ?? rules }]));

/** What an organization candidate changes against the version it was proposed on: the skills it gives to or takes
 * from each agent (access), and whether it also changes routing (who gets which work, a handoff) or structure (a line,
 * a member in or out of the structure, a role). */
export function organizationChanges(content: unknown, before: unknown): { reads: { node: string; given: string[]; taken: string[] }[]; structure: boolean; routing: boolean } {
  const after = nodesOf(content);
  const earlier = nodesOf(before);
  const reads: { node: string; given: string[]; taken: string[] }[] = [];
  let structure = false;
  let routing = false;
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  for (const id of new Set([...Object.keys(after), ...Object.keys(earlier)])) {
    const now = after[id] ?? {};
    const then = earlier[id] ?? {};
    const given = (now.mounts ?? []).filter((skill) => !(then.mounts ?? []).includes(skill));
    const taken = (then.mounts ?? []).filter((skill) => !(now.mounts ?? []).includes(skill));
    if (given.length || taken.length) reads.push({ node: id, given, taken });
    if (!same(now.parent, then.parent) || !same(now.role, then.role) || Boolean(now.gate_reports) !== Boolean(then.gate_reports)) structure = true;
    if ((now.routing ?? "") !== (then.routing ?? "") || !same(now.handoff, then.handoff)) routing = true;
  }
  return { reads, structure, routing };
}

/** Authoritative adoption/activation timestamp in ms (P1-RAQS-02): prefers actual activation event time,
 * falls back to recorded adoption decision time, and returns null for legacy rows lacking recorded timing
 * rather than misusing draft creation or content-addressed version birth timestamps. */
export function adoptionTimestampMs(item: { activated_at?: number | null; adopted_at?: number | null }): number | null {
  if (typeof item.activated_at === "number" && Number.isFinite(item.activated_at) && item.activated_at > 0) {
    return item.activated_at * 1000;
  }
  if (typeof item.adopted_at === "number" && Number.isFinite(item.adopted_at) && item.adopted_at > 0) {
    return item.adopted_at * 1000;
  }
  return null;
}

/** Whether a regression case is an improvement case rather than work done well (§301). */
export const improving = (sample: { source?: string }): boolean =>
  sample.source === "open_defect" || sample.source === "fixed_after_feedback";

/** A regression case's family: the request's own agent and the kind of work (§216). */
export const familyOf = (item: { agent?: string; work_kind?: string }): string =>
  `${item.agent ?? ROOT}:${item.work_kind ?? "other"}`;

/** The parts one learned candidate changes; an organization candidate by what differs from the version it was proposed
 * on (giving or taking a skill counts as a change of skills), none when it changes nothing in force. */
export function learnedParts(kind: string, content: unknown, before: unknown): LearnedPart[] {
  // A new member learning proposes changes who is in the structure as well (platform design §49.12).
  if (kind === "agent" && !before) return ["agent", "structure"];
  if (["playbook", "memory_entry", "agent"].includes(kind)) return ["agent"];
  if (kind === "usercard") return ["preference"];
  if (kind !== "organization") return ["skill"];
  const changed = organizationChanges(content, before);
  return [...(changed.reads.length ? (["skill"] as const) : []), ...(changed.routing ? (["routing"] as const) : []), ...(changed.structure ? (["structure"] as const) : [])];
}

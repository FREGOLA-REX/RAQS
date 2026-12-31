// What on the other layer depends on a learned change (platform design §49.15), found from the organization tree and
// never by matching words. A member's change at an agent must keep fitting what its line asks of it (the handoff from
// its parent) and how its parent routes work to it; a change of the organization reaches the members whose line, role
// or place it changes, who work by their own Playbooks under them. The review reads these before adoption, and the
// scheduled check's evaluation after it.

import { type Organization, type OrganizationNode, mountedOn } from "../agents/organization.ts";
import type { JsonObject } from "../engine/client.ts";
import { SKILL_KIND_SET } from "../shared/asset-kinds.ts";

type Tree = Record<string, OrganizationNode>;

/** The agents a member-layer change belongs to: a Playbook's agent, an agent's own memory entry, the agents that read
 * a skill (or, for a new one, where it is placed). Shared entries and the organization itself belong to no one agent. */
export function changedAgents(item: { asset_id: string; asset: { kind: string; content: unknown }; placement?: { nodes: string[] } | null }, organization: Pick<Organization, "tree" | "plugins" | "skills">): string[] {
  const { kind, content } = item.asset;
  if (kind === "playbook") return [item.asset_id.replace(/^playbook-/, "")];
  if (kind === "memory_entry") {
    const reader = (content as { reader?: { scope?: string; owner?: string } }).reader;
    return reader?.scope === "agent" && reader.owner ? [reader.owner] : [];
  }
  if (SKILL_KIND_SET.has(kind)) {
    const readers = mountedOn(organization, item.asset_id);
    return readers.length ? readers : (item.placement?.nodes ?? []);
  }
  return [];
}

/** What an agent's line asks of it and how work reaches it: the handoff from its parent and its parent's routing. */
export function lineOf(tree: Tree, agent: string, name: (id: string) => string): string[] {
  const node = tree[agent];
  if (!node?.parent) return [];
  const parent = node.parent;
  return [
    ...(node.handoff && (node.handoff.brief || node.handoff.returns) ? [`The line ${name(parent)} > ${name(agent)} (${parent}>${agent}): ${name(parent)} hands it "${node.handoff.brief || "nothing set"}"; it hands back "${node.handoff.returns || "nothing set"}".`] : []),
    ...(tree[parent]?.routing ? [`${name(parent)}'s routing, which decides what work reaches ${name(agent)}: ${tree[parent]!.routing}`] : []),
  ];
}

/** The members a change of the organization reaches through their own Playbooks: those whose line, role or place it
 * changes, and those it adds. */
export function reachedMembers(before: Tree, after: Tree): string[] {
  return Object.entries(after)
    .filter(([id, node]) => {
      const was = before[id];
      return !was || was.parent !== node.parent || JSON.stringify(was.role ?? null) !== JSON.stringify(node.role ?? null) || JSON.stringify(was.handoff ?? null) !== JSON.stringify(node.handoff ?? null);
    })
    .map(([id]) => id);
}

/** The other layer's arrangements a change leans on, as lines to read: for a member's change, its line and its parent's
 * routing; for the organization's, the members it reaches (whose Playbooks the caller reads). */
export function dependentsOf(item: { asset_id: string; asset: { kind: string; content: unknown }; parent?: { content: unknown } | null; placement?: { nodes: string[] } | null }, organization: Pick<Organization, "tree" | "plugins" | "skills">, name: (id: string) => string): { lines: string[]; members: string[] } {
  if (item.asset.kind === "organization") {
    const after = ((item.asset.content as JsonObject).nodes ?? {}) as unknown as Tree;
    const before = (((item.parent?.content ?? {}) as JsonObject).nodes ?? {}) as unknown as Tree;
    return { lines: [], members: reachedMembers(before, after).filter((id) => after[id]?.parent) };
  }
  return { lines: changedAgents(item, organization).flatMap((agent) => lineOf(organization.tree.nodes, agent, name)), members: [] };
}

// Which learned assets are private to one agent and which are shared (platform design §303, RSI reader §7.18). A private
// asset changes with its member's package revision and is judged on that member's work; a shared one changes only at a
// consolidation, judged on the agents that actually read it, so neither check grows with the number of agents.

import { mountedOn, type Organization } from "../agents/organization.ts";
import { playbookId } from "../agents/roster.ts";
import { isSkillKind } from "../shared/asset-kinds.ts";

/** A learned asset as sharing reads it: its identity and kind, and for a memory entry its reader. */
export type Learned = { id: string; kind: string; reader?: { scope: string; owner: string } };

/** A Playbook uses its owning agent. A memory entry uses its reader scope. A Skill uses structural access and
 * recent reads by agent. */
export function readersOf(asset: Learned, organization: Pick<Organization, "tree" | "plugins" | "skills">, reads: Readonly<Record<string, number>> = {}): string[] | "many" {
  const recent = Object.entries(reads).filter(([, roots]) => roots > 0).map(([node]) => node);
  if (asset.kind === "playbook") return [...new Set([asset.id.replace(/^playbook-/, ""), ...recent])];
  if (asset.kind === "memory_entry") return asset.reader?.scope === "agent" ? [asset.reader.owner] : "many";
  if (isSkillKind(asset.kind)) return [...new Set([...mountedOn(organization, asset.id), ...recent])];
  return "many";
}

/** Whether `node` is the only agent that reads an asset: its member's package may change it. */
export function privateTo(asset: Learned, node: string, organization: Pick<Organization, "tree" | "plugins" | "skills">, reads?: Readonly<Record<string, number>>): boolean {
  if (isSkillKind(asset.kind) && organization.plugins?.some(plugin => plugin.skills.includes(asset.id))) return false;
  if (asset.kind === "playbook" && organization.plugins?.some(plugin => plugin.agents?.some(agent => playbookId(agent) === asset.id))) return false;
  const readers = readersOf(asset, organization, reads);
  return readers !== "many" && readers.length === 1 && readers[0] === node && (asset.kind !== "playbook" || asset.id === playbookId(node));
}

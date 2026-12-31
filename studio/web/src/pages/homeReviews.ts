// A read-only route to the proposal's existing decision home. Standing belongs to the host.
import type { PageTarget } from "../../../src/shared/pages.ts";
import { assetFamily } from "../assets/kinds.ts";
import { projects } from "../i18n/projects.ts";

export type HomeReview = { id: string; asset_id: string; asset: { kind: string; name: string }; standing: string; parent: { kind: string; name: string } | null; source: string; created: number };

const copy = projects.reviews;

export function reviewEntry(item: HomeReview): { target: PageTarget; fragment?: string; label: string; action: string; icon: string } {
  const family = assetFamily(item.asset.kind) ?? "";
  const fragment = `proposal:${item.id}`;
  if (family === "strategy") return { target: { page: "strategy", params: { id: item.asset_id } }, fragment, label: item.parent ? copy.strategyUpdate : copy.newStrategy, action: copy.review, icon: "chart" };
  if (family === "skill") return { target: { page: "agents", params: { tab: "skills" } }, fragment, label: item.parent ? copy.skillUpdate : copy.newSkill, action: copy.review, icon: "book" };
  if (["organization", "agent", "playbook", "memory_entry", "usercard"].includes(family)) {
    const label: Record<string, string> = { organization: copy.collaboration, agent: item.parent ? copy.agentUpdate : copy.newAgent, playbook: copy.playbook, memory_entry: copy.memory, usercard: copy.usercard };
    return { target: { page: "agents", params: {} }, fragment, label: label[family]!, action: copy.review, icon: "team" };
  }
  // Do not invent an approval surface for a kind the original pages do not handle.
  return { target: { page: "study", params: { id: item.source } }, label: copy.proposed, action: copy.readSource, icon: "file" };
}

// Composer discovery reuses the same binding reader as normal skill/work assembly.
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { BindingDoc } from "./documents.ts";
import { mounted } from "./skills.ts";
import { PLANNER } from "./planner.ts";
import { MAINTAINER } from "./maintainer.ts";
import type { Studio } from "../studio.ts";
import type { InvocationChoice } from "../shared/invocation.ts";

export async function invocationChoices(studio: Studio, id: string): Promise<{ choices: InvocationChoice[] }> {
  const conversation = await studio.conversations.conversation(id);
  const [binding, agent] = await Promise.all([studio.harness.snapshot(BindingDoc, conversation.id, BG), conversation.agent(BG)]);
  const given = await mounted(studio.engine, binding);
  const extensions = new Set(agent.extensions.map(item => item.name));
  const skills: InvocationChoice[] = extensions.has("skills") ? given.skills.map(skill => ({ kind: "skill", id: skill.id, name: skill.name, description: skill.scope })) : [];
  const agents: InvocationChoice[] = [];
  if (extensions.has("work")) {
    const adopted = new Set((await studio.roster.list()).map(item => item.id));
    for (const report of given.reports) if (adopted.has(report.id) && ![PLANNER, MAINTAINER].includes(report.id)) agents.push({ kind: "agent", id: report.id, name: report.name, description: report.role?.owns.join("; ") ?? "A direct report in this conversation's organization" });
  }
  return { choices: [...skills, ...agents].sort((a, b) => a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)) };
}

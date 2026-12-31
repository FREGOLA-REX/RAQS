// Discovery of the user's agents: search the roster by need instead of carrying the whole roster in every prompt.

import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { BindingDoc } from "../agent/documents.ts";
import { ROOT } from "./organization.ts";
import { card, type Roster } from "./roster.ts";

export function agentsTools(roster: Roster) {
  return defineExtension({
    name: "agents",
    tools: [
      defineTool({
        name: "agents_find",
        description:
          "Find whom you may hand work to by what you need done (for example: broker report reading, factor ideas, risk " +
          "review): the agents you are authorized to dispatch in the user's organization (your direct reports, plus " +
          "ungated specialists for the Research Assistant). Returns each agent's id, name, what it owns and its " +
          "capabilities; hand it work with work_start (agent: the agent's id or name).",
        parameters: Type.Object({ query: Type.String({ maxLength: 200 }) }),
        execute: async (args, api, context) => {
          const binding = await api.snapshot(BindingDoc, api.conversationId, context);
          const node = binding?.node ?? ROOT;
          const offered = await roster.offered(node, binding?.preview);
          const found = await roster.searchOffered(args.query, 8, offered.dispatchable, binding?.preview);
          const matches = found.matches.map((match) => card(match));
          const text = matches.length
            ? JSON.stringify(matches)
            : found.degraded
              ? "No match was returned by the available search paths."
              : node === ROOT
                ? "None of your authorized dispatchable agents matches; do the work yourself with your skills, start a general work unit, or suggest adding a specialist."
                : "None of your direct reports matches; do the work yourself with your skills, start a general work unit, or suggest adding a specialist.";
          const output = [{ type: "text" as const, text }];
          if (found.degraded) output.push({ type: "text", text: "Capability search was incomplete. Returned matches cover the available paths; an empty result does not establish absence." });
          return { output, details: { matches: matches.length, degraded: found.degraded } };
        },
      }),
    ],
  });
}

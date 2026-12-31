// The host's side of a conversation's mode (platform design §191.6): in Plan, only reads, the plan itself, drafts that
// nothing runs, and asking go through; everything else waits for the user to choose how the plan runs. An allowlist,
// so a tool added later is held until someone classes it. Auto and Ask first are not gated here (§191).

import { defineExtension, hook, ToolTask } from "@earendil-works/pi-durable";
import { decisionMode } from "../shared/decisions.ts";
import { conversationKey, ConversationsDoc } from "./documents.ts";
import { WORKSPACE_READ_TOOLS } from "./engine-tools.ts";

/** The assistant's own tools Plan lets through; the Engine's are its read tools (`WORKSPACE_READ_TOOLS`), the drafts
 * among them included. Work already running keeps running, so its status and results stay readable. */
export const PLAN_MODE_TOOLS = new Set([
  "find", "lookup", "read", "output_find", "output_read", "episode_find", "episode_read", "files_find", "project_folder", "resource_navigate", "analytical_query",
  "memory_read", "memory_search", "memory_list", "skill_read", "skill_search", "agents_find", "schedule_list", "work_status", "work_result", "handoff_read",
  "subagent", "subagent_result", "web_search", "web_read", "connector_tools",
  "plan_set", "plan_make", "team_draft", "study_draft", "learning_draft", "improvement_draft",
  "ask_user", "present", "ui_open",
]);

/** Whether Plan lets a tool through. */
export const planAllows = (tool: string) => PLAN_MODE_TOOLS.has(tool) || WORKSPACE_READ_TOOLS.has(tool);

export const planBlocked = (tool: string) =>
  `Plan mode: ${tool} would start work or change something lasting, so it is not run. Put it in the plan; it runs after the user chooses how the plan runs.`;

/** The gate on the user's conversation; a unit's or a team member's conversation has no mode of its own. */
export const planModeGate = defineExtension({
  name: "plan-mode-gate",
  hooks: [
    hook(ToolTask, {
      beforeTool: async (call, api, context) => {
        if (planAllows(call.name)) return undefined;
        const entry = (await api.snapshot(ConversationsDoc, context))?.items[conversationKey(api.conversationId)];
        return decisionMode(entry?.decisions) === "plan" ? { block: planBlocked(call.name) } : undefined;
      },
    }),
  ],
});

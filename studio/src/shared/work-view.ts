// How a request's work reads at a glance (platform design §33): a plan's steps in layers by their dependencies, what kind of work
// each unit is and where it stands, and what kind of action each tool call was. Pure functions over the records the
// conversation already keeps, shared by the pages and the tests.

export type StepState = "delivered" | "partial" | "running" | "blocked" | "pending" | "stale" | "dropped";
export type PlanViewStep = { id: string; title: string; dependsOn?: string[]; status: StepState | string };

/** A plan's live steps in layers: each step after every step it depends on, steps of one layer independent of each
 * other (they may run in parallel). A dependency on a dropped or unknown step is ignored; steps caught in a cycle go
 * in one last layer, in plan order, rather than vanish. */
export function layers<T extends PlanViewStep>(steps: readonly T[]): T[][] {
  const live = steps.filter((step) => step.status !== "dropped");
  const ids = new Set(live.map((step) => step.id));
  const placed = new Map<string, number>();
  const result: T[][] = [];
  let remaining = [...live];
  while (remaining.length) {
    const ready = remaining.filter((step) => (step.dependsOn ?? []).every((dependency) => !ids.has(dependency) || placed.has(dependency)));
    const layer = ready.length ? ready : remaining;
    for (const step of layer) placed.set(step.id, result.length);
    result.push(layer);
    remaining = remaining.filter((step) => !layer.includes(step));
  }
  return result;
}

/** A plan drawn as its graph: the layers, each ordered so that a step sits under the steps it depends on (the mean
 * position of its parents, after Sugiyama's barycenter heuristic), which keeps lines short and rarely crossed; and one
 * edge per dependency between live steps. Steps without a live parent keep plan order. */
export function ordered<T extends PlanViewStep>(steps: readonly T[]): { layers: T[][]; edges: { from: string; to: string }[] } {
  const grouped = layers(steps);
  const ids = new Set(grouped.flat().map((step) => step.id));
  const position = new Map<string, number>();
  const result = grouped.map((layer, depth) => {
    const plan = new Map(layer.map((step, index) => [step.id, index]));
    const key = (step: T) => {
      const parents = (step.dependsOn ?? []).filter((id) => position.has(id));
      return parents.length ? parents.reduce((sum, id) => sum + position.get(id)!, 0) / parents.length : (plan.get(step.id)! + 0.5) / layer.length;
    };
    const sorted = depth === 0 ? [...layer] : [...layer].sort((a, b) => key(a) - key(b) || plan.get(a.id)! - plan.get(b.id)!);
    sorted.forEach((step, index) => position.set(step.id, (index + 0.5) / sorted.length));
    return sorted;
  });
  const edges = result.flat().flatMap((step) => [...new Set(step.dependsOn ?? [])].filter((id) => ids.has(id) && id !== step.id).map((id) => ({ from: id, to: step.id })));
  return { layers: result, edges };
}

/** The steps a pending step still waits for, by their position in the plan (1-based), for "waits for 2, 3". */
export function waitsFor(step: PlanViewStep, steps: readonly PlanViewStep[]): number[] {
  const live = steps.filter((other) => other.status !== "dropped");
  return (step.dependsOn ?? []).flatMap((dependency) => {
    const index = live.findIndex((other) => other.id === dependency);
    return index >= 0 && !finished(live[index]!.status) ? [index + 1] : [];
  });
}

export const finished = (status: string) => status === "delivered" || status === "partial";

/** What a work unit is, from its record alone: its execution mode, with a study told apart as research or learning. */
export type WorkKind = "research" | "learning" | "team" | "agent" | "general";
export function workKind(unit: { mode: string; studyKind?: string | undefined }): WorkKind {
  if (unit.mode === "research") return unit.studyKind === "learning" ? "learning" : "research";
  return unit.mode === "team" || unit.mode === "agent" ? unit.mode : "general";
}

/** Where a unit stands for the user: at work, waiting for them, paused, done, partly done or ended short. Work that
 * ended with a step of its own plan delivered only in part, or blocked, is partly done: it answered, but not all of
 * what it set out to. A request whose agent stopped with its plan unfinished, nothing at work here and nothing asked
 * is waiting: for results of work elsewhere, or for the agent's next turn (§191). */
export type WorkState = "running" | "needs_you" | "waiting" | "paused" | "done" | "partial" | "ended";
type Steps = { plans?: readonly { steps: readonly { status: string }[] }[] };
export function workState(unit: { status: string; question?: unknown } & Steps): WorkState {
  if (unit.status === "waiting_input" || (unit.question && unit.status !== "done")) return "needs_you";
  if (unit.status === "running") return "running";
  if (unit.status === "paused") return "paused";
  if (unit.status === "done") return shortOf(unit).length ? "partial" : "done";
  if (unit.status === "blocked") return "partial";
  return "ended";
}

/** The steps of its own plan a finished unit delivered only in part or could not do, with what it said about them. */
export function shortOf<Step extends { status: string }>(unit: { plans?: readonly { steps: readonly Step[] }[] }): Step[] {
  return (unit.plans ?? []).flatMap((plan) => plan.steps).filter((step) => step.status === "partial" || step.status === "blocked");
}

/** A plan step's state in the same words. */
export function stepState(status: string): WorkState | "waiting" {
  if (status === "delivered") return "done";
  if (status === "partial") return "partial";
  if (status === "running") return "running";
  if (status === "blocked") return "needs_you";
  return "waiting";
}

/** What kind of action a tool call was, for the icon line of what an agent did. */
export type ActionKind = "data" | "read" | "compute" | "write" | "deliver" | "delegate" | "ask" | "plan" | "connector" | "other";
const ACTIONS: Record<ActionKind, readonly string[]> = {
  data: ["workspace_overview", "data_describe", "data_prepare_example", "data_fetch", "data_refresh"],
  read: ["resource_search", "resource_outline", "resource_navigate", "resource_read", "analytical_query", "study_list", "study_inspect", "artifact_read", "output_read", "result_view", "skill_read", "skill_search", "assets_read", "assets_list", "board_read", "connector_result", "work_result", "work_status", "improvement_status", "improvement_brief", "improvement_outcomes", "read", "subagent", "subagent_result", "agents_find", "learning_candidates", "learning_prompt", "chart_data", "chart_inspect", "factor_find", "factor_read", "strategy_records", "find", "memory_read", "web_search", "web_read", "episode_find", "episode_read", "files_find", "forge_status", "forge_catalog_search", "forge_plugin_inspect", "lookup", "memory_entries", "memory_search", "memory_list", "memory_uses", "output_find", "project_folder", "schedule_list"],
  compute: ["backtest_run", "backtest_analyze", "factor_analyze", "factor_custom", "method_custom", "optimize_search", "account_audit", "selection_audit", "study_compare", "study_evaluate", "strategy_record", "skill_run", "research_define", "learning_probe"],
  write: ["study_draft", "study_finish", "study_revise_report", "strategy_save", "write", "edit", "assets_propose", "playbook_propose", "organization_propose", "member_propose", "capability_propose", "improvement_draft", "forge_draft", "forge_revise", "forge_plugin_draft", "record_verdict", "record_ranking", "experience_capture", "forge_brief", "key_fact_save", "memory_conflict", "memory_done", "memory_forget", "memory_merge", "memory_rescope", "memory_retire", "memory_save", "records_export", "schedule_set", "team_draft", "record_summaries", "record_review", "record_replay", "record_note", "record_loss"],
  delegate: ["work_start", "work_send", "work_stop", "team_start", "team_stage", "team_select", "team_finish", "improvement_run", "schedule_control"],
  ask: ["ask_user"],
  plan: ["plan_set", "plan_deliver", "plan_control", "plan_make", "plan_propose"],
  connector: ["connector_tools", "connector_call"],
  deliver: ["output_submit", "work_return"],
  // Opening a page for the user and presenting a result are neither reading nor doing work.
  other: [],
};
const ACTION_OF = new Map(Object.entries(ACTIONS).flatMap(([kind, names]) => names.map((name) => [name, kind as ActionKind])));
export const actionKind = (tool: string): ActionKind => ACTION_OF.get(tool) ?? "other";

/** A run of actions as the icon line shows it: consecutive actions of one kind as one icon with a count. */
export function actionRuns(tools: readonly string[]): { kind: ActionKind; count: number }[] {
  const runs: { kind: ActionKind; count: number }[] = [];
  for (const tool of tools) {
    const kind = actionKind(tool);
    const last = runs.at(-1);
    if (last && last.kind === kind) last.count += 1;
    else runs.push({ kind, count: 1 });
  }
  return runs;
}

/** A request's overall state: it needs the user when any of its work does, a step is blocked or the conversation asks
 * them a question (`asked`), is at work while any work or step is, is done when every step is, and otherwise stands as
 * its work ended. A conversation with no plan and no work is "idle". */
export function planState(steps: readonly { status: string }[], units: readonly { status: string; question?: unknown }[], agent: "working" | "idle" = "working", asked = false): WorkState | "idle" {
  const live = steps.filter((step) => step.status !== "dropped");
  const states = units.map(workState);
  if (asked || states.includes("needs_you") || live.some((step) => step.status === "blocked")) return "needs_you";
  // The coordinating agent stopped with its plan unfinished, nothing at work here and nothing asked: questions are
  // explicit since §191, so this is a wait (for results elsewhere), not the user's move.
  if (agent === "idle" && live.some((step) => !finished(step.status)) && !states.includes("running")) return "waiting";
  if (states.includes("running") || live.some((step) => step.status === "running")) return "running";
  if (states.includes("paused")) return "paused";
  if (live.length) {
    if (live.every((step) => step.status === "delivered")) return "done";
    if (live.every((step) => finished(step.status))) return "partial";
    // Steps not started yet with nothing waiting on the user: the coordinating agent has more to do.
    return "running";
  }
  if (!units.length) return "idle";
  if (states.every((state) => state === "done")) return "done";
  if (states.some((state) => state === "done" || state === "partial")) return "partial";
  return "ended";
}

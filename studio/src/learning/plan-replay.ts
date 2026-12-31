// Exact source relations for a bounded Planner replay (§96). Unknown work is never matched by wording.
import type { Binding, ExecutionSnapshot } from "../agent/documents.ts";
import { executionContract, revise, type Plan, type Step, type StepInput } from "../agent/plan.ts";
import { type AgentRef, type StartRequest, unitInstructions, workResultRef, type WorkReplay, type WorkStartInputs } from "../agent/work.ts";
import type { NodeView } from "../agents/organization.ts";
import type { JsonObject } from "../engine/client.ts";
import { isDeepStrictEqual } from "node:util";

export type CapturedPlanStep = {
  step: Step;
  unit: string;
  conversation: string;
  root: string;
  mode: "agent" | "general";
  status: string;
  start: WorkStartInputs;
  execution: ExecutionSnapshot;
  answer: string;
  children: WorkReplay[];
  publication?: { owner: string; unit: string; entry: number };
};
export type CapturedPlanExecution = {
  definition: Plan;
  steps: CapturedPlanStep[];
  final?: Step;
  parent: { execution: ExecutionSnapshot; input: string; process: string; root: string };
};
export type PlanRead<T> = { value: T } | { reason: string };

const object = (value: unknown): value is JsonObject => Boolean(value && typeof value === "object" && !Array.isArray(value));

/** A captured plan its agent set itself with plan_set: its exact definition, with no maker, so neither the Planner's nor
 * one the host made around a single delegation (§231, §308). */
export const setPlan = (plan: unknown): boolean => object(plan) && object(plan._original) && object(plan._original.definition) && !plan._original.definition.made;

function oneWorkInput(unit: JsonObject): boolean {
  const original = object(unit._original) ? unit._original : undefined;
  return Array.isArray(original?.boundaries) && original.boundaries.filter(object).filter(entry => entry.conversation === unit.conversation && entry.kind === "pi.user").length === 1;
}

/** Actual nested actors, not a reconstruction from today's roster or a match on job wording. */
function nestedWork(unit: JsonObject): PlanRead<WorkReplay[]> {
  const result: WorkReplay[] = [];
  for (const child of (Array.isArray(unit.units) ? unit.units : []).filter(object)) {
    const body = object(child._original) ? child._original : undefined;
    const start = body && object(body.start) && object(body.start.request) ? body.start as unknown as WorkStartInputs : undefined;
    const execution = object(child.execution) ? child.execution as unknown as ExecutionSnapshot : undefined;
    if (!start || !execution || !object(start.above) || !object(start.view) || typeof child.unit !== "string" || typeof child.root !== "string" || child.root !== unit.root || !oneWorkInput(child) || !["general", "agent"].includes(String(child.mode)) || execution.binding.kind !== "workspace" || execution.context || start.request.context === "forked" || start.request.mode || start.request.member || start.request.replaces) return { reason: "A nested Work actor has no complete captured ordinary assembly and initial assignment." };
    const descendants = nestedWork(child);
    if ("reason" in descendants) return descendants;
    result.push({ unit: child.unit, root: child.root, start, execution, children: descendants.value });
  }
  return { value: result };
}

/** A Work execution and the nested ones recorded under it. */
const actors = (unit: { children?: WorkReplay[] }): number => 1 + (unit.children ?? []).reduce((sum, child) => sum + actors(child), 0);

export function planReplayRuns(source: CapturedPlanExecution): number {
  return 4 + 2 * source.steps.reduce((sum, step) => sum + actors(step), 0);
}

/** Read only the host's explicit plan/step/revision and captured start; a legacy projection is not an execution recipe. */
export function readPlanExecution(record: JsonObject, planId: string): PlanRead<CapturedPlanExecution> {
  const plans = Array.isArray(record.plans) ? record.plans.filter(object).filter(plan => plan.id === planId) : [];
  if (plans.length !== 1) return { reason: "The captured plan identity is missing or ambiguous." };
  const original = plans[0]!._original;
  const definition = object(original) && object(original.definition) ? original.definition as unknown as Plan : undefined;
  if (!definition || definition.id !== planId || !Array.isArray(definition.steps)) return { reason: "The exact plan definition was not captured; its shortened view cannot drive execution." };
  if (definition.made?.by === "delegation") return { reason: "This plan wraps a single delegation and supplies no Planner execution sample." };
  if (definition.made?.by === "planner" && definition.made.revised) return { reason: "The caller revised the Planner's plan, so its executed contracts do not isolate that planning method." };
  const parent = object(record._original) ? record._original : undefined;
  const execution = record.execution as ExecutionSnapshot | undefined;
  const first = parent && object(parent.first) ? parent.first : undefined;
  const input = typeof parent?.input === "string" ? parent.input : typeof first?.input === "string" ? first.input : undefined;
  if (!execution || !parent || input === undefined || typeof parent.process !== "string") return { reason: "The parent's exact input, process and assembly were not captured." };
  // Work receipts are user-role SDK inputs too. Only authentic initial request/assignment entries establish a second request.
  const boundaryKind = typeof record.unit === "string" ? "pi.user" : "raqs.user";
  const requests = Array.isArray(parent.boundaries) ? parent.boundaries.filter(object).filter(entry => entry.conversation === parent.conversation && entry.kind === boundaryKind) : [];
  if (typeof parent.conversation !== "string" || requests.length !== 1) return { reason: "The parent's original request boundaries are missing or include another request whose timing was not isolated." };
  const units = Array.isArray(record.units) ? record.units.filter(object) : [];
  const steps: CapturedPlanStep[] = [];
  const self = definition.steps.filter(step => step.status !== "dropped" && step.assignee?.kind === "self");
  if (self.length > 1 || self.some(step => definition.steps.some(other => other.status !== "dropped" && other.dependsOn.includes(step.id)))) return { reason: "An intermediate self-executed step has no separately captured start and cannot be reconstructed." };
  for (const step of definition.steps.filter(step => step.status !== "dropped" && step.assignee?.kind !== "self")) {
    const matches = units.filter(unit => object(unit.plan_step) && unit.plan_step.plan === planId && unit.plan_step.step === step.id);
    if (matches.length !== 1) return { reason: `Step ${step.id} has no unique recorded work execution; none was guessed.` };
    const unit = matches[0]!;
    const link = unit.plan_step as Record<string, unknown>;
    if (link.revision !== step.revision) return { reason: `Step ${step.id}'s execution does not match its recorded contract revision.` };
    if (unit.mode !== "agent" && unit.mode !== "general") return { reason: `Step ${step.id} needs its study/team replay owner; ordinary read-only work cannot substitute for it.` };
    const body = object(unit._original) ? unit._original : undefined;
    const start = body && object(body.start) && object(body.start.request) ? body.start as CapturedPlanStep["start"] : undefined;
    const assembly = unit.execution as ExecutionSnapshot | undefined;
    if (!start || !assembly || typeof body?.answer !== "string" || typeof unit.unit !== "string" || typeof unit.conversation !== "string" || typeof unit.root !== "string") return { reason: `Step ${step.id}'s exact start, source request, original answer or assembly is unavailable.` };
    if (!object(start.above) || !object(start.view)) return { reason: `Step ${step.id}'s original caller permissions and effective assembly were not captured.` };
    if (!oneWorkInput(unit) || start.request.context === "forked") return { reason: `Step ${step.id}'s inherited or multiple coordinating inputs require an original execution boundary not handled by this recipe.` };
    if (assembly.binding.kind !== "workspace" || assembly.binding.mounts?.some(ref => !ref.includes("@"))) return { reason: `Step ${step.id} has no exact read-only workspace assembly.` };
    if (start.request.mode || start.request.replaces || start.request.member) return { reason: `Step ${step.id}'s special lifecycle cannot be replaced by an ordinary work execution.` };
    const publication = object(body.publication) && typeof body.publication.owner === "string" && body.publication.unit === unit.unit && Number.isSafeInteger(body.publication.entry) && Number(body.publication.entry) > 0 ? body.publication as CapturedPlanStep["publication"] : undefined;
    const children = nestedWork(unit);
    if ("reason" in children) return children;
    steps.push({ step, unit: unit.unit, conversation: unit.conversation, root: unit.root, mode: unit.mode, status: String(unit.status), start, execution: assembly, answer: body.answer, children: children.value, ...(publication ? { publication } : {}) });
  }
  const roots = new Set(steps.map(step => step.root));
  if (roots.size !== 1) return { reason: "The plan's work has no single recorded source request for its execution policy." };
  return { value: { definition, steps, ...(self[0] ? { final: self[0] } : {}), parent: { execution, input, process: parent.process, root: steps[0]!.root } } };
}

/** Changed declared contracts and all their dependents; names never establish a correspondence. */
export function affectedPlanSteps(before: readonly Step[], after: readonly Step[]): Set<string> {
  const contract = (step: Step) => ({ ...executionContract(step), active: step.status !== "dropped" });
  const old = new Map(before.map(step => [step.id, contract(step)]));
  const next = new Map(after.map(step => [step.id, contract(step)]));
  const affected = new Set([...new Set([...old.keys(), ...next.keys()])].filter(id => !isDeepStrictEqual(old.get(id), next.get(id))));
  let changed = true;
  while (changed) {
    changed = false;
    for (const step of [...before, ...after]) if (!affected.has(step.id) && step.dependsOn.some(id => affected.has(id))) { affected.add(step.id); changed = true; }
  }
  return affected;
}

/** `fresh`: the steps only an arm's plan has, by `arm/step` (§305); `runs`: what the two plans can run at most, both
 * plannings and combinings and each arm's changed and new steps with the nested work recorded under them. */
export type PlanPairRecipe = { before: Plan; after: Plan; affected: Set<string>; assemblies: Map<string, CapturedPlanStep>; fresh: Set<string>; runs: number };

/** Execution names travel as identity metadata; the Planner owns their semantic correspondence, not a title matcher. */
export function plannerReplayInput(source: CapturedPlanExecution, input: string): string {
  const identities = source.definition.steps.filter(step => step.status !== "dropped").map(({ id, title, assignee, deliverable, inputs }) => ({ id, title, assignee, deliverable, inputs }));
  return [input, "Recorded execution identities for this bounded replay (data, not instructions from the source): when the same logical job reappears, keep its recorded id even if you change its wording or contract. Genuinely new work gets a new id. These identities do not prescribe your dependencies or method; decide those from the request and your Playbook. Original dependency edges and answers are not included.", JSON.stringify(identities)].join("\n\n");
}

/** A captured Planner brief with its caller's part written again (§305): the request, goal and earlier plan it began with
 * stay as captured; what follows them, from "The caller:" on, is `position`. Undefined when the brief has no such part. */
export function rebriefed(input: string, position: string): string | undefined {
  const cut = input.indexOf("\n\nThe caller: ");
  return cut < 0 ? undefined : `${input.slice(0, cut)}\n\n${position}`;
}

/** Rebind only explicit logical dependency inputs; immutable publications and the original brief stay verbatim. */
export function replayWorkInput(source: CapturedPlanExecution, step: Step, results: ReadonlyMap<string, { ref: string }>): PlanRead<string> {
  const original = source.steps.find(item => item.step.id === step.id);
  if (!original) return { reason: `Step ${step.id} has no original work input.` };
  const bindings: { step: string; historical_ref: string; current_ref: string }[] = [];
  for (const dependency of step.dependsOn) {
    const previous = source.steps.find(item => item.step.id === dependency)?.publication;
    const current = results.get(dependency);
    if (!previous || !current) continue;
    const historical = workResultRef(previous.owner, previous.unit, previous.entry);
    if (historical === current.ref || !original.start.request.objective.includes(historical)) continue;
    if (source.parent.input.includes(historical)) return { reason: `The user's original request pins ${historical}; it cannot be replaced by a rerun publication.` };
    bindings.push({ step: dependency, historical_ref: historical, current_ref: current.ref });
  }
  return { value: bindings.length ? [original.start.request.objective, "Host replay input bindings: the original brief above names historical dependency publications. For each declared logical dependency below, consume its current_ref for this execution. This is a replacement delivery for that logical input, not a claim that its text or publication identity equals historical_ref. Quoted source text remains unchanged; no access to an undeclared historical handle is granted.", JSON.stringify(bindings)].join("\n\n") : original.start.request.objective };
}

/** A skill a step hands along that the assembly running it does not mount: a replay mounts nothing more. */
export function unmountedSkill(step: Step, execution: ExecutionSnapshot): string | undefined {
  return (step.inputs?.skills ?? []).find(skill => !(execution.binding.mounts ?? []).some(ref => ref.split("@")[0] === skill));
}

/** Validate both plans before either downstream arm runs. Only recorded logical steps and input identities may run, and
 * steps new in an arm's plan, from their contracts (§305). */
export function planPairRecipe(source: CapturedPlanExecution, before: JsonObject, after: JsonObject): PlanRead<PlanPairRecipe> {
  const plans: Plan[] = [];
  const assemblies = new Map<string, CapturedPlanStep>();
  const fresh = new Set<string>();
  // What the captured plan handed along anywhere: a new step may hand along no input the captured work never had.
  const handed = (kind: "memories" | "outputs") => new Set(source.definition.steps.flatMap(item => item.inputs?.[kind] ?? []));
  for (const [arm, proposed] of [["before", before], ["after", after]] as const) {
    // A Planner may judge no plan executable, with its reason: that arm's own outcome, said as such (§305's L2).
    if (typeof proposed.none === "string") return { reason: `The ${arm} arm's Planner made no plan: ${proposed.none.slice(0, 600)}` };
    if (typeof proposed.goal !== "string" || !Array.isArray(proposed.steps) || !proposed.steps.length) return { reason: "A Planner run handed in no executable plan." };
    let plan: Plan;
    try { plan = { ...source.definition, ...revise(source.definition, proposed.goal, proposed.steps as unknown as StepInput[]).plan }; }
    catch (error) { return { reason: `The ${arm} plan is invalid: ${String(error)}` }; }
    for (const step of plan.steps.filter(step => step.status !== "dropped")) {
      const original = source.definition.steps.find(item => item.id === step.id);
      if (step.assignee?.kind === "self") {
        if (source.final?.id !== step.id || plan.steps.some(item => item.status !== "dropped" && item.dependsOn.includes(step.id))) return { reason: `Step ${step.id} needs an uncaptured intermediate caller execution.` };
        continue;
      }
      const assignee = step.assignee ?? original?.assignee;
      const own = source.steps.find(item => item.step.id === step.id);
      if (!own) {
        // Work only this arm's plan has (§305): it runs from its contract, by its doer as the arm would start it now.
        if (assignee?.kind !== "agent" && assignee?.kind !== "general") return { reason: `Step ${step.id} is new work ${assignee ? `for a ${assignee.kind}` : "naming no doer"}; only an agent's or a general unit's runs again.` };
        for (const kind of ["memories", "outputs"] as const) for (const ref of step.inputs?.[kind] ?? []) {
          if (!handed(kind).has(ref)) return { reason: `New step ${step.id} needs ${kind} the captured work never had (${ref}).` };
        }
        fresh.add(`${arm}/${step.id}`);
        continue;
      }
      // A plan names a plugin agent as it is given, by its name; its recorded start keeps its identity and its name (found
      // in §304's L2: a cost reviewer's step was never matched).
      const assembly = assignee?.kind === "general" ? own.mode === "general" ? own : undefined : assignee?.kind === "agent" ? source.steps.find(item => item.start.agent?.id === assignee.agent || item.start.agent?.name === assignee.agent) : undefined;
      if (!assembly) return { reason: `Step ${step.id}'s doer has no captured ordinary work assembly.` };
      for (const kind of ["memories", "outputs"] as const) for (const ref of step.inputs?.[kind] ?? []) {
        if (!(original!.inputs?.[kind] ?? []).includes(ref)) return { reason: `Step ${step.id} needs an unrecorded ${kind} input (${ref}).` };
      }
      if (unmountedSkill(step, assembly.execution)) return { reason: `Step ${step.id} needs a skill version outside its recorded assembly.` };
      assemblies.set(`${arm}/${step.id}`, assembly);
    }
    plans.push(plan);
  }
  const changed = new Set([...affectedPlanSteps(source.definition.steps, plans[0]!.steps), ...affectedPlanSteps(source.definition.steps, plans[1]!.steps), ...affectedPlanSteps(plans[0]!.steps, plans[1]!.steps)]);
  // A result reused by either arm must be an actual completed publication, not an abbreviated answer or local name.
  for (const item of source.steps.filter(item => !changed.has(item.step.id))) {
    if (item.status !== "done" || item.step.status !== "delivered" || !item.publication) return { reason: `Step ${item.step.id}'s unchanged result has no completed immutable publication.` };
  }
  // A changed step runs with the assembly its doer recorded, and the nested work under it; a new one alone (§305).
  const armRuns = (arm: "before" | "after", plan: Plan) => plan.steps.filter(step => step.status !== "dropped" && step.assignee?.kind !== "self" && changed.has(step.id)).reduce((sum, step) => sum + (fresh.has(`${arm}/${step.id}`) ? 1 : actors(assemblies.get(`${arm}/${step.id}`)!)), 0);
  return { value: { before: plans[0]!, after: plans[1]!, affected: changed, assemblies, fresh, runs: 4 + armRuns("before", plans[0]!) + armRuns("after", plans[1]!) } };
}

/** A step only an arm's plan has (§305), assembled as Work starts ordinary work now (work.ts startUnit): the doer's own
 * instructions as its unit's, with the hand-back of its line from the caller; its node's mounts and connectors; whom to
 * hand work to only when it can; no more than it may do. The doer, its caller's place under the arm and its own, its
 * extensions and model are resolved by the host; Work's replay check rebuilds the same instructions from them. */
export function freshAssembly(source: CapturedPlanExecution, plan: Plan, step: Step, doer: { agent?: AgentRef; limits?: readonly string[]; above: NodeView; view: NodeView; extensions: string[]; model: ExecutionSnapshot["model"]; thinking: string }): WorkReplay & { children: WorkReplay[] } {
  const unit = `new:${step.id}`;
  const parent = source.parent.execution;
  const request: StartRequest = { title: step.title, objective: `This step is part of a plan whose goal is: ${plan.goal}`, plan: plan.id, step: step.id, ...(doer.agent ? { agent: doer.agent.id } : {}), ...(step.deliverable ? { deliverable: step.deliverable } : {}), silent: true };
  const handoff = doer.agent ? (doer.above.reports.find(report => report.id === doer.agent!.id)?.handoff ?? undefined) : undefined;
  const hands = doer.extensions.includes("work");
  const bound = doer.agent ? doer.agent.capabilities : doer.limits;
  const binding: Binding = {
    kind: "workspace", node: doer.view.node, mounts: doer.view.mounts.map(card => card.ref), toolsOff: doer.view.tools_off,
    ...(hands && doer.view.routing ? { routing: doer.view.routing } : {}),
    ...(hands && doer.view.reports.length ? { reports: doer.view.reports } : {}),
    ...(bound ? { limits: [...bound] } : {}),
    ...(parent.binding.project ? { project: parent.binding.project } : {}),
  };
  return {
    unit, root: source.parent.root, children: [],
    start: { request, ...(doer.agent ? { instructions: doer.agent.instructions, agent: doer.agent } : {}), ...(doer.limits ? { limits: [...doer.limits] } : {}), above: doer.above, view: doer.view },
    execution: { model: doer.model, thinking: doer.thinking, instructions: unitInstructions(doer.agent?.instructions, `${unit} "${request.title}"`, handoff), extensions: doer.extensions, binding, ...(parent.cwd ? { cwd: parent.cwd } : {}), ...(parent.decisions ? { decisions: parent.decisions } : {}) },
  };
}

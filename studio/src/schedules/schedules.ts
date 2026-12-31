// Scheduled work (platform design §73): data kept current on a clock, and requests that run by themselves. A schedule is
// kept in the session's SchedulesDoc; each active one has one durable runner task that sleeps until its next run and
// survives restarts (pi-durable), owned by a hidden conversation that only hosts runners. A `refresh` run brings a
// dataset up to date through the engine, which nudges tracking and automatic research as a manual refresh does; a
// `request` run is a request in the schedule's own conversation with the root `schedule:<id>:<run>`, so its work is
// background work and takes its questions' recommendations (§72). No run doubles: one still going makes the next skip,
// a time missed while the Mac was off runs once, late, and a failed run is not retried.

import type { Context } from "@earendil-works/chord/context";
import { BACKGROUND_CONTEXT as BG } from "@earendil-works/chord/context";
import { Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineDoc, defineExtension, defineTask, defineTool, type Harness } from "@earendil-works/pi-durable";
import { errorFields, logger } from "../log.ts";
import { RequestError } from "../shared/errors.ts";
import { BindingDoc, conversationId, conversationKey } from "../agent/documents.ts";
import { WorkDoc } from "../agent/work.ts";
import { ROOT } from "../agents/organization.ts";
import { dataSecrets } from "../connectors/data-keys.ts";
import { connectorsInForce, liveConnectors, type GrantReader } from "../connectors/grants.ts";
import { EngineError, type JsonObject } from "../engine/client.ts";
import type { Studio } from "../studio.ts";
import { checkTiming, nextRun, type Timing } from "./cron.ts";

const log = logger("schedules");

export type RunOutcome = "running" | "done" | "waits" | "failed" | "skipped" | "stopped_wall" | "stopped_tokens";
export type Run = { n: number; due: number; started?: number; ended?: number; outcome: RunOutcome; late?: boolean; root?: string; note?: string; /** refresh: the snapshot it made, its end and how many bars both cover it revised (§188). */ refreshed?: { dataset: string; end?: string; revisions?: number } };
type RefreshGrant = { kind: "user" } | { kind: "agent"; node: string; connector: string };
const REFRESH_TOOL = "data.refresh";

export type Schedule = {
  id: string;
  name: string;
  kind: "refresh" | "request";
  /** refresh: the dataset brought up to date. */
  dataset?: string;
  /** Authority at the last edit. `by` records the original author and cannot authorize a refresh. */
  refreshGrant?: RefreshGrant;
  /** request: the words run, by `agent` or the Research Assistant, in `project`. */
  request?: string;
  agent?: string;
  project?: string;
  timing: Timing;
  state: "active" | "paused";
  wallMinutes: number;
  tokenCap: number;
  /** The schedule's own conversation, made at its first request run. */
  conversation?: string;
  next?: number;
  /** Raised on every pause, resume or change, so a runner of an earlier one ends instead of running twice. */
  generation: number;
  runs: Run[];
  created: number;
  by: "user" | "assistant";
};

export const SchedulesDoc = defineDoc<{ items: Record<string, Schedule>; next: number; home?: string }>({
  kind: "raqs.schedules",
  version: 1,
  scope: "session",
  initial: () => ({ items: {}, next: 1 }),
});

/** Runs kept per schedule. */
const RUNS_KEPT = 50;
/** Keep the active run beside the newest history so a later skip cannot erase its completion identity. */
function recentRuns(runs: readonly Run[], limit = RUNS_KEPT): Run[] {
  const byActivity = (a: Run, b: Run) => (a.ended ?? a.started ?? a.due) - (b.ended ?? b.started ?? b.due) || a.n - b.n;
  const ordered = [...runs].sort(byActivity);
  const active = ordered.filter((run) => run.outcome === "running");
  const settled = ordered.filter((run) => run.outcome !== "running");
  const room = Math.max(0, limit - active.length);
  return [...active, ...(room ? settled.slice(-room) : [])].sort(byActivity);
}

/** A run that starts this long after its time is late (the Mac was off, or the platform was down). */
const LATE_MS = 5 * 60_000;
/** How often a request run is looked at while it works; tests shorten it. */
export const scheduleTimes = { watchMs: 30_000 };
export const DEFAULT_WALL_MINUTES = 60;
export const MAX_WALL_MINUTES = 240;
export const DEFAULT_TOKEN_CAP = 400_000;
/** The zone a cron is read in when none is given: the market's. */
export const DEFAULT_ZONE = "Asia/Shanghai";

export type ScheduleInput = {
  name: string;
  kind: "refresh" | "request";
  dataset?: string;
  request?: string;
  agent?: string;
  project?: string;
  timing: Timing;
  wallMinutes?: number;
  tokenCap?: number;
};

type Deps = { studio: () => Studio };

/** What a run's watcher needs to know of the schedule's conversation: whether anything still works there. */
async function settled(studio: Studio, conversation: string, context: Context): Promise<"working" | "done" | "waits"> {
  if (await studio.conversations.busy(conversation, context)) return "working";
  const units = Object.values((await studio.harness.snapshot(WorkDoc, conversationId(conversation)!, context))?.units ?? {});
  if (units.some((unit) => unit.status === "running")) return "working";
  return units.some((unit) => unit.status === "waiting_input") ? "waits" : "done";
}

async function totalTokens(studio: Studio, conversation: string, context: Context): Promise<number> {
  return (await studio.conversations.usage(conversation, context)).total.totalTokens;
}

export function schedulesExtension(deps: Deps) {
  async function scheduleActor(caller: GrantReader, context: Context): Promise<string> {
    const binding = await caller.snapshot(BindingDoc, caller.conversationId, context);
    if (binding?.trial) throw new RequestError("A trial cannot change or run schedules");
    return binding?.node ?? ROOT;
  }

  async function refreshSource(schedule: Schedule): Promise<string> {
    const grant = schedule.refreshGrant;
    if (!grant) throw new RequestError("This refresh has no recorded authorization. Review and save the schedule on the Schedules page to authorize it.");
    const { engine } = deps.studio();
    const { connector } = await engine.datasetRefreshSource(schedule.dataset!);
    if (grant.kind === "agent" && (grant.connector !== connector || !(await connectorsInForce(engine, grant.node, [grant.connector], REFRESH_TOOL)).length)) {
      throw new RequestError(`The ${connector} connector is no longer authorized for this schedule. Review its data source and authorization before running it.`);
    }
    return connector;
  }

  const overlap = (schedule: Schedule, generation: number) => {
    if (schedule.generation !== generation || schedule.state !== "active" || schedule.next === undefined || schedule.next > Date.now()) return;
    const n = Math.max(0, ...schedule.runs.map((run) => run.n)) + 1;
    schedule.runs = recentRuns([...schedule.runs, { n, due: schedule.next, outcome: "skipped" as const, note: "The previous run was still going; missed occurrences since this due time are coalesced" }]);
    setNext(schedule, nextRun(schedule.timing, Date.now()));
  };
  const finish = (schedule: Schedule, n: number, outcome: RunOutcome, generation: number, note?: string, refreshed?: Run["refreshed"]) => {
    // Preserve the original row/root even when later occurrences were recorded as skipped.
    overlap(schedule, generation);
    const run = schedule.runs.find((item) => item.n === n);
    if (run) Object.assign(run, { outcome, ended: Date.now(), ...(note ? { note: note.slice(0, 600) } : {}), ...(refreshed ? { refreshed } : {}) });
    schedule.runs = recentRuns(schedule.runs);
  };

  /** One runner per active schedule and generation: sleeps until the next run, runs it, and waits for the next. */
  // `looks` changes on every look, since a commit that changes nothing does not run the phase again.
  const Runner = defineTask<{ id: string; generation: number }, { phase: "wait"; after?: number } | { phase: "watch"; n: number; started: number; tokens: number; looks: number }, null>({
    name: "raqs.schedule",
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: async (task, runtime, context) => {
        const end = () => runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
        const current = async () => {
          const schedule = (await runtime.snapshot(SchedulesDoc, context))?.items[task.input.id];
          return schedule && schedule.state === "active" && schedule.generation === task.input.generation && schedule.next !== undefined ? schedule : undefined;
        };
        const before = await current();
        if (!before) return void (await end());
        await runtime.sleep(before.next!, context);
        const schedule = await current();
        if (!schedule) return void (await end());
        const studio = deps.studio();
        const due = schedule.next!;
        const late = Date.now() - due > LATE_MS;
        const n = Math.max(0, ...schedule.runs.map((run) => run.n)) + 1;
        // A run still going makes this one skipped: no run doubles.
        if (schedule.runs.some((run) => run.outcome === "running")) {
          await runtime.commit(async (tx) => {
            const item = (await tx.doc(SchedulesDoc)).items[schedule.id];
            if (!item || item.generation !== task.input.generation || item.state !== "active") return { status: "terminal", outcome: { status: "completed", result: null } };
            overlap(item, task.input.generation);
            return { status: "running", checkpoint: { phase: "wait", after: n } };
          }, context);
          return;
        }
        let admitted = false;
        await runtime.commit(async (tx) => {
          const item = (await tx.doc(SchedulesDoc)).items[schedule.id];
          if (!item || item.generation !== task.input.generation || item.state !== "active") return undefined;
          item.runs = recentRuns([...item.runs, { n, due, started: Date.now(), outcome: "running" as const, ...(late ? { late: true } : {}), ...(item.kind === "request" ? { root: `schedule:${item.id}:${n}` } : {}) }]);
          setNext(item, nextRun(item.timing, due));
          admitted = true;
          return undefined;
        }, context);
        if (!admitted) return void (await end());
        if (schedule.kind === "refresh") {
          let outcome: RunOutcome = "done";
          let note: string | undefined;
          let refreshed: Run["refreshed"];
          try {
            const connector = await refreshSource(schedule);
            const result = (await studio.engine.call("data.refresh", { dataset: schedule.dataset! }, { kind: "workspace" }, `schedule:${schedule.id}:${n}`, { schedule: schedule.id }, undefined, dataSecrets(studio.pluginSettings, [connector]))) as JsonObject;
            note = refreshNote(result);
            const revisions = (result.continuity as { differ?: number } | undefined)?.differ;
            if (typeof result.id === "string") refreshed = { dataset: result.id, ...(typeof result.end === "string" ? { end: result.end } : {}), ...(typeof revisions === "number" ? { revisions } : {}) };
          } catch (error) {
            // No trading day since the newest snapshot (a weekend or a holiday) is nothing new, not a failure (§188).
            if (error instanceof EngineError && error.code === "data_current") note = error.detail;
            else {
              outcome = "failed";
              note = error instanceof Error ? error.message : String(error);
              log.warn("a scheduled refresh failed", { schedule: schedule.id, ...errorFields(error) });
            }
          }
          await runtime.commit(async (tx) => {
            const item = (await tx.doc(SchedulesDoc)).items[schedule.id]!;
            finish(item, n, outcome, task.input.generation, note, refreshed);
            return item.next === undefined ? { status: "terminal", outcome: { status: "completed", result: null } } : { status: "running", checkpoint: { phase: "wait", after: n } };
          }, context);
          return;
        }
        // A request run: in the schedule's own conversation, made at its first run.
        let conversation = schedule.conversation;
        try {
          if (!conversation) {
            conversation = (await studio.conversations.create(`Scheduled: ${schedule.name}`, { ...(schedule.agent ? { agent: schedule.agent } : {}), ...(schedule.project ? { project: schedule.project } : {}), autoTitle: false }, context)).id;
            const made = conversation;
            await runtime.commit(async (tx) => {
              (await tx.doc(SchedulesDoc)).items[schedule.id]!.conversation = made;
              return undefined;
            }, context);
          }
          const tokens = await totalTokens(studio, conversation, context);
          const root = `schedule:${schedule.id}:${n}`;
          await studio.conversations.send(conversation, schedule.request!, { root, requestId: root }, context);
          await runtime.commit(() => ({ status: "running", checkpoint: { phase: "watch", n, started: Date.now(), tokens, looks: 0 } }), context);
        } catch (error) {
          log.warn("a scheduled request did not start", { schedule: schedule.id, ...errorFields(error) });
          await runtime.commit(async (tx) => {
            const item = (await tx.doc(SchedulesDoc)).items[schedule.id]!;
            finish(item, n, "failed", task.input.generation, error instanceof Error ? error.message : String(error));
            return item.next === undefined ? { status: "terminal", outcome: { status: "completed", result: null } } : { status: "running", checkpoint: { phase: "wait", after: n } };
          }, context);
        }
      },
      watch: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "watch") return;
        const { n, started, tokens } = task.state.checkpoint;
        await runtime.sleep(Date.now() + scheduleTimes.watchMs, context);
        const schedule = (await runtime.snapshot(SchedulesDoc, context))?.items[task.input.id];
        const studio = deps.studio();
        if (!schedule?.conversation) return void (await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context));
        const state = await settled(studio, schedule.conversation, context);
        let outcome: RunOutcome | undefined = state === "working" ? undefined : state;
        let note: string | undefined = state === "waits" ? "Its work waits for the user on something only they can decide" : undefined;
        if (!outcome && Date.now() - started > schedule.wallMinutes * 60_000) {
          outcome = "stopped_wall";
          note = `Stopped after ${schedule.wallMinutes} minutes`;
        } else if (!outcome && (await totalTokens(studio, schedule.conversation, context)) - tokens > schedule.tokenCap) {
          outcome = "stopped_tokens";
          note = `Stopped after ${schedule.tokenCap.toLocaleString("en-US")} tokens`;
        }
        if (!outcome) return void (await runtime.commit(async (tx) => {
          const item = (await tx.doc(SchedulesDoc)).items[schedule.id];
          if (item) overlap(item, task.input.generation);
          return { status: "running", checkpoint: { phase: "watch", n, started, tokens, looks: task.state.checkpoint.phase === "watch" ? task.state.checkpoint.looks + 1 : 1 } };
        }, context));
        if (outcome === "stopped_wall" || outcome === "stopped_tokens") {
          await studio.conversations.abort(schedule.conversation, context).catch((error: unknown) => log.warn("a scheduled run was not stopped", { schedule: schedule.id, ...errorFields(error) }));
          // Its units stop with it, as a take-back stops them (§59).
          const handle = await studio.conversations.conversation(schedule.conversation, context);
          for (const [name, unit] of Object.entries((await studio.harness.snapshot(WorkDoc, handle.id, context))?.units ?? {})) {
            if (!["running", "waiting_input", "paused"].includes(unit.status)) continue;
            await studio.extensions.work.stop(studio.harness, handle, name, "cancel", context).catch((error: unknown) => log.warn("a scheduled run's unit was not stopped", { schedule: schedule.id, unit: name, ...errorFields(error) }));
          }
        }
        // The run's answer waits in its conversation: marked unread until the user opens it.
        await studio.conversations.update(schedule.conversation, { unread: true }, context).catch((error: unknown) => log.warn("a scheduled run's conversation was not marked", { schedule: schedule.id, ...errorFields(error) }));
        const generation = task.input.generation;
        await runtime.commit(async (tx) => {
          const item = (await tx.doc(SchedulesDoc)).items[schedule.id]!;
          finish(item, n, outcome!, generation, note);
          const live = item.state === "active" && item.generation === generation && item.next !== undefined;
          return live ? { status: "running", checkpoint: { phase: "wait", after: n } } : { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: (_task, runtime, context) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

  /** The hidden conversation that hosts the runners: never in the user's list, made once. */
  async function home(harness: Harness, context: Context): Promise<ConversationId> {
    const existing = (await harness.snapshot(SchedulesDoc, context))?.home;
    if (existing) return conversationId(existing)!;
    const studio = deps.studio();
    const model = studio.settings.model;
    const conversation = await harness.createConversation({ ownership: { kind: "ownerless" }, agent: { model: { provider: model.provider, modelId: model.modelId }, thinkingLevel: model.thinking, extensions: [] } }, context);
    await harness.commit(async (tx) => {
      const doc = await tx.doc(SchedulesDoc);
      doc.home ??= conversationKey(conversation.id);
    }, context);
    return conversationId((await harness.snapshot(SchedulesDoc, context))!.home!)!;
  }

  /** Starts the runner of an active schedule at its current generation. */
  async function arm(harness: Harness, id: string, context: Context) {
    const at = await home(harness, context);
    await harness.commit(async (tx) => {
      const schedule = (await tx.doc(SchedulesDoc)).items[id];
      if (!schedule || schedule.state !== "active" || schedule.next === undefined) return;
      await tx.createTask(Runner, { id, generation: schedule.generation }, { ownership: { kind: "conversation" }, conversationId: at, background: true });
    }, context);
  }

  const schedules = {
    async list(harness: Harness, context: Context = BG): Promise<Schedule[]> {
      return Object.values((await harness.snapshot(SchedulesDoc, context))?.items ?? {}).sort((a, b) => a.created - b.created);
    },
    /** Makes a schedule, or changes one (`id`), and starts its runner when it is active. */
    async set(harness: Harness, input: ScheduleInput & { id?: string; by: "user" | "assistant" }, context: Context = BG, caller?: GrantReader): Promise<Schedule> {
      validate(input);
      if (input.by === "assistant" && !caller) throw new RequestError("An assistant schedule needs its calling conversation");
      const node = caller && await scheduleActor(caller, context);
      let refreshGrant: RefreshGrant | undefined;
      if (input.kind === "refresh") {
        if (caller && node) {
          const { engine } = deps.studio();
          const { connector } = await engine.datasetRefreshSource(input.dataset!);
          if (!(await liveConnectors(engine, caller, context, REFRESH_TOOL)).some(item => item.id === connector)) throw new RequestError(`The ${connector} connector must be mounted to schedule this refresh`);
          refreshGrant = { kind: "agent", node, connector };
        } else refreshGrant = { kind: "user" };
      }
      const timing = input.timing.kind === "cron" ? { ...input.timing, zone: input.timing.zone || DEFAULT_ZONE } : input.timing;
      const id = await harness.commit(async (tx) => {
        const doc = await tx.doc(SchedulesDoc);
        const before = input.id ? doc.items[input.id] : undefined;
        if (input.id && !before) throw new RequestError(`No schedule ${input.id}`);
        const key = before?.id ?? `s${doc.next++}`;
        const next = nextRun(timing, Date.now());
        doc.items[key] = {
          id: key,
          name: input.name.slice(0, 120),
          kind: input.kind,
          ...(input.kind === "refresh" ? { dataset: input.dataset! } : { request: input.request!.slice(0, 4000) }),
          ...(refreshGrant ? { refreshGrant } : {}),
          ...(input.agent ? { agent: input.agent } : {}),
          ...(input.project ? { project: input.project } : {}),
          timing,
          state: before?.state ?? "active",
          wallMinutes: Math.min(input.wallMinutes ?? before?.wallMinutes ?? DEFAULT_WALL_MINUTES, MAX_WALL_MINUTES),
          tokenCap: input.tokenCap ?? before?.tokenCap ?? DEFAULT_TOKEN_CAP,
          ...(before?.conversation ? { conversation: before.conversation } : {}),
          ...(next !== undefined ? { next } : {}),
          generation: (before?.generation ?? 0) + 1,
          runs: before?.runs ?? [],
          created: before?.created ?? Date.now(),
          by: before?.by ?? input.by,
        };
        return key;
      }, context);
      await arm(harness, id, context);
      return (await harness.snapshot(SchedulesDoc, context))!.items[id]!;
    },
    /** Pause, resume, or run now (a run due at once, the schedule's timing unchanged after it). */
    async control(harness: Harness, id: string, action: "pause" | "resume" | "run_now", context: Context = BG, caller?: GrantReader): Promise<Schedule> {
      const node = caller && await scheduleActor(caller, context);
      const before = caller && action !== "pause" ? (await harness.snapshot(SchedulesDoc, context))?.items[id] : undefined;
      if (before?.kind === "refresh" && caller) {
        const grant = before.refreshGrant;
        if (grant?.kind !== "agent" || grant.node !== node) throw new RequestError("Only the user can start this refresh schedule from the Schedules page");
        const engine = deps.studio().engine;
        if (!(await liveConnectors(engine, caller, context, REFRESH_TOOL)).some(item => item.id === grant.connector)) throw new RequestError(`The ${grant.connector} connector must be mounted to start this refresh`);
      }
      await harness.commit(async (tx) => {
        const schedule = (await tx.doc(SchedulesDoc)).items[id];
        if (!schedule) throw new RequestError(`No schedule ${id}`);
        if (caller && action !== "pause" && before?.generation !== schedule.generation) throw new RequestError("The schedule changed while it was being checked. Read it again before starting it.");
        if (action === "pause") schedule.state = "paused";
        if (action === "resume") {
          schedule.state = "active";
          setNext(schedule, nextRun(schedule.timing, Date.now()));
        }
        if (action === "run_now") {
          if (schedule.runs.some((run) => run.outcome === "running")) throw new RequestError("A run of this schedule is still going");
          schedule.state = "active";
          schedule.next = Date.now();
        }
        schedule.generation += 1;
      }, context);
      await arm(harness, id, context);
      return (await harness.snapshot(SchedulesDoc, context))!.items[id]!;
    },
    /** The user's: its runner ends; its conversation stays, as any conversation. */
    async remove(harness: Harness, id: string, context: Context = BG): Promise<{ removed: string }> {
      await harness.commit(async (tx) => {
        const doc = await tx.doc(SchedulesDoc);
        if (!doc.items[id]) throw new RequestError(`No schedule ${id}`);
        delete doc.items[id];
      }, context);
      return { removed: id };
    },
  };

  const timingSchema = Type.Object({
    kind: Type.Union([Type.Literal("once"), Type.Literal("every"), Type.Literal("cron"), Type.Literal("manual")]),
    at: Type.Optional(Type.String({ description: "once: an ISO time with its offset, such as 2026-10-27T16:30:00+08:00" })),
    minutes: Type.Optional(Type.Integer({ minimum: 5, description: "every: minutes between runs" })),
    expr: Type.Optional(Type.String({ description: "cron: five fields, minute hour day-of-month month day-of-week; 30 16 * * 1-5 is weekdays at 16:30" })),
    zone: Type.Optional(Type.String({ description: `cron: an IANA time zone; ${DEFAULT_ZONE} when left out` })),
  });

  const set = defineTool({
    name: "schedule_set",
    description:
      "Make a schedule the user asked for, or change one (give its id): a dataset brought up to date on a clock (kind refresh), " +
      "or a request run by itself in its own conversation (kind request), for example every trading day after the close. " +
      "A run's work goes on without the user: its questions take their recommended options, and adopting, publishing, deleting, " +
      "sending or raising a budget waits for them. Deleting a schedule is the user's, on the Schedules page.",
    parameters: Type.Object({
      id: Type.Optional(Type.String()),
      name: Type.String({ minLength: 1, maxLength: 120 }),
      kind: Type.Union([Type.Literal("refresh"), Type.Literal("request")]),
      dataset: Type.Optional(Type.String({ description: "refresh: the dataset id" })),
      request: Type.Optional(Type.String({ maxLength: 4000, description: "request: the request in the user's words, complete on its own" })),
      agent: Type.Optional(Type.String({ description: "request: a roster agent to run it; the Research Assistant when left out" })),
      project: Type.Optional(Type.String()),
      timing: timingSchema,
      wall_minutes: Type.Optional(Type.Integer({ minimum: 5, maximum: MAX_WALL_MINUTES })),
    }),
    execute: async (args, api, context) => {
      const harness = deps.studio().harness;
      const timing = toTiming(args.timing);
      const made = await schedules.set(harness, { ...(args.id ? { id: args.id } : {}), name: args.name, kind: args.kind, ...(args.dataset ? { dataset: args.dataset } : {}), ...(args.request ? { request: args.request } : {}), ...(args.agent ? { agent: args.agent } : {}), ...(args.project ? { project: args.project } : {}), timing, ...(args.wall_minutes ? { wallMinutes: args.wall_minutes } : {}), by: "assistant" }, context, api);
      return { output: [{ type: "text", text: JSON.stringify(view(made)) }] };
    },
  });

  const list = defineTool({
    name: "schedule_list",
    description: "List the user's schedules: what each runs, when it runs next, and how its last runs went.",
    parameters: Type.Object({}),
    execute: async (_args, _api, context) => ({ output: [{ type: "text", text: JSON.stringify((await schedules.list(deps.studio().harness, context)).map(view)) }] }),
  });

  const control = defineTool({
    name: "schedule_control",
    description: "Pause a schedule, resume it, or run it now once, as the user asked.",
    parameters: Type.Object({ id: Type.String(), action: Type.Union([Type.Literal("pause"), Type.Literal("resume"), Type.Literal("run_now")]) }),
    execute: async (args, api, context) => ({ output: [{ type: "text", text: JSON.stringify(view(await schedules.control(deps.studio().harness, args.id, args.action, context, api))) }] }),
  });

  return { extension: defineExtension({ name: "schedules", tools: [set, list, control], tasks: [Runner] }), schedules };
}

/** A document holds no undefined: a schedule with no next run has none. */
function setNext(schedule: Schedule, next: number | undefined): void {
  if (next === undefined) delete schedule.next;
  else schedule.next = next;
}

function validate(input: ScheduleInput): void {
  if (!input.name.trim()) throw new RequestError("A schedule needs a name");
  if (input.kind === "refresh" && !input.dataset) throw new RequestError("A refresh schedule names its dataset");
  if (input.kind === "request" && !input.request?.trim()) throw new RequestError("A request schedule needs the request's words");
  if (input.wallMinutes !== undefined && (input.wallMinutes < 5 || input.wallMinutes > MAX_WALL_MINUTES)) throw new RequestError(`A run's limit is from 5 to ${MAX_WALL_MINUTES} minutes`);
  try {
    checkTiming(input.timing.kind === "cron" ? { ...input.timing, zone: input.timing.zone || DEFAULT_ZONE } : input.timing);
  } catch (error) {
    throw new RequestError(error instanceof Error ? error.message : String(error));
  }
}

/** A timing from the tools' and the routes' words. */
export function toTiming(raw: { kind: string; at?: string | number; minutes?: number; expr?: string; zone?: string }): Timing {
  switch (raw.kind) {
    case "once": {
      const at = typeof raw.at === "number" ? raw.at : Date.parse(raw.at ?? "");
      if (!Number.isFinite(at)) throw new RequestError("once needs `at`, a time such as 2026-10-27T16:30:00+08:00");
      return { kind: "once", at };
    }
    case "every":
      if (!raw.minutes) throw new RequestError("every needs `minutes`");
      return { kind: "every", minutes: raw.minutes };
    case "cron":
      if (!raw.expr) throw new RequestError("cron needs `expr`");
      return { kind: "cron", expr: raw.expr, zone: raw.zone || DEFAULT_ZONE };
    case "manual":
      return { kind: "manual" };
    default:
      throw new RequestError("timing.kind is once, every, cron or manual");
  }
}

/** A schedule as lists show it: its next run as a time, and its last five runs. */
export function view(schedule: Schedule) {
  return {
    ...schedule,
    next: schedule.next === undefined ? null : new Date(schedule.next).toISOString(),
    runs: recentRuns(schedule.runs, 5).map((run) => ({ ...run, due: new Date(run.due).toISOString() })),
  };
}

/** What a refresh did, in a line: the new days it brought, or that none were there. */
function refreshNote(result: JsonObject): string {
  const id = typeof result.id === "string" ? result.id : undefined;
  const end = typeof result.end === "string" ? result.end : undefined;
  return id ? `Refreshed to ${end ?? "the latest day"} (${id})` : "Refreshed";
}

export type SchedulesApi = ReturnType<typeof schedulesExtension>["schedules"];

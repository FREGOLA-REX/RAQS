// Existing schedule DTOs, formatting and acknowledgement boundaries. The host owns the clock and dispatch.
import { MARK, NEEDS } from "../ui/states.ts";
import { localeTag } from "../i18n/locale.ts";
import { data } from "../i18n/data.ts";

const copy = data.timing;
export type Timing = { kind: "once"; at: number } | { kind: "every"; minutes: number } | { kind: "cron"; expr: string; zone: string } | { kind: "manual" };
export type ScheduleRun = { n: number; due: string; started?: number; ended?: number; outcome: "running" | "done" | "waits" | "failed" | "skipped" | "stopped_wall" | "stopped_tokens"; late?: boolean; note?: string };
export type Schedule = { id: string; generation: number; name: string; kind: "refresh" | "request"; dataset?: string; request?: string; agent?: string; project?: string; timing: Timing; state: "active" | "paused"; wallMinutes: number; tokenCap?: number; conversation?: string; next: string | null; runs: ScheduleRun[] };
export type Cadence = "weekdays" | "daily" | "weekly" | "every" | "manual" | "once" | "custom";
export type ScheduleDraft = { name: string; kind: Schedule["kind"]; request: string; dataset: string; agent: string; project: string; cadence: Cadence; time: string; weekday: string; zone: string; minutes: string; wallMinutes: string; tokenCap: string; expression: string; once: string; baseGeneration?: number };
export type ScheduleWrite = { name: string; kind: Schedule["kind"]; request?: string; dataset?: string; agent?: string; project?: string; timing: Timing; wall_minutes?: number; token_cap?: number };
export const browserTimeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

export function scheduleDate(value: string | number | undefined, zone: string): string {
  if (value === undefined || !Number.isFinite(new Date(value).getTime())) return copy.timeUnavailable;
  try { return new Intl.DateTimeFormat(localeTag, { timeZone: zone, year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(new Date(value)); }
  catch { return copy.zoneUnavailable; }
}
export function localDateTime(at: number): string {
  const date = new Date(at), pad = (n: number) => String(n).padStart(2, "0");
  return Number.isFinite(date.getTime()) ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}` : "";
}
export const WEEKDAYS = [copy.weekdays.sunday, copy.weekdays.monday, copy.weekdays.tuesday, copy.weekdays.wednesday, copy.weekdays.thursday, copy.weekdays.friday, copy.weekdays.saturday];
export function timingText(timing: Timing, displayZone = browserTimeZone()): string {
  switch (timing.kind) {
    case "manual": return copy.onlyWhenRun;
    case "once": return copy.once(scheduleDate(timing.at, displayZone), displayZone);
    case "every": return timing.minutes % 60 === 0 ? copy.everyHours(timing.minutes / 60) : copy.everyMinutes(timing.minutes);
    case "cron": {
      const match = /^(\d{1,2}) (\d{1,2}) \* \* (1-5|\*|[0-7])$/.exec(timing.expr.trim());
      const days = match?.[3] === "1-5" ? copy.onWeekdays : match?.[3] === "*" ? copy.everyDay : match ? copy.everyWeekday(WEEKDAYS[Number(match[3]) % 7]!) : "";
      return match ? copy.at(days, `${match[2]!.padStart(2, "0")}:${match[1]!.padStart(2, "0")}`, timing.zone) : copy.custom(timing.expr, timing.zone);
    }
  }
}
export function scheduleDraft(initial: Schedule | undefined, zone: string): ScheduleDraft {
  const value: ScheduleDraft = { name: initial?.name ?? "", kind: initial?.kind ?? "request", request: initial?.request ?? "", dataset: initial?.dataset ?? "", agent: initial?.agent ?? "", project: initial?.project ?? "", cadence: "weekdays", time: "16:30", weekday: "1", zone, minutes: "60", wallMinutes: String(initial?.wallMinutes ?? 60), tokenCap: initial?.tokenCap ? String(initial.tokenCap) : "", expression: "", once: "", baseGeneration: initial?.generation };
  const timing = initial?.timing;
  if (!timing) return value;
  if (timing.kind === "cron") {
    const match = /^(\d{1,2}) (\d{1,2}) \* \* (1-5|\*|[0-7])$/.exec(timing.expr.trim());
    const cadence: Cadence = !match ? "custom" : match[3] === "1-5" ? "weekdays" : match[3] === "*" ? "daily" : "weekly";
    return { ...value, zone: timing.zone, expression: timing.expr, cadence, ...(match ? { time: `${match[2]!.padStart(2, "0")}:${match[1]!.padStart(2, "0")}` } : {}), ...(cadence === "weekly" ? { weekday: String(Number(match![3]) % 7) } : {}) };
  }
  return { ...value, cadence: timing.kind, ...(timing.kind === "every" ? { minutes: String(timing.minutes) } : timing.kind === "once" ? { once: localDateTime(timing.at) } : {}) };
}
/** Two ways to start a first schedule (platform design §156): each fills the new-schedule form for the user to change or
 * save; nothing is created until they save. `dataset` is the newest refreshable public data, when there is one. */
export const SCHEDULE_STARTS = [
  { key: "refresh", icon: "database", title: copy.starts.refreshTitle, detail: copy.starts.refreshDetail },
  { key: "review", icon: "chart", title: copy.starts.reviewTitle, detail: copy.starts.reviewDetail },
] as const;

export function startDraft(key: (typeof SCHEDULE_STARTS)[number]["key"], zone: string, dataset = ""): ScheduleDraft {
  const blank = scheduleDraft(undefined, zone);
  return key === "refresh"
    ? { ...blank, name: copy.refreshName, kind: "refresh", dataset, cadence: "weekdays", time: "16:30" }
    : { ...blank, name: copy.reviewName, kind: "request", request: copy.reviewRequest, cadence: "weekly", weekday: "1", time: "09:00", wallMinutes: "30" };
}

export function draftTiming(draft: ScheduleDraft, initial?: Schedule, now = Date.now()): Timing {
  if (draft.cadence === "manual") return { kind: "manual" };
  if (draft.cadence === "every") {
    const minutes = Number(draft.minutes);
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 44640) throw Error(copy.errors.interval);
    return { kind: "every", minutes };
  }
  if (draft.cadence === "once") {
    if (initial?.timing.kind === "once" && draft.once === localDateTime(initial.timing.at)) return initial.timing;
    const at = new Date(draft.once).getTime();
    if (!Number.isFinite(at) || localDateTime(at) !== draft.once.slice(0, 16) || at <= now) throw Error(copy.errors.future);
    return { kind: "once", at };
  }
  const zone = draft.zone.trim();
  try { if (!zone) throw Error(); new Intl.DateTimeFormat("en-US", { timeZone: zone }); } catch { throw Error(copy.errors.zone); }
  if (draft.cadence === "custom") {
    const expr = draft.expression.trim();
    if (expr.split(/\s+/).length !== 5) throw Error(copy.errors.cronFields);
    return { kind: "cron", expr, zone };
  }
  const time = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(draft.time);
  if (!time) throw Error(copy.errors.time);
  if (draft.cadence === "weekly" && !/^[0-6]$/.test(draft.weekday)) throw Error(copy.errors.weekday);
  return { kind: "cron", expr: `${Number(time[2])} ${Number(time[1])} * * ${draft.cadence === "weekdays" ? "1-5" : draft.cadence === "weekly" ? draft.weekday : "*"}`, zone };
}
export function scheduleWrite(draft: ScheduleDraft, initial?: Schedule): ScheduleWrite {
  const name = draft.name.trim(), text = draft.request.trim(), dataset = draft.dataset.trim(), wall = Number(draft.wallMinutes);
  const rawTokenCap = draft.tokenCap.trim();
  const tokenCap = rawTokenCap ? Number(rawTokenCap) : undefined;
  const agent = draft.agent.trim() || initial?.agent;
  const project = draft.project.trim() || initial?.project;
  if (!name || name.length > 120) throw Error(copy.errors.name);
  if (draft.kind === "request" && (!text || text.length > 4000)) throw Error(copy.errors.instructions);
  if (draft.kind === "refresh" && !dataset) throw Error(copy.errors.dataset);
  if (draft.kind === "request" && (!Number.isFinite(wall) || wall < 5 || wall > 240)) throw Error(copy.errors.limit);
  if (tokenCap !== undefined && (!Number.isSafeInteger(tokenCap) || tokenCap < 1_000)) throw Error("Token cap must be an integer >= 1000");
  return {
    name,
    kind: draft.kind,
    ...(draft.kind === "request" ? { request: text, wall_minutes: wall, ...(tokenCap !== undefined ? { token_cap: tokenCap } : {}) } : { dataset }),
    timing: draftTiming(draft, initial),
    ...(draft.kind === "request" && agent ? { agent } : {}),
    ...(draft.kind === "request" && project ? { project } : {}),
  };
}
function receipt(value: unknown): Schedule {
  const row = value as Schedule | null;
  const timing = row?.timing;
  const validTiming = timing?.kind === "manual" || (timing?.kind === "once" && Number.isFinite(timing.at)) || (timing?.kind === "every" && Number.isFinite(timing.minutes)) || (timing?.kind === "cron" && typeof timing.expr === "string" && typeof timing.zone === "string");
  if (!row || typeof row.id !== "string" || !row.id || typeof row.name !== "string" || !["request", "refresh"].includes(row.kind) || !Number.isInteger(row.generation) || row.generation < 1 || !["active", "paused"].includes(row.state) || !validTiming || !Number.isFinite(row.wallMinutes) || !(row.next === null || typeof row.next === "string") || !Array.isArray(row.runs) || row.runs.some(run => !run || !Number.isInteger(run.n) || typeof run.due !== "string" || typeof run.outcome !== "string" || (run.note !== undefined && typeof run.note !== "string"))) throw Error(copy.errors.notSaved);
  return row;
}
function sameTiming(a: Timing, b: Timing): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case "manual": return true;
    case "once": return b.kind === "once" && a.at === b.at;
    case "every": return b.kind === "every" && a.minutes === b.minutes;
    case "cron": return b.kind === "cron" && a.expr.trim().replace(/\s+/g, " ") === b.expr.trim().replace(/\s+/g, " ") && a.zone === b.zone;
  }
}
export function savedSchedule(value: unknown, input: ScheduleWrite, id?: string): Schedule {
  const row = receipt(value);
  if ((id && row.id !== id) || row.name !== input.name || row.kind !== input.kind || !sameTiming(row.timing, input.timing) || (input.request !== undefined && row.request !== input.request) || (input.dataset !== undefined && row.dataset !== input.dataset) || (input.wall_minutes !== undefined && row.wallMinutes !== input.wall_minutes) || (input.agent !== undefined && row.agent !== input.agent) || (input.project !== undefined && row.project !== input.project)) throw Error(copy.errors.settings);
  return row;
}
export function controlledSchedule(value: unknown, before: Schedule, action: "pause" | "resume" | "run"): Schedule {
  const row = receipt(value);
  if (row.id !== before.id || row.generation <= before.generation || row.state !== (action === "pause" ? "paused" : "active")) throw Error(copy.errors.control);
  if (action === "run" && row.next === null && !row.runs.some(run => run.n > Math.max(0, ...before.runs.map(item => item.n)))) throw Error(copy.errors.noRun);
  return row;
}
/** A same/newer-generation reader already includes the save and may know more about its current run. */
export function mergeSchedule(rows: readonly Schedule[], saved: Schedule): Schedule[] {
  const existing = rows.find(row => row.id === saved.id);
  if (existing && existing.generation >= saved.generation) return [...rows];
  return existing ? rows.map(row => row.id === saved.id ? saved : row) : [...rows, saved];
}
export const runReading = (run: ScheduleRun) => ({
  running: { label: MARK.working.label, tone: MARK.working.tone, icon: "clock" }, done: MARK.done, waits: { label: NEEDS.answer, tone: "warn", icon: "ask" }, failed: MARK.failed, skipped: { label: copy.skipped, tone: "quiet", icon: "clock" }, stopped_wall: { label: copy.timeLimit, tone: "warn", icon: "clock" }, stopped_tokens: { label: copy.usageLimit, tone: "warn", icon: "alert" },
}[run.outcome] ?? { label: copy.recorded, tone: "quiet", icon: "clock" });

// When a schedule runs next (platform design §73.3): once at a time, every N minutes, by a five-field cron expression
// read in an IANA time zone, or only when asked. Times are epoch milliseconds in UTC; a cron's fields are the wall clock
// of its zone, so a daylight-saving change moves the UTC time and never the local one.

export type Timing =
  | { kind: "once"; at: number }
  | { kind: "every"; minutes: number }
  | { kind: "cron"; expr: string; zone: string }
  | { kind: "manual" };

const MINUTE = 60_000;
/** A cron expression that matches nothing within this many days is refused. */
const HORIZON_DAYS = 400;

type Fields = { minute: Set<number>; hour: Set<number>; day: Set<number>; month: Set<number>; weekday: Set<number>; anyDay: boolean; anyWeekday: boolean };

function field(text: string, low: number, high: number, name: string): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part.trim());
    if (!match) throw new Error(`Cron ${name} "${part}" is not a number, range, list or step`);
    const step = match[4] === undefined ? 1 : Number(match[4]);
    const from = match[1] === "*" ? low : Number(match[2]);
    const to = match[1] === "*" ? high : match[3] === undefined ? (match[4] === undefined ? from : high) : Number(match[3]);
    if (step < 1 || from < low || to > high || from > to) throw new Error(`Cron ${name} "${part}" is outside ${low}-${high}`);
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return values;
}

/** The five fields: minute, hour, day of month, month, day of week (0 or 7 is Sunday). */
export function parseCron(expr: string): Fields {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error("A cron expression has five fields: minute, hour, day of month, month, day of week");
  const weekday = field(parts[4]!, 0, 7, "day of week");
  if (weekday.has(7)) weekday.add(0);
  return {
    minute: field(parts[0]!, 0, 59, "minute"),
    hour: field(parts[1]!, 0, 23, "hour"),
    day: field(parts[2]!, 1, 31, "day of month"),
    month: field(parts[3]!, 1, 12, "month"),
    weekday,
    anyDay: parts[2] === "*",
    anyWeekday: parts[4] === "*",
  };
}

const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

function localFields(at: number, format: Intl.DateTimeFormat) {
  const parts = Object.fromEntries(format.formatToParts(new Date(at)).map((part) => [part.type, part.value]));
  return { month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, minute: Number(parts.minute), weekday: WEEKDAYS[parts.weekday!]! };
}

/** The first minute after `after` that the expression matches in `zone`. Standard cron: when both day of month and day of
 * week are restricted, either matches. */
export function nextCron(expr: string, zone: string, after: number): number {
  const fields = parseCron(expr);
  const format = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", weekday: "short" });
  let at = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  const end = after + HORIZON_DAYS * 24 * 60 * MINUTE;
  while (at <= end) {
    const local = localFields(at, format);
    const dayMatches = fields.anyDay && fields.anyWeekday ? true : fields.anyDay ? fields.weekday.has(local.weekday) : fields.anyWeekday ? fields.day.has(local.day) : fields.day.has(local.day) || fields.weekday.has(local.weekday);
    if (!fields.month.has(local.month) || !dayMatches) {
      at += ((23 - local.hour) * 60 + (60 - local.minute)) * MINUTE;
      continue;
    }
    if (!fields.hour.has(local.hour)) {
      at += (60 - local.minute) * MINUTE;
      continue;
    }
    if (fields.minute.has(local.minute)) return at;
    // The next matching minute of this hour, or the next hour.
    const later = [...fields.minute].filter((minute) => minute > local.minute).sort((a, b) => a - b)[0];
    at += ((later ?? 60) - local.minute) * MINUTE;
  }
  throw new Error(`The cron expression "${expr}" matches no time within ${HORIZON_DAYS} days`);
}

/** The next run after `after`, or undefined when the timing has none (manual, or once and passed). */
export function nextRun(timing: Timing, after: number): number | undefined {
  switch (timing.kind) {
    case "once":
      return timing.at > after ? timing.at : undefined;
    case "every":
      return after + timing.minutes * MINUTE;
    case "cron":
      return nextCron(timing.expr, timing.zone, after);
    case "manual":
      return undefined;
  }
}

/** Refuses a timing that cannot run: a bad expression or zone, a step under five minutes. */
export function checkTiming(timing: Timing): void {
  if (timing.kind === "every" && (!Number.isInteger(timing.minutes) || timing.minutes < 5 || timing.minutes > 60 * 24 * 31)) throw new Error("every runs from every 5 minutes to every 31 days");
  if (timing.kind === "cron") {
    new Intl.DateTimeFormat("en-US", { timeZone: timing.zone });
    nextCron(timing.expr, timing.zone, Date.now());
  }
  if (timing.kind === "once" && !Number.isFinite(timing.at)) throw new Error("once needs a time");
}

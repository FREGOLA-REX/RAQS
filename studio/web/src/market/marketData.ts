// A symbol's bars and a run's trades on it, as the host reads them (platform design §168, host §186). Every price,
// quantity and P&L comes from the host; this module only types, places and orders them.

/** A day's prices on one basis; a value the dataset does not have is null. */
export type Ohlcv = { open: number | null; high: number | null; low: number | null; close: number | null; volume: number | null };
/** One session: prices on both bases (adjusted, as runs trade them; traded, as the exchange quoted them), the factor
 * between them, and the symbol's state as known at that session's close (null before anything was recorded). */
export type Bar = { date: string; adjusted: Ohlcv; traded: Ohlcv; factor: number | null; member: boolean | null; tradable: boolean | null; st: boolean | null };
/** `basis` and `states` are the host's own sentences for how the prices and the states were read. */
export type Bars = { dataset: string; symbol: string; basis: string; states: string; last_date: string | null; bars: Bar[] };

/** Which run a reading comes from: a strategy's record (`track`) or a study's search. */
export type RunIdentity = { run: string; split: "track" | "search" | string; dataset: string; window: [string, string] | null; start_equity: number | null };

/** One symbol a run held: when, how many separate holding periods, and its P&L after fees. */
export type HeldSymbol = { symbol: string; first_held: string | null; last_held: string | null; days_held: number; periods: number; pnl: number; share_of_start: number | null; delisting_settlements?: number };
export type Holdings = RunIdentity & { symbols: HeldSymbol[] };

/** A fill, in adjusted units as the run traded and in shares at the quoted price (`traded`, null without that day's
 * factor). */
export type Fill = { date: string; side: "buy" | "sell"; notional: number; fee: number; adjusted: { price: number; quantity: number }; traded: { price: number; quantity: number } | null };
/** A holding period: the first session held to the first session no longer held (null while still held at the window's
 * end), its P&L before and after fees, and the dates of its fills. */
export type HoldingPeriod = { entry: string; exit: string | null; gross: number; fees: number; pnl: number; fills: string[]; exit_reason?: string; exit_type?: string };
export type Holding = RunIdentity & { symbol: string; basis: string; fills: Fill[]; weights: { date: string; weight: number | null }[]; periods: HoldingPeriod[] };
export type Basis = "adjusted" | "traded";

const part = encodeURIComponent;
export const barsPath = (dataset: string, symbol: string) => `/api/market/${part(dataset)}/${part(symbol)}`;
export const holdingsPath = (run: string) => `/api/runs/${part(run)}/holdings`;
export const holdingPath = (run: string, symbol: string) => `/api/runs/${part(run)}/holdings/${part(symbol)}`;

/** Stretches of consecutive sessions where a state holds, as [first, last] dates: outside the index, suspended, ST. */
export function stretches(bars: readonly Bar[], holds: (bar: Bar) => boolean): [string, string][] {
  const found: [string, string][] = [];
  let start: string | undefined, last: string | undefined;
  for (const bar of bars) {
    if (holds(bar)) { start ??= bar.date; last = bar.date; }
    else if (start) { found.push([start, last!]); start = undefined; }
  }
  if (start) found.push([start, last!]);
  return found;
}

/** A moving average of closes over `days` sessions, null until there are that many closes in a row. */
export function movingAverage(bars: readonly Bar[], basis: Basis, days: number): (number | null)[] {
  let sum = 0, run = 0;
  return bars.map((bar, index) => {
    const close = bar[basis].close;
    if (close === null) { sum = 0; run = 0; return null; }
    sum += close; run += 1;
    if (run > days) sum -= bars[index - days]![basis].close!;
    return run >= days ? sum / days : null;
  });
}

/** The holding period a fill belongs to, by the period's own fill dates. */
export const periodOf = (periods: readonly HoldingPeriod[], fill: Fill) => periods.find((period) => period.fills.includes(fill.date));

const time = (date: string) => new Date(`${date.slice(0, 10)}T00:00:00Z`).getTime();

/** Where a stretch sits on a run's window, as left and width fractions; an open stretch runs to the window's end. */
export function placed(window: [string, string], from: string, to: string | null): { left: number; width: number } {
  const start = time(window[0]), span = Math.max(1, time(window[1]) - start);
  const left = Math.min(1, Math.max(0, (time(from) - start) / span));
  const right = Math.min(1, Math.max(left, ((to ? time(to) : time(window[1])) - start) / span));
  return { left, width: Math.max(right - left, 0.004) };
}

/** The symbols in reading order: biggest contribution first, gains before losses of the same size. */
export const byContribution = (symbols: readonly HeldSymbol[]) => [...symbols].sort((a, b) => Math.abs(b.pnl) - Math.abs(a.pnl) || b.pnl - a.pnl);

/** A name in a scheduled rebalance: what the run meant to trade (previous → target) and whether the fills did it. */
export type RebalanceName = { symbol: string; notional: number; target_weight: number | null; filled: "full" | "partial" | "none"; untradable?: true; unfilled_reasons?: string[] };
/** One scheduled rebalance from the run's own decisions (platform §187); `unscheduled` lists that day's orders no decision
 * asked for. `turnover` is a fraction of the account; `cost` is that session's fees in yuan. */
export type Rebalance = { date: string; entered: RebalanceName[]; exited: RebalanceName[]; added: RebalanceName[]; trimmed: RebalanceName[]; unscheduled: RebalanceName[]; turnover: number | null; cost: number | null; holdings_after: number };
export type Rebalances = RunIdentity & { rebalances: Rebalance[] };
/** The portfolio each session: how many names, how concentrated, how much cash, and the industries it was in as the
 * run saw them (`basis` says how that classification was read). Industry weights are shares of the account, one row per
 * day aligned to `names`, so with cash they make the whole. */
export type ExposureDay = { date: string; holdings: number; cash_weight: number; top_weight: number; top5_weight: number };
export type Exposure = RunIdentity & { days: ExposureDay[]; industries: { basis: string; names: string[]; weights: number[][] } };
export const rebalancesPath = (run: string) => `/api/runs/${part(run)}/rebalances`;
export const exposurePath = (run: string) => `/api/runs/${part(run)}/exposure`;

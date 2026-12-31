// A symbol's page in Market (platform design §168): its daily chart on the price basis the reader picks, and, with a
// strategy or a run, that run's holding periods, fills and weight on it, a card for the fill picked, and the periods and
// fills as tables. Every figure is the host's (§186); the page draws and words them.
import { useEffect, useRef, useState } from "react";
import { askAbout } from "../ui/askAbout.ts";
import { ApiError, call, get } from "../api.ts";
import { pageLink } from "../router.ts";
import type { Tracking } from "../strategies/Strategy.tsx";
import { Chart } from "../ui/Chart.tsx";
import { cssColor, isDark } from "../ui/appearance.ts";
import { longDay } from "../ui/dates.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, ErrorNote, Page, Segmented, TableViewport, useLoad } from "../ui/kit.tsx";
import { workspaceNames, type WorkspaceNameCatalog } from "../ui/names.ts";
import { number, signed, signedAmount } from "../ui/numbers.ts";
import { SkeletonChart } from "../ui/Skeleton.tsx";
import { useViewState } from "../ui/viewState.ts";
import { around, fillLine, marketChart, type Palette, stretchQuote } from "./marketChart.ts";
import { type Bars, type Basis, barsPath, type Fill, type Holding, holdingPath, periodOf } from "./marketData.ts";
import "./market.css";
import { common } from "../i18n/common.ts";
import { wave3 } from "../i18n/wave3.ts";
import { report } from "../i18n/report.ts";

const copy = report.market, joins = report.joins;

function rgba(color: string, alpha: number): string {
  const trimmed = color.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    return `rgba(${[1, 3, 5].map((at) => parseInt(trimmed.slice(at, at + 2), 16)).join(", ")}, ${alpha})`;
  }
  if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
    return `rgba(${[1, 2, 3].map((at) => parseInt(trimmed[at]! + trimmed[at]!, 16)).join(", ")}, ${alpha})`;
  }
  const rgbMatch = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/i.exec(trimmed);
  if (rgbMatch) {
    return `rgba(${Math.round(Number(rgbMatch[1]))}, ${Math.round(Number(rgbMatch[2]))}, ${Math.round(Number(rgbMatch[3]))}, ${alpha})`;
  }
  return `rgba(91, 91, 214, ${alpha})`;
}

function palette(): Palette {
  const dark = isDark();
  const accent = cssColor("--accent", dark ? "#a5a5ef" : "#4f4fc4");
  return {
    rise: cssColor("--rise", dark ? "#4ac26b" : "#1a7f37"), fall: cssColor("--fall", dark ? "#ff6b6b" : "#c62828"),
    text: cssColor("--text", dark ? "#edf2fb" : "#161b25"), muted: cssColor("--text-2", dark ? "#b7c1d2" : "#526074"),
    grid: cssColor("--line-subtle", dark ? "rgba(255,255,255,0.065)" : "rgba(30,47,80,0.07)"), surface: cssColor("--surface", dark ? "#1b212c" : "#ffffff"),
    accent, held: rgba(accent, dark ? 0.14 : 0.09), quiet: cssColor("--fill-hover", dark ? "rgba(255,255,255,0.05)" : "rgba(24,24,48,0.045)"),
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font").trim(),
  };
}

const money = (value: number | null | undefined) => number(value, 2);
const tone = (value: number) => (value >= 0 ? "rise" : "fall");
const quantity = (fill: Fill) => (fill.traded ? copy.shares(number(fill.traded.quantity, 0)) : copy.adjustedUnits(number(fill.adjusted.quantity, 2)));
const missing = (error: unknown, ...codes: string[]) => error instanceof ApiError && codes.includes(error.code);

export function Market({ dataset, symbol, strategy, run, at }: { dataset: string; symbol: string; strategy?: string; run?: string; at?: string }) {
  const [basis, setBasis] = useViewState<Basis>("market:basis", () => "adjusted");
  const [picked, setPicked] = useState<number>();
  // Choosing a row moves the chart to it; a marker picked on the chart leaves the window where the reader put it.
  const [reveal, setReveal] = useState<{ from: number; to: number; at: number }>();
  const bars = useLoad(get<Bars>(barsPath(dataset, symbol)), [dataset, symbol]);
  // A strategy shows its record: the run of its version in use (§42), named by the strategy's tracking.
  const tracking = useLoad(strategy ? get<{ strategies: Tracking[] }>("/api/strategies/tracking") : async () => undefined, [strategy]);
  const followed = strategy ? tracking.value?.strategies.find((item) => item.strategy === strategy) : undefined;
  const runId = run ?? followed?.record?.run;
  const holding = useLoad(runId ? get<Holding>(holdingPath(runId, symbol)) : async () => undefined, [runId, symbol]);
  const catalog = useLoad(call<WorkspaceNameCatalog>("workspace.overview"), []);
  const names = workspaceNames(catalog.value ?? {});
  const value = bars.value, trades = holding.value;
  const fill = picked !== undefined ? trades?.fills[picked] : undefined;
  const period = fill && trades ? periodOf(trades.periods, fill) : undefined;
  const total = trades?.periods.reduce((sum, item) => sum + item.pnl, 0);
  const share = (amount: number) => (trades?.start_equity ? amount / trades.start_equity : null);
  const strategyName = followed?.name ?? (strategy ? names.get(strategy) : undefined);
  const notHeld = missing(holding.error, "market_not_held");
  const noRecord = Boolean(strategy && !run && tracking.value && !followed?.record?.run);
  // The chart is drawn once its run's trades are read (or known to be absent), so it opens on where the symbol was held
  // and keeps the reader's window after that.
  const overlayPending = Boolean(strategy && !run && !tracking.value && !tracking.error) || Boolean(runId && !holding.value && !holding.error);
  const dates = value?.bars.map((bar) => bar.date) ?? [];
  const shaded = [value?.bars.some((bar) => bar.member === false) ? copy.outsideIndex : "", value?.bars.some((bar) => bar.tradable === false) ? copy.suspended : "", value?.bars.some((bar) => bar.st === true) ? copy.underSt : ""].filter(Boolean);
  const show = (from: string, to: string | null, room: number) => setReveal({ ...around(dates, from, to, room), at: Date.now() });
  const pickFill = (index: number) => { setPicked(index); const chosen = trades?.fills[index]; if (chosen) show(chosen.date, chosen.date, 60); };
  // Opened at a date (a rebalance's name): the chart moves there once, and that day's fill is picked.
  const opened = useRef(false);
  useEffect(() => {
    if (!at || opened.current || !value || overlayPending) return;
    opened.current = true;
    const fillAt = trades?.fills.findIndex((fill) => fill.date === at) ?? -1;
    if (fillAt >= 0) setPicked(fillAt);
    setReveal({ ...around(value.bars.map((bar) => bar.date), at, at, 40), at: Date.now() });
  }, [at, value, overlayPending, trades]);
  const target = { page: "market" as const, params: { dataset, symbol, ...(strategy ? { strategy } : {}), ...(run ? { run } : {}) } };
  return <Page
    title={symbol}
    subtitle={<span className="market-subtitle"><a {...pageLink({ page: "dataset", params: { id: dataset } })}>{names.get(dataset) ?? copy.itsDataset}</a><span>{basis === "adjusted" ? copy.adjustedBasis : copy.tradedBasis}</span>{value?.last_date && !names.has(dataset) ? <span>{copy.dataTo(value.last_date)}</span> : null}</span>}
    actions={<Segmented<Basis> label={copy.priceBasis} value={basis} options={[{ value: "adjusted", label: copy.adjusted }, { value: "traded", label: copy.traded }]} onChange={setBasis} />}
  >
    {bars.error ? <div className="market-run-missing">{missing(bars.error, "market_symbol", "dataset_missing") ? <p className="faint">{copy.notInDataset(symbol)}</p> : <><p className="faint">{copy.priceUnreadable}</p><ErrorNote error={bars.error} /></>}</div> : null}
    {trades ? <div className="market-run">
      <span className="market-run-icon" aria-hidden="true"><Icon name="chart" size={15} /></span>
      <span className="market-run-text">
        <strong>{strategyName ?? copy.thisRun}</strong>
        <span>{trades.split === "track" ? copy.trackRecord : copy.searchRun}{trades.window ? copy.window(trades.window[0], trades.window[1]) : ""}{copy.periodsAndFills(trades.periods.length, trades.fills.length)}</span>
      </span>
      {total !== undefined ? <span className="market-run-total"><span className="faint">{copy.onSymbol(symbol)}</span><strong className={tone(total)}>{signedAmount(total)}</strong>{share(total) !== null ? <span className="faint">{copy.ofStartingEquity(signed(share(total)))}</span> : null}</span> : null}
      <span className="market-run-links">
        {strategy ? <a className="link-button" {...pageLink({ page: "strategy", params: { id: strategy, view: "portfolio" } })}>{copy.portfolio} <Icon name="open" size={12} /></a> : null}
        {followed?.study ? <a className="link-button" {...pageLink({ page: "study", params: { id: followed.study } })}>{common.pages.study} <Icon name="open" size={12} /></a> : null}
      </span>
    </div> : null}
    {notHeld ? <p className="faint market-run-missing">{(strategy && !run ? copy.neverHeldInRecord : copy.neverHeld)(strategyName ?? copy.thisRun, symbol)}</p>
      : noRecord ? <p className="faint market-run-missing">{copy.noRecord(strategyName ?? copy.thisStrategy)}</p>
      : holding.error ? <div className="faint market-run-missing"><ErrorNote error={holding.error} />{copy.tradesUnreadable}</div> : null}
    {value || bars.loading || overlayPending ? <div className={`market-body${fill ? " with-card" : ""}`}>
      <Card className="market-chart">
        {value && !overlayPending ? <Chart option={marketChart(value.bars, basis, palette(), trades, fill?.date)} height={trades ? 600 : 520} label={`${copy.chartLabel[basis](symbol)}${trades ? copy.chartWithTrades : ""}`} onPick={(item) => { if (item.componentType === "markPoint" && /^\d+$/.test(item.name)) setPicked(Number(item.name)); }} reveal={reveal}
          askStretch={(from, to) => askAbout({ about: copy.thisStretch, title: `${symbol}${strategyName ? ` · ${strategyName}` : ""}`, target, quote: stretchQuote(value.bars, basis, from, to, symbol, trades) })} />
          : bars.loading || overlayPending ? <SkeletonChart label={overlayPending && value ? copy.readingTrades : copy.readingPrices} height={480} rows={0} /> : null}
        {value ? <div className="chart-reading faint">
          {copy.candles[basis]}{shaded.length ? copy.greyBands(shaded.join(copy.or)) : ""}{joins.end}
          {trades ? copy.tradesNote : ""}{copy.dragNote}
          {" "}<details className="market-basis"><summary>{copy.howRead}</summary><span>{value.basis}.</span> <span>{value.states}.</span></details>
        </div> : null}
      </Card>
      {fill ? <aside className="market-card" aria-label={copy.pickedFill}>
        <div className="row between"><span className={`market-side ${fill.side}`}>{fill.side === "buy" ? copy.bought : copy.sold}</span><button className="icon-button" aria-label={common.actions.close} onClick={() => setPicked(undefined)}><Icon name="close" size={14} /></button></div>
        <dl className="facts compact">
          <dt>{copy.date}</dt><dd>{longDay(fill.date)}</dd>
          <dt>{copy.quantity}</dt><dd>{quantity(fill)}</dd>
          {fill.traded ? <><dt>{copy.tradedPrice}</dt><dd>{money(fill.traded.price)}</dd></> : null}
          <dt>{copy.adjustedPrice}</dt><dd>{money(fill.adjusted.price)}</dd>
          <dt>{copy.notional}</dt><dd>{money(fill.notional)}</dd>
          <dt>{copy.fee}</dt><dd>{money(fill.fee)}</dd>
        </dl>
        {period ? <div className="market-period">
          <span className="faint">{copy.periodAfterFees}</span>
          <strong className={tone(period.pnl)}>{signedAmount(period.pnl)}</strong>
          <span className="faint">{joins.range(period.entry, period.exit ?? copy.stillHeld)} · {copy.fills(period.fills.length)}</span>
          <span className="faint">{copy.beforeFees(signedAmount(period.gross), money(period.fees))}{share(period.pnl) !== null ? copy.startingEquityTail(signed(share(period.pnl))) : ""}</span>
        </div> : null}
      </aside> : null}
    </div> : null}
    {trades?.periods.length ? <Card title={copy.holdingPeriods} className="market-table">
      <TableViewport label={copy.periodsTable}>
        <table className="table">
          <thead><tr><th>{copy.heldFrom}</th><th>{copy.until}</th><th>{copy.fillsTitle}</th><th>{copy.beforeFeesHead}</th><th>{copy.fees}</th><th>{copy.afterFees}</th></tr></thead>
          <tbody>{trades.periods.map((item) => {
            const first = trades.fills.findIndex((row) => row.date === item.fills[0]);
            return <tr key={item.entry} className={`clickable${period === item ? " selected" : ""}`} onClick={() => { if (first >= 0) setPicked(first); show(item.entry, item.exit, 15); }}>
              <td>{item.entry}</td><td>{item.exit ?? copy.stillHeldTitle}{(item.exit_reason === "delisting_settlement" || item.exit_type === "delisting_settlement") ? <span className="badge warn" style={{ marginLeft: 6 }} data-delisting-badge="true">{wave3.report.delistingExitBadge}</span> : null}</td><td>{item.fills.length}</td>
              <td className={tone(item.gross)}>{signedAmount(item.gross)}</td><td>{money(item.fees)}</td><td className={tone(item.pnl)}><strong>{signedAmount(item.pnl)}</strong></td>
            </tr>;
          })}</tbody>
        </table>
      </TableViewport>
    </Card> : null}
    {trades?.fills.length ? <Card title={copy.fillsTitle} className="market-table">
      <TableViewport label={copy.fillsTable}>
        <table className="table">
          <thead><tr><th>{copy.date}</th><th>{copy.side}</th><th>{copy.quantity}</th><th>{copy.tradedPrice}</th><th>{copy.notional}</th><th>{copy.fee}</th></tr></thead>
          <tbody>{trades.fills.map((item, index) => <tr key={index} className={`clickable${picked === index ? " selected" : ""}`} onClick={() => pickFill(index)} title={fillLine(item)}>
            <td>{item.date}</td><td className={item.side === "buy" ? "rise" : "fall"}>{item.side === "buy" ? copy.buy : copy.sell}</td>
            <td>{quantity(item)}</td><td>{item.traded ? money(item.traded.price) : "—"}</td><td>{money(item.notional)}</td><td>{money(item.fee)}</td>
          </tr>)}</tbody>
        </table>
      </TableViewport>
    </Card> : null}
  </Page>;
}

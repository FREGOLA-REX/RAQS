// A strategy's holdings (platform design §168): every stock its record held, biggest contribution first, with when it
// was held on the record's window and its P&L after fees, from the record run's own receipt (§186). Each row opens the
// stock's chart with the strategy's trades on it.
import { useState } from "react";
import { ApiError, get } from "../api.ts";
import { navigate, pageLink } from "../router.ts";
import { Card, Empty, ErrorNote, useLoad } from "../ui/kit.tsx";
import { number, signed, signedAmount } from "../ui/numbers.ts";
import { SkeletonChart } from "../ui/Skeleton.tsx";
import { byContribution, type Holdings, holdingsPath, placed } from "../market/marketData.ts";
import type { Tracking } from "./Strategy.tsx";
import { strategies as copy } from "../i18n/strategies.ts";
import { wave3 } from "../i18n/wave3.ts";
import "./holdings.css";

const FIRST = 20;
const tone = (value: number) => (value >= 0 ? "rise" : "fall");

export function HoldingsView({ strategy, item, loading }: { strategy: string; item?: Tracking; loading: boolean }) {
  const run = item?.record?.run;
  const read = useLoad(run ? get<Holdings>(holdingsPath(run)) : async () => undefined, [run]);
  const [all, setAll] = useState(false);
  const words = copy.holdings;
  if (loading || (run && read.loading && !read.value)) return <Card><SkeletonChart label={words.reading} height={320} rows={6} /></Card>;
  if (!run) return <Card><Empty title={words.noneTitle}>{words.none}</Empty></Card>;
  if (read.error && !read.value) {
    return <Card><p className="faint">{read.error instanceof ApiError && read.error.code === "sealed_evidence" ? words.sealed : words.unreadable}</p><ErrorNote error={read.error} /><button className="button secondary small" onClick={read.reload}>{words.retry}</button></Card>;
  }
  const value = read.value!;
  const rows = byContribution(value.symbols);
  const total = rows.reduce((sum, row) => sum + row.pnl, 0);
  const largest = Math.max(...rows.map((row) => Math.abs(row.pnl)), 1);
  const gains = rows.filter((row) => row.pnl > 0).length;
  const shown = all ? rows : rows.slice(0, FIRST);
  const open = (symbol: string) => ({ page: "market" as const, params: { dataset: value.dataset, symbol, strategy } });
  return (
    <Card>
      <div className="holdings-head">
        <div>
          <h3>{words.title}</h3>
          <p className="faint">{words.stocks(rows.length)}{value.window ? words.window(value.window[0], value.window[1]) : ""}{words.split(gains, rows.length - gains)}</p>
        </div>
        <div className="holdings-total">
          <span className="faint">{words.together}</span>
          <strong className={tone(total)}>{signedAmount(total)}</strong>
          {value.start_equity ? <span className="faint">{words.ofStart(signed(total / value.start_equity), number(value.start_equity, 0))}</span> : null}
        </div>
      </div>
      <div className="holdings-table" role="table" aria-label={words.tableLabel}>
        <div className="holdings-row holdings-columns" role="row">
          <span role="columnheader">{words.stock}</span>
          <span role="columnheader" className="holdings-when-head"><span>{words.when}</span>{value.window ? <span className="holdings-ends"><span>{value.window[0].slice(0, 7)}</span><span>{value.window[1].slice(0, 7)}</span></span> : null}</span>
          <span role="columnheader" className="numeric">{copy.shared.days}</span>
          <span role="columnheader">{words.contribution}</span>
          <span role="columnheader" className="numeric">{words.ofStartColumn}</span>
        </div>
        {shown.map((row) => {
          const span = value.window && row.first_held ? placed(value.window, row.first_held, row.last_held) : undefined;
          return (
            <div key={row.symbol} className="holdings-row clickable" role="row" onClick={(event) => { if (!(event.target as HTMLElement).closest("a")) navigate(open(row.symbol)); }}>
              <span role="cell">
                <a className="holdings-symbol" {...pageLink(open(row.symbol))}>{row.symbol}</a>
                {row.delisting_settlements ? <span className="badge warn" style={{ marginLeft: 6 }} data-delisting-badge="true">{wave3.report.delistingExitBadge}</span> : null}
              </span>
              <span role="cell" className="holdings-when" title={words.heldTitle(row.first_held ?? "—", row.last_held ?? "—", row.periods)}>
                <span className="holdings-track">{span ? <span className="holdings-span" style={{ left: `${span.left * 100}%`, width: `${span.width * 100}%` }} /> : null}</span>
                <span className="faint">{words.periods(row.periods)}</span>
              </span>
              <span role="cell" className="numeric">{row.days_held}</span>
              <span role="cell" className="holdings-contribution">
                <span className="holdings-bar" aria-hidden="true"><span className={tone(row.pnl)} style={{ width: `${(Math.abs(row.pnl) / largest) * 50}%` }} /></span>
                <span className={`numeric ${tone(row.pnl)}`}>{signedAmount(row.pnl)}</span>
              </span>
              <span role="cell" className="numeric faint">{signed(row.share_of_start)}</span>
            </div>
          );
        })}
      </div>
      {rows.length > FIRST ? <button className="button quiet small holdings-more" onClick={() => setAll(!all)}>{all ? words.showFirst(FIRST) : copy.shared.showAll(rows.length)}</button> : null}
      <p className="chart-reading faint">{words.reading2}</p>
    </Card>
  );
}

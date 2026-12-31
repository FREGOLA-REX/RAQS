// A strategy's portfolio (platform design §168): a strategy is a basket, so its record is read here as a portfolio, never
// on a price chart, the way portfolio reports read one. First how it invests, in four plain facts; then where the money
// sits (by broad sector, on average and by quarter); then how much each rebalance changed, with each rebalance's names;
// then each stock's contribution. A name opens its own chart, the one drill-down.
import { useState } from "react";
import { get } from "../api.ts";
import { pageLink } from "../router.ts";
import { Chart } from "../ui/Chart.tsx";
import { cssColor, isDark } from "../ui/appearance.ts";
import { longDay } from "../ui/dates.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Empty, ErrorNote, useLoad } from "../ui/kit.tsx";
import { number, percent } from "../ui/numbers.ts";
import { SkeletonCards, SkeletonChart, SkeletonRows } from "../ui/Skeleton.tsx";
import { type Exposure, exposurePath, type Rebalance, type RebalanceName, type Rebalances, rebalancesPath } from "../market/marketData.ts";
import { HoldingsView } from "./Holdings.tsx";
import { averageChart, churnChart, type PortfolioPalette, quarterChart, SECTOR_COLOURS } from "./portfolioChart.ts";
import { averageShares, cadence, howItInvests, quarterlyShares, sectorName, sectorShares } from "./sectors.ts";
import type { Tracking } from "./Strategy.tsx";
import "./holdings.css";
import { common } from "../i18n/common.ts";
import { strategies as copy } from "../i18n/strategies.ts";

const words = copy.portfolio;

function palette(): PortfolioPalette {
  const dark = isDark();
  return {
    text: cssColor("--text", dark ? "#edf2fb" : "#161b25"), muted: cssColor("--text-2", dark ? "#b7c1d2" : "#526074"),
    grid: cssColor("--line-subtle", dark ? "rgba(255,255,255,0.065)" : "rgba(30,47,80,0.07)"), surface: cssColor("--surface", dark ? "#1b212c" : "#ffffff"),
    rise: cssColor("--rise", dark ? "#4ac26b" : "#1a7f37"), fall: cssColor("--fall", dark ? "#ff6b6b" : "#c62828"),
    cash: cssColor("--line-strong", dark ? "rgba(255,255,255,0.15)" : "rgba(24,24,48,0.16)"), sectors: SECTOR_COLOURS[dark ? "dark" : "light"],
    fontFamily: getComputedStyle(document.documentElement).getPropertyValue("--font").trim(),
  };
}

const FIRST = 12;
const GROUPS = [
  { key: "entered", label: words.groups.entered, tone: "rise" },
  { key: "exited", label: words.groups.exited, tone: "fall" },
  { key: "added", label: words.groups.added, tone: "rise" },
  { key: "trimmed", label: words.groups.trimmed, tone: "fall" },
] as const;

export function PortfolioView({ strategy, item, loading }: { strategy: string; item?: Tracking; loading: boolean }) {
  const run = item?.record?.run;
  const exposure = useLoad(run ? get<Exposure>(exposurePath(run)) : async () => undefined, [run]);
  const rebalances = useLoad(run ? get<Rebalances>(rebalancesPath(run)) : async () => undefined, [run]);
  if (!loading && !run) return <Card><Empty title={words.noneTitle}>{words.none}</Empty></Card>;
  const failed = exposure.error ?? rebalances.error;
  const colours = palette();
  return (
    <div className="stack" style={{ gap: 16 }}>
      {failed ? <Card><p className="faint">{words.unreadable}</p><ErrorNote error={failed} /><button className="button secondary small" onClick={() => { exposure.reload(); rebalances.reload(); }}>{common.actions.retry}</button></Card> : null}
      {exposure.value && rebalances.value ? <Summary exposure={exposure.value} rebalances={rebalances.value.rebalances} /> : !failed ? <SkeletonCards label={words.reading} count={4} /> : null}
      <Card title={words.where}>
        {exposure.value ? <div className="portfolio-sectors">
          <figure className="portfolio-figure">
            <figcaption>{words.averageDay}</figcaption>
            <Chart option={averageChart(averageShares(exposure.value), colours)} height={Math.max(160, averageShares(exposure.value).length * 26)} label={words.averageLabel} />
          </figure>
          <figure className="portfolio-figure">
            <figcaption>{words.quarters}</figcaption>
            <Chart option={quarterChart(quarterlyShares(exposure.value), colours)} height={300} label={words.quartersLabel} />
          </figure>
        </div> : !failed ? <SkeletonChart label={words.readingWhere} height={300} rows={0} /> : null}
        {exposure.value ? <SectorNote exposure={exposure.value} /> : null}
      </Card>
      <Card title={words.churn}>
        {rebalances.value ? <>
          <Chart option={churnChart(rebalances.value.rebalances, colours)} height={220} label={words.churnLabel} />
          <RebalanceList value={rebalances.value} strategy={strategy} />
        </> : !failed ? <SkeletonRows label={words.readingRebalances} count={4} /> : null}
      </Card>
      <HoldingsView strategy={strategy} item={item} loading={loading} />
    </div>
  );
}

/** How it invests, as four facts a reader can repeat. */
function Summary({ exposure, rebalances }: { exposure: Exposure; rebalances: Rebalance[] }) {
  const facts = howItInvests(exposure, rebalances);
  const equal = facts.holdings > 0 && facts.topWeight <= 1.3 / facts.holdings;
  const start = exposure.start_equity;
  const tiles = [
    { label: words.holds, value: words.holdsValue(number(facts.holdings, 0)), detail: equal ? words.each(percent(1 / facts.holdings, 0)) : words.largest(percent(facts.topWeight, 0)) },
    { label: words.rebalances, value: cadence(facts.every) || words.times(facts.rebalances), detail: words.timesOver(facts.rebalances) },
    { label: words.eachTime, value: words.inOut(number(facts.entered, 0), number(facts.exited, 0)), detail: words.trading(percent(facts.turnover, 0)) },
    { label: words.fees, value: number(facts.fees, 0), detail: `${start ? words.feesShare(percent(facts.fees / start, 1), number(start, 0)) : ""}${words.feesEach(number(facts.feesEach, 0))}` },
  ];
  return <div className="portfolio-summary" role="list" aria-label={words.summaryLabel}>
    {tiles.map((tile) => <div key={tile.label} className="portfolio-fact" role="listitem">
      <span className="portfolio-fact-label">{tile.label}</span>
      <strong>{tile.value}</strong>
      <span className="faint">{tile.detail}</span>
    </div>)}
    <p className="faint portfolio-summary-note">{words.typical}</p>
  </div>;
}

/** What the sectors are made of, and the classification's limit. */
function SectorNote({ exposure }: { exposure: Exposure }) {
  const { members } = sectorShares(exposure);
  return <details className="chart-reading faint portfolio-sector-note">
    <summary>{words.grouping(exposure.industries.names.length, Object.keys(members).length)}</summary>
    <p>{words.groupingNote(exposure.industries.basis)}</p>
    <dl className="facts compact">{Object.entries(members).map(([sector, names]) => <div key={sector} style={{ display: "contents" }}><dt>{sectorName(sector)}</dt><dd>{names.join(" · ")}</dd></div>)}</dl>
  </details>;
}

function RebalanceList({ value, strategy }: { value: Rebalances; strategy: string }) {
  const [all, setAll] = useState(false);
  const [open, setOpen] = useState<string>();
  const rows = [...value.rebalances].sort((a, b) => b.date.localeCompare(a.date));
  const shown = all ? rows : rows.slice(0, FIRST);
  return <>
    <p className="faint rebalance-lead">{words.lead}</p>
    <div className="rebalance-list">
      {shown.map((row) => {
        const short = shortfall(row);
        const expanded = open === row.date;
        return <div key={row.date} className={`rebalance${expanded ? " open" : ""}`}>
          <button type="button" className="rebalance-head" aria-expanded={expanded} onClick={() => setOpen(expanded ? undefined : row.date)}>
            <span className="rebalance-date">{longDay(row.date)}{row.unscheduled.length ? <span className="badge" title={words.unscheduledTitle}>{words.unscheduled(row.unscheduled.length)}</span> : null}</span>
            <span className="rebalance-names"><Names tone="rise" sign="+" names={row.entered} /><Names tone="fall" sign="−" names={row.exited} /></span>
            <span className="rebalance-figure"><span className="faint">{words.traded}</span> {percent(row.turnover, 0)}</span>
            {short ? <span className="badge warn" title={words.shortTitle}>{words.short(short)}</span> : <span />}
            <Icon name="chevron" size={12} />
          </button>
          {expanded ? <div className="rebalance-body">
            {GROUPS.filter((group) => row[group.key].length).map((group) => <div key={group.key} className="rebalance-group">
              <span className={`rebalance-group-label ${group.tone}`}>{group.label} · {row[group.key].length}</span>
              {row[group.key].map((name) => <NameLine key={name.symbol} name={name} dataset={value.dataset} strategy={strategy} date={row.date} />)}
            </div>)}
            <p className="faint rebalance-totals">{words.totals(number(row.holdings_after, 0), percent(row.turnover), number(row.cost, 2))}</p>
          </div> : null}
        </div>;
      })}
    </div>
    {rows.length > FIRST ? <button className="button quiet small holdings-more" onClick={() => setAll(!all)}>{all ? words.showNewest(FIRST) : copy.shared.showAll(rows.length)}</button> : null}
  </>;
}

/** The first few names of a group, inline in its row. */
function Names({ tone, sign, names }: { tone: string; sign: string; names: RebalanceName[] }) {
  if (!names.length) return null;
  const SHOW = 3;
  return <span className={`rebalance-inline ${tone}`}><strong>{sign}{names.length}</strong> {names.slice(0, SHOW).map((name) => name.symbol).join(", ")}{names.length > SHOW ? ` +${names.length - SHOW}` : ""}</span>;
}

const shortfall = (row: Rebalance) => GROUPS.reduce((sum, group) => sum + row[group.key].filter((name) => name.filled !== "full").length, 0);

function NameLine({ name, dataset, strategy, date }: { name: RebalanceName; dataset: string; strategy: string; date: string }) {
  return <a className="rebalance-name" {...pageLink({ page: "market", params: { dataset, symbol: name.symbol, strategy, at: date } })}>
    <strong>{name.symbol}</strong>
    <span className="faint">{name.target_weight !== null ? words.toWeight(percent(name.target_weight)) : ""}</span>
    <span className="numeric">{number(name.notional, 0)}</span>
    {name.filled === "full" ? null : <span className="badge warn" title={name.unfilled_reasons?.join("; ")}>{name.untradable ? words.untradable : name.filled === "partial" ? words.partly : words.notFilled}</span>}
  </a>;
}

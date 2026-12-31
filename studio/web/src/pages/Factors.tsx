// Factors (platform design §47, product design §15.9): every signal any search measured, one row per definition. A
// factor's page holds its definition (a formula, or a custom method's code and checks), every evaluation by data and
// horizon with the IC series of the newest, how it held up after its evaluation, the factors most like it and where it
// is used. The platform records factors from runs; nothing here changes one.

import type { EChartsOption } from "echarts";
import { useEffect, useMemo, useRef, useState } from "react";
import { call, get, patchQuery, request, titleFrom } from "../api.ts";
import { navigate, pageLink } from "../router.ts";
import { base, Chart, preloadChartRuntime, roles } from "../ui/Chart.tsx";
import { Icon } from "../ui/icons.tsx";
import { Card, Details, Empty, ErrorNote, Metric, Page, SearchField, Segmented, Spinner, TableViewport, useLoad, when } from "../ui/kit.tsx";
import { humanFactorTitle } from "../ui/factorTitle.ts";
import { wave3 } from "../i18n/wave3.ts";
import { number, percent } from "../ui/numbers.ts";
import { PinButton } from "../ui/Pin.tsx";
import { useAppearance } from "../ui/appearance.ts";
import { ConversationOpeningFeedback, useNewConversation } from "../ui/NewConversation.tsx";
import { useViewState } from "../ui/viewState.ts";
import { along, type Interval, intervalScale } from "../ui/interval.ts";
import { SkeletonRows } from "../ui/Skeleton.tsx";
import { type DatasetSource } from "../../../src/shared/names.ts";
import { datasetName } from "../ui/sharedText.ts";
import { pageLinkText } from "../../../src/shared/pages.ts";
import { common } from "../i18n/common.ts";
import { data } from "../i18n/data.ts";
import "./factors.css";

const copy = data.factors, detail = data.factor;

type Metrics = Record<string, any> & { series?: [string, number | null, number | null][] };
type Evaluation = { family: string; window: [string, string]; horizon: number; kind: "full" | "component"; metrics: Metrics; dataset: string; simulated: boolean; studies: string[]; runs: string[] };
type Decay = { status: string; days: number; needed?: number; observed_ic?: number; range?: [number, number]; position?: "below" | "within" | "above" };
type FactorRow = { id: string; name: string; kind: "expression" | "method"; definition: string; processing: { kind: string }[]; pinned: boolean; created: number; headline: Evaluation | null; evaluated: number; studies: number; strategies: number; simulated_only: boolean; since?: Decay };
type Since = { family: string; cutoff: string; dataset: string; run: string | null; status: string; window?: [string, string]; horizons?: Record<string, any>[]; decay?: Decay; series?: [string, number | null, number | null][]; detail?: string };
type Related = { family: string; related: { factor: string; name: string; mean_rank_correlation: number; share_above_0_7: number; days: number }[]; compared: number };
type FactorPage = FactorRow & {
  evaluations: Evaluation[];
  origin: { study?: string; run?: string; at?: number; dataset?: string; base?: string };
  method: { field: string; code: string | null; code_sha256: string; description: string | null; checks: Record<string, any> | null } | null;
  values: { base: string; dataset: string; created: number }[];
  used_by: { strategies: { id: string; name: string }[]; studies: { id: string; title: string | null }[] };
  since?: Since[];
  related?: Related[];
  note?: string;
};

const PROCESSING: Record<string, string> = { winsorize: copy.processing.winsorize, zscore: copy.processing.zscore, rank: copy.processing.rank, robust_zscore: copy.processing.robustZscore, gaussian_rank: copy.processing.gaussianRank, industry_rank: copy.processing.industryRank, mad_clip: copy.processing.madClip, neutralize: copy.processing.neutralize };
const POSITION: Record<string, string> = { below: copy.position.below, within: copy.position.within, above: copy.position.above };
/** The engine's word for a position since evaluation, as a short line reads it. */
const positionWord = (position: string) => (copy.positionShort as Record<string, string>)[position] ?? position;

/** A headline evaluation in one line: "5-day IC −0.013 [−0.041, 0.016], not significant · 2023-01-03 to 2023-06-30". */
export function headlineText(evaluation: Evaluation | null, used = 0): string {
  if (!evaluation) return used ? copy.notEvaluatedUsed(used) : copy.notEvaluated;
  const metrics = evaluation.metrics;
  const interval = metrics.ic_confidence_lower != null && metrics.ic_confidence_upper != null ? ` [${number(metrics.ic_confidence_lower, 3)}, ${number(metrics.ic_confidence_upper, 3)}]` : "";
  const p = metrics.ic_adjusted_p_value ?? metrics.ic_p_value;
  const significance = p == null ? "" : p < 0.05 ? copy.significant : copy.notSignificant;
  return `${copy.dayIc(evaluation.horizon, number(metrics.ic, 3))}${interval}${significance}${evaluation.kind === "component" ? copy.insideCombined : ""} · ${copy.window(evaluation.window[0], evaluation.window[1])}`;
}

/** An evaluation's IC with its confidence interval, if both were measured. */
const intervalOf = (metrics: Metrics | undefined): (Interval & { significant: boolean }) | undefined => {
  if (metrics?.ic == null || metrics.ic_confidence_lower == null || metrics.ic_confidence_upper == null) return undefined;
  const p = metrics.ic_adjusted_p_value ?? metrics.ic_p_value;
  return { value: metrics.ic, lower: metrics.ic_confidence_lower, upper: metrics.ic_confidence_upper, significant: p != null && p < 0.05 };
};
/** A factor's headline IC with its confidence interval, if both were measured. */
const measured = (row: FactorRow) => intervalOf(row.headline?.metrics);

/** The interval drawn beside its row on the list's shared scale (§149); the row's text says the same numbers. */
function IntervalMark({ interval, half }: { interval: Interval & { significant: boolean }; half: number }) {
  const width = 132;
  return <svg className={`ic-interval${interval.significant ? " significant" : ""}`} viewBox={`0 0 ${width} 20`} width={width} height={20} aria-hidden="true">
    <line className="ic-track" x1={0} x2={width} y1={10} y2={10} />
    <line className="ic-zero" x1={width / 2} x2={width / 2} y1={2} y2={18} />
    <line className="ic-range" x1={along(interval.lower, half, width)} x2={along(interval.upper, half, width)} y1={10} y2={10} />
    <circle className="ic-point" cx={along(interval.value, half, width)} cy={10} r={3.6} />
  </svg>;
}

const definitionText = (row: Pick<FactorRow, "definition" | "processing">) => row.processing.length ? copy.withSteps(row.definition, row.processing.map((step) => PROCESSING[step.kind] ?? step.kind).join(copy.then)) : row.definition;

type Shown = "all" | "evaluated" | "unevaluated" | "pinned";
type FactorList = { factors: FactorRow[]; total: number };

export function Factors() {
  const [query, setQuery] = useViewState("factors:query", () => "");
  const [shown, setShown] = useViewState<Shown>("factors:shown", () => "all");
  const [dataset, setDataset] = useViewState("factors:dataset", () => "");
  const overview = useLoad(call<any>("workspace.overview"), []);
  const snapshots = useMemo(() => ((overview.value?.datasets ?? []) as any[]).filter((item) => !item.source?.derived), [overview.value]);
  // Typing is read after a pause, and the rows already shown stay until the new ones arrive (review batch G).
  const [reading, setReading] = useState(query);
  useEffect(() => {
    const timer = setTimeout(() => setReading(query), query.trim() === reading.trim() ? 0 : 300);
    return () => clearTimeout(timer);
  }, [query]);
  const filters = new URLSearchParams({ ...(reading.trim() ? { query: reading.trim() } : {}), ...(dataset ? { dataset } : {}), ...(shown === "evaluated" ? { measured: "true" } : shown === "unevaluated" ? { measured: "false" } : shown === "pinned" ? { pinned: "true" } : {}) });
  const [offset, setOffset] = useViewState(`factors:offset:${filters}`, () => 0);
  const params = new URLSearchParams({ ...Object.fromEntries(filters), limit: "50", offset: String(offset) });
  const page = get<FactorList>(`/api/factors?${params}`);
  const listed = useLoad(page, [page.key]);
  const last = useRef<FactorRow[] | undefined>(undefined);
  if (listed.value) last.current = listed.value.factors;
  const rows = listed.value?.factors ?? (listed.loading ? last.current : undefined);
  // One scale for every interval on the page, so rows compare at a glance (§149).
  const half = intervalScale((rows ?? []).flatMap((row) => measured(row) ?? []));
  const pinned = (id: string) => (value: boolean) => {
    patchQuery(page, (current) => ({ ...current, factors: shown === "pinned" && !value ? current.factors.filter((row) => row.id !== id) : current.factors.map((row) => row.id === id ? { ...row, pinned: value } : row) }));
    if (shown === "pinned" && !value) setOffset(0);
    listed.reload();
  };
  return (
    <Page title={common.pages.factors}>
      <ErrorNote error={listed.error} />
      {listed.error ? <div className="row wrap"><span className="faint">{rows ? copy.lastLoaded : copy.unreadable}</span><button className="button secondary small" disabled={listed.loading} onClick={listed.reload}>{copy.retry}</button></div> : null}
      <Card>
        <div className="artifact-filters">
          <Segmented<Shown> label={copy.which} value={shown} onChange={setShown} options={[{ value: "all", label: copy.all }, { value: "evaluated", label: copy.evaluated }, { value: "unevaluated", label: copy.unevaluated }, { value: "pinned", label: copy.pinned }]} />
          <select className="input" value={dataset} onChange={(event) => setDataset(event.target.value)} aria-label={common.pages.data}>
            <option value="">{copy.anyData}</option>
            {snapshots.map((item) => (
              <option key={item.id} value={item.id}>
                {datasetName(item.source, item.end)}
              </option>
            ))}
          </select>
        </div>
        {overview.error ? <div className="row wrap"><span className="faint">{copy.optionsUnreadable}</span><button className="link-button" onClick={overview.reload}>{copy.retryOptions}</button></div> : null}
        <SearchField className="factor-search" label={copy.search} placeholder={copy.searchHint} value={query} onChange={setQuery} />
        {rows === undefined && listed.loading ? <SkeletonRows label={copy.reading} count={6} /> : null}
        {rows !== undefined && rows.length === 0 ? (
          query || dataset || shown !== "all" ? <div className="faint">{copy.nothingMatches}</div> : <Empty title={copy.none}>{copy.noneHint}</Empty>
        ) : null}
        {(rows?.length ?? 0) > 0 ? (
        <table className="table" aria-label={copy.recorded} aria-busy={listed.loading}>
          <tbody>
            {(rows ?? []).map((row) => {
              const displayName = humanFactorTitle(row.name, row.definition);
              const processingSummary = row.processing.length
                ? row.processing.map((step) => PROCESSING[step.kind] ?? step.kind).join(copy.then)
                : "";
              const rawDef = definitionText(row);
              return (
              <tr key={row.id} className="clickable" onClick={() => navigate({ page: "factor", params: { id: row.id } })}>
                <td className="factor-interval">{measured(row) ? <IntervalMark interval={measured(row)!} half={half} /> : null}</td>
                <td className="factor-summary">
                  <div className="list-title">
                    <a className="resource-open" {...pageLink({ page: "factor", params: { id: row.id } })}>{displayName}</a>
                    <span className="output-labels">
                      {row.kind === "method" ? <span className="badge">{copy.customMethod}</span> : null}
                      {row.simulated_only ? <span className="badge warn">{copy.simulatedData}</span> : null}
                    </span>
                  </div>
                  {processingSummary ? <div className="faint truncate">{processingSummary}</div> : null}
                  {rawDef && rawDef.trim() !== displayName.trim() ? (
                    <details className="factor-tech-def" onClick={(event) => event.stopPropagation()}>
                      <summary>{detail.technicalDefinition}</summary>
                      <code className="formula-code">{rawDef}</code>
                    </details>
                  ) : null}
                  <div className="output-from faint">
                    {headlineText(row.headline)}
                    {row.headline?.metrics.coverage != null ? copy.coverage(number(row.headline.metrics.coverage * 100, 0)) : ""}
                    {row.strategies ? copy.usedBy(row.strategies) : ""}
                    {row.since?.position ? copy.sinceEvaluation(positionWord(row.since.position)) : ""}
                    <span className="row-actions">
                      <PinButton kind="factor" id={row.id} pinned={row.pinned} onChange={pinned(row.id)} />
                    </span>
                  </div>
                </td>
              </tr>
              );
            })}
          </tbody>
        </table>
        ) : null}
        {listed.value || offset > 0 ? (
          <div className="row between wrap">
            <span className="faint">{listed.value ? copy.range(rows?.length ? `${offset + 1}–${offset + rows.length}` : "0", listed.value.total) : copy.from(offset + 1)}</span>
            <div className="row">
              <button className="button secondary small" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>{copy.previous}</button>
              <button className="button secondary small" disabled={!listed.value || listed.loading || offset + (rows?.length ?? 0) >= listed.value.total} onClick={() => setOffset(offset + 50)}>{copy.next}</button>
            </div>
          </div>
        ) : null}
      </Card>
      <p className="faint">{copy.scale(number(half, 3))}</p>
    </Page>
  );
}

/** The newest full evaluation's daily IC, with what was measured since after its cutoff. */
function icSeries(evaluation: Evaluation, since?: Since): EChartsOption | undefined {
  const inside = evaluation.metrics.series ?? [];
  const outside = since?.series ?? [];
  if (!inside.length) return undefined;
  const color = roles();
  const option = base();
  const dates = [...inside.map((row) => row[0]), ...outside.map((row) => row[0])];
  return {
    ...option,
    tooltip: { ...(option.tooltip as object), valueFormatter: (value) => (typeof value === "number" ? value.toFixed(3) : "—") },
    legend: { top: 0, left: 56, icon: "roundRect", itemWidth: 14, itemHeight: 3, textStyle: { color: color.muted } },
    grid: { ...(option.grid as object), top: 32 },
    xAxis: { ...(option.xAxis as object), data: dates },
    yAxis: { ...(option.yAxis as object), scale: false },
    series: [
      { name: copy.dailyIcEvaluation, type: "bar", barMaxWidth: 6, data: [...inside.map((row) => row[1]), ...outside.map(() => null)], itemStyle: { color: color.series1 } },
      ...(outside.length
        ? [{ name: copy.dailyIcSince, type: "bar" as const, barMaxWidth: 6, data: [...inside.map(() => null), ...outside.map((row) => row[1])], itemStyle: { color: color.series2 }, markLine: { symbol: "none", silent: true, lineStyle: { color: color.muted, type: "dashed" as const }, data: [{ xAxis: outside[0]![0] }], label: { formatter: copy.cutoff, color: color.muted } } }]
        : []),
    ],
  };
}

export function Factor({ id }: { id: string }) {
  useEffect(() => { preloadChartRuntime(); }, []);
  const loaded = useLoad(get<FactorPage>(`/api/factors/${id}`), [id]);
  const overview = useLoad(call<any>("workspace.overview"), []);
  const datasets = useMemo(() => new Map(((overview.value?.datasets ?? []) as any[]).map((item) => [item.id as string, item as { source?: DatasetSource; end?: string }])), [overview.value]);
  const dataName = useMemo(() => new Map([...datasets].map(([key, item]) => [key, datasetName(item.source, item.end)])), [datasets]);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<unknown>();
  const [guideOpen, setGuideOpen] = useViewState(`factor:${id}:metric-guide`, () => false);
  const opening = useNewConversation(`factor:${id}`, () => {});
  const factor = loaded.value;
  const full = factor?.evaluations.filter((item) => item.kind === "full" && item.metrics.series) ?? [];
  const newest = full[0];
  const since = factor?.since?.find((item) => item.family === newest?.family);
  const appearance = useAppearance();
  const series = useMemo(() => (newest ? icSeries(newest, since) : undefined), [newest, since, appearance]);
  if (!factor) return loaded.error ? <div className="page"><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{detail.retry}</button></div> : <Spinner />;
  const act = async (label: string, run: () => Promise<unknown>) => {
    setBusy(label);
    setError(undefined);
    try {
      await run();
      loaded.reload();
    } catch (failure) {
      setError(failure);
    } finally {
      setBusy(undefined);
    }
  };
  // The factor goes in as a link, the way @ names it, so the assistant reads it rather than an id in the text.
  const displayTitle = humanFactorTitle(factor.name, factor.definition);
  const named = pageLinkText(displayTitle, { page: "factor", params: { id: factor.id } });
  const ask = (title: string, message: string) => opening.start("/api/conversations", { title: titleFrom(title) }, detail.starting, message);
  const families = [...new Set(factor.evaluations.map((item) => item.family))];
  const headlineEval = newest ?? factor.evaluations[0];
  return (
    <Page
      title={displayTitle}
      subtitle={
        <span className="output-subtitle">
          <span className="badge">{factor.kind === "method" ? copy.customMethod : detail.expression}</span>
          {factor.simulated_only ? <span className="badge warn">{copy.simulatedData}</span> : null}
          <span className="faint">
            {detail.firstMeasured(when(factor.origin.at ?? factor.created, true))}
            {factor.origin.study ? (
              <>
                {detail.inStudy}
                <a className="link-button" {...pageLink({ page: "study", params: { id: factor.origin.study! } })}>
                  {detail.firstStudy}
                </a>
              </>
            ) : null}
          </span>
        </span>
      }
      actions={
        <div className="row wrap output-actions">
          <button className="button secondary small" disabled={Boolean(busy) || opening.busy} onClick={() => void ask(detail.researchTitle(displayTitle), detail.researchMessage(named))}>
            <Icon name="flask" size={13} /> {detail.research}
          </button>
          <button className="button secondary small" disabled={Boolean(busy) || opening.busy} onClick={() => void ask(detail.useTitle(displayTitle), detail.useMessage(named))}>
            <Icon name="chart" size={13} /> {detail.use}
          </button>
          <PinButton kind="factor" id={factor.id} pinned={factor.pinned} onChange={(pinned) => { patchQuery(get<FactorPage>(`/api/factors/${id}`), (current) => ({ ...current, pinned })); loaded.reload(); }} />
        </div>
      }
    >
      <ErrorNote error={error} />
      <ConversationOpeningFeedback opening={opening} />
      <ErrorNote error={loaded.error} />
      {loaded.error ? <div className="row wrap"><span className="faint">{detail.lastLoaded}</span><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{detail.retry}</button></div> : null}
      {factor.note ? <div className="notice-bar">{factor.note}</div> : null}
      {headlineEval ? (
        <Card title={detail.coreMetrics}>
          <div className="metrics">
            <Metric label={detail.columns.ic} value={number(headlineEval.metrics.ic, 3)} />
            <Metric label={detail.columns.rankIc} value={number(headlineEval.metrics.rank_ic, 3)} />
            <Metric label={detail.columns.icir} value={number(headlineEval.metrics.icir, 2)} />
            <Metric label={detail.columns.spread} value={percent(headlineEval.metrics.group_spread, 2)} />
          </div>
        </Card>
      ) : null}
      <Card title={detail.evaluations}>
        {factor.evaluations.length ? (
          <>
            {series ? (
              <>
                <div className="chart-caption">{detail.dailyIcCaption(detail.days(newest!.horizon), copy.window(newest!.window[0], newest!.window[1]), Boolean(since?.series?.length))}</div>
                <Chart option={series} height={180} label={detail.chartLabel} />
              </>
            ) : null}
            {families.map((family) => {
              const rows = factor.evaluations.filter((item) => item.family === family);
              const studies = new Set(rows.flatMap((item) => item.studies));
              // A family can hold several snapshots of the same data: the heading names the data, each row its snapshot.
              const snapshots = [...new Set(rows.map((item) => item.dataset))];
              const end = (dataset: string) => datasets.get(dataset)?.end ?? "";
              const latest = snapshots.reduce((one, other) => (end(other) > end(one) ? other : one));
              // The evaluations of one data family share one interval scale, as the list does (§149, §164).
              const half = intervalScale(rows.flatMap((item) => intervalOf(item.metrics) ?? []));
              return (
                <div key={family} className="factor-family">
                  <div className="faint">
                    {detail.on}
                    <a className="link-button" {...pageLink({ page: "dataset", params: { id: latest } })}>
                      {(snapshots.length > 1 && datasets.has(latest) ? datasetName(datasets.get(latest)!.source) : dataName.get(latest)) ?? (rows[0]!.simulated ? detail.simulatedData : detail.itsData)}
                    </a>
                    {rows[0]!.simulated ? detail.simulated : ""}
                    {detail.studiesHere(studies.size)}
                  </div>
                  <TableViewport label={detail.evaluationsTable}>
                  <table className="table comparison-table factor-evaluations">
                    <thead>
                      <tr>
                        <th>{detail.columns.window}</th>
                        <th>{detail.columns.horizon}</th>
                        <th className="numeric">{detail.columns.ic}</th>
                        <th className="numeric">{detail.columns.rankIc}</th>
                        <th className="numeric">{detail.columns.icir}</th>
                        <th>{detail.columns.interval}</th>
                        <th className="numeric">{detail.columns.spread}</th>
                        <th />
                      </tr>
                    </thead>
                    <tbody>
                      {rows.map((item, index) => (
                        <tr key={index} className={item.studies[0] ? "clickable" : undefined} onClick={() => { if (item.studies[0]) navigate({ page: "study", params: { id: item.studies[0] } }); }}>
                          <td>{item.studies[0] ? <a className="resource-open" {...pageLink({ page: "study", params: { id: item.studies[0] } })}>{copy.window(item.window[0], item.window[1])}</a> : <>{copy.window(item.window[0], item.window[1])}</>}{snapshots.length > 1 && end(item.dataset) ? detail.dataTo(end(item.dataset).slice(0, 10)) : ""}{item.kind === "component" ? detail.inCombination : ""}</td>
                          <td>{detail.days(item.horizon)}</td>
                          <td className="numeric">{number(item.metrics.ic, 3)}</td>
                          <td className="numeric">{number(item.metrics.rank_ic, 3)}</td>
                          <td className="numeric">{number(item.metrics.icir, 2)}</td>
                          <td className="factor-interval-cell">{item.metrics.ic_confidence_lower != null ? <><span>[{number(item.metrics.ic_confidence_lower, 3)}, {number(item.metrics.ic_confidence_upper, 3)}]</span>{intervalOf(item.metrics) ? <IntervalMark interval={intervalOf(item.metrics)!} half={half} /> : null}</> : "—"}</td>
                          <td className="numeric">{percent(item.metrics.group_spread, 2)}</td>
                          <td>{item.studies[0] ? <Icon name="open" size={13} /> : null}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  </TableViewport>
                </div>
              );
            })}
            <div className="faint">{detail.searchPeriod}</div>
            <Details title={detail.guide} open={guideOpen} onOpenChange={setGuideOpen}>
              <dl className="facts report-figure-guide">
                <dt>{detail.guideIc}</dt><dd>{detail.guideIcText}</dd>
                <dt>{detail.guideIcir}</dt><dd>{detail.guideIcirText}</dd>
                <dt>{detail.guideInterval}</dt><dd>{detail.guideIntervalText}</dd>
                <dt>{detail.guideSpread}</dt><dd>{detail.guideSpreadText}</dd>
                <dt>{detail.guideLater}</dt><dd>{detail.guideLaterText}</dd>
              </dl>
            </Details>
          </>
        ) : (
          <div className="faint">{detail.notEvaluated}</div>
        )}
      </Card>
      <Card>
        <Details title={detail.technicalDefinition}>
          {factor.method ? (
            <div className="stack" style={{ gap: 6 }}>
              {factor.method.description ? <p style={{ margin: 0 }}>{factor.method.description}</p> : null}
              <div className="faint">{detail.field(factor.method.field)}</div>
              {factor.method.checks ? <div className="faint">{detail.checked(Boolean(factor.method.checks.deterministic), factor.method.checks.causal_execution ? `${factor.method.checks.causal_execution.dates}` : null)}</div> : null}
              {factor.method.code ? <pre className="code-block">{factor.method.code}</pre> : null}
            </div>
          ) : (
            <div className="stack" style={{ gap: 6 }}>
              <pre className="code-block">{factor.definition}</pre>
              <div className="faint">{factor.processing.length ? detail.processingThen(factor.processing.map((step) => PROCESSING[step.kind] ?? step.kind).join(copy.then)) : detail.raw}</div>
            </div>
          )}
        </Details>
      </Card>
      <Card title={detail.since} actions={newest ? <button className="button secondary small" disabled={Boolean(busy)} onClick={() => void act("track", () => request("POST", `/api/factors/${id}/track`))}>{busy === "track" ? detail.measuring : since ? detail.measureAgain : detail.measureSince}</button> : undefined}>
        {!newest ? <div className="faint">{detail.followedOnce}</div> : null}
        {(factor.since ?? []).map((item) => (
          <div key={item.family} className="stack" style={{ gap: 4 }}>
            <div className="faint">{detail.onData(dataName.get(item.dataset) ?? detail.itsData)}</div>
            {item.status === "measured" ? (
              <>
                <div>
                  {detail.afterHoldout(copy.window(item.window![0], item.window![1]), item.cutoff)}
                  {(item.horizons ?? []).map((row) => copy.dayIc(row.horizon, number(row.ic, 3))).join(" · ")}
                </div>
                <div className="faint">{item.decay?.status === "measured" ? detail.decay(`${POSITION[item.decay.position!]}`, number(item.decay.observed_ic, 3), number(item.decay.range![0], 3), number(item.decay.range![1], 3), item.decay.days) : item.decay?.status === "too_few_days" ? detail.tooFewDays(item.decay.days, item.decay.needed) : detail.tooLittle}</div>
              </>
            ) : (
              <div className="faint">{item.status === "no_new_days" ? detail.noNewDays(item.cutoff) : item.detail ?? item.status}</div>
            )}
          </div>
        ))}
        {newest && !factor.since?.length ? <div className="faint">{detail.notMeasured}</div> : null}
      </Card>
      <Card title={detail.related} actions={factor.evaluations.length ? <button className="button secondary small" disabled={Boolean(busy)} onClick={() => void act("related", () => request("POST", `/api/factors/${id}/related`))}>{busy === "related" ? detail.comparing : factor.related?.length ? detail.compareAgain : detail.findRelated}</button> : undefined}>
        {(factor.related ?? []).map((item) => (
          <div key={item.family}>
            {item.related.length ? (
              <TableViewport label={detail.related}>
              <table className="table">
                <tbody>
                  {item.related.map((row) => (
                    <tr key={row.factor} className="clickable" onClick={() => navigate({ page: "factor", params: { id: row.factor } })}>
                      <td><a className="resource-open" {...pageLink({ page: "factor", params: { id: row.factor } })}>{humanFactorTitle(row.name)}</a></td>
                      <td className="faint">{detail.rankCorrelation(number(row.mean_rank_correlation, 2))}</td>
                      <td className="faint">{detail.daysAbove(number(row.share_above_0_7 * 100, 0), row.days)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              </TableViewport>
            ) : (
              <div className="faint">{detail.noneRelated(item.compared)}</div>
            )}
          </div>
        ))}
        {!factor.related?.length ? <div className="faint">{detail.comparedOn}</div> : null}
      </Card>
      {factor.values.length ? (
        <Card title={detail.values}>
          <ul className="evidence-list">
            {factor.values.map((item) => (
              <li key={item.dataset}>
                <a className="link-button" {...pageLink({ page: "dataset", params: { id: item.dataset } })}>
                  <Icon name="database" size={13} /> {detail.computedOn(dataName.get(item.base) ?? detail.itsBase, when(item.created, true))}
                </a>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      <Card title={detail.usedBy}>
        {factor.used_by.strategies.length ? (
          <div className="row wrap">
            {factor.used_by.strategies.map((item) => (
              <a key={item.id} className="link-button" {...pageLink({ page: "strategy", params: { id: item.id } })}>
                <Icon name="chart" size={13} /> {item.name}
              </a>
            ))}
          </div>
        ) : (
          <div className="faint">{detail.noStrategy}</div>
        )}
        {factor.used_by.studies.length ? (
          <div className="row wrap" style={{ marginTop: 8 }}>
            {factor.used_by.studies.map((study) => (
              <a key={study.id} className="link-button" {...pageLink({ page: "study", params: { id: study.id } })}>
                <Icon name="flask" size={13} /> {study.title ?? detail.aStudy}
              </a>
            ))}
          </div>
        ) : null}
      </Card>
    </Page>
  );
}

/** The factors computed on, or evaluated on, a snapshot's data: for its page. */
export function FactorsOnData({ dataset }: { dataset: string }) {
  const listed = useLoad(get<{ factors: FactorRow[]; total: number }>(`/api/factors?dataset=${encodeURIComponent(dataset)}&limit=20`), [dataset]);
  const rows = listed.value?.factors ?? [];
  if (!rows.length && !listed.error && !listed.loading) return null;
  return (
    <Card title={listed.value ? detail.onThisDataCount(listed.value.total) : detail.onThisData}>
      <ErrorNote error={listed.error} />
      {listed.error && listed.value ? <p className="faint">{detail.lastLoadedFactors}</p> : null}
      {listed.error ? <button className="button secondary small" disabled={listed.loading} onClick={listed.reload}>{copy.retry}</button> : null}
      {listed.loading ? <span className="row faint" role="status"><Spinner />{listed.value ? detail.refreshing : detail.readingFactors}</span> : null}
      <TableViewport label={detail.onThisData}>
      <table className="table">
        <tbody>
          {rows.map((row) => (
            <tr key={row.id} className="clickable" onClick={() => navigate({ page: "factor", params: { id: row.id } })}>
              <td><a className="resource-open" {...pageLink({ page: "factor", params: { id: row.id } })}>{humanFactorTitle(row.name, row.definition)}</a></td>
              <td className="faint">{headlineText(row.headline)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      </TableViewport>
    </Card>
  );
}

/** The factors a strategy's version in use computes, for its page. */
export function FactorsOfStrategy({ strategy }: { strategy: string }) {
  const listed = useLoad(get<{ factors: FactorRow[]; total: number }>(`/api/factors?strategy=${encodeURIComponent(strategy)}&limit=20`), [strategy]);
  const rows = listed.value?.factors ?? [];
  if (!rows.length && !listed.error && !listed.loading) return null;
  return (
    <Card title={detail.itsFactors}>
      <ErrorNote error={listed.error} />
      {listed.error && listed.value ? <p className="faint">{detail.lastLoadedFactors}</p> : null}
      {listed.error ? <button className="button secondary small" disabled={listed.loading} onClick={listed.reload}>{copy.retry}</button> : null}
      {listed.loading ? <span className="row faint" role="status"><Spinner />{listed.value ? detail.refreshing : detail.readingFactors}</span> : null}
      <TableViewport label={detail.ofStrategy}>
      <table className="table">
        <tbody>
          {rows.map((row) => {
            const formula = definitionText(row);
            return (
              <tr key={row.id} className="clickable" onClick={() => navigate({ page: "factor", params: { id: row.id } })}>
                <td>
                  <a className="resource-open" {...pageLink({ page: "factor", params: { id: row.id } })}>{humanFactorTitle(row.name, row.definition)}</a>
                  {formula ? (
                    <details className="more" style={{ marginTop: 4 }} onClick={(e) => e.stopPropagation()}>
                      <summary className="faint" style={{ fontSize: "0.75rem" }}>{wave3.factors.formula}</summary>
                      <code style={{ fontSize: "0.75rem", overflowWrap: "anywhere" }}>{formula}</code>
                    </details>
                  ) : null}
                </td>
                <td className="faint">{row.since?.position ? detail.sinceShort(positionWord(row.since.position)) : headlineText(row.headline)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      </TableViewport>
    </Card>
  );
}

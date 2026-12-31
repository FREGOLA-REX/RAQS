// Adopted strategies at a glance (product design §15.6): each card is one strategy with its version in use, its record
// drawn small (platform design §153), how it did on the trading days after its research (in research while nothing
// newer is measured), and what needs the user or is under way: a new version waiting, its automatic research, newer days
// being measured. A card opens the strategy's page.

import { useId } from "react";
import { get, type Query } from "../api.ts";
import type { Proposal } from "../assets/Assets.tsx";
import { UsedIn, useProjectNames } from "../ui/projects.tsx";
import { navigate, pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Empty, ErrorNote, useLoad, when } from "../ui/kit.tsx";
import { number, signed } from "../ui/numbers.ts";
import { type Figures, type RecordPoint, span, tone } from "./Period.tsx";
import { day } from "../ui/dates.ts";
import { recordSpark, sparkLabel } from "./recordSpark.ts";
import "./strategy-list.css";
import { Term } from "../ui/Term.tsx";
import type { TermName } from "../ui/terms.ts";
import { SkeletonFigures } from "../ui/Skeleton.tsx";
import { standing } from "./Improvement.tsx";
import type { Tracking } from "./Strategy.tsx";
import { nextVersions } from "./proposals.ts";
import { strategies as copy } from "../i18n/strategies.ts";
import { locale } from "../i18n/locale.ts";

const words = copy.list, shared = copy.shared;

type Asset = { id: string; name: string; scope: string; scope_meta?: { kind?: string; study_id?: string; dataset?: string; run_id?: string } };

function localizeStrategyScope(asset: Asset): string {
  if (locale !== "zh") return asset.scope;
  if (asset.scope_meta?.study_id) {
    return `来自研究 ${asset.scope_meta.study_id}${asset.scope_meta.dataset ? ` · 数据集 ${asset.scope_meta.dataset}` : ""}`;
  }
  const m = /^Saved from study\s+([A-Za-z0-9_-]+)/i.exec(asset.scope.trim());
  if (m) return `来自研究 ${m[1]}`;
  return asset.scope;
}
type Loop = { strategy: string; state: "on" | "paused" | "stopped"; campaign: { state: string; open_round: { index: number | null; number: number } | null } | null };
type Standing = Tracking & { number?: number; adopted?: number };

/** Stable columns support comparison across strategies; the objective changes emphasis, never position. */
function StrategyMetrics({ figures, objective }: { figures: Figures; objective: "excess_return" | "net_return" | "sharpe" }) {
  const metrics: { key: string; label: string; value: string; term?: TermName; tone?: string }[] = [
    { key: "net_return", label: shared.afterCostReturn, value: signed(figures.net_return), term: "net_return", tone: tone(figures.net_return) },
    { key: "excess_return", label: shared.againstBenchmark, value: signed(figures.excess_return), term: "relative_return", tone: tone(figures.excess_return) },
    { key: "benchmark_return", label: shared.benchmark, value: signed(figures.benchmark_return) },
    { key: "sharpe", label: shared.sharpe, value: number(figures.sharpe, 2), term: "sharpe" },
    { key: "max_drawdown", label: shared.maxDrawdown, value: signed(figures.max_drawdown), term: "max_drawdown" },
  ];
  return (
    <dl className="strategy-metrics">
      {metrics.map((metric) => (
        <div key={metric.key}>
          <dt>{metric.term ? <Term name={metric.term}>{metric.label}</Term> : metric.label}{metric.key === objective ? <span className="strategy-objective" title={words.objectiveTitle}>{words.objective}</span> : null}</dt>
          <dd className={[metric.key === objective ? "strategy-lead" : "", metric.tone ?? ""].filter(Boolean).join(" ") || undefined}>{metric.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** The record on the card: the strategy against the benchmark, the out-of-sample days shaded and drawn strong. The
 * figures beside it say the same in numbers, so the drawing is one image with its ending in words. */
function RecordSpark({ points, cutoff }: { points: readonly RecordPoint[]; cutoff?: string }) {
  const fill = `spark-${useId().replace(/[^\w-]/g, "")}`;
  const spark = recordSpark(points, cutoff);
  if (!spark) return null;
  const label = sparkLabel(points);
  return (
    <div className="strategy-spark" role="img" aria-label={label} title={label}>
      <div className="strategy-spark-plot">
        {spark.cut !== null ? <span className="strategy-spark-after" style={{ left: `${(spark.cut * 100).toFixed(2)}%` }}>{spark.cut <= 0.85 ? <span>{shared.outOfSample}</span> : null}</span> : null}
        <svg viewBox={`0 0 ${spark.width} ${spark.height}`} preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={fill} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="currentColor" stopOpacity="0.2" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path className="strategy-spark-area" d={spark.area} fill={`url(#${fill})`} />
          <path className="strategy-spark-benchmark" d={spark.benchmark} />
          {spark.seen ? <path className="strategy-spark-seen" d={spark.seen} /> : null}
          <path className="strategy-spark-line" d={spark.after} />
        </svg>
        <span className="strategy-spark-end" style={{ top: `${(spark.end.y * 100).toFixed(2)}%` }} />
      </div>
    </div>
  );
}

export function StrategyList({ assets }: { assets: readonly Asset[] }) {
  const tracking = useLoad(get<{ strategies: Standing[] }>("/api/strategies/tracking") as Query<{ strategies: Standing[] }>, []);
  const proposals = useLoad(get<{ proposals: Proposal[] }>("/api/proposals?state=draft"), []);
  const loops = useLoad(get<{ loops: Loop[] }>("/api/improvement"), []);
  const names = useProjectNames();
  if (assets.length === 0) {
    const pendingNew = (proposals.value?.proposals ?? []).filter(
      (proposal) =>
        proposal.asset.kind === "strategy" &&
        proposal.parent === null &&
        (proposal.standing === "waiting" || proposal.standing === "preparing" || proposal.standing === "not_offered"),
    ).length;
    return (
      <Card>
        <Empty title={pendingNew > 0 ? words.nonePendingTitle : words.noneTitle}>
          {pendingNew > 0 ? words.nonePending(pendingNew) : words.none}
        </Empty>
      </Card>
    );
  }
  const byId = new Map((tracking.value?.strategies ?? []).map((item) => [item.strategy, item]));
  return (
    <div className="stack" style={{ gap: 12 }}>
      {tracking.loading && !tracking.value ? <span className="sr-only" role="status">{words.readingRecords}</span> : null}
      {[{ label: words.reads.records, retry: words.retry.records, loaded: tracking }, { label: words.reads.versions, retry: words.retry.versions, loaded: proposals }, { label: words.reads.research, retry: words.retry.research, loaded: loops }].map(({ label, retry, loaded }) => {
        return loaded.error ? <div key={label} className="note"><span className="faint">{words.notRefreshed(label)}{loaded.value ? shared.showingLast : words.unavailable}</span><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{retry}</button></div> : null;
      })}
      {assets.map((asset) => {
        const item = byId.get(asset.id);
        const loop = loops.value?.loops.find((entry) => entry.strategy === asset.id);
        const waiting = nextVersions(proposals.value?.proposals ?? [], asset.id).some((proposal) => proposal.standing === "waiting");
        // The figures that tell most: its record's out-of-sample days (the days its choice never looked at) when there
        // are some, else the in-sample days it was chosen on.
        const parts = item?.record?.parts;
        const shown = parts?.out_of_sample
          ? { label: shared.outOfSample, window: [parts.out_of_sample.start, parts.out_of_sample.end] as [string, string], figures: parts.out_of_sample }
          : parts?.in_sample
            ? { label: shared.inSample, window: [parts.in_sample.start, parts.in_sample.end] as [string, string], figures: parts.in_sample }
            : undefined;
        return (
          <Card key={asset.id} className="strategy-card">
            <div className="strategy-summary" onClick={() => navigate({ page: "strategy", params: { id: asset.id } })}>
              <div className="row between wrap" style={{ gap: 8 }}>
                <div className="strategy-identity">
                  <span className="strategy-identity-icon"><Icon name="chart" size={20} /></span>
                  <div className="strategy-identity-text">
                    <a className="card-title resource-open" {...pageLink({ page: "strategy", params: { id: asset.id } })}>{asset.name}</a>
                    <div className="faint row wrap" style={{ gap: 8 }}>
                      {/* While the records are read, the version line keeps its place instead of showing the research scope first. */}
                      {!item && tracking.loading && !tracking.value ? <span className="bone" style={{ width: 190, height: 10 }} aria-hidden="true" /> : <span>{item?.number ? `${shared.versionNumberInUse(item.number)}${item.adopted ? shared.adopted(when(item.adopted, true)) : ""}` : localizeStrategyScope(asset)}</span>}
                      <UsedIn projects={item?.projects} names={names} />
                    </div>
                  </div>
                </div>
                <span className="row wrap" style={{ gap: 6 }}>
                  {waiting ? <span className="status accent">{words.waiting}</span> : null}
                  {standing(loop) ? (
                    <span className="status accent">
                      <span className="dot live" /> {standing(loop)}
                    </span>
                  ) : null}
                  {item?.stale && !item.failed ? <span className="status">{words.needsUpdate}</span> : null}
                  {item?.record?.decay.status === "measured" && item.record.decay.position === "below" ? <span className="status warn">{words.worse}</span> : null}
                  {item?.record?.decay.status === "measured" && item.record.decay.position === "above" ? <span className="status good">{words.better}</span> : null}
                  {item?.simulated ? <span className="badge warn">{shared.simulated}</span> : null}
                  <Icon name="chevron" size={15} />
                </span>
              </div>
              {!shown && tracking.loading && !tracking.value ? <div className="strategy-figures"><SkeletonFigures /></div> : shown ? (
                <div className="strategy-figures settled">
                  {item?.record?.series.length ? <RecordSpark points={item.record.series} cutoff={item.cutoff?.date} /> : null}
                  <span className="faint">
                    {shown.label} · {span(shown.window)}
                  </span>
                  <StrategyMetrics figures={shown.figures} objective={item?.rules?.objective ?? "excess_return"} />
                </div>
              ) : item?.failed ? <div className="faint">{words.failed(item.failed)}</div> : item?.unavailable ? (
                <div className="faint">{item.unavailable}</div>
              ) : item?.stale && tracking.value && !tracking.error ? <div className="faint">{item.data?.newest_end ? shared.measurementThrough(day(item.data.newest_end)) : shared.measurementNeeded}{words.openToUpdate}</div>
                : tracking.value && !tracking.error ? <div className="faint">{words.noFigures}</div> : null}
            </div>
          </Card>
        );
      })}
    </div>
  );
}

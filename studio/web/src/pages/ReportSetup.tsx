// The frozen setup, presented for reading. The engine owns measurement semantics; this view does no accounting.
import { NewerData } from "../ui/NewerData.tsx";
import { pageLink } from "../router.ts";
import { Card, Details } from "../ui/kit.tsx";
import { number, percent } from "../ui/numbers.ts";
import { costFacts } from "../ui/names.ts";
import { datasetName } from "../ui/sharedText.ts";
import { useViewState } from "../ui/viewState.ts";
import { type PortfolioMethodSummary, quantMethodView, type RiskModelSummary } from "../ui/quantMethods.ts";
import { localizeDataLimitation, localizeUniverseFilter } from "../ui/reportLocale.ts";
import { report as catalog } from "../i18n/report.ts";
import { shared as sharedCopy } from "../i18n/shared.ts";

const copy = catalog.setup;

/** The minutes of a study's "<n>-minute" bars (`data.frequency`); undefined for daily bars or a code it does not know. */
export const minutesOf = (frequency?: string) => Number(/^(\d+)-minute$/.exec(frequency ?? "")?.[1]) || undefined;
/** A study's bars as words: daily, n-minute, or the code as it came. */
export const frequencyName = (frequency: string) => (frequency === "daily" ? catalog.page.daily : minutesOf(frequency) ? catalog.page.minutes(minutesOf(frequency)!) : frequency);

type MeasurementBudget = { per_numerical_run_seconds?: number; experiment_slots?: number; scope?: string };
export type ReportSetupData = {
  data: {
    name: string;
    source?: Parameters<typeof datasetName>[0];
    simulated: boolean;
    instruments: number;
    start: string;
    end: string;
    effective_end?: string;
    catalog_end?: string;
    search_capped?: boolean;
    frequency: string;
    limitations?: string[];
  };
  universe: string[];
  windows: { train_end: string | null; search: [string, string]; acceptance: [string, string] };
  costs: { fee_bps?: number | null; slippage_bps?: number | null; flat_execution_charge_bps?: number | null; cost_basis?: string; price_slippage_bps: number; min_fee: number; sell_tax_model?: string; sell_tax_bps?: number; sell_tax?: string; impact_cost?: number; impact_model?: string; impact_calibration?: string | null; execution_delay_bars?: number; protocol_mismatch?: boolean };
  execution: { price: string; initial_cash?: number; volume_participation: number; trade_unit: number; max_weight: number; investment?: number; price_limits?: "flat" | "a_share"; limit_threshold?: number | null; settlement?: string; limits_enforced?: boolean | null; execution_delay_bars?: number };
  horizon: number;
  objective: { metric?: string; direction?: string; terms?: unknown[] };
  semantics?: Record<string, string | MeasurementBudget>;
};

const DEFINITION = copy.definitions;
const ratio = (value: number | undefined) => typeof value === "number" && Number.isFinite(value) ? percent(value, 2) : copy.notSpecified;

function Window({ value }: { value: [string, string] }) {
  return <span className="report-window"><time dateTime={value[0]}>{value[0]}</time><span className="report-window-to">{copy.to}</span><time dateTime={value[1]}>{value[1]}</time></span>;
}

/** How much of equity the account may hold in stocks (platform design §42): fully invested unless the study declared less. */
const invested = (level: number | undefined) => (level == null || level >= 1 ? copy.fullyInvested : copy.atMost(percent(level, 0)));

/** Frozen descriptions shared by the page and document exports; no measurement is recomputed. */
export function setupExecutionFacts(setup: ReportSetupData, taxModel?: unknown): { essential: [string, string][]; additional: [string, string][] } {
  const { costs, execution } = setup;
  const [commission, slippage, tax, priceSlippage, minimum, impact, ...extraCostRows] = costFacts(costs, costs.sell_tax_model ?? taxModel);
  const fill = execution.price === "next_open" ? copy.nextOpen : execution.price === "next_close" ? copy.nextClose : copy.notSpecified;
  const resale = execution.settlement === "T+1" ? copy.resaleNext : execution.settlement === "T+0" ? copy.resaleSame : execution.settlement ?? copy.notSpecified;
  const limits = execution.price_limits === "a_share" ? copy.aShareLimits : execution.price_limits === "flat" ? execution.limit_threshold == null ? copy.noLimit : copy.flatLimit(percent(execution.limit_threshold, 2)) : copy.notSpecified;
  const combinedRow: [string, string][] =
    costs.cost_basis !== "flat_execution_charge" &&
    typeof costs.fee_bps === "number" &&
    typeof costs.slippage_bps === "number" &&
    costs.fee_bps > 0 &&
    costs.slippage_bps > 0
      ? [[copy.combinedCharge, copy.combinedChargeValue(number(costs.flat_execution_charge_bps ?? costs.fee_bps + costs.slippage_bps, 2).replace(/\.00$/, ""), number(costs.fee_bps, 2).replace(/\.00$/, ""), number(costs.slippage_bps, 2).replace(/\.00$/, ""))]]
      : [];
  const delayBars = execution.execution_delay_bars ?? costs.execution_delay_bars;
  const delayRow: [string, string][] =
    typeof delayBars === "number" && Number.isFinite(delayBars) && delayBars > 0
      ? [[sharedCopy.costs.executionDelay, sharedCopy.costs.delayBars(delayBars)]]
      : [];
  return {
    essential: [
      [copy.fillPrice, fill],
      ...([commission, slippage].filter(([label]) => Boolean(label)) as [string, string][]),
      ...combinedRow,
      tax,
      [copy.weightLimit, ratio(execution.max_weight)],
      [copy.invested, invested(execution.investment)],
      [copy.startingCapital, typeof execution.initial_cash === "number" ? copy.capital(number(execution.initial_cash, 0)) : copy.notSpecified],
      [copy.resaleRule, resale],
    ],
    additional: [
      priceSlippage, minimum,
      [copy.volumeLimit, ratio(execution.volume_participation)], [copy.tradingLot, typeof execution.trade_unit === "number" ? copy.shares(number(execution.trade_unit, 0)) : copy.notSpecified],
      impact, ...extraCostRows, ...delayRow, [copy.priceLimits, limits],
    ],
  };
}

export const measurementLabel = (key: string) => DEFINITION[key] ?? key.replace(/_/g, " ");
export const executionQualification = (setup: ReportSetupData) => setup.execution.limits_enforced === false ? copy.qualification : undefined;

export function ReportSetup({
  scope,
  setup,
  datasetId,
  taxModel,
  objective,
  horizon,
  referenceQualification,
  riskModelSummary,
  portfolioMethodSummary,
}: {
  scope: string;
  setup: ReportSetupData;
  datasetId?: string;
  taxModel?: unknown;
  objective: string;
  horizon?: string;
  referenceQualification?: string;
  riskModelSummary?: RiskModelSummary | null;
  portfolioMethodSummary?: PortfolioMethodSummary | null;
}) {
  const [expanded, setExpanded] = useViewState(`report:${scope}:setup`, () => ({
    assumptions: false,
    qualifications: false,
    definitions: false,
    quantTechnical: false,
  }));
  const disclose = (part: keyof typeof expanded, open: boolean) => setExpanded(previous => previous[part] === open ? previous : { ...previous, [part]: open });
  const { data, windows } = setup;
  const definitions = Object.entries(setup.semantics ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string");
  const budget = setup.semantics?.execution_budget;
  const facts = setupExecutionFacts(setup, taxModel);
  const quantView = quantMethodView(riskModelSummary, portfolioMethodSummary);
  const effectiveEnd = data.effective_end ?? data.end;
  const source = data.name || (data.source ? datasetName(data.source, effectiveEnd) : copy.dataSnapshot);
  const additionalFacts: [string, string][] = [
    ...facts.additional,
    ...(data.search_capped && data.catalog_end && data.catalog_end !== effectiveEnd
      ? [[copy.catalogCoverage, `${data.start} ${copy.to} ${data.catalog_end}`] as [string, string]]
      : []),
  ];
  return <Card id="report-setup" title={copy.title} className="report-setup">
    <div className="report-setup-source">
      <span className="report-setup-label">{copy.dataSnapshot}</span>
      {datasetId ? <a className="link-button" {...pageLink({ page: "dataset", params: { id: datasetId } })}>{source}</a> : <span>{source}</span>}
      <span className="faint">{data.simulated ? copy.simulated : copy.marketData} · {copy.instruments(number(data.instruments, 0))} · {frequencyName(data.frequency)}</span>
      {data.search_capped ? (
        <span className="faint report-coverage" data-search-capped="true">{copy.searchDataThrough(effectiveEnd)}</span>
      ) : (
        <span className="faint report-coverage"><time dateTime={data.start}>{data.start}</time><span>{copy.to}</span><time dateTime={effectiveEnd}>{effectiveEnd}</time></span>
      )}
      {datasetId ? <NewerData dataset={datasetId} /> : null}
    </div>
    <dl className="facts compact report-universe"><dt>{copy.universe}</dt><dd>{setup.universe.map((item) => localizeUniverseFilter(item)).join(" · ")}</dd></dl>
    <dl className="report-periods">
      <div><dt>{copy.trainingCutoff}</dt><dd>{windows.train_end ? <time dateTime={windows.train_end}>{windows.train_end}</time> : copy.notSpecified}</dd></div>
      <div><dt>{copy.searchPeriod}</dt><dd><Window value={windows.search} /></dd></div>
      <div><dt>{copy.reserved}</dt><dd><Window value={windows.acceptance} /></dd></div>
    </dl>
    <div className="report-setup-objective"><span className="report-setup-label">{copy.objective}</span><span>{objective}</span><span className="faint">{copy.horizon(horizon ?? copy.bars(number(setup.horizon, 0), setup.horizon))}</span></div>
    <div className="report-setup-execution">
      <h3 className="section-label">{copy.declared}</h3>
      <dl className="report-setup-facts">
        {facts.essential.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
      </dl>
      {executionQualification(setup) ? <div className="note warn" role="note">{executionQualification(setup)}</div> : null}
      <Details title={copy.moreAssumptions} open={expanded.assumptions} onOpenChange={open => disclose("assumptions", open)}>
        <dl className="report-setup-facts">
          {additionalFacts.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}
        </dl>
      </Details>
    </div>
    {quantView ? (
      <div className="report-quant-section" data-quant-methods="true">
        <h3 className="section-label">{quantView.title}</h3>
        <dl className="report-setup-facts report-quant-grid">
          {quantView.headline.map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ))}
        </dl>
        {quantView.pitDisclosure ? (
          <div className="note warn report-quant-pit" role="note" data-pit-disclosure="true">
            {quantView.pitDisclosure}
          </div>
        ) : null}
        {quantView.technical.length ? (
          <Details
            title={quantView.technicalTitle}
            open={expanded.quantTechnical}
            onOpenChange={(open) => disclose("quantTechnical", open)}
          >
            <dl className="report-setup-facts report-quant-grid" data-quant-technical="true">
              {quantView.technical.map(([label, value]) => (
                <div key={label}>
                  <dt>{label}</dt>
                  <dd>{value}</dd>
                </div>
              ))}
            </dl>
          </Details>
        ) : null}
      </div>
    ) : null}
    {data.limitations?.length ? <Details title={copy.qualifications(data.limitations.length)} open={expanded.qualifications} onOpenChange={open => disclose("qualifications", open)}><ul className="report-qualifications">{data.limitations.map(text => <li key={text}>{localizeDataLimitation(text)}</li>)}</ul></Details> : null}
    {definitions.length || (budget && typeof budget === "object") ? <Details title={copy.howMeasured} open={expanded.definitions} onOpenChange={open => disclose("definitions", open)}>
      <p className="faint">{copy.definitionsNote}</p>
      <dl className="report-definitions">{definitions.map(([key, text]) => <div key={key}><dt>{measurementLabel(key)}</dt><dd>{text}{key === "against_the_universe" && referenceQualification ? <p className="faint">{copy.recordedView(referenceQualification)}</p> : null}</dd></div>)}</dl>
      {budget && typeof budget === "object" ? <div className="report-measurement-budget">
        <dl className="report-setup-facts">
          <div><dt>{copy.timeout}</dt><dd>{typeof budget.per_numerical_run_seconds === "number" ? copy.seconds(number(budget.per_numerical_run_seconds, 0)) : copy.notSpecified}</dd></div>
          <div><dt>{copy.maxSlots}</dt><dd>{typeof budget.experiment_slots === "number" ? number(budget.experiment_slots, 0) : copy.notSpecified}</dd></div>
        </dl>
        {budget.scope ? <p className="faint">{budget.scope}</p> : null}
      </div> : null}
    </Details> : null}
  </Card>;
}

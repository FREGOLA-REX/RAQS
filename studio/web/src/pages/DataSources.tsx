// Where the data comes from (platform design §169, host §188): each data source on the Data page, what it provides,
// whether it can be reached, whether each of its data families keeps itself up to date and how the last update went,
// and the way to get more from it. A source holds no state of its own: the host reads it from the connector, the
// families it feeds and their refresh schedules. Snapshots stay immutable; the user never manages them here.
import { Switch } from "@base-ui/react/switch";
import { type ReactNode, useId, useRef, useState } from "react";
import { capability, get, request } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Details, ErrorNote, Spinner, useLoad, when } from "../ui/kit.tsx";
import { stamp } from "../ui/names.ts";
import { localizeAgentDisplayName, localizeConnectorName, localizeConnectorProvides } from "../ui/builtinAgents.ts";
import { SkeletonCards } from "../ui/Skeleton.tsx";
import { useViewState } from "../ui/viewState.ts";
import { installedPluginQuery, type PluginItem } from "../agents/PluginPreview.tsx";
import type { Organization } from "../agents/Organization.tsx";
import { type ScheduleRun, type Timing, timingText } from "./scheduleReading.ts";
import { DataOperationLine, useDataOperations } from "./dataOperations.tsx";
import { common } from "../i18n/common.ts";
import { data } from "../i18n/data.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";

const copy = data.sources;

type Last = { at: string; outcome: ScheduleRun["outcome"]; new_end?: string; revisions?: number; note?: string };
type Schedule = { id: string; on: boolean; timing: Timing; next_at: string | null; last: Last | null };
type Family = { root: string; newest: { id: string; name: string; start: string; end: string; instruments: number }; snapshots: number; schedule: Schedule | null };
/** `plugin`: the installed plugin whose connectors let agents look things up at the same provider (§190), shown on this
 * card so one provider has one home. */
export type DataSource = { id: string; name: string; provides: string; needs: string | null; status: "available" | "needs_network" | "needs_plugin" | "needs_key" | "off"; agents: string[]; families: Family[]; plugin?: string };
/** An installed plugin's outside services an agent can ask while researching; never data a measurement uses. */
type Lookups = Pick<PluginItem, "id" | "name" | "description" | "mcp">;

const STATUS: Record<DataSource["status"], { label: string; tone: string }> = {
  available: { label: copy.status.available, tone: "good" },
  needs_network: { label: copy.status.needsNetwork, tone: "" },
  needs_plugin: { label: copy.status.needsPlugin, tone: "warn" },
  needs_key: { label: copy.status.needsKey, tone: "warn" },
  off: { label: copy.status.off, tone: "" },
};
const SAMPLES = [
  { key: "daily", title: copy.samples.dailyTitle, detail: copy.samples.dailyDetail, arguments: {} },
  { key: "pro", title: copy.samples.proTitle, detail: copy.samples.proDetail, arguments: { professional: true } },
];

export type WebSearchStatus = {
  ok: boolean;
  mode: "primary" | "fallback" | "unavailable";
  active_provider: string | null;
  primary: { provider: string; url: string; reachable: boolean; error: string | null };
  fallback: { enabled: boolean; provider: string; keyed: boolean; scope: string };
  reader: { provider: string; api_key_set: boolean };
  setup_hint: string;
};

/** `names`: each dataset's name as the Data list writes it. `onChanged`: data was made or a schedule changed. */
export function DataSources({ names, onChanged }: { names: Map<string, string>; onChanged: () => void }) {
  const sources = useLoad(get<{ sources: DataSource[] }>("/api/data/sources"), []);
  const webStatus = useLoad(get<WebSearchStatus>("/api/web/status"), []);
  const plugins = useLoad(installedPluginQuery, []);
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const changed = () => { sources.reload(); onChanged(); };
  // Downloads under way from anywhere show here while they run; when one ends, what it made is read (§229).
  const operations = useDataOperations(() => changed());
  // A provider whose agents' lookups come from a plugin: on its data source's card when the source names the plugin,
  // otherwise a card of its own, so where the data comes from is one list whatever the way in.
  const lookups = (plugins.value?.plugins ?? []).filter((plugin) => plugin.mcp?.length);
  const claimed = new Set((sources.value?.sources ?? []).flatMap((source) => (source.plugin ? [source.plugin] : [])));
  const usedBy = (servers: { id: string }[]) => (organization.value?.nodes ?? []).filter((node) => !node.serves && node.connectors.some((item) => servers.some((server) => server.id === item.id))).map((node) => localizeAgentDisplayName(node.name));
  return <section className="data-sources" aria-label={copy.label}>
    <h2 className="data-sources-title">{copy.title}</h2>
    {sources.error ? <div className="row"><ErrorNote error={sources.error} /><button className="button secondary small" onClick={sources.reload}>{copy.retry}</button></div> : null}
    {!sources.value && !sources.error ? <SkeletonCards label={copy.reading} count={2} /> : null}
    {operations.map((operation) => <DataOperationLine key={operation.id} operation={operation} {...(operation.dataset && names.get(operation.dataset) ? { name: names.get(operation.dataset)! } : {})} />)}
    <div className="data-source-grid">
      {(sources.value?.sources ?? []).map((source) => {
        const plugin = lookups.find((item) => item.id === source.plugin);
        return <SourceCard key={source.id} source={source} names={names} onChanged={changed} lookups={plugin ? <LookupList plugin={plugin} agents={usedBy(plugin.mcp ?? [])} /> : null} />;
      })}
      {webStatus.value ? <WebSourceStatusCard status={webStatus.value} /> : null}
      {sources.value ? lookups.filter((plugin) => !claimed.has(plugin.id)).map((plugin) => <LookupCard key={plugin.id} plugin={plugin} agents={usedBy(plugin.mcp ?? [])} />) : null}
    </div>
  </section>;
}

function WebSourceStatusCard({ status }: { status: WebSearchStatus }) {
  const badge = status.mode === "primary"
    ? { label: copy.webPrimary, tone: "good" }
    : status.mode === "fallback"
      ? { label: copy.webFallback, tone: "warn" }
      : { label: copy.webUnavailable, tone: "" };
  const summary = status.mode === "primary"
    ? copy.webPrimaryNote
    : status.mode === "fallback"
      ? copy.webFallbackNote
      : copy.webUnavailableNote;
  return <Card className="data-source" id="web-search-source">
    <div className="data-source-head">
      <span className="data-source-icon" aria-hidden="true"><Icon name="search" size={18} /></span>
      <div className="data-source-name"><strong>{copy.webTitle}</strong><span className="faint">{localizeAgentDisplayName("Research Assistant")}</span></div>
      <span className={`badge ${badge.tone}`} data-web-status={status.mode}>{badge.label}</span>
    </div>
    <p className="muted data-source-provides">{copy.webProvides}</p>
    <p className="faint">{summary}</p>
    <Details title={copy.webDetails}>
      <div className="stack faint" style={{ gap: 4, fontSize: "0.75rem" }}>
        <span>{status.primary.provider}: {status.primary.url} ({status.primary.reachable ? "OK" : status.primary.error ?? copy.webOffline})</span>
        <span>{copy.webFallbackLabel} {status.fallback.enabled ? `${status.fallback.provider} (${status.fallback.scope})` : copy.webFallbackOff}</span>
        <span>{copy.webReaderLabel} {status.reader.provider} ({status.reader.api_key_set ? copy.webReaderKey : copy.webReaderAnonymous})</span>
      </div>
    </Details>
  </Card>;
}

function SourceCard({ source, names, onChanged, lookups }: { source: DataSource; names: Map<string, string>; onChanged: () => void; lookups: ReactNode }) {
  const status = STATUS[source.status];
  const simulated = source.id === "simulated-market";
  const hasLocalSnapshots = source.families.length > 0;
  const showLocalReady = hasLocalSnapshots && source.status !== "available" && source.status !== "off";
  const displayName = localizeConnectorName(source.id, source.name);
  const displayProvides = localizeConnectorProvides(source.id, source.provides);
  const displayAgents = source.agents.map((name) => localizeAgentDisplayName(name));
  return <Card className={`data-source${simulated ? " simulated" : ""}`}>
    <div className="data-source-head">
      <span className="data-source-icon" aria-hidden="true"><Icon name={simulated ? "spark" : "database"} size={18} /></span>
      <div className="data-source-name"><strong>{displayName}</strong><span className="faint">{displayAgents.length ? copy.usedBy(displayAgents.join(data.separator)) : copy.unused}</span></div>
      <div className="data-source-badges">
        {showLocalReady ? <span className="badge good">{copy.localSnapshotsReady}</span> : null}
        <span className={`badge ${status.tone}`}>{status.label}</span>
      </div>
    </div>
    <p className="muted data-source-provides">{displayProvides}</p>
    {source.families.length ? <div className="data-source-families">{source.families.map((family) => <FamilyRow key={family.root} family={family} name={names.get(family.newest.id) ?? family.newest.name} refreshable={!simulated} onChanged={onChanged} />)}</div>
      : <p className="faint">{copy.nothingYet}</p>}
    {source.needs === "key" ? <KeyEntry source={source} onSaved={onChanged} /> : null}
    {simulated ? <SimulatedGet onMade={onChanged} /> : source.status === "needs_key" ? null : <MarketGet source={source.id} onMade={onChanged} />}
    {lookups}
  </Card>;
}

/** A provider reached only through a plugin's lookups, for now: its own card on the Data page. */
function LookupCard({ plugin, agents }: { plugin: Lookups; agents: string[] }) {
  return <Card className="data-source lookups">
    <div className="data-source-head">
      <span className="data-source-icon" aria-hidden="true"><Icon name="link" size={18} /></span>
      <div className="data-source-name"><strong>{plugin.name}</strong><span className="faint">{agents.length ? copy.usedBy(agents.join(data.separator)) : copy.unused}</span></div>
      <span className="badge">{copy.lookups}</span>
    </div>
    <p className="muted data-source-provides">{plugin.description}</p>
    <LookupList plugin={plugin} agents={agents} />
  </Card>;
}

/** What agents can look up at the provider, each service in a line, and where its key and access are managed. */
function LookupList({ plugin, agents }: { plugin: Lookups; agents: string[] }) {
  return <div className="data-lookups">
    <span className="data-lookups-title">{copy.lookupsTitle}</span>
    <ul>{(plugin.mcp ?? []).map((server) => <li key={server.id}><strong>{server.server}</strong> <span className="faint">{server.provides}</span></li>)}</ul>
    <span className="faint">{agents.length ? copy.mountedOn(agents.join(data.separator)) : ""}{copy.managedBefore}<a className="link-button" {...pageLink({ page: "agents", params: { tab: "plugins" } })}>{copy.plugins}</a>{copy.managedAfter}</span>
  </div>;
}

/** After each trading day's close, as China's exchanges keep it; a weekday holiday finds no new bars. */
const DAILY = { kind: "cron", expr: "30 17 * * 1-5", zone: "Asia/Shanghai" };

/** One family of data: its newest snapshot, and whether it keeps itself up to date. Off unless the user turns it on
 * (maintainer 2026-10-30): turning it on makes the family's refresh schedule; off pauses it, keeping its history. */
function FamilyRow({ family, name, refreshable, onChanged }: { family: Family; name: string | undefined; refreshable: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const schedule = family.schedule;
  const toggle = async () => {
    if (busy) return;
    setBusy(true); setError(undefined);
    try {
      if (schedule) await request("POST", `/api/schedules/${schedule.id}/${schedule.on ? "pause" : "resume"}`);
      else await request("POST", "/api/schedules", { name: copy.keep(name), kind: "refresh", dataset: family.newest.id, timing: DAILY });
      onChanged();
    } catch (failure) { setError(failure); } finally { setBusy(false); }
  };
  const last = schedule?.last;
  const failed = last && (last.outcome === "failed" || last.outcome.startsWith("stopped"));
  const seconds = (iso: string) => Date.parse(iso) / 1000;
  return <div className="data-family">
    <a className="data-family-name" {...pageLink({ page: "dataset", params: { id: family.newest.id } })}>
      <span className="list-title">{name ?? family.newest.id}</span>
      <span className="faint">{copy.familyFacts(family.newest.instruments, stamp(family.newest.start))}{family.snapshots > 1 ? copy.versionsKept(family.snapshots) : ""}</span>
    </a>
    {refreshable ? <div className="data-family-update">
      <Switch.Root className="switch" checked={Boolean(schedule?.on)} disabled={busy} onCheckedChange={() => void toggle()} title={schedule?.on ? copy.stopKeeping : copy.keepAfterEachDay} aria-label={copy.keep(name ?? family.newest.id)}><Switch.Thumb className="switch-thumb" /></Switch.Root>
      <div className="stack" style={{ gap: 1 }}>
        <span>{schedule?.on ? copy.keepsUpToDate(timingText(schedule.timing)) : copy.updatedOnAsk}</span>
        {last ? <span className={failed ? "error-text" : "faint"}>{failed ? copy.lastFailed(when(seconds(last.at), true), last.note) : `${last.new_end ? copy.updated(when(seconds(last.at), true)) : copy.checked(when(seconds(last.at), true))}${last.new_end ? copy.to(stamp(last.new_end)) : last.note ? ` · ${last.note}` : ""}${last.revisions ? copy.revised(last.revisions) : ""}`}</span>
          : schedule?.on && schedule.next_at ? <span className="faint">{copy.firstUpdate(when(seconds(schedule.next_at), true))}</span> : !schedule ? <span className="faint">{copy.turnOn}</span> : null}
      </div>
      <ErrorNote error={error} />
    </div> : <span className="faint data-family-update">{copy.generatedOnly}</span>}
  </div>;
}

type Made = { id: string; summary: string };
function useMaking() {
  const [state, setState] = useState<{ pending?: string; error?: unknown; made?: Made }>({});
  const lock = useRef(false);
  const make = async (label: string, summary: string, work: () => Promise<{ id: string }>, done: () => void) => {
    if (lock.current) return;
    lock.current = true;
    setState({ pending: label });
    try { const result = await work(); setState({ made: { id: result.id, summary } }); done(); } catch (error) { setState({ error }); } finally { lock.current = false; }
  };
  return { ...state, make };
}

function Receipt({ made }: { made?: Made }) {
  return made ? <div className="connector-receipt row wrap" role="status"><span className="faint">{copy.made(made.summary)}</span><a className="link-button" {...pageLink({ page: "dataset", params: { id: made.id } })}>{copy.openIt} <Icon name="open" size={12} /></a></div> : null;
}

function SimulatedGet({ onMade }: { onMade: () => void }) {
  const making = useMaking();
  return <Details title={copy.generateExample}>
    <div className="connector-samples">{SAMPLES.map((sample) => <div key={sample.key} className="choice">
      <div className="stack" style={{ gap: 2 }}><span className="list-title">{sample.title}</span><span className="faint">{sample.detail}</span></div>
      <button className="button secondary small" aria-label={copy.generateSample(sample.title)} disabled={Boolean(making.pending)} onClick={() => void making.make(copy.generatingSample(sample.title), sample.title, () => capability("data.prepare_example", sample.arguments), onMade)}>{making.pending ? copy.generating : copy.generate}</button>
    </div>)}</div>
    {making.pending ? <div className="row faint" role="status"><Spinner />{making.pending}</div> : null}
    <ErrorNote error={making.error} />
    <Receipt made={making.made} />
  </Details>;
}

type Form = {
  symbols: string;
  index: string;
  frequency: string;
  start: string;
  end: string;
  include_fundamentals?: boolean;
  include_ths_statements?: boolean;
  include_ths_events?: boolean;
  include_intraday_features?: boolean;
  intraday_minutes?: number;
};
function initialForm(): Form {
  const now = new Date();
  const date = (value: Date) => `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  const year = now.getFullYear() - 3;
  const start = new Date(year, now.getMonth(), Math.min(now.getDate(), new Date(year, now.getMonth() + 1, 0).getDate()));
  return {
    symbols: "",
    index: "hs300",
    frequency: "day",
    start: date(start),
    end: date(now),
    include_fundamentals: false,
    include_ths_statements: false,
    include_ths_events: false,
    include_intraday_features: false,
    intraday_minutes: 5,
  };
}

/** A source that needs the provider's key: entered here once, into the plugin setting both its data and its agents'
 * lookups read (§190); it is never shown back. Without the plugin installed, the way in is Plugins. */
function KeyEntry({ source, onSaved }: { source: DataSource; onSaved: () => void }) {
  const [key, setKey] = useState("");
  const [state, setState] = useState<{ busy?: boolean; error?: unknown; saved?: boolean }>({});
  const prefix = useId();
  if (source.status === "needs_plugin") return <p className="faint data-key">{copy.pluginMissingBefore}<a className="link-button" {...pageLink({ page: "agents", params: { tab: "plugins" } })}>{copy.plugins}</a>{copy.pluginMissingAfter}</p>;
  if (source.status === "off") return null;
  // The answer names what was saved or removed, never the value; whether a key is set is read from the source's status.
  const write = async (value: string | null) => {
    if (state.busy || (value !== null && !value.trim())) return;
    setState({ busy: true });
    try {
      await request("PUT", `/api/packages/plugins/${source.plugin}/settings`, { settings: { api_key: value === null ? null : value.trim() } });
      setKey(""); setState({ saved: value !== null }); onSaved();
    } catch (error) { setState({ error }); }
  };
  const save = () => write(key);
  const form = <form className="row data-key-form" onSubmit={(event) => { event.preventDefault(); void save(); }}>
    <label className="sr-only" htmlFor={`${prefix}-key`}>{copy.apiKey}</label>
    <input id={`${prefix}-key`} className="input" type="password" autoComplete="off" spellCheck={false} placeholder={copy.pasteKey} value={key} onChange={(event) => setKey(event.target.value)} />
    <button className="button small" type="submit" disabled={!key.trim() || state.busy}>{state.busy ? common.actions.saving : copy.saveKey}</button>
  </form>;
  return <div className="data-key">
    {source.status === "needs_key" ? <><p className="faint">{copy.addKey}</p>{form}</>
      : <Details title={state.saved ? copy.keySaved : copy.changeKey}><p className="faint">{copy.replaceKey}</p>{form}<button type="button" className="button quiet small" disabled={state.busy} onClick={() => void confirmDialog(copy.confirmRemove).then((ok) => { if (ok) void write(null); })}>{copy.removeKey}</button></Details>}
    <ErrorNote error={state.error} />
  </div>;
}

function MarketGet({ source, onMade }: { source: string; onMade: () => void }) {
  const [form, setForm] = useViewState<Form>(`data-source-download:${source}`, initialForm);
  // Tonghuashun's history is daily; BaoStock's also has minute bars.
  const minutes = source === "a-share-market";
  const isThs = source === "ths-market";
  const effectiveFrequency = minutes ? form.frequency : "day";
  const isDaily = effectiveFrequency === "day";
  const making = useMaking();
  const prefix = useId();
  const change = (patch: Partial<Form>) => setForm((previous) => ({ ...previous, ...patch }));
  return <Details title={copy.getMore}>
    <p className="faint">{minutes ? copy.dailyOrMinute : copy.dailyBars}{copy.downloadNote}</p>
    <form className="stack connector-form" onSubmit={(event) => {
      event.preventDefault();
      const symbols = form.symbols.split(/\s+/).filter(Boolean);
      if (!form.index && !symbols.length) return;
      const index = (copy.indexes as Record<string, string>)[form.index];
      const summary = copy.summary([index, symbols.join(" ")].filter(Boolean).join(" + "), form.start, form.end, effectiveFrequency === "day" ? copy.daily : copy.minuteBars(effectiveFrequency));
      const pitArgs: Record<string, unknown> = {
        ...(form.include_fundamentals ? { include_fundamentals: true } : {}),
        ...(isThs && form.include_ths_statements ? { include_ths_statements: true } : {}),
        ...(isThs && form.include_ths_events ? { include_ths_events: true } : {}),
        ...(isDaily && form.include_intraday_features ? { include_intraday_features: true, intraday_minutes: form.intraday_minutes || 5 } : {}),
      };
      void making.make(copy.downloadingNote, summary, () => capability("data.fetch", { start: form.start, end: form.end, ...(form.index ? { index: form.index } : {}), symbols, frequency: effectiveFrequency, ...(source === "a-share-market" ? {} : { source }), ...pitArgs }), onMade);
    }}>
      <div className="connector-universe">
        <div className="field"><label htmlFor={`${prefix}-index`}>{copy.index}</label><select id={`${prefix}-index`} className="input" value={form.index} onChange={(event) => change({ index: event.target.value })}><option value="hs300">{copy.indexes.hs300}</option><option value="zz500">{copy.indexes.zz500}</option><option value="sz50">{copy.indexes.sz50}</option><option value="">{copy.noIndex}</option></select></div>
        <div className="field"><label htmlFor={`${prefix}-symbols`}>{copy.symbols}</label><input id={`${prefix}-symbols`} className="input" value={form.symbols} onChange={(event) => change({ symbols: event.target.value })} placeholder="sh600000 sz000001" /></div>
      </div>
      {!form.index && !form.symbols.trim() ? <div className="faint">{copy.symbolsNeeded}</div> : null}
      <div className="connector-period">
        <div className="field"><label htmlFor={`${prefix}-start`}>{copy.from}</label><input id={`${prefix}-start`} className="input" type="date" required max={form.end || undefined} value={form.start} onChange={(event) => change({ start: event.target.value })} /></div>
        <div className="field"><label htmlFor={`${prefix}-end`}>{copy.toField}</label><input id={`${prefix}-end`} className="input" type="date" required min={form.start || undefined} value={form.end} onChange={(event) => change({ end: event.target.value })} /></div>
        {minutes ? <div className="field"><label htmlFor={`${prefix}-frequency`}>{copy.bars}</label><select id={`${prefix}-frequency`} className="input" value={form.frequency} onChange={(event) => change({ frequency: event.target.value })}><option value="day">{copy.daily}</option>{[5, 15, 30, 60].map((minutes) => <option key={minutes} value={String(minutes)}>{copy.minutes(minutes)}</option>)}</select></div> : null}
      </div>
      <fieldset className="connector-pit-options stack">
        <legend className="faint">{copy.pitOptionsTitle}</legend>
        <label className="auto-check">
          <input type="checkbox" checked={Boolean(form.include_fundamentals)} onChange={(event) => change({ include_fundamentals: event.target.checked })} />
          <span>{copy.pitFundamentals}</span>
        </label>
        {isThs ? <>
          <label className="auto-check">
            <input type="checkbox" checked={Boolean(form.include_ths_statements)} onChange={(event) => change({ include_ths_statements: event.target.checked })} />
            <span>{copy.pitThsStatements}</span>
          </label>
          <label className="auto-check">
            <input type="checkbox" checked={Boolean(form.include_ths_events)} onChange={(event) => change({ include_ths_events: event.target.checked })} />
            <span>{copy.pitThsEvents}</span>
          </label>
        </> : null}
        {isDaily ? <>
          <label className="auto-check">
            <input type="checkbox" checked={Boolean(form.include_intraday_features)} onChange={(event) => change({ include_intraday_features: event.target.checked })} />
            <span>{copy.pitIntraday}</span>
          </label>
          {form.include_intraday_features ? <div className="field connector-pit-minutes">
            <label htmlFor={`${prefix}-intraday-minutes`}>{copy.pitIntradayMinutes}</label>
            <select id={`${prefix}-intraday-minutes`} className="input small" value={String(form.intraday_minutes || 5)} onChange={(event) => change({ intraday_minutes: Number(event.target.value) })}>
              {[5, 15, 30, 60].map((mins) => <option key={mins} value={String(mins)}>{copy.minutes(mins)}</option>)}
            </select>
          </div> : null}
        </> : null}
      </fieldset>
      <div className="row"><button className="button" type="submit" disabled={Boolean(making.pending) || (!form.index && !form.symbols.trim())}>{making.pending ? copy.downloading : copy.download}</button></div>
    </form>
    {making.pending ? <div className="row faint" role="status"><Spinner />{making.pending}</div> : null}
    <ErrorNote error={making.error} />
    <Receipt made={making.made} />
    <Details title={copy.limitsTitle}>
      <ul className="connector-limits">
        {source === "a-share-market" ? <li>{copy.limitsBaoStock}</li>
          : <li>{copy.limitsTonghuashun}</li>}
        <li>{copy.limitsMembership}</li>
        {minutes ? <li>{copy.limitsMinutes}</li> : null}
        <li>{copy.limitsCheck}</li>
      </ul>
    </Details>
  </Details>;
}

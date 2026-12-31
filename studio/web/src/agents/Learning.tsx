// What learning has done, at a glance (platform design §33.3, §34.4): how much finished work it looked at and what came
// of it, step by step to whether adopted changes held up in later work; what changed, by the part a user knows (an
// agent's instructions, skills and who reads them, how work is handed out, the structure) and strategies; each change
// opens to what it changes, why, where it was learned and what replaying it showed, with the way to decide on it or
// open it. Internal platform diagnostics and background workers are not user-facing members or settings.
// Observations and judgements from later work are never proof.

import { useEffect, useMemo, useRef, useState } from "react";
import { get, request } from "../api.ts";
import { PackageView, type Proposal, ReplayNote } from "../assets/Assets.tsx";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { pageLink, useRoute } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { percent, signed, signedNumber } from "../ui/numbers.ts";
import { Card, Details, Empty, ErrorNote, SearchField, Spinner, useLoad, when } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { NEEDS } from "../ui/states.ts";
import "./learning-path.css";
import { learningShares, type Share } from "./learningShares.ts";
import { common } from "../i18n/common.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { isImeComposing } from "../ui/ime.ts";
import { learning as copy } from "../i18n/learning.ts";
import { english } from "../i18n/words.ts";
import { localizeAgentName } from "../ui/builtinAgents.ts";

type Part = "agent" | "skill" | "routing" | "structure" | "preference";
type Item = {
  id: string;
  parts: Part[];
  asset: string;
  kind: "skill" | "agent" | "playbook" | "memory_entry" | "organization" | "usercard";
  /** Whose instructions or memory it is. */
  agent?: string;
  usedBy?: string[];
  suggestedFor?: string[];
  reads?: { agent: string; given: string[]; taken: string[] }[];
  name: string;
  standing: Proposal["standing"];
  from: { conversation: string; title: string; user: boolean } | null;
  rationale: string;
  effective: number;
  concerns: number;
  rolledBack: boolean;
  /** Taken back by the user since, on the version in use (platform design §44.4). */
  takenBack?: { at: number; reason: string };
  /** Requests since it came into use that showed the problem it was for again; `suggest` once they say it did not hold. */
  /** Since adoption: requests that showed the problem again, and requests that judged the change used poorly or to no effect. */
  recurred?: { count: number; titles: string[]; against: number; suggest: boolean };
  /** Looked back on once after enough use: whether it helped. */
  reflection?: { verdict: "effective" | "harmful" | "no_effect" | "mixed" | "shared"; reasons: string };
};
type Overview = {
  funnel: { observed: number; worth: number; proposed: number; offered: number; adopted: number; effective: number; concerns: number; rolledBack: number };
  parts: { part: Part; proposed: number; adopted: number; waiting: number }[];
  strategies: { campaigns: number; proposed: number; notConfirmed: number; adopted: number };
  items: Item[];
};
type ChangeStatus = Proposal["standing"] | "inactive";
type Reading = { linkedOpen?: Record<string,boolean>; filter?: Part; status?: ChangeStatus; query: string; opened?: string; all: boolean; explanation: boolean };
type Action = { pending?: { id: string; name: string }; confirmed: string[]; notice?: string; error?: unknown };

const PART: Record<Part, { icon: string; label: string; meaning: string }> = {
  agent: { icon: "person", ...copy.parts.agent },
  skill: { icon: "book", ...copy.parts.skill },
  routing: { icon: "arrow", ...copy.parts.routing },
  structure: { icon: "team", ...copy.parts.structure },
  preference: { icon: "chat", ...copy.parts.preference },
};
const STANDING: Record<ChangeStatus, { label: string; tone: string }> = {
  preparing: { label: copy.standing.preparing, tone: "quiet" },
  not_offered: { label: copy.standing.notOffered, tone: "quiet" },
  waiting: { label: NEEDS.decision, tone: "warn" },
  adopted: { label: copy.standing.adopted, tone: "good" },
  declined: { label: copy.standing.declined, tone: "quiet" },
  replaced: { label: copy.standing.replaced, tone: "quiet" },
  inactive: { label: copy.standing.inactive, tone: "quiet" },
};
/** A later acknowledged withdrawal overrides the earlier adoption, for both filtering and display. */
const statusOf = (item: Item, confirmed = false): ChangeStatus => confirmed || item.takenBack || item.rolledBack ? "inactive" : item.standing;
/** What looking back at an adopted change found, in a word or two. */
const LOOKED: Record<NonNullable<Item["reflection"]>["verdict"], { label: string; tone: string }> = {
  effective: { label: copy.looked.effective, tone: "good" },
  harmful: { label: copy.looked.harmful, tone: "warn" },
  no_effect: { label: copy.looked.noEffect, tone: "quiet" },
  mixed: { label: copy.looked.mixed, tone: "quiet" },
  shared: { label: copy.looked.shared, tone: "quiet" },
};
/** Where the engine lists a candidate of each standing. */
const LISTED: Record<Proposal["standing"], string> = { preparing: "draft", waiting: "draft", not_offered: "draft", adopted: "adopted", declined: "rejected", replaced: "superseded" };
const SHOWN = 8;

const listed = (names: string[]) => (names.length < 3 ? names.join(copy.list.and) : `${names.slice(0, -1).join(copy.list.comma)}${copy.list.and}${names.at(-1)}`);

/** A change in words: who now reads which skill, or what it changes. */
function titleOf(item: Item): string {
  if (item.reads?.length) {
    const reads = item.reads.map((change) => [change.given.length ? copy.title.give(listed(change.given), change.agent) : "", change.taken.length ? copy.title.take(listed(change.taken), change.agent) : ""].filter(Boolean).join(copy.list.semicolon)).join(copy.list.semicolon);
    const more = item.parts.filter((part) => part !== "skill").map((part) => PART[part].label.toLowerCase());
    return more.length ? copy.title.andChange(reads, listed(more)) : reads;
  }
  if (item.kind === "organization") return listed(item.parts.map((part) => PART[part].label)).replace(/^./, (first) => first.toUpperCase());
  if (item.kind === "playbook") return copy.title.playbook(item.agent ?? item.name);
  if (item.kind === "usercard") return copy.title.usercard;
  return item.name;
}

/** One share of the overview: what it counts, in a sentence, then its parts on one bar with their counts. */
function LearnShare({ icon, title, share }: { icon: string; title: string; share: Share }) {
  return <section className="learn-share">
    <h3><Icon name={icon} size={14} /> {title}</h3>
    <p>{share.line}</p>
    {share.total ? <div className="learn-share-bar" aria-hidden="true">{share.parts.filter((part) => part.value > 0).map((part) => <span key={part.label} className={part.tone} style={{ flexGrow: part.value }} />)}</div> : <div className="learn-share-bar empty" aria-hidden="true" />}
    <dl>{share.parts.map((part) => <div key={part.label} className={part.tone}><dt><span className="swatch" />{part.label}</dt><dd>{part.value}</dd></div>)}</dl>
  </section>;
}

export function Learning() {
  const loaded = useLoad(get<Overview>("/api/learning/overview"), []);
  useRoute();
  const fragment=location.hash,linkedId=fragment.startsWith('#proposal%3A')?(()=>{try{return decodeURIComponent(fragment.slice(1)).slice('proposal:'.length);}catch{return undefined;}})():undefined;
  const located=useRef<string|undefined>(undefined);

  const [reading, setReading] = useViewState<Reading>("learning:reading", () => ({ query: "", all: false, explanation: false }));
  const [action, setAction] = useViewState<Action>("learning:action", () => ({ confirmed: [] }));
  const lock = useMemo(() => ({ pending: false }), []);
  const { filter, opened, all } = reading;
  const query = reading.query.trim().toLocaleLowerCase();
  const value = loaded.value;
  const linked=linkedId?value?.items.find(item=>item.id===linkedId):undefined;
  useEffect(()=>{if(!linked||located.current===fragment)return;const frame=requestAnimationFrame(()=>{const target=document.querySelector<HTMLButtonElement>(`[data-learned-change="${CSS.escape(linked.id)}"] .learn-item-head`);if(target){located.current=fragment;target.focus({preventScroll:true});target.scrollIntoView({block:'nearest',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});}});return()=>cancelAnimationFrame(frame);},[linked?.id,fragment]);

  const takeBack = async (item: Item) => {
    if (action.pending || lock.pending || action.confirmed.includes(item.id) || item.rolledBack || loaded.loading || loaded.error) return;
    if (!(await confirmDialog(copy.page.takeBackConfirm(titleOf(item))))) return;
    // Kept with the take-back in English, like every record agents read (§239).
    const recorded = english(copy);
    const reason = item.recurred?.suggest ? recorded.page.reasonDidNotHold(heldAgainst(item.recurred, recorded)) : item.reflection?.verdict === "harmful" ? recorded.page.reasonHarmful(item.reflection.reasons) : recorded.page.reasonUser;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    lock.pending = true;
    setAction((previous) => ({ ...previous, pending: { id: item.id, name: titleOf(item) }, notice: undefined, error: undefined }));
    try {
      const receipt = await request<{ taken_back: string[] }>("POST", `/api/proposals/${encodeURIComponent(item.id)}/take-back`, { reason });
      if (!Array.isArray(receipt.taken_back) || !receipt.taken_back.includes(item.asset)) throw new Error(copy.page.notConfirmed);
      setAction((previous) => ({ ...previous, pending: undefined, confirmed: [...new Set([...previous.confirmed, item.id])], notice: copy.page.takenBackNotice(titleOf(item)), error: undefined }));
      // The adopted filter removes this row after acknowledgement; keep keyboard reading in the list.
      requestAnimationFrame(() => {
        if (opener && !opener.isConnected && document.activeElement === document.body) document.querySelector<HTMLSelectElement>("#learning-status")?.focus();
      });
      // Keep the actual acknowledgement even when the separate overview refresh fails or returns an older row.
      loaded.reload();
    } catch (error) {
      setAction((previous) => ({ ...previous, pending: undefined, error }));
    } finally { lock.pending = false; }
  };
  const feedback = <>
    {loaded.error ? <div className="note"><span>{value ? copy.page.notRefreshed : copy.page.unreadable}</span><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{loaded.loading ? common.actions.retrying : copy.page.retry}</button></div> : null}
    {value && loaded.loading ? <div className="row faint" role="status"><Spinner /> {copy.page.refreshing}</div> : null}
    {action.pending || action.notice ? <div className="note" role="status">{action.pending ? copy.page.takingBack(action.pending.name) : action.notice}</div> : null}
    {action.error ? <div className="stack"><ErrorNote error={action.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{copy.page.refresh}</button></div> : null}
  </>;
  if (!value) return <div className="stack">{feedback}{!loaded.error ? <div className="row faint" role="status"><Spinner /> {copy.page.reading}</div> : null}</div>;
  if(linkedId)return <div className="stack learning-view" style={{gap:16}}>{feedback}<Card title={copy.page.linkedChange} actions={<a className="button quiet small" {...pageLink({page:'agents',params:{tab:'learning'}},true)}>{copy.page.backToChanges} <Icon name="chevron" size={12}/></a>}>{linked?<LearnedItem item={linked} open={reading.linkedOpen?.[linked.id]??true} onToggle={()=>setReading(previous=>({...previous,linkedOpen:{...previous.linkedOpen,[linked.id]:!(previous.linkedOpen?.[linked.id]??true)}}))} onTakeBack={()=>void takeBack(linked)} onRefresh={loaded.reload} taking={action.pending?.id===linked.id} confirmed={action.confirmed.includes(linked.id)} disabled={Boolean(action.pending||loaded.error||loaded.loading)}/>:<p className="note" role="status">{copy.page.linkedMissing}</p>}</Card></div>;
  const shares = learningShares(value.funnel);
  const counts = new Map<ChangeStatus, number>();
  for (const item of value.items) {
    const status = statusOf(item, action.confirmed.includes(item.id));
    counts.set(status, (counts.get(status) ?? 0) + 1);
  }
  const filtered = Boolean(filter || query || reading.status);
  const items = value.items.filter((item) => {
    const status = statusOf(item, action.confirmed.includes(item.id));
    return (!filter || item.parts.includes(filter)) && (!reading.status || status === reading.status) && (!query || [titleOf(item), item.rationale, item.name, item.agent, item.from?.title, ...(item.usedBy ?? []), ...(item.suggestedFor ?? []), STANDING[status]?.label].filter(Boolean).join(" ").toLocaleLowerCase().includes(query));
  });
  return (
    <div className="stack learning-view" style={{ gap: 16 }}>
      {feedback}
      <Card title={copy.page.fromFinishedWork} actions={(counts.get("waiting") ?? 0) > 0 ? <button className="button secondary small" onClick={() => {
        setReading((previous) => ({ ...previous, status: "waiting", filter: undefined, query: "", all: false }));
        requestAnimationFrame(() => document.querySelector<HTMLSelectElement>("#learning-status")?.focus());
      }}>{copy.page.review(counts.get("waiting")!)}</button> : undefined}>
        <p className="muted" style={{ marginTop: 0 }}>
          {copy.page.intro}
        </p>
        {/* The overview as three shares, each in its own unit; the counting rules stay folded (§164). */}
        <div className="learn-shares">
          <LearnShare icon="eye" title={copy.page.workReviewed} share={shares.requests} />
          <LearnShare icon="pencil" title={copy.page.proposedChanges} share={shares.changes} />
          <LearnShare icon="check" title={copy.page.afterAdoption} share={shares.after} />
        </div>
        <Details title={copy.page.howCounted} open={reading.explanation} onOpenChange={(explanation) => setReading((previous) => ({ ...previous, explanation }))}>
        <p className="faint learn-observation">{copy.page.countedNote}</p>
        </Details>
      </Card>
      <div className="learn-kinds" role="group" aria-label={copy.page.showChangesTo}>
        {value.parts.map((item) => (
          <button
            type="button"
            key={item.part}
            className={`learn-kind${filter === item.part ? " active" : ""}`}
            title={copy.page.kindTitle(PART[item.part].meaning, item.proposed, item.waiting, item.adopted, filter === item.part ? copy.page.showingOnly : copy.page.selectToShow)}
            aria-label={copy.page.kindLabel(PART[item.part].label, item.proposed, item.waiting, item.adopted)}
            aria-pressed={filter === item.part}
            onClick={() => setReading((previous) => ({ ...previous, filter: filter === item.part ? undefined : item.part, all: false }))}
          >
            <span className="learn-kind-head">
              <span className="work-face study" style={{ width: 26, height: 26 }}>
                <Icon name={PART[item.part].icon} size={15} />
              </span>
              <span className="section-label">{PART[item.part].label}</span>
            </span>
            <span className="learn-kind-total" title={copy.page.proposedChanges}>{item.proposed}</span>
          </button>
        ))}
      </div>
      <div className="learn-strategy-link"><span className="row"><Icon name="chart" size={15} /><a {...pageLink({ page: "strategies", params: {} })}>{copy.page.strategyResearch} <Icon name="open" size={12} /></a></span><span className="faint">{copy.page.strategyLine(value.strategies.campaigns, value.strategies.proposed, value.strategies.adopted)}</span></div>
      <Card
        title={reading.status ? STANDING[reading.status].label : filter ? copy.page.changesTo(PART[filter].label.toLowerCase()) : copy.page.recentChanges}
        actions={
          filtered ? (
            <button className="button quiet small" onClick={() => setReading((previous) => ({ ...previous, filter: undefined, status: undefined, query: "", all: false }))}>
              {copy.page.resetFilters}
            </button>
          ) : undefined
        }
      >
        <div className="learn-toolbar">
          <SearchField label={copy.page.search} placeholder={copy.page.searchPlaceholder} value={reading.query} onChange={(query) => setReading((previous) => ({ ...previous, query, all: false }))} />
          <select id="learning-status" className="inspector-select" aria-label={copy.page.status} value={reading.status ?? "all"} onChange={(event) => setReading((previous) => ({ ...previous, status: event.target.value === "all" ? undefined : event.target.value as ChangeStatus, all: false }))}>
            <option value="all">{copy.page.allStatuses(value.items.length)}</option>
            {(Object.entries(STANDING) as [ChangeStatus, { label: string }][]).map(([status, { label }]) => <option key={status} value={status}>{copy.page.statusOption(label, counts.get(status) ?? 0)}</option>)}
          </select>
          <span className="faint" role="status">{filtered ? copy.page.matchingChanges(items.length) : copy.page.changes(items.length)}</span>
        </div>
        {items.length ? null : <Empty title={filtered ? copy.page.noMatching : copy.page.noChanges}>{filtered ? copy.page.noMatchingHint : copy.page.noChangesHint}</Empty>}
        {(all ? items : items.slice(0, SHOWN)).map((item) => (
          <LearnedItem key={item.id} item={item} open={opened === item.id} onToggle={() => setReading((previous) => ({ ...previous, opened: opened === item.id ? undefined : item.id }))} onTakeBack={() => void takeBack(item)} onRefresh={loaded.reload} taking={action.pending?.id === item.id} confirmed={action.confirmed.includes(item.id)} disabled={Boolean(action.pending || loaded.error || loaded.loading)} />
        ))}
        {items.length > SHOWN ? (
          <button className="button quiet small" style={{ marginTop: 8 }} onClick={() => setReading((previous) => ({ ...previous, all: !all }))}>
            {all ? copy.page.showFewer : copy.page.showAll(items.length)}
          </button>
        ) : null}
      </Card>
      <Details title={copy.page.diagnostics}>
        <div className="stack" style={{ gap: 16, marginTop: 8 }}>
          <CumulativeProtection />
          <Packages />
          <RegressionCases />
          <PlatformIssues />
        </div>
      </Details>
    </div>
  );
}

/** Coverage breakdown returned by `/api/learning/protection` and `/api/learning/packages` (RSI-HIST-01). */
type ProtectionCoverageReport = {
  coverageDeficit: boolean;
  uncoveredInvariants?: string[];
  untestedStrata?: string[];
  needs_revalidation?: { total: number; byReason: Record<string, number> };
  bucketCounts: {
    invariant: { quota: number; selected: number; eligible: number };
    high_risk: { quota: number; selected: number; eligible: number };
    lru_rotation: { quota: number; selected: number; eligible: number };
    random_holdout: { quota: number; selected: number; eligible: number };
  };
};

function ProtectionCoverageSummary({ report }: { report: ProtectionCoverageReport | null | undefined }) {
  if (!report) return null;
  const inv = report.bucketCounts.invariant;
  const uncovered = report.uncoveredInvariants?.length ?? Math.max(0, inv.eligible - inv.selected);
  const revalTotal = report.needs_revalidation?.total ?? 0;
  const untested = report.untestedStrata ?? [];
  return (
    <div className="stack" style={{ gap: 4, marginTop: 4 }} data-testid="protection-coverage-summary">
      {report.coverageDeficit && uncovered > 0 ? (
        <span style={{ color: "var(--warn, #9a6700)", fontWeight: 500, overflowWrap: "anywhere" }}>
          {copy.protection.coverageDeficit(inv.selected, inv.eligible, uncovered)}
        </span>
      ) : inv.eligible > 0 ? (
        <span className="faint" style={{ overflowWrap: "anywhere" }}>
          {copy.protection.coverageOk(inv.selected, inv.eligible)}
        </span>
      ) : null}
      {revalTotal > 0 ? (
        <span className="faint" style={{ overflowWrap: "anywhere" }}>
          {copy.protection.needsRevalidation(revalTotal)}
        </span>
      ) : null}
      <details className="faint" style={{ fontSize: "0.75rem" }}>
        <summary style={{ cursor: "pointer" }}>{copy.protection.coverageDetails}</summary>
        <div className="stack" style={{ gap: 2, marginTop: 4 }}>
          <div style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px" }} data-testid="protection-bucket-chips">
            <span style={{ whiteSpace: "nowrap" }}>{copy.protection.buckets.invariant(inv.selected, inv.eligible)}</span>
            <span style={{ whiteSpace: "nowrap" }}>{copy.protection.buckets.highRisk(report.bucketCounts.high_risk.selected)}</span>
            <span style={{ whiteSpace: "nowrap" }}>{copy.protection.buckets.lru(report.bucketCounts.lru_rotation.selected)}</span>
            <span style={{ whiteSpace: "nowrap" }}>{copy.protection.buckets.random(report.bucketCounts.random_holdout.selected)}</span>
          </div>
          {untested.length > 0 ? (
            <span style={{ overflowWrap: "anywhere" }}>{copy.protection.untestedStrata(untested.join(copy.list.comma))}</span>
          ) : null}
        </div>
      </details>
    </div>
  );
}

/** The cumulative protection (platform design §220): the configuration in force checked against a reference on the work
 * changes are checked against. */
type Protection = {
  reference: { at: number; by: string; reason: string; assets: number } | null;
  noise: { readings: number; differ: number } | null;
  latest: { kind: "aa" | "cumulative"; started: number; settled: number | null; cases: number; excluded: number; spent: number; gain: boolean; coverageReport?: ProtectionCoverageReport | null; verdict: { verdict: "proven" | "not_proven" | "rejected" | "inconclusive"; reasons: string[]; calibrated: boolean; families: { family: string; cases: number; of: number; soft: number | null; hard: number | null }[]; improvement: { cases: number; of: number; fixed: number | null; soft: number | null } | null } | null } | null;
};
const READING: Record<string, string> = { proven: copy.protection.verdicts.proven, not_proven: copy.protection.verdicts.notProven, rejected: copy.protection.verdicts.rejected, inconclusive: copy.protection.verdicts.inconclusive };

/** Whether what was adopted, taken together, still does the work as well as the reference did: run again on the same
 * work in both, and read by the same judge whose noise was measured first. */
function CumulativeProtection() {
  const loaded = useLoad(get<Protection>("/api/learning/protection"), []);
  const value = loaded.value;
  const latest = value?.latest;
  const family = (name: string) => { const [agent, kind] = name.split(":"); return `${KIND_OF_WORK[kind ?? "other"] ?? KIND_OF_WORK.other} · ${localizeAgentName(agent ?? "", agent ?? "")}`; };
  return (
    <Card title={copy.protection.title}>
      <p className="muted" style={{ marginTop: 0 }}>{copy.protection.intro}</p>
      {loaded.error ? <ErrorNote error={loaded.error} /> : null}
      {!value && !loaded.error ? <div className="row faint" role="status"><Spinner /> {copy.protection.readingNow}</div> : null}
      {value && !value.reference ? <Empty title={common.states.notStarted}>{copy.protection.notStartedHint}</Empty> : null}
      {value?.reference ? <p className="faint">{copy.protection.referenceSet(when(value.reference.at), value.reference.assets)}{value.noise ? copy.protection.noise(percent(value.noise.differ, 0), value.noise.readings) : ""}</p> : null}
      {latest ? (
        <div className="learn-case">
          <span className="work-face" style={{ width: 24, height: 24 }} title={latest.settled ? copy.protection.finished : copy.protection.running}><Icon name={!latest.settled ? "clock" : latest.verdict?.verdict === "rejected" && latest.kind === "cumulative" ? "alert" : "check"} size={13} /></span>
          <span className="learn-case-text">
            <span className="learn-case-title">{latest.kind === "aa" ? copy.protection.measuringJudge : latest.verdict ? (latest.gain && latest.verdict.verdict === "proven" ? copy.protection.clearlyBetter : READING[latest.verdict.verdict]) : latest.gain ? copy.protection.measuringGain : copy.protection.checking}</span>
            <span className="faint">{when(latest.started)} · {copy.protection.piecesOfWork(latest.cases)}{latest.excluded ? copy.protection.excluded(latest.excluded) : ""} · {latest.settled ? copy.protection.runs(latest.spent) : copy.protection.runsSoFar(latest.spent)}</span>
            <ProtectionCoverageSummary report={latest.coverageReport} />
            {latest.verdict && latest.kind === "cumulative" ? latest.verdict.reasons.map((reason) => <span key={reason} className="faint">{reason}</span>) : null}
            {latest.verdict?.families.map((item) => <span key={item.family} className="faint">{copy.protection.familyMeasured(family(item.family), item.cases, item.of)}{item.soft !== null ? copy.protection.score(signedNumber(item.soft)) : ""}</span>)}
            {latest.verdict?.improvement?.of ? <span className="faint">{copy.protection.defectMeasured(latest.verdict.improvement.cases, latest.verdict.improvement.of)}{latest.verdict.improvement.fixed !== null ? copy.protection.fixedReading(signedNumber(latest.verdict.improvement.fixed), signedNumber(latest.verdict.improvement.soft ?? 0)) : ""}</span> : null}
            {latest.kind === "cumulative" && latest.verdict?.verdict === "rejected" ? <span>{copy.protection.worse}</span> : null}
          </span>
        </div>
      ) : null}
    </Card>
  );
}

/** A package revision (platform design §302): one agent's own Playbook, memory and skills revised as a whole, and
 * judged together on that agent's work the revision did not read. */
type PackageRevision = {
  study: string;
  node: string;
  /** A consolidation of the shared assets and how members work together (§303, §304), not one member's package. */
  consolidation: boolean;
  revision: number;
  shadow: boolean;
  started: number;
  settled: number | null;
  outcome: "proposed" | "empty" | "failed" | null;
  mechanisms: string[];
  candidates: { id: string; asset_id: string; kind: string; name: string; state: string; standing: string; rationale: string }[];
  verdict: { verdict: string; reasons: string; at: number } | null;
  judgment: { started: number; settled: number | null; cases: number; improvement: number; search: number; spent: number; fixed: number | null; coverageReport?: ProtectionCoverageReport | null; cost: { cases: number; change: number | null; band: number | null; calls: number | null } | null; agreement: { search: number | null; accept: number | null; agree: boolean | null } | null } | null;
};
const PACKAGE_READING: Record<string, string> = { proven: copy.packages.verdicts.proven, not_proven: copy.packages.verdicts.notProven, rejected: copy.packages.verdicts.rejected, inconclusive: copy.packages.verdicts.inconclusive };

/** Each package revision with where it stands: being revised, checked, or judged, and what the judgment found. */
function Packages() {
  const loaded = useLoad(get<{ packages: PackageRevision[] }>("/api/learning/packages"), []);
  const packages = loaded.value?.packages ?? [];
  const stage = (item: PackageRevision) => {
    if (item.verdict) return copy.packages.verdict(`${PACKAGE_READING[item.verdict.verdict] ?? item.verdict.verdict}${item.shadow ? copy.packages.measuredOnly : ""}`, item.verdict.reasons);
    if (!item.settled) return copy.packages.beingRevised;
    if (!item.candidates.length) return item.outcome === "failed" ? copy.packages.stopped : copy.packages.proposedNothing;
    return item.judgment ? copy.packages.runningOn(item.judgment.spent) : copy.packages.beingReviewed;
  };
  return (
    <Card title={copy.packages.title}>
      <p className="muted" style={{ marginTop: 0 }}>{copy.packages.intro}</p>
      {loaded.error ? <ErrorNote error={loaded.error} /> : null}
      {!loaded.value && !loaded.error ? <div className="row faint" role="status"><Spinner /> {copy.protection.readingNow}</div> : null}
      {loaded.value && !packages.length ? <Empty title={copy.packages.noneYet}>{copy.packages.noneYetHint}</Empty> : null}
      {packages.map((item) => (
        <div key={item.study} className="learn-case">
          <span className="work-face" style={{ width: 24, height: 24 }} title={item.verdict ? copy.packages.judged : copy.packages.inProgress}><Icon name={!item.verdict ? "clock" : item.verdict.verdict === "rejected" ? "alert" : "check"} size={13} /></span>
          <span className="learn-case-text">
            <span className="learn-case-title">{item.consolidation ? copy.packages.consolidation(item.revision) : copy.packages.revision(item.node, item.revision)}</span>
            <span className="faint">{when(item.started)} · {copy.packages.problems(item.mechanisms.length)} · {copy.page.changes(item.candidates.length)}</span>
            {item.mechanisms.map((text) => <span key={text} className="faint">{text}</span>)}
            {item.candidates.map((candidate) => <span key={candidate.id} className="faint">{copy.packages.named(candidate.name, candidate.rationale.slice(0, 240))}</span>)}
            <span>{stage(item)}</span>
            <ProtectionCoverageSummary report={item.judgment?.coverageReport} />
            {item.judgment?.settled ? <span className="faint">{copy.packages.judgedOn(item.judgment.cases, item.judgment.improvement)}{item.judgment.fixed !== null ? copy.packages.fixedMoreOften(signedNumber(item.judgment.fixed)) : ""}{item.judgment.cost?.change !== null && item.judgment.cost?.change !== undefined ? copy.packages.time(signed(Math.exp(item.judgment.cost.change) - 1, 0)) : ""}</span> : null}
            {item.judgment?.agreement?.agree !== null && item.judgment?.agreement?.agree !== undefined ? <span className="faint">{(item.judgment.agreement.agree ? copy.packages.agreeSame : copy.packages.agreeOpposite)(signedNumber(item.judgment.agreement.search ?? 0))}</span> : null}
          </span>
        </div>
      ))}
    </Card>
  );
}

/** A problem in the platform itself that learning's readings or studies named (platform design §219). */
type Issue = { key: string; text: string; from: "reading" | "study"; at: number; conversation?: string; title?: string; owner?: string; closed?: { at: number; note: string } };
const OWNER: Record<string, string> = copy.issues.owner;

/** What learning noticed that no learned change can fix, for the owner to fix and close with what fixed it. */
function PlatformIssues() {
  const loaded = useLoad(get<{ issues: Issue[] }>("/api/learning/platform-issues"), []);
  const [closing, setClosing] = useState<{ key: string; note: string }>();
  const [saving, setSaving] = useState(false);
  const issues = loaded.value?.issues ?? [];
  const open = issues.filter((item) => !item.closed);
  const closed = issues.filter((item) => item.closed);
  const close = async () => {
    if (!closing?.note.trim()) return;
    setSaving(true);
    try { await request("POST", `/api/learning/platform-issues/${encodeURIComponent(closing.key)}/close`, { note: closing.note.trim() }); setClosing(undefined); loaded.reload(); }
    finally { setSaving(false); }
  };
  const row = (item: Issue) => (
    <div key={item.key} className="learn-case">
      <span className="work-face" style={{ width: 24, height: 24 }} title={item.closed ? copy.issues.fixed : copy.issues.open}><Icon name={item.closed ? "check" : "alert"} size={13} /></span>
      <span className="learn-case-text">
        <span className="learn-case-title">{item.text}</span>
        <span className="faint">
          {item.from === "reading" ? <>{copy.issues.seenIn}{item.conversation ? <a {...pageLink({ page: "conversation", params: { id: item.conversation } })}>{item.title ?? copy.issues.aConversation}</a> : copy.issues.aConversation}</> : copy.issues.foundByStudy(OWNER[item.owner ?? "host"] ?? copy.issues.owner.host)} · {when(item.at)}
        </span>
        {item.closed ? <span className="faint">{copy.issues.fixedNote(item.closed.note)}</span> : null}
        {closing?.key === item.key ? (
          <span className="row" style={{ gap: 8, marginTop: 6 }}>
            <input className="input" style={{ flex: 1 }} autoFocus aria-label={copy.issues.whatFixedIt} placeholder={copy.issues.whatFixedIt} value={closing.note} onChange={(event) => setClosing({ key: item.key, note: event.target.value })} onKeyDown={(event) => { if (isImeComposing(event)) return; if (event.key === "Enter") { event.preventDefault(); void close(); } if (event.key === "Escape") setClosing(undefined); }} />
            <button className="button small" disabled={saving || !closing.note.trim()} onClick={() => void close()}>{saving ? copy.issues.closing : common.actions.close}</button>
            <button className="button quiet small" disabled={saving} onClick={() => setClosing(undefined)}>{common.actions.cancel}</button>
          </span>
        ) : null}
      </span>
      {item.closed || closing?.key === item.key ? null : <button className="button quiet small" disabled={saving} onClick={() => setClosing({ key: item.key, note: "" })}>{copy.issues.markFixed}</button>}
    </div>
  );
  return (
    <Card title={copy.issues.title}>
      <p className="muted" style={{ marginTop: 0 }}>{copy.issues.intro}</p>
      {loaded.error ? <ErrorNote error={loaded.error} /> : null}
      {!loaded.value && !loaded.error ? <div className="row faint" role="status"><Spinner /> {copy.protection.readingNow}</div> : null}
      {loaded.value && !open.length ? <Empty title={copy.issues.noneOpen}>{copy.issues.noneOpenHint}</Empty> : null}
      {open.map(row)}
      {closed.length ? <Details title={copy.issues.fixedCount(closed.length)}>{closed.map(row)}</Details> : null}
    </Card>
  );
}

/** One learned change: what it is at a glance, opening to the change itself. */
type ChangeActions = { onTakeBack(): void; onRefresh(): void; taking: boolean; confirmed: boolean; disabled: boolean };
/** A piece of work a learned change is checked against (platform design §216). */
type Case = { root: string; conversation: string; title: string; agent: string; work_kind: string; source: "went_well" | "praised" | "open_defect" | "fixed_after_feedback"; defect?: string; seen?: boolean; stands?: boolean; at: number; runs: string[] | null; retired?: { at: number; reason: string } };
const CASE_FACE: Record<Case["source"], { icon: "spark" | "check" | "alert"; title: string }> = {
  praised: { icon: "spark", title: copy.cases.face.praised },
  went_well: { icon: "check", title: copy.cases.face.wentWell },
  open_defect: { icon: "alert", title: copy.cases.face.openDefect },
  fixed_after_feedback: { icon: "alert", title: copy.cases.face.fixedAfterFeedback },
};
const KIND_OF_WORK: Record<string, string> = { research_design: copy.cases.kindOfWork.researchDesign, backtest_reading: copy.cases.kindOfWork.backtestReading, report_reading: copy.cases.kindOfWork.reportReading, data_check: copy.cases.kindOfWork.dataCheck, planning: copy.cases.kindOfWork.planning, delivery: copy.cases.kindOfWork.delivery, lookup: copy.cases.kindOfWork.lookup, other: copy.cases.kindOfWork.other };

/** The work learned changes are run again on before they reach the user, each removable (§216, §301): finished work that
 * went well or that the user praised, which a change must not break; and work with a defect, which a change should fix;
 * kept only where a step can run again by itself. */
function RegressionCases() {
  const loaded = useLoad(get<{ cases: Case[] }>("/api/learning/cases"), []);
  const [removing, setRemoving] = useState<string>();
  const cases = loaded.value?.cases ?? [];
  const active = cases.filter((item) => !item.retired && !item.defect);
  const improve = cases.filter((item) => !item.retired && item.defect);
  const retired = cases.filter((item) => item.retired);
  const remove = async (item: Case) => {
    setRemoving(item.root);
    try { await request("DELETE", `/api/learning/cases/${encodeURIComponent(item.root)}`); loaded.reload(); }
    finally { setRemoving(undefined); }
  };
  const row = (item: Case) => (
    <div key={item.root} className="learn-case">
      <span className="work-face" style={{ width: 24, height: 24 }} title={CASE_FACE[item.source].title}><Icon name={CASE_FACE[item.source].icon} size={13} /></span>
      <span className="learn-case-text">
        <span className="learn-case-title">{item.title}</span>
        <span className="faint">{KIND_OF_WORK[item.work_kind] ?? KIND_OF_WORK.other} · {item.agent} · {when(item.at)}{item.runs ? copy.cases.runsAgainAt(item.runs.join(", ")) : ""}</span>
        {item.defect ? <span className="faint">{item.defect}{item.seen ? copy.cases.seen : item.stands === false ? copy.cases.stale : ""}</span> : null}
        {item.retired ? <span className="faint">{item.retired.reason}</span> : null}
      </span>
      {item.retired ? null : <button className="button quiet small" disabled={Boolean(removing)} onClick={() => void remove(item)}>{removing === item.root ? copy.cases.removing : copy.cases.remove}</button>}
    </div>
  );
  return (
    <Card title={copy.cases.title}>
      <p className="muted" style={{ marginTop: 0 }}>{copy.cases.intro}</p>
      {loaded.error ? <ErrorNote error={loaded.error} /> : null}
      {!loaded.value && !loaded.error ? <div className="row faint" role="status"><Spinner /> {copy.protection.readingNow}</div> : null}
      {loaded.value && !active.length ? <Empty title={copy.packages.noneYet}>{copy.cases.noneYetHint}</Empty> : null}
      {active.map(row)}
      {improve.length ? <Details title={copy.cases.withDefect(improve.length)}>{improve.map(row)}</Details> : null}
      {retired.length ? <Details title={copy.cases.noLongerUsed(retired.length)}>{retired.map(row)}</Details> : null}
    </Card>
  );
}

function LearnedItem({ item, open, onToggle, ...actions }: { item: Item; open: boolean; onToggle(): void } & ChangeActions) {
  const status = statusOf(item, actions.confirmed);
  const part = item.parts[0] ?? (item.kind === "agent" ? "agent" : "skill");
  const who =
    item.kind === "skill"
      ? item.standing === "adopted" && item.usedBy?.length
        ? copy.item.availableTo(listed(item.usedBy))
        : item.standing !== "adopted" && item.suggestedFor?.length
          ? copy.item.suggestedFor(listed(item.suggestedFor))
          : ""
      : item.kind === "memory_entry" && item.agent
        ? copy.item.whatKnows(localizeAgentName(item.agent, item.agent))
        : "";
  return (
    <div className={`learn-item${open ? " open" : ""}`} data-learned-change={item.id}>
      <button className="learn-item-head" aria-expanded={open} onClick={onToggle}>
        <span className="work-face" style={{ width: 24, height: 24 }} title={PART[part].label}>
          <Icon name={PART[part].icon} size={13} />
        </span>
        <span className="learn-item-text">
          <span className="learn-item-name">{titleOf(item)}</span>
          {/* Open, the whole rationale reads below; closed, its first sentence stands for it. */}
          {open ? null : <span className="faint learn-item-summary">{item.rationale}</span>}
          {who ? <span className="faint learn-item-who">{who}</span> : null}
        </span>
        <span className="learn-item-after">
          {item.effective ? (
            <span className="state-mark good" title={copy.item.effectiveIn(item.effective)}>
              <Icon name="check" size={12} />
              {item.effective}
            </span>
          ) : null}
          {item.concerns ? (
            <span className="state-mark warn" title={copy.item.laterConcerns(item.concerns)}>
              <Icon name="alert" size={12} />
              {item.concerns}
            </span>
          ) : null}
          {item.rolledBack ? (
            <span className="state-mark quiet" title={item.takenBack ? copy.item.takenBackLater : copy.item.rolledBackLater}>
              <Icon name="restore" size={12} />
            </span>
          ) : null}
          {item.recurred?.suggest && !item.rolledBack && !actions.confirmed ? <span className="state-mark warn">{copy.item.didNotHold}</span> : null}
          {item.reflection && !item.rolledBack && !actions.confirmed ? <span className={`state-mark ${LOOKED[item.reflection.verdict].tone}`}>{LOOKED[item.reflection.verdict].label}</span> : null}
          <span className={`state-mark ${STANDING[status]?.tone ?? "quiet"}`}>{actions.confirmed || item.takenBack ? common.states.takenBack : STANDING[status]?.label ?? status}</span>
          <Icon name="chevron" size={13} />
        </span>
      </button>
      {open ? <LearnedDetail item={item} {...actions} /> : null}
    </div>
  );
}

/** The change itself: why, what it changes, what replaying it on its own work showed, where it came from, and inline decision controls. */
function LearnedDetail({ item, onTakeBack, onRefresh, taking, confirmed, disabled }: { item: Item } & ChangeActions) {
  const loaded = useLoad(get<{ proposals: Proposal[] }>(`/api/proposals?state=${LISTED[item.standing]}`), [item.id, item.standing]);
  const [deciding, setDeciding] = useState(false);
  const [declining, setDeclining] = useState(false);
  const [declineReason, setDeclineReason] = useState("");
  const [decideErr, setDecideErr] = useState<unknown>();
  const proposal = loaded.value?.proposals.find((entry) => entry.id === item.id);
  const decide = ["waiting", "not_offered"].includes(item.standing);
  // Decisions that need custom member capability grants or manual placement can also open on their home tab.
  const needsCustomSetup = Boolean(proposal && ((proposal.asset.kind === "agent" && !proposal.parent && proposal.placement?.nodes.length) || (proposal.asset.kind === "skill" && !proposal.parent && !proposal.placement?.nodes.length)));
  const memoryItem = item.kind === "memory_entry" || item.kind === "usercard";
  const target: PageTarget = item.kind === "skill" ? { page: "agents", params: decide ? { tab: "skills" } : { tab: "skills", skill: item.asset } } : memoryItem ? { page: "agents", params: { tab: "memory" } } : item.kind === "agent" && !decide ? { page: "agent", params: { id: item.asset } } : { page: "agents", params: {} };

  const submitDecision = async (approve: boolean, reason?: string) => {
    if (!proposal || deciding) return;
    setDeciding(true);
    setDecideErr(undefined);
    try {
      const jointIds = proposal.joint?.members ?? [];
      const jointOthers = (loaded.value?.proposals ?? []).filter((p) => jointIds.includes(p.id));
      if (approve && jointOthers.length) {
        await request("POST", "/api/proposals/decide-together", {
          decisions: [proposal, ...jointOthers].map((p) => ({
            proposal_id: p.id,
            mount_on: p.asset.kind === "skill" && !p.parent ? (p.placement?.nodes ?? []) : [],
          })),
        });
      } else {
        const mountOn = approve && proposal.asset.kind === "skill" && !proposal.parent ? (proposal.placement?.nodes ?? []) : [];
        await request("POST", `/api/proposals/${encodeURIComponent(proposal.id)}/decide`, {
          approve,
          ...(mountOn.length ? { mount_on: mountOn } : {}),
          ...(reason ? { reason } : {}),
        });
      }
      setDeclining(false);
      setDeclineReason("");
      loaded.reload();
      onRefresh();
    } catch (failure) {
      setDecideErr(failure);
    } finally {
      setDeciding(false);
    }
  };

  const laterSummary = item.reflection
    ? LOOKED[item.reflection.verdict].label
    : item.effective || item.concerns
      ? [item.effective ? copy.detail.helpful(item.effective) : "", item.concerns ? copy.detail.concerns(item.concerns) : ""].filter(Boolean).join(" · ")
      : undefined;

  return (
    <div className="learn-detail stack" style={{ gap: 10 }}>
      <div className="muted learn-rationale">{proposal?.rationale ?? item.rationale}</div>
      {proposal ? <ReplayNote replays={proposal.replays ?? []} reviews={proposal.reviews} /> : null}
      {laterSummary ? (
        <div className="faint" style={{ fontSize: "0.78125rem" }}>
          {copy.detail.laterWork}<strong>{laterSummary}</strong>
        </div>
      ) : null}
      {loaded.error ? <div className="note"><span>{loaded.value ? copy.detail.notRefreshed : copy.detail.unreadable}</span><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{loaded.loading ? common.actions.retrying : copy.detail.retry}</button></div> : null}
      {decideErr ? <ErrorNote error={decideErr} /> : null}
      {loaded.loading ? <div className="row faint" role="status"><Spinner /> {copy.detail.reading}</div> : null}
      {loaded.value && !proposal ? <div className="faint">{copy.detail.notListed}</div> : null}
      {item.reflection ? (
        <div className={item.reflection.verdict === "harmful" ? "review-note" : "faint"}>
          {copy.detail.lookingBack(item.reflection.reasons)}
        </div>
      ) : null}
      {item.recurred && !item.rolledBack ? (
        <div className={item.recurred.suggest ? "review-note" : "faint"}>
          {heldAgainst(item.recurred)}
          {item.recurred.suggest ? copy.detail.didNotHoldEnd : copy.detail.end}
        </div>
      ) : null}
      {item.takenBack ? (
        <div className="faint">
          {copy.detail.takenBackAt(when(item.takenBack.at, true), item.takenBack.reason)}
        </div>
      ) : null}
      {proposal ? <PackageView item={proposal} /> : null}
      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
        {decide && proposal && !needsCustomSetup ? (
          <>
            <button type="button" className="button small" disabled={disabled || deciding} onClick={() => void submitDecision(true)}>
              {deciding ? common.actions.saving : item.standing === "not_offered" ? copy.detail.adoptAnyway : proposal.joint?.members.length ? copy.detail.adoptPackage : copy.detail.adopt}
            </button>
            {!declining ? (
              <button type="button" className="button quiet small" disabled={disabled || deciding} onClick={() => setDeclining(true)}>
                {copy.detail.decline}
              </button>
            ) : null}
            <a className="link-button" style={{ fontSize: "0.78125rem" }} {...pageLink(target, false, `proposal:${item.id}`)}>
              {item.kind === "skill" ? copy.detail.openOnSkills : memoryItem ? copy.detail.openOnMemory : copy.detail.openOnOrganization}
            </a>
          </>
        ) : decide || item.standing === "adopted" ? (
          <a className={decide ? "button small" : "button secondary small"} {...pageLink(target, false, decide ? `proposal:${item.id}` : undefined)}>
            {decide ? copy.detail.reviewAndDecide : item.kind === "organization" ? copy.detail.openOrganization : copy.detail.openNamed(item.name)}
          </a>
        ) : null}
        {item.standing === "adopted" && !item.rolledBack && !confirmed && proposal ? (
          <button className="button secondary small" disabled={disabled || taking || Boolean(loaded.error || loaded.loading)} onClick={onTakeBack}>
            <Icon name="restore" size={12} />
            {taking ? copy.detail.takingBack : copy.detail.takeBack}
          </button>
        ) : null}
        {item.from?.user ? (
          <a className="link-button" {...pageLink({ page: "conversation", params: { id: item.from.conversation } })}>
            {copy.detail.learnedFrom(item.from.title)}
          </a>
        ) : item.from ? (
          <span className="faint">{copy.detail.learnedFromGone(item.from.title)}</span>
        ) : null}
        {proposal ? <span className="faint">{when(proposal.created, true)}</span> : null}
      </div>
      {declining ? (
        <form
          className="row wrap"
          style={{ gap: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            void submitDecision(false, declineReason.trim());
          }}
        >
          <input className="input" style={{ flex: 1, minWidth: 200 }} value={declineReason} maxLength={600} placeholder={copy.detail.declineReason} autoFocus onChange={(e) => setDeclineReason(e.target.value)} />
          <button className="button secondary small" type="submit" disabled={deciding}>{copy.detail.confirmDecline}</button>
          <button className="button quiet small" type="button" disabled={deciding} onClick={() => setDeclining(false)}>{common.actions.cancel}</button>
        </form>
      ) : null}
    </div>
  );
}

/** What has counted against an adopted change since it came into use, in a sentence without its end. */
function heldAgainst(recurred: NonNullable<Item["recurred"]>, words: typeof copy = copy): string {
  const back = recurred.count ? words.held.back(recurred.count, recurred.titles.map((title) => `“${title}”`).join(words.list.comma)) : "";
  const against = recurred.against ? words.held.against(recurred.against) : "";
  const text = [back, against].filter(Boolean).join(words.list.alsoAnd);
  return text.charAt(0).toUpperCase() + text.slice(1);
}

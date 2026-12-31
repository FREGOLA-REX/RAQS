// An asset's history, read like a commit log: one row per step, newest first: the versions (the user's own edits,
// imports and format changes among them), the candidates proposed (a refinement replaces the one before it; the user
// adopts or declines), the work a candidate was learned from, and returns to an earlier version and retirements. A
// strategy's work is every study on it, each on its own row: those that made versions or proposed candidates and those
// that found nothing better, with where each was started and what came of it. A narrow gutter draws how they connect in
// three lanes (versions, candidates, work), with two shapes only (filled for a version, hollow for a candidate) and color
// for one thing: the version in use. Selecting a row shows what that step changed against the one before, line by line,
// or where it came from.

import { useRef } from "react";
import { get, patchQuery, request } from "../api.ts";
import { UsedIn, useProjectNames } from "../ui/projects.tsx";
import { pageLink } from "../router.ts";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { DiffView } from "../ui/diff.tsx";
import { ErrorNote, Spinner, useConversations, useLoad, when } from "../ui/kit.tsx";
import { filesOf, SKILL, textOf, versionToRead } from "./content.ts";
import { FileContent } from "./FileContent.tsx";
import { AgentDefinition } from "./AgentDefinition.tsx";
import { useViewState } from "../ui/viewState.ts";
import { ORIGINS } from "../ui/names.ts";
import { assets } from "../i18n/assets.ts";
import { common } from "../i18n/common.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { localizeAgentName } from "../ui/builtinAgents.ts";

const copy = assets.lineage;

type Origin = { kind: "learning" | "backfill" | "study" | "user" | "import" | "plugin" | "migration" | "build" | "seed" | "platform"; ref: string | null; title?: string };
type Body = { kind: string; name: string; scope: string; content: Record<string, any> };
type Version = { version: string; parent: string | null; created: number; active: boolean; origin: Origin; asset: Body };
type Candidate = { id: string; state: "preparing" | "waiting" | "not_offered" | "adopted" | "declined" | "replaced"; created: number; parent_version: string | null; version: string; round: number; superseded_by: string | null; sources: string[]; rationale: string; asset: Body; together?: Together };
/** The other changes a candidate was proposed with, to be adopted together (a pair, a package, a consolidation). */
type Together = { joint: string; kind: string; with: { proposal: string; asset_id: string; name: string; kind: string; version: string; state: string }[] };

/** Where another asset changed with this one is read. */
function togetherTarget(other: Together["with"][number]): PageTarget {
  if (other.kind === "playbook") return { page: "agent", params: { id: other.asset_id.replace(/^playbook-/, "") } };
  if (other.kind === "agent") return { page: "agent", params: { id: other.asset_id } };
  if (other.kind === "skill") return { page: "agents", params: { tab: "skills", skill: other.asset_id } };
  if (other.kind === "memory_entry") return { page: "agents", params: { tab: "memory" } };
  return { page: "agents", params: {} };
}
/** What came of a study on a strategy. */
type Outcome =
  | { kind: "version"; version: number }
  | { kind: "proposed"; proposal: string; state: "draft" | "adopted" | "rejected" | "superseded" }
  | { kind: "round"; result: "improved" | "no_gain" | "rejected" | "failed" | "proposed"; reasons: string[] }
  | { kind: "running" }
  | { kind: "none" };
type Source = {
  id: string;
  kind: "conversation" | "study";
  ref: string;
  title: string;
  at: number;
  user?: boolean;
  /** A strategy's work: where the study was started, its research lines, the version it started from, its round. */
  conversation?: string | null;
  projects?: string[];
  version?: number | null;
  round?: number | null;
  /** The campaign of automatic research the round belongs to. */
  campaign?: number | null;
  outcome?: Outcome;
};
type Event = { kind: "rollback" | "retire"; version: string | null; at: number };
export type Lineage = { id: string; name: string; kind: string; active: string | null; versions: Version[]; candidates: Candidate[]; sources: Source[]; events: Event[] };

type Selected = { kind: "version" | "candidate" | "sources" | "study"; id: string };
type Row =
  | { kind: "version"; key: string; at: number; version: Version }
  | { kind: "candidate"; key: string; at: number; candidate: Candidate }
  | { kind: "sources"; key: string; at: number; candidate: string; sources: string[] }
  | { kind: "study"; key: string; at: number; source: Source }
  | { kind: "event"; key: string; at: number; event: Event };

/** What came of a study, short for its row and in full for its detail. */
function outcomeOf(outcome: Outcome | undefined): { short: string; full: string } {
  const said = copy.outcome;
  if (!outcome) return { short: "", full: "" };
  if (outcome.kind === "version") return { short: said.madeShort(outcome.version), full: said.madeFull(outcome.version) };
  if (outcome.kind === "proposed") {
    const words = { draft: [said.draft, said.draftFull], adopted: [said.adopted, said.adoptedFull], rejected: [said.rejected, said.rejectedFull], superseded: [said.superseded, said.supersededFull] }[outcome.state];
    return { short: said.proposedShort(words[0]!), full: said.proposedFull(words[1]!) };
  }
  if (outcome.kind === "round") {
    if (outcome.result === "improved") return { short: said.best, full: said.bestFull };
    if (outcome.result === "no_gain") return { short: said.noGain, full: said.noGainFull };
    if (outcome.result === "rejected") return { short: said.notCounted, full: said.notCountedFull(outcome.reasons[0] ?? said.brokeRules) };
    if (outcome.result === "failed") return { short: said.failed, full: said.failedFull(outcome.reasons[0] ?? said.noReason) };
    return { short: said.proposed, full: said.proposedNew };
  }
  if (outcome.kind === "running") return { short: said.running, full: said.runningFull };
  return { short: said.none, full: said.noneFull };
}

const ORIGIN: Record<Origin["kind"], string> = ORIGINS;
// A candidate's row names what it is before what became of it, so a line reads on its own.
const STATE: Record<Candidate["state"], string> = copy.state;
/** Row height, and the three lanes' centers in the gutter. */
const ROW = 32;
const LANE = { version: 10, candidate: 24, source: 38 } as const;
const GUTTER = 48;

/** The sources each candidate adds: a refinement's own sources beyond those of the candidates it replaces. */
function sourcesAdded(candidates: readonly Candidate[]): Map<string, string[]> {
  const byId = new Map(candidates.map((item) => [item.id, item]));
  const previous = new Map(candidates.filter((item) => item.superseded_by).map((item) => [item.superseded_by!, item.id]));
  const added = new Map<string, string[]>();
  for (const candidate of candidates) {
    const earlier = new Set<string>();
    const seen = new Set<string>();
    for (let key = previous.get(candidate.id); key && !seen.has(key); key = previous.get(key)) {
      seen.add(key);
      for (const source of byId.get(key)?.sources ?? []) earlier.add(source);
    }
    const fresh = candidate.sources.filter((source) => !earlier.has(source));
    if (fresh.length) added.set(candidate.id, fresh);
  }
  return added;
}

/** A lane change between two rows: straight down the lower lane, then a curve over the last row into the upper one. */
function link(fromX: number, fromY: number, toX: number, toY: number): string {
  if (fromX === toX) return `M${fromX},${fromY}V${toY}`;
  const bend = toY + ROW;
  return `M${fromX},${fromY}V${bend}C${fromX},${bend - ROW / 2} ${toX},${toY + ROW / 2} ${toX},${toY}`;
}

export type AssetStanding = { active: string | null };
type HistoryProps = { id: string; retireNote?: string; onChange(standing?: AssetStanding): void };
type LineageReader = Pick<ReturnType<typeof useLoad<Lineage>>, "value" | "error" | "loading" | "reload">;

export function LineageView(props: HistoryProps) {
  const lineage = useLoad(get<Lineage>(`/api/assets/${props.id}/lineage`), [props.id]);
  return <LineageContent key={props.id} {...props} lineage={lineage} />;
}

/** A skill and its expanded history share their one reader, including current version and retry state. */
export function LineageContent({ id, retireNote, onChange, lineage }: HistoryProps & { lineage: LineageReader }) {
  const query = get<Lineage>(`/api/assets/${id}/lineage`);
  const lock = useRef(false);
  const [view, setView] = useViewState<{ selected?: Selected; pending?: string; error?: unknown; notice?: string }>(`lineage:${id}`, () => ({}));
  const { selected } = view;
  const setSelected = (selected: Selected) => setView((previous) => ({ ...previous, selected }));
  const value = lineage.value;
  if (!value) return <div className="stack"><ErrorNote error={lineage.error} />{lineage.loading ? <Spinner /> : <button className="button secondary small" onClick={lineage.reload}>{copy.retry}</button>}</div>;
  const order = [...value.versions].sort((a, b) => a.created - b.created);
  const number = new Map(order.map((item, index) => [item.version, index + 1]));
  const added = sourcesAdded(value.candidates);
  const sourceById = new Map(value.sources.map((item) => [item.id, item]));
  // A strategy's work is drawn study by study, attempts that found nothing among them.
  const studied = value.sources.some((source) => source.outcome);
  const rows: Row[] = [
    ...value.versions.map((version) => ({ kind: "version" as const, key: `version:${version.version}`, at: version.created, version })),
    ...value.candidates.map((candidate) => ({ kind: "candidate" as const, key: `candidate:${candidate.id}`, at: candidate.created, candidate })),
    ...(studied
      ? value.sources.map((source) => ({ kind: "study" as const, key: source.id, at: source.at, source }))
      : // A candidate's sources sit just below it: they came first.
        [...added].map(([candidate, sources]) => ({ kind: "sources" as const, key: `sources:${candidate}`, at: value.candidates.find((item) => item.id === candidate)!.created - 1e-6, candidate, sources }))),
    ...value.events.map((event, index) => ({ kind: "event" as const, key: `event:${index}`, at: event.at, event })),
  ].sort((a, b) => b.at - a.at);
  const y = new Map(rows.map((row, index) => [row.key, index * ROW + ROW / 2]));
  const at = (key: string) => y.get(key) ?? 0;

  // The path to the version in use: its ancestors, the candidates that made them, and the work they came from.
  const current = new Set<string>();
  for (let version = value.versions.find((item) => item.active); version; version = value.versions.find((item) => item.version === version!.parent)) {
    current.add(`version:${version.version}`);
    for (let candidate = value.candidates.find((item) => item.state === "adopted" && item.version === version!.version); candidate; candidate = value.candidates.find((item) => item.superseded_by === candidate!.id)) {
      current.add(`candidate:${candidate.id}`);
      current.add(`sources:${candidate.id}`);
      for (const source of candidate.sources) current.add(source);
    }
  }
  const edges: { key: string; d: string; current: boolean }[] = [];
  for (const version of value.versions) {
    if (version.parent && number.has(version.parent)) {
      edges.push({ key: `parent:${version.version}`, d: link(LANE.version, at(`version:${version.parent}`), LANE.version, at(`version:${version.version}`)), current: current.has(`version:${version.version}`) && current.has(`version:${version.parent}`) });
    }
  }
  for (const candidate of value.candidates) {
    const key = `candidate:${candidate.id}`;
    if (candidate.superseded_by) edges.push({ key: `refined:${candidate.id}`, d: link(LANE.candidate, at(key), LANE.candidate, at(`candidate:${candidate.superseded_by}`)), current: current.has(key) });
    if (candidate.state === "adopted" && number.has(candidate.version)) edges.push({ key: `adopted:${candidate.id}`, d: link(LANE.candidate, at(key), LANE.version, at(`version:${candidate.version}`)), current: current.has(key) });
    if (studied) {
      for (const source of candidate.sources.filter((item) => y.has(item))) edges.push({ key: `studied:${candidate.id}:${source}`, d: link(LANE.source, at(source), LANE.candidate, at(key)), current: current.has(key) });
    } else if (added.has(candidate.id)) edges.push({ key: `learned:${candidate.id}`, d: link(LANE.source, at(`sources:${candidate.id}`), LANE.candidate, at(key)), current: current.has(key) });
  }
  const defaultVersion = versionToRead(value);
  const shown = selected ?? (defaultVersion ? { kind: "version" as const, id: defaultVersion.version } : undefined);
  const act = async (path: string, body: Record<string, unknown>) => {
    if (view.pending || lock.current || lineage.error) return;
    lock.current = true;
    setView((previous) => ({ ...previous, pending: path.endsWith("/retire") ? copy.retiring : copy.changing, error: undefined, notice: undefined }));
    let standing: AssetStanding | undefined;
    try {
      const confirmed = await request<AssetStanding>("POST", path, body);
      standing = confirmed;
      // Patch only the host-confirmed standing. The reader still owns history, sources and events, including
      // fields discovered by an older read in flight; no local rollback/retirement event is invented.
      patchQuery(query, (current) => ({ ...current, active: confirmed.active, versions: current.versions.map((version) => ({ ...version, active: version.version === confirmed.active })) }));
      const selectedNumber = confirmed.active ? number.get(confirmed.active) : undefined;
      setView((previous) => ({ ...previous, notice: confirmed.active === null ? copy.retiredNotice(value.name) : selectedNumber ? copy.selected(selectedNumber) : copy.selectionSaved }));
    } catch (failure) {
      setView((previous) => ({ ...previous, error: failure }));
    } finally {
      lock.current = false;
      setView((previous) => ({ ...previous, pending: undefined }));
    }
    // Refresh errors belong to readers, independently of the already acknowledged action.
    lineage.reload();
    onChange(standing);
  };
  const selectable = (row: Row): Selected | undefined =>
    row.kind === "version"
      ? { kind: "version", id: row.version.version }
      : row.kind === "candidate"
        ? { kind: "candidate", id: row.candidate.id }
        : row.kind === "sources"
          ? { kind: "sources", id: row.candidate }
          : row.kind === "study"
            ? { kind: "study", id: row.source.id }
            : undefined;

  return (
    <div className="lineage">
      <ErrorNote error={view.error} />
      {view.pending || view.notice ? <div className="faint" role="status">{view.pending ?? view.notice}</div> : null}
      {lineage.error ? <div className="stack"><ErrorNote error={lineage.error} /><div className="row"><span className="faint">{copy.stale}</span><button className="button secondary small" disabled={lineage.loading} onClick={lineage.reload}>{lineage.loading ? common.actions.retrying : copy.retry}</button></div></div> : null}
      <div className="history-scroll" role="region" aria-label={copy.historyOf(value.name)} tabIndex={0}>
      <div className="history" style={{ height: rows.length * ROW }}>
        <svg className="history-graph" width={GUTTER} height={rows.length * ROW} aria-hidden="true">
          {edges.map((edge) => (
            <path key={edge.key} d={edge.d} className={`history-edge${edge.current ? " current" : ""}`} />
          ))}
          {rows.map((row) => {
            const cy = at(row.key);
            if (row.kind === "version") return <circle key={row.key} cx={LANE.version} cy={cy} r={row.version.active ? 5 : 4} className={`history-node version${row.version.active ? " active" : ""}`} />;
            if (row.kind === "candidate") return <circle key={row.key} cx={LANE.candidate} cy={cy} r={4} className={`history-node candidate${current.has(row.key) ? " current" : ""}`} />;
            if (row.kind === "sources") return <circle key={row.key} cx={LANE.source} cy={cy} r={2.5} className="history-node source" />;
            // A study that led to a candidate is filled; one that found nothing is hollow.
            if (row.kind === "study") return <circle key={row.key} cx={LANE.source} cy={cy} r={3} className={`history-node source${["version", "proposed"].includes(row.source.outcome?.kind ?? "") ? "" : " attempt"}${current.has(row.key) ? " current" : ""}`} />;
            return <circle key={row.key} cx={LANE.version} cy={cy} r={3} className="history-node event" />;
          })}
        </svg>
        {rows.map((row) => {
          const target = selectable(row);
          const isSelected = target && shown?.kind === target.kind && shown.id === target.id;
          const dim = row.kind === "candidate" && ["declined", "replaced", "not_offered"].includes(row.candidate.state);
          return (
            <button key={row.key} type="button" className={`history-row${isSelected ? " selected" : ""}${dim ? " dim" : ""}`} aria-pressed={Boolean(isSelected)} disabled={!target} onClick={() => target && setSelected(target)}>
              <span className="history-label">
                {row.kind === "version" ? (
                  <>
                    <span className="history-version">v{number.get(row.version.version)}</span>
                    {ORIGIN[row.version.origin.kind]}
                    {/* The study's own row names it where a strategy's studies are drawn. */}
                    {row.version.origin.title && !studied ? copy.titled(row.version.origin.title) : ""}
                  </>
                ) : row.kind === "candidate" ? (
                  <>
                    {row.candidate.state === "adopted" && number.has(row.candidate.version) ? copy.adoptedAs(number.get(row.candidate.version)!) : STATE[row.candidate.state]}
                    {row.candidate.round ? copy.refinement(row.candidate.round) : ""}
                  </>
                ) : row.kind === "sources" ? (
                  row.sources.length === 1 ? copy.fromOne(sourceById.get(row.sources[0]!)?.title || copy.pieceOfWork) : copy.fromMany(row.sources.length)
                ) : row.kind === "study" ? (
                  <>
                    {row.source.round ? (row.source.campaign && row.source.campaign > 1 ? copy.campaignRound(row.source.campaign, row.source.round) : copy.round(row.source.round)) : ""}
                    {/* A round's default title ("Round 1 of automatic research on <strategy>") only repeats the line above. */}
                    {row.source.round && /^round \d+ of automatic research\b/i.test(row.source.title ?? "") ? "" : `${row.source.round ? " · " : ""}${row.source.title}`}
                    <span className="history-outcome"> · {outcomeOf(row.source.outcome).short}</span>
                  </>
                ) : row.event.kind === "rollback" ? (
                  copy.returnedTo(`${row.event.version ? number.get(row.event.version) ?? "?" : "?"}`)
                ) : (
                  copy.retired
                )}
              </span>
              {row.kind === "version" && row.version.active ? <span className="history-current">{copy.current}</span> : null}
              <span className="history-time">{when(row.at)}</span>
            </button>
          );
        })}
      </div>
      </div>
      {shown ? <Detail lineage={value} selected={shown} number={number} added={added} retireNote={retireNote} onAct={act} blocked={Boolean(view.pending || lineage.error)} /> : null}
    </div>
  );
}

/** What the selected point holds: a version's changes against the one before, a candidate's standing and changes, or
 * the work a candidate was learned from. */
function Detail({ lineage, selected, number, added, retireNote, onAct, blocked }: { lineage: Lineage; selected: Selected; number: Map<string, number>; added: Map<string, string[]>; retireNote?: string; onAct(path: string, body: Record<string, unknown>): void; blocked: boolean }) {
  if (selected.kind === "study") {
    const source = lineage.sources.find((item) => item.id === selected.id);
    return source ? <StudyDetail source={source} /> : null;
  }
  if (selected.kind === "sources") {
    const sources = (added.get(selected.id) ?? [])
      .map((key) => lineage.sources.find((item) => item.id === key))
      .filter((item): item is Source => Boolean(item))
      .sort((a, b) => a.at - b.at);
    return (
      <div className="lineage-detail">
        <div className="inspector-title">{copy.cameFrom}</div>
        {sources.map((source) => (
          <div key={source.id} className="row between">
            <div className="stack" style={{ gap: 2 }}>
              <span>{source.title || (source.kind === "study" ? copy.aStudy : copy.aConversation)}</span>
              <span className="faint">
                {source.kind === "study" ? copy.study : source.user ? common.pages.conversation : copy.byAgent} · {when(source.at)}
              </span>
            </div>
            {source.kind === "study" ? (
              <a className="button quiet small" {...pageLink({ page: "study", params: { id: source.ref } })}>
                {copy.openReport}
              </a>
            ) : source.user ? (
              <a className="button quiet small" {...pageLink({ page: "conversation", params: { id: source.ref } })}>
                {copy.openConversation}
              </a>
            ) : null}
          </div>
        ))}
      </div>
    );
  }
  if (selected.kind === "candidate") {
    const candidate = lineage.candidates.find((item) => item.id === selected.id);
    if (!candidate) return null;
    const base = lineage.versions.find((item) => item.version === candidate.parent_version);
    // A refinement is read against the draft it refines; a first draft against the version it would replace.
    const refined = lineage.candidates.find((item) => item.superseded_by === candidate.id);
    return (
      <div className="lineage-detail">
        <div className="inspector-title">
          {STATE[candidate.state]}
          {candidate.round ? copy.refinement(candidate.round) : ""}
        </div>
        <div className="faint">{copy.proposedAt(when(candidate.created, true))}</div>
        {candidate.rationale ? <div className="muted">{candidate.rationale}</div> : null}
        {candidate.together?.with.length ? (
          <div className="muted">
            {copy.changedWith}{" "}
            {candidate.together.with.map((other, index) => (
              <span key={other.proposal}>
                {index ? assets.sep.list : ""}
                <a className="link-button" {...pageLink(togetherTarget(other))}>{other.name}</a>
              </span>
            ))}
            {copy.changedWithEnd}
          </div>
        ) : null}
        <Changes kind={lineage.kind} before={refined?.asset ?? base?.asset} against={refined ? copy.refinedDraft : base ? copy.versionLower(number.get(base.version)) : undefined} after={candidate.asset} />
      </div>
    );
  }
  const version = lineage.versions.find((item) => item.version === selected.id);
  if (!version) return null;
  const parent = lineage.versions.find((item) => item.version === version.parent);
  const inUse = lineage.versions.find((item) => item.active);
  // An earlier version with the content in use now (one kept from an earlier format) has nothing to return to.
  const same = !version.active && inUse && JSON.stringify(filesFor(lineage.kind, version.asset)) === JSON.stringify(filesFor(lineage.kind, inUse.asset));
  return (
    <div className="lineage-detail">
      <div className="row between wrap">
        <div className="inspector-title">
          {copy.version(number.get(version.version))}
          {version.active ? <span className="history-current" style={{ marginLeft: 8 }}>{copy.current}</span> : null}
        </div>
        <div className="row">
          {version.active ? (
            retireNote ? (
              <button className="button quiet small" disabled={blocked} onClick={() => void confirmDialog(retireNote).then((ok) => ok && onAct(`/api/assets/${lineage.id}/retire`, {}))}>
                {copy.retire}
              </button>
            ) : null
          ) : same ? (
            <span className="faint">{copy.sameAsInUse}</span>
          ) : (
            <button className="button secondary small" disabled={blocked} onClick={() => onAct(`/api/assets/${lineage.id}/rollback`, { version: version.version })}>
              {copy.useThis}
            </button>
          )}
        </div>
      </div>
      <div className="faint">
        {ORIGIN[version.origin.kind]}
        {version.origin.title ? copy.titled(version.origin.title) : ""} · {when(version.created)}
      </div>
      <Changes kind={lineage.kind} before={parent?.asset} against={parent ? copy.versionLower(number.get(parent.version)) : undefined} after={version.asset} />
    </div>
  );
}

/** One study on a strategy: what came of it, the version it started from, the conversation it was started in and that
 * conversation's agent, its research lines, and its report. */
function StudyDetail({ source }: { source: Source }) {
  const talk = useConversations().get(source.conversation ?? "");
  const names = useProjectNames();
  return (
    <div className="lineage-detail">
      <div className="row between wrap">
        <div className="inspector-title">
          {source.round ? copy.roundPrefix(source.round) : ""}
          {source.title}
        </div>
        <a className="button quiet small" {...pageLink({ page: "study", params: { id: source.ref } })}>
          {copy.openReport}
        </a>
      </div>
      <div>{outcomeOf(source.outcome).full}</div>
      <div className="faint row wrap" style={{ gap: 6 }}>
        <span>
          {when(source.at)}
          {source.version ? copy.startedFrom(source.version) : ""}
          {source.round ? copy.loopRound : ""}
        </span>
        <UsedIn projects={source.projects} names={names} />
      </div>
      {talk ? (
        <div className="faint">
          {copy.startedIn}{" "}
          <a className="link-button" {...pageLink({ page: "conversation", params: { id: talk.id } })}>
            {talk.title}
          </a>
          {copy.startedWith(talk.agentName ? localizeAgentName(talk.agent, talk.agentName) : copy.assistant)}
        </div>
      ) : source.conversation === null ? (
        <div className="faint">{copy.startedBefore}</div>
      ) : null}
    </div>
  );
}

/** What changed against an earlier version, file by file for a skill and line by line within each file; with nothing
 * to compare against, the content itself. */
function Changes({ kind, before, against, after }: { kind: string; before?: Body; against?: string; after: Body }) {
  if (kind === "agent" && !before) return <AgentDefinition name={after.name} content={after.content} />;
  const files = filesFor(kind, after);
  const earlier = new Map((before ? filesFor(kind, before) : []).map((file) => [file.path, file.text]));
  const removed = [...earlier.keys()].filter((path) => !files.some((file) => file.path === path));
  const changed = files.filter((file) => earlier.get(file.path) !== file.text);
  if (before && !changed.length && !removed.length) return <div className="faint">{copy.sameAs(against)}</div>;
  return (
    <div className="stack" style={{ gap: 8 }}>
      {before ? <div className="faint">{copy.changesAgainst(against)}</div> : null}
      {changed.map((file) => {
        const old = earlier.get(file.path);
        return (
          <div key={file.path}>
            <div className="lineage-file">
              {file.path}
              {old === undefined && before ? <span className="badge">{assets.package.new}</span> : null}
            </div>
            {before ? <DiffView before={old ?? ""} after={file.text} /> : <FileContent path={file.path} text={file.text} />}
          </div>
        );
      })}
      {removed.map((path) => (
        <div key={path} className="lineage-file">
          {path} <span className="badge">{common.states.removed}</span>
        </div>
      ))}
      {kind === "agent" ? <details className="more"><summary>{copy.readDefinition}</summary><AgentDefinition name={after.name} content={after.content} /></details> : null}
    </div>
  );
}


/** A version as a reader compares it: a skill's package files, or the rules or role of other kinds. */
function filesFor(kind: string, body: Body) {
  return SKILL.has(kind) ? filesOf(body.content) : [{ path: copy.content, text: textOf(kind, body.content) }];
}

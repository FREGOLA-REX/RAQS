import { type MemoryQualification } from "../../../src/shared/memory.ts";
import { memoryQualificationText } from "../ui/sharedText.ts";
// Memory reading and confirmed controls only. Scopes, versions, recall and restoration are owned by the host (§49.9).
import { useMemo, useState } from "react";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { get, request } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { common } from "../i18n/common.ts";
import { Card, Details, Empty, ErrorNote, SearchField, Spinner, useLoad, when } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { Versions } from "../assets/Versions.tsx";
import { Pending } from "../assets/Assets.tsx";
import { CopyText } from "../ui/CopyText.tsx";
import { learning } from "../i18n/learning.ts";
import { english } from "../i18n/words.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";

type Entry = MemoryQualification & {
  id: string;
  headline: string;
  text: string;
  kind: string;
  applies: string;
  created: number;
  reader: { scope: "organization" | "project" | "agent" | "subtree"; owner: string };
  readers: string;
  sources: { entry: string }[];
  conflict: { with: string; note: string } | null;
};
type Change = { id: number; kind: "widen" | "narrow" | "merge" | "conflict" | "retire"; reason: string; entries: { id: string; headline?: string | null }[]; created: number; taken_back: number | null };
type AdoptedProposal = { id: string; asset_id: string; kind: "memory_entry" | "usercard"; headline: string; rationale: string; created: number; taken_back: number | null; can_take_back: boolean };
type MemoryView = { card: { id: string; type: string; text: string }[]; entries: Entry[]; changes: Change[]; adopted?: AdoptedProposal[] };
type Reading = { query: string; history: boolean; moreHistory: boolean; moreGroups: boolean; moreAbout: boolean; groups: Record<string, boolean> };
type Action = { pending?: string; confirmed: string[]; notice?: string; error?: unknown };

const copy = learning.memory;
const DONE: Record<Change["kind"], string> = copy.done;
const KINDS: Record<string, string> = copy.kinds;
const ORDER: Record<Entry["reader"]["scope"], number> = { organization: 0, project: 1, subtree: 2, agent: 3 };
const INITIAL = 5;

const readerPage = (reader: Entry["reader"]): PageTarget => reader.scope === "organization" ? { page: "agents", params: {} } : reader.scope === "project" ? { page: "project", params: { id: reader.owner } } : { page: "agent", params: { id: reader.owner } };

/** A canonical headline opens its exact longer text; short entries remain directly readable. */
function MemoryText({ entry }: { entry: Entry }) {
  const [open, setOpen] = useViewState(`memory:text:${entry.id}`, () => false);
  const body = <><div className="memory-text">{entry.text}</div><MemoryHistory entry={entry} /></>;
  return entry.headline && entry.headline !== entry.text
    ? <Details title={entry.headline} open={open} onOpenChange={setOpen}>{body}</Details>
    : body;
}

/** Read the canonical asset log without offering a single-entry write over an atomic Maintainer change. */
function MemoryHistory({ entry }: { entry: Entry }) {
  const id = entry.id;
  const [open, setOpen] = useViewState(`memory:history:${id}`, () => false);
  return <Details title={copy.versionHistory} open={open} onOpenChange={setOpen}><Versions id={id} readOnly content={({ asset }) => {
    const text = asset?.kind === "memory_entry" && typeof asset.content.text === "string" ? asset.content.text : null;
    if (text === null) return <span className="faint">{copy.noEntryText}</span>;
    const raw = asset?.content.reader as { scope?: unknown; owner?: unknown } | null | undefined;
    const recorded = raw && typeof raw.scope === "string" && Object.hasOwn(ORDER, raw.scope) && typeof raw.owner === "string" && (raw.scope === "organization" || raw.owner.trim()) ? { scope: raw.scope as Entry["reader"]["scope"], owner: raw.owner } : null;
    const names = copy.readerNames;
    const label = recorded && recorded.scope === entry.reader.scope && recorded.owner === entry.reader.owner ? entry.readers : recorded ? names[recorded.scope] : "";
    const qualified = asset?.kind === "memory_entry" ? memoryQualificationText(asset.content as MemoryQualification) : "";
    return <div className="stack" style={{ gap: 8 }}><div className="row between"><span className="faint">{copy.savedText}</span><CopyText text={text} label={copy.copySaved} /></div><div className="memory-text">{text}</div>{recorded ? <span className="faint">{copy.recordedReaders}<a {...pageLink(readerPage(recorded))}>{label}</a></span> : <span className="faint">{copy.scopeNotRecorded}</span>}{asset?.scope ? <span className="faint">{copy.recordedApplicability(asset.scope)}</span> : null}{qualified ? <span className="faint">{copy.recordedQualification(qualified)}</span> : null}</div>;
  }} /></Details>;
}

export function Memory() {
  const memory = useLoad(get<MemoryView>("/api/memory"), []);
  const [reading, setReading] = useViewState<Reading>("memory:reading", () => ({ query: "", history: false, moreHistory: false, moreGroups: false, moreAbout: false, groups: {} }));
  const [action, setAction] = useViewState<Action>("memory:action", () => ({ confirmed: [] }));
  const [proposalError, setProposalError] = useState<unknown>();
  const lock = useMemo(() => ({ pending: false }), []);
  const value = memory.value;
  const busy = action.pending !== undefined;
  const takeBack = async (change: Change) => {
    const key = `change:${change.id}`;
    if (busy || lock.pending || memory.loading || memory.error || change.taken_back !== null || action.confirmed.includes(key)) return;
    if (!(await confirmDialog(copy.takeBackConfirm(DONE[change.kind])))) return;
    lock.pending = true;
    setAction((previous) => ({ ...previous, pending: key, notice: undefined, error: undefined }));
    try {
      const receipt = await request<{ change: number; taken_back: boolean }>("POST", `/api/memory/changes/${change.id}/take-back`, { reason: english(learning).memory.takeBackReason });
      if (receipt.change !== change.id || receipt.taken_back !== true) throw new Error(copy.notConfirmed);
      setAction((previous) => ({ ...previous, pending: undefined, confirmed: [...new Set([...previous.confirmed, key])], notice: copy.takenBackNotice, error: undefined }));
      // The acknowledgement stands even if this separate refresh fails; no timestamp or entry version is fabricated.
      memory.reload();
    } catch (error) {
      setAction((previous) => ({ ...previous, pending: undefined, error }));
    } finally { lock.pending = false; }
  };
  const takeBackProposal = async (proposal: AdoptedProposal) => {
    const key = `proposal:${proposal.id}`;
    if (busy || lock.pending || memory.loading || memory.error || proposal.taken_back !== null || !proposal.can_take_back || action.confirmed.includes(key)) return;
    if (!(await confirmDialog(copy.takeBackProposalConfirm(proposal.headline)))) return;
    lock.pending = true;
    setAction((previous) => ({ ...previous, pending: key, notice: undefined, error: undefined }));
    try {
      const receipt = await request<{ taken_back: string[] }>("POST", `/api/proposals/${encodeURIComponent(proposal.id)}/take-back`, { reason: english(learning).memory.takeBackReason });
      if (!Array.isArray(receipt.taken_back) || !receipt.taken_back.includes(proposal.asset_id)) throw new Error(copy.notConfirmed);
      setAction((previous) => ({ ...previous, pending: undefined, confirmed: [...new Set([...previous.confirmed, key])], notice: copy.takenBackNotice, error: undefined }));
      memory.reload();
    } catch (error) {
      setAction((previous) => ({ ...previous, pending: undefined, error }));
    } finally { lock.pending = false; }
  };
  const readFeedback = <>
    {memory.error ? <div className="note"><span>{value ? copy.notRefreshed : copy.unreadable}</span><ErrorNote error={memory.error} /><button className="button secondary small" disabled={memory.loading} onClick={memory.reload}>{memory.loading ? common.actions.retrying : copy.retry}</button></div> : null}
    {memory.loading && value ? <div className="row faint" role="status"><Spinner /> {copy.refreshing}</div> : null}
  </>;
  if (!value) return <div className="stack">{readFeedback}{!memory.error ? <div className="row faint" role="status"><Spinner /> {copy.reading}</div> : null}</div>;
  const { card, entries, changes, adopted = [] } = value;
  const query = reading.query.trim().toLocaleLowerCase();
  const kindLabel = (kind: string) => (Object.hasOwn(KINDS, kind) ? KINDS[kind] : undefined) ?? kind.charAt(0).toUpperCase() + kind.slice(1);
  const matching = entries.filter((entry) => !query || `${entry.headline} ${entry.text} ${entry.kind} ${kindLabel(entry.kind)} ${entry.applies} ${entry.readers}`.toLocaleLowerCase().includes(query));
  const about = card.filter((line) => !query || `${line.type} ${line.text}`.toLocaleLowerCase().includes(query));
  const grouped = new Map<string, { key: string; readers: string; reader: Entry["reader"]; items: Entry[] }>();
  for (const entry of [...matching].sort((a, b) => ORDER[a.reader.scope] - ORDER[b.reader.scope] || a.readers.localeCompare(b.readers))) {
    const key = JSON.stringify([entry.reader.scope, entry.reader.owner]);
    const group = grouped.get(key) ?? { key, readers: entry.readers, reader: entry.reader, items: [] };
    group.items.push(entry);
    grouped.set(key, group);
  }
  const groups = [...grouped.values()];
  const headline = (id: string) => entries.find((entry) => entry.id === id)?.headline;
  const entryRows = (items: Entry[]) => <ul className="memory-entries">{items.map((entry) => <li key={entry.id}>
    <MemoryText entry={entry} />
    {memoryQualificationText(entry) ? <div className="faint">{memoryQualificationText(entry)}</div> : null}
    <div className="faint">{[kindLabel(entry.kind), entry.applies && !entry.applies.startsWith("The work of") && entry.applies !== "All research" && !entry.applies.startsWith("Work in the project") ? copy.holdsFor(entry.applies) : "", entry.sources.length > 1 ? copy.mergedFrom(entry.sources.length) : "", when(entry.created)].filter(Boolean).join(" · ")}</div>
    {entry.conflict ? <div className="memory-conflict"><Icon name="alert" size={12} /><span>{copy.disagrees(headline(entry.conflict.with) ?? copy.anotherEntry, entry.conflict.note)}</span></div> : null}
  </li>)}</ul>;
  const showGroup = ({ key, readers, reader, items }: (typeof groups)[number]) => {
    const destination = readerPage(reader);
    return <Card key={key} title={<a className="memory-scope-link" {...pageLink(destination)}>{copy.forReaders(readers)}</a>} actions={<span className="faint">{copy.entries(items.length)}</span>}>
      {entryRows(items.slice(0, INITIAL))}
      {items.length > INITIAL ? <Details title={copy.moreEntries(items.length - INITIAL)} open={Boolean(reading.groups[key])} onOpenChange={(open) => setReading((previous) => previous.groups[key] === open ? previous : { ...previous, groups: { ...previous.groups, [key]: open } })}>{entryRows(items.slice(INITIAL))}</Details> : null}
    </Card>;
  };
  type HistoryItem = { kind: "change"; created: number; change: Change } | { kind: "proposal"; created: number; proposal: AdoptedProposal };
  const historyItems: HistoryItem[] = [
    ...changes.map((change) => ({ kind: "change" as const, created: change.created, change })),
    ...adopted.map((proposal) => ({ kind: "proposal" as const, created: proposal.created, proposal })),
  ].sort((a, b) => b.created - a.created);
  const historyRows = (items: HistoryItem[]) => <ul className="memory-changes">{items.map((row) => {
    if (row.kind === "change") {
      const { change } = row;
      const key = `change:${change.id}`;
      const takenBack = change.taken_back !== null || action.confirmed.includes(key);
      return <li key={key} data-memory-change={change.id} className={takenBack ? "taken-back" : undefined}>
        <div className="memory-change-head"><strong>{DONE[change.kind]}</strong><span className="faint">{when(change.created)}</span>{takenBack ? <span className="badge">{copy.takenBack}</span> : <button className="button quiet small" aria-label={copy.takeBackChange(DONE[change.kind].toLowerCase(), when(change.created))} disabled={busy || memory.loading || !!memory.error} onClick={() => void takeBack(change)}>{action.pending === key ? copy.takingBack : copy.takeBack}</button>}</div>
        <div className="memory-text">{change.reason}</div><div className="faint">{change.entries.map((item) => item.headline ?? headline(item.id) ?? copy.entryGone).join(" · ")}</div>
      </li>;
    }
    const { proposal } = row;
    const key = `proposal:${proposal.id}`;
    const takenBack = proposal.taken_back !== null || action.confirmed.includes(key);
    return <li key={key} data-memory-proposal={proposal.id} className={takenBack ? "taken-back" : undefined}>
      <div className="memory-change-head"><strong>{copy.confirmed}</strong><span className="faint">{when(proposal.created)}</span>{takenBack ? <span className="badge">{copy.takenBack}</span> : proposal.can_take_back ? <button className="button quiet small" aria-label={copy.takeBackProposal(proposal.headline)} disabled={busy || memory.loading || !!memory.error} onClick={() => void takeBackProposal(proposal)}>{action.pending === key ? copy.takingBack : copy.takeBack}</button> : null}</div>
      <div className="memory-text">{proposal.headline}</div>{proposal.rationale ? <div className="faint">{proposal.rationale}</div> : null}
    </li>;
  })}</ul>;
  const aboutRows = (items: typeof card) => <ul className="memory-entries">{items.map((line) => <li key={line.id}><div className="memory-text">{line.text}</div><div className="faint">{line.type === "preference" ? copy.kinds.preference : copy.kinds.fact} · {copy.onlyYourWords}</div></li>)}</ul>;
  return <div className="stack memory-view" style={{ gap: 16 }}>
    {readFeedback}
    {proposalError ? <div role="alert"><ErrorNote error={proposalError} /></div> : null}
    <Pending quiet kinds={["memory_entry", "usercard"]} onChange={() => { setProposalError(undefined); memory.reload(); }} onError={setProposalError} />
    {busy || action.notice ? <div className="row" role="status">{busy ? <><Spinner /> {copy.takingBackSelected}</> : <><Icon name="check" size={14} />{action.notice}</>}</div> : null}
    {action.error ? <div className="note"><span>{copy.changeNotConfirmed}</span><ErrorNote error={action.error} /><button className="button secondary small" disabled={memory.loading} onClick={() => { setAction((previous) => ({ ...previous, error: undefined })); memory.reload(); }}>{copy.refresh}</button></div> : null}
    <div className="memory-toolbar"><SearchField className="memory-search" label={copy.search} placeholder={copy.searchPlaceholder} value={reading.query} onChange={(query) => setReading((previous) => ({ ...previous, query }))} /><span className="faint" role="status">{query ? copy.matchingEntries(matching.length + about.length) : copy.entries(matching.length + about.length)}</span></div>
    {!query || about.length ? <Card title={copy.aboutYou}>{about.length ? <>{aboutRows(about.slice(0, INITIAL))}{about.length > INITIAL ? <Details title={copy.moreAboutYou(about.length - INITIAL)} open={reading.moreAbout} onOpenChange={(open) => setReading((previous) => ({ ...previous, moreAbout: open }))}>{aboutRows(about.slice(INITIAL))}</Details> : null}</> : <div className="faint">{copy.nothingYet}</div>}</Card> : null}
    {query && !matching.length && !about.length ? <Empty title={copy.noMatching}>{copy.noMatchingHint}</Empty> : null}
    {!query && !entries.length ? <Empty title={copy.noMemory}>{copy.noMemoryHint}</Empty> : null}
    {groups.slice(0, INITIAL).map(showGroup)}
    {groups.length > INITIAL ? <Card><Details title={copy.moreGroups(groups.length - INITIAL)} open={reading.moreGroups} onOpenChange={(open) => setReading((previous) => ({ ...previous, moreGroups: open }))}>{groups.slice(INITIAL).map(showGroup)}</Details></Card> : null}
    <Card><Details title={copy.recentChanges(historyItems.length)} open={reading.history} onOpenChange={(open) => setReading((previous) => ({ ...previous, history: open }))}>
      <p className="faint">{copy.recentNote}</p>
      {historyItems.length ? <>{historyRows(historyItems.slice(0, 10))}{historyItems.length > 10 ? <Details title={copy.moreChanges(historyItems.length - 10)} open={reading.moreHistory} onOpenChange={(open) => setReading((previous) => ({ ...previous, moreHistory: open }))}>{historyRows(historyItems.slice(10))}</Details> : null}</> : <div className="faint">{copy.noChanges}</div>}
    </Details></Card>
  </div>;
}

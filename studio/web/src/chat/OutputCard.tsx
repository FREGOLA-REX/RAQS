// A result in a conversation (platform design §46.5): one card for whatever a piece of work delivered. A work card
// turns into it in place once the work delivers; a reply that is an output shows the line of what it made. The card
// says who did the work and what about, opens with the body's first lines, labels what the platform measured, carries
// what the work made as chips, and folds how it was reached.

import { createContext, useContext, useId, useState } from "react";
import type { Unit } from "../api.ts";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { get } from "../api.ts";
import { pageLink } from "../router.ts";
import { AttachmentChip, ChipRow } from "../ui/chips.tsx";
import { ExportMenu, FileDownload, outputDocument } from "../ui/Export.tsx";
import { FileContent } from "../assets/FileContent.tsx";
import { FORMAT_NAMES } from "../ui/sharedText.ts";
import { Icon } from "../ui/icons.tsx";
import { ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import { LibraryCopy } from "../ui/LibraryCopy.tsx";
import { attachmentsText, type ConversationOutput, OutputLabels, type OutputPage, outputTarget } from "../ui/outputs.tsx";
import { ProcessRail, Selected } from "../ui/process.tsx";
import { setViewState, useViewState } from "../ui/viewState.ts";
import { arrivedLive } from "../ui/arrival.ts";
import { planDisclosureKey } from "./progress.ts";
import { shortOf } from "../../../src/shared/work-view.ts";
import { shortReading } from "./stepReading.ts";
import { answerLead } from "./answerLead.ts";
import "./output-card.css";
import { UnitProcess } from "./cards.tsx";
import { Markdown } from "./Markdown.tsx";
import { AgentAvatar, SubWork, UnitHandoff, WorkFace, workerName } from "./Work.tsx";
import { common } from "../i18n/common.ts";
import { conversation } from "../i18n/conversation.ts";

const copy = conversation.output;

/** A conversation's outputs, found by what delivered them: a unit, a reply, a campaign. A research unit an
 * earlier version of a report came from finds the output its newest version keeps. */
export type ConversationOutputs = {
  all: ConversationOutput[];
  byUnit: Map<string, ConversationOutput>;
  byEntry: Map<number, ConversationOutput>;
  byCampaign: Map<string, ConversationOutput>;
  /** Units whose report a later unit revised, with the output the newest version keeps. */
  revisedBy: Map<string, ConversationOutput>;
  openFile?(path: string): void;
  /** Go to a part of the conversation and stay there. */
  show?(target: HTMLElement): void;
  /** Reveal the original plan/node through its existing browser disclosure state. */
  revealWork?(name: string): void;
};

export const OutputsContext = createContext<ConversationOutputs>({ all: [], byUnit: new Map(), byEntry: new Map(), byCampaign: new Map(), revisedBy: new Map() });
export const useConversationOutputs = () => useContext(OutputsContext);

/** The index a conversation's cards read, from its outputs and its units. */
export function indexOutputs(all: ConversationOutput[], units: readonly Unit[], openFile?: (path: string) => void, show?: (target: HTMLElement) => void, conversation?: string): ConversationOutputs {
  const byUnit = new Map(all.flatMap((output) => (typeof output.source.unit === "string" ? [[output.source.unit as string, output] as const] : [])));
  const unitOfStudy = new Map(units.flatMap((unit) => (unit.studyId ? [[unit.studyId, unit] as const] : [])));
  const revisedBy = new Map<string, ConversationOutput>();
  for (const unit of units) {
    const output = byUnit.get(unit.name);
    if (!output) continue;
    const seen = new Set<string>();
    for (let earlier = unit.revises ? unitOfStudy.get(unit.revises) : undefined; earlier && !seen.has(earlier.name); earlier = earlier.revises ? unitOfStudy.get(earlier.revises) : undefined) {
      seen.add(earlier.name);
      if (!byUnit.has(earlier.name)) revisedBy.set(earlier.name, output);
    }
  }
  return {
    all,
    byUnit,
    byEntry: new Map(all.flatMap((output) => (typeof output.source.entry === "number" ? [[output.source.entry as number, output] as const] : []))),
    byCampaign: new Map(all.flatMap((output) => (typeof output.source.campaign === "string" ? [[output.source.campaign as string, output] as const] : []))),
    revisedBy,
    ...(openFile ? { openFile } : {}),
    ...(show ? { show } : {}),
    ...(conversation ? { revealWork: (name: string) => {
      const unit = units.find((item) => item.name === name);
      if (!unit?.plan || !unit.step) return;
      setViewState(planDisclosureKey(conversation, unit.plan), true);
      setViewState(planDisclosureKey(conversation, unit.plan, unit.step), true);
    } } : {}),
  };
}

/** Go to a unit's card, wherever the conversation shows it, and mark it for a moment. */
export function showUnit(name: string, source: HTMLElement, reveal?: (name: string) => void, show?: (target: HTMLElement) => void): void {
  const root = source.closest<HTMLElement>(".chat");
  if (!root) return;
  const conversation = root.dataset.conversation;
  reveal?.(name);
  // Both the plan and its node commit their disclosure before the existing reading owner locates the card.
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (!source.isConnected || !root.isConnected || root.dataset.conversation !== conversation) return;
    const card = root.querySelector<HTMLElement>(`[data-unit="${CSS.escape(name)}"]`);
    if (!card) return;
    // Without the conversation's reading owner, land where it would: 12 px below the top (scroll-margin, §157 addendum).
    if (show) show(card);
    else card.scrollIntoView({ block: "start" });
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
    card.classList.add("located");
    setTimeout(() => card.classList.remove("located"), 2400);
  }));
}

/** One output as a result card. With its unit, the card is that work's card turned into its result: its handoff and
 * steps fold into how it was reached. */
export function OutputCard({ output, unit, draft, compact = false, fullPage }: { output: ConversationOutput; unit?: Unit; draft?: Record<string, any>; compact?: boolean; fullPage?: OutputPage }) {
  const { openFile } = useConversationOutputs();
  const [open, setOpen] = useViewState(`output-open:${output.id}`, () => false);
  const [reached, setReached] = useViewState(`output-reached:${output.id}`, () => false);
  const [steps, setSteps] = useViewState(`output-steps:${output.id}`, () => false);
  const bodyId = useId();
  const processed = Boolean(unit || output.source.campaign || output.source.unit_conversation);
  const page = useLoad<OutputPage | undefined>(reached && processed && !fullPage ? get<OutputPage>(`/api/outputs/${output.id}`) : async () => undefined, [reached, output.id, !!fullPage]);
  const process = fullPage ? fullPage.process : page.value?.process;
  const who = unit ? workerName(unit) : (output.agent ?? copy.researchAssistant);
  const short = shortReading(unit ? shortOf(unit) : []);
  const long = output.text.length > 420 || output.text.split("\n").length > 5;
  const fileFormat = output.format && output.format !== "markdown" ? output.format : undefined;
  // Folded, the card shows the answer's first paragraph whole (its conclusion), not four lines cut wherever they end.
  const lead = answerLead(output.text);
  // A result that came back while the reader watched lands once; history redraws quietly (§144).
  const [arrived] = useState(() => arrivedLive(output.conversation ?? output.from?.conversation ?? "", output.created));
  const selection = unit?.team?.selection;
  return (
    <div className={`output-card${compact ? " compact" : ""}`} data-output={output.id} {...(unit ? { "data-unit": unit.name } : {})} {...(arrived ? { "data-arrived": "" } : {})}>
      <div className="output-card-head">
        {unit ? <WorkFace unit={unit} owner={output.from?.conversation ?? output.conversation ?? undefined} /> : <AgentAvatar id={String(output.source.agent?.id ?? "research-assistant")} name={who} />}
        <div className="output-card-heading">
          <span className="output-card-who">{who}{fileFormat ? copy.file(FORMAT_NAMES[fileFormat]) : ""}</span>
          <a className="output-card-title" {...pageLink(outputTarget(output))} title={copy.openPage}>
            {output.title}
          </a>
        </div>
        <span className="output-labels">
          <OutputLabels item={output} />
        </span>
      </div>
      {unit?.team ? (
        <div className="output-card-selected">
          {selection?.winner ? `${copy.selected(selection.winner.title)}${selection.method === "cohort" ? copy.byCohort : selection.method === "judge" ? copy.byJudge : ""}${selection.evaluated ? copy.checkedOnce : ""}` : selection?.outcome === "compared" ? copy.allCompared : selection?.outcome === "inconclusive" ? copy.insufficient : selection ? (unit.team.kind === "research" ? copy.noStrategy : copy.noAnswer) : copy.unfinished}
        </div>
      ) : null}
      {output.text ? (
        <div className="output-card-text">
          <div id={bodyId} className={fileFormat === "csv" || open || !long || (!fileFormat && lead.length <= 600) ? "" : "clamp-4"}>
            {fileFormat ? <FileContent path={output.body ?? output.title} format={fileFormat} text={output.text} previewRows={open ? undefined : 5} showSource={open} /> : <Markdown text={open || !long ? output.text : lead} />}
          </div>
          {long ? (
            <button className="link-button" aria-expanded={open} aria-controls={bodyId} aria-label={open ? copy.collapse(output.title) : copy.readAll(output.title)} onClick={() => setOpen(!open)}>
              {open ? copy.showLess : copy.showAll}
            </button>
          ) : null}
        </div>
      ) : null}
      {/* What the work left short qualifies its conclusion, so it follows it, folded to one line (§155). */}
      {short ? (
        <details className="output-card-short">
          <summary>
            <Icon name="alert" size={13} /> {short.line}
            <span className="output-card-short-toggle output-card-short-show">{copy.showAll}</span>
            <span className="output-card-short-toggle output-card-short-hide">{copy.showLess}</span>
          </summary>
          <ul>
            {short.items.map((item, index) => (
              <li key={index}>
                <span className="output-card-short-title">{item.title}</span> <span className="output-card-short-state">{item.state}</span>
                {item.said ? <p>{item.said}</p> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {output.attachments.length ? (
        <ChipRow>
          {/* The body above is the work's own answer, its conclusion first: a report it made shows its title, not its
              verdict a second time. */}
          {output.attachments.map((item) => (
            <AttachmentChip key={item.ref} item={item} output={output.id} compact={Boolean(output.text)} {...(openFile ? { onOpenFile: openFile } : {})} />
          ))}
        </ChipRow>
      ) : null}
      {processed ? (
        <details className="more output-process" open={reached} onToggle={(event) => setReached(event.currentTarget.open)}>
          <summary>{copy.reached}</summary>
          {reached ? (
            <div className="stack" style={{ gap: 8, marginTop: 8 }}>
              {unit ? <UnitHandoff unit={unit} /> : null}
              {draft ? <div className="faint">{copy.fromDraft}</div> : null}
              {page.loading && !page.value ? <Spinner /> : null}
              <ErrorNote error={page.error} />
              {page.error ? <div className="row wrap"><span className="faint">{page.value ? copy.lastProcess : copy.processUnreadable}</span><button className="button secondary small" disabled={page.loading} onClick={page.reload}>{copy.retryProcess}</button></div> : null}
              {process ? (
                <>
                  <Selected process={process} />
                  <ProcessRail process={process} scope={output.id} source={fullPage?.source ?? page.value?.source ?? output.source} />
                </>
              ) : null}
              {unit ? <SubWork items={unit.children ?? []} owner={unit.conversation} /> : null}
              {unit ? (
                <button className="button quiet small" aria-expanded={steps} onClick={() => setSteps(!steps)}>
                  <Icon name="eye" size={13} /> {steps ? copy.hideSteps : copy.showSteps}
                </button>
              ) : null}
              {steps && unit ? <UnitProcess id={unit.conversation} status={unit.status} /> : null}
            </div>
          ) : null}
        </details>
      ) : null}
      <div className="row output-card-actions">
        <a className="button quiet small" {...pageLink(outputTarget(output))}>
          <Icon name="open" size={13} /> {common.actions.open}
        </a>
        <LibraryCopy source={{ output: output.id }} className="button quiet small" />
        {fileFormat && output.body ? <FileDownload path={output.body} text={output.text} className="button quiet small" /> : <ExportMenu build={(options) => outputDocument(output.source.call && output.publication ? { id: output.id, publication: output.publication } : output.id, options)} className="button quiet small" />}
      </div>
    </div>
  );
}

/** An output shown by an agent from elsewhere (an earlier conversation's work): its card, read by id. */
export function PresentedOutput({ id }: { id: string }) {
  const loaded = useLoad(get<OutputPage>(`/api/outputs/${id}`), [id]);
  return <div className="presented-output">
    {loaded.error ? <div className="output-read-feedback"><span>{loaded.value ? copy.lastOutput : copy.outputUnreadable}</span><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{copy.retryOutput}</button></div> : null}
    {loaded.value ? <OutputCard output={loaded.value} fullPage={loaded.value} compact /> : !loaded.error ? <Spinner /> : null}
  </div>;
}

/** Work coming back to the conversation: one line, since its card above has already turned into its result. */
export function Arrival({ unit, title }: { unit: string; title: string }) {
  const { byUnit, show, revealWork } = useConversationOutputs();
  const output = byUnit.get(unit);
  return (
    <div className="arrival-line">
      <Icon name="check" size={12} />
      <span>
        {conversation.cameBack(title)}
        {output?.attachments.length ? ` · ${attachmentsText(output.attachments)}` : ""}
      </span>
      <button className="link-button" onClick={(event) => showUnit(unit, event.currentTarget, revealWork, show)}>
        {copy.showResult}
      </button>
    </div>
  );
}

const AGAIN: Record<"study" | "output" | "dataset" | "resource", { what: string; icon: string; page: (id: string) => PageTarget }> = {
  study: { what: copy.kinds.study, icon: "chart", page: (id) => ({ page: "study", params: { id } }) },
  output: { what: copy.kinds.output, icon: "file", page: (id) => ({ page: "artifact", params: { id } }) },
  dataset: { what: copy.kinds.dataset, icon: "database", page: (id) => ({ page: "dataset", params: { id } }) },
  resource: { what: copy.kinds.resource, icon: "book", page: (id) => ({ page: "resource", params: { id } }) },
};

/** A record presented again after an earlier turn showed it (§46.5, §147): not its card twice, but one compact line with
 * what it is and its title, opening it where it lives, and a way back to where this conversation first showed it. */
export function PresentedAgain({ kind, id, learning = false }: { kind: keyof typeof AGAIN; id: string; learning?: boolean }) {
  const { all, show } = useConversationOutputs();
  const ref = `${kind}:${id}`;
  const carrier = kind === "output" ? all.find((output) => output.id === id) : all.find((output) => output.attachments.some((item) => item.ref === ref));
  const title = kind === "output" ? carrier?.title : carrier?.attachments.find((item) => item.ref === ref)?.title ?? carrier?.title;
  const entry = AGAIN[kind];
  const locate = (source: HTMLElement) => {
    const first = source.closest<HTMLElement>(".chat")?.querySelector<HTMLElement>(kind === "output" || (carrier && kind !== "study") ? `[data-output="${CSS.escape(carrier?.id ?? id)}"]` : `[data-study="${CSS.escape(id)}"]`);
    if (!first) return;
    if (show) show(first);
    else first.scrollIntoView({ block: "start" });
  };
  return <div className="presented-again">
    <span className="presented-again-icon" aria-hidden="true"><Icon name={entry.icon} size={15} /></span>
    <span className="presented-again-copy">
      <span className="presented-again-what">{copy.shownEarlier(learning ? copy.learningResult : entry.what)}</span>
      <a className="presented-again-title" {...pageLink(entry.page(id))}>{title ?? copy.openKind[learning ? "learning" : kind]}</a>
    </span>
    <button type="button" className="button quiet small" onClick={(event) => locate(event.currentTarget)}>{copy.firstAppeared}</button>
  </div>;
}

/** What a reply made, under the reply: its documents as chips (records it made already show as chips where their
 * tool ran), then one line that counts and links. */
export function Deliverables({ output, onViewAll }: { output: ConversationOutput; onViewAll?(): void }) {
  const { openFile } = useConversationOutputs();
  const files = output.attachments.filter((item) => item.kind === "file");
  if (!output.attachments.length) return null;
  return (
    <div className="deliverables">
      {files.length ? (
        <ChipRow>
          {files.map((item) => (
            <AttachmentChip key={item.ref} item={item} output={output.id} {...(openFile ? { onOpenFile: openFile } : {})} />
          ))}
        </ChipRow>
      ) : null}
      <div className="deliverables-line">
        <Icon name="file" size={12} />
        <span>{copy.madeInReply(attachmentsText(output.attachments))}</span>
        <a className="link-button" {...pageLink({ page: "artifact", params: { id: output.id } })}>
          {output.title}
        </a>
        {onViewAll ? (
          <>
            <span aria-hidden="true">·</span>
            <button className="link-button" onClick={onViewAll}>
              {copy.viewAllFiles}
            </button>
          </>
        ) : null}
      </div>
    </div>
  );
}

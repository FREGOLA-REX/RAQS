// Outputs as every page shows them (platform design §46): what a piece of work delivered, with its labels, who did it,
// the conversation it came from, and what it carries. Artifacts lists them all; a project lists its own; a conversation
// shows each as a card where its work was.

import { Fragment, type ReactNode } from "react";
import type { PageTarget } from "../../../src/shared/pages.ts";
import { request } from "../api.ts";
import { pageLink, useNavigator } from "../router.ts";
import { when } from "./kit.tsx";
import type { Process } from "./process.tsx";
import { readable } from "./readable.ts";
import { type Format } from "../../../src/shared/formats.ts";
import { FORMAT_NAMES } from "./sharedText.ts";
import { workKind } from "../../../src/shared/work-view.ts";
import { WorkFigure } from "../chat/WorkFigure.tsx";
import { generalWorkLabel, workAppearance } from "../chat/workAppearance.ts";
import { ui } from "../i18n/ui.ts";
export { PinButton } from "./Pin.tsx";

const copy = ui.outputs;

export type Attachment = {
  ref: string;
  kind: "study" | "comparison" | "file" | "dataset" | "factor" | "strategy";
  id: string;
  title: string;
  line?: string;
  state?: string;
  experiments?: number;
  simulated?: boolean;
  versions?: number;
  /** A ranking's whole record, on an output's own page. */
  ranking?: Record<string, any>;
  /** Exact content hash, index, and workspace match when reading an immutable publication snapshot. */
  sha256?: string;
  published_index?: number;
  matches_current?: boolean;
  missing?: boolean;
};

export { singleStudyAttachment } from "../chat/taskModel.ts";

export type OutputItem = {
  id: string;
  title: string;
  summary: string;
  /** Kept whatever became of its work (platform design §58.11): taken back with its request, or replaced by later work. */
  state: "current" | "taken_back" | "replaced";
  labels: string[];
  conversation: string | null;
  projects: string[];
  source: Record<string, any>;
  evidence: string[];
  attachments: Attachment[];
  body: string | null;
  versions: number;
  publication?: string | null;
  pinned: boolean;
  created: number;
  updated: number;
  from: { conversation: string; title: string | null } | null;
  /** Who did the work, as the user knows them. */
  agent: string | null;
  /** Its main file's kind: what the platform writes is Markdown, a file the agent submitted is what it is (§58.6). */
  format?: Format;
};

export const outputTarget = (item: OutputItem): PageTarget => ({ page: "artifact", params: {
  id: item.id, ...(item.source.call && item.publication ? { publication: item.publication } : {}),
} });

/** One of a conversation's outputs, with its text and the message that delivered it. */
export type ConversationOutput = OutputItem & { text: string; locate: number | null };

type Version = { sha: string | null; at: number; by: "agent" | "user" | "revert"; tool?: string };

export type OutputSnapshot = {
  publication: string;
  at: number;
  current: boolean;
  body_sha256: string;
  body_available: boolean;
  matches_current_body: boolean;
};

/** An output's own page: its text (or locked publication snapshot), the versions of its body, how it was reached,
 *  what it rests on, and where in its conversation it was delivered. */
export type OutputPage = ConversationOutput & {
  body_versions: Version[];
  publications?: { publication: string; at: number; body_sha256: string }[];
  evidence_items: { handle: string; label: string; target: PageTarget | null; missing?: boolean }[];
  process: Process;
  snapshot?: OutputSnapshot;
};

// What tells outputs apart for the user is whether the platform measured their numbers, and whether the data was
// simulated (platform design §41.2); both come from what they carry.
const LABEL: Record<string, [string, string]> = { backtested: [copy.backtested, "good"], simulated: [copy.simulated, "warn"] };

/** What became of an output that no longer holds in its conversation, in the reader's words. */
export const KEPT: Record<Exclude<OutputItem["state"], "current">, [string, string]> = {
  taken_back: [copy.takenBack, copy.takenBackNote],
  replaced: [copy.replaced, copy.replacedNote],
};

/** An Artifact that holds a workspace file: the file is its text, or one of its attachments (platform design §132). */
export type FileHolder = { id: string; title: string; state: OutputItem["state"]; as: "text" | "attached" };

/** What holds a file, said in a line with links: the Artifact whose platform copy it is, the Artifacts whose text it is or
 * that carry it (kept ones labelled), or none. */
export function FileHolders({ held, artifact }: { held: readonly FileHolder[]; artifact?: string | undefined }) {
  if (artifact) return <>{copy.platformCopyOf}<a className="link-button" {...pageLink({ page: "artifact", params: { id: artifact } })}>{copy.anArtifactsText}</a></>;
  if (!held.length) return <>{copy.inNoArtifact}</>;
  return (
    <>
      {held.slice(0, 2).map((item, index) => (
        <Fragment key={`${item.id}:${item.as}`}>
          {index ? copy.separator : ""}{item.as === "text" ? copy.textOf : copy.attachedTo}
          <a className="link-button" {...pageLink({ page: "artifact", params: { id: item.id } })}>{item.title}</a>
          {item.state === "current" ? "" : copy.keptTag(KEPT[item.state][0].toLowerCase())}
        </Fragment>
      ))}
      {held.length > 2 ? copy.more(held.length - 2) : ""}
    </>
  );
}

export function OutputLabels({ item }: { item: Pick<OutputItem, "labels"> & Partial<Pick<OutputItem, "state">> }) {
  const kept = item.state && item.state !== "current" ? KEPT[item.state] : undefined;
  return (
    <>
      {kept ? <span className="badge" title={kept[1]}>{kept[0]}</span> : null}
      {item.labels.map((label) => (LABEL[label] ? <span key={label} className={`badge ${LABEL[label]![1]}`} title={label === "backtested" ? copy.backtestedHint : copy.simulatedHint}>{LABEL[label]![0]}</span> : null))}
    </>
  );
}

const NAMES: Record<Attachment["kind"], (n: number) => string> = copy.count;

/** What an output carries, counted: "2 research reports, 1 document". */
export function attachmentsText(attachments: readonly Pick<Attachment, "kind">[]): string {
  const counts = new Map<Attachment["kind"], number>();
  for (const item of attachments) counts.set(item.kind, (counts.get(item.kind) ?? 0) + 1);
  return [...counts].map(([kind, number]) => NAMES[kind](number)).join(copy.listSeparator);
}

/** Keep a copy of an output in the Library, the user's own to edit; the output stays as the agent made it. */
export async function addToLibrary(id: string): Promise<string> {
  return (await request<{ path: string }>("POST", `/api/outputs/${id}/library`)).path;
}

/** Locate in conversation: the conversation opened at the message that delivered it. */
export function locate(item: Pick<ConversationOutput, "from" | "locate">): PageTarget | undefined {
  return item.from ? { page: "conversation", params: { id: item.from.conversation, ...(item.locate !== null ? { at: String(item.locate) } : {}) } } : undefined;
}

/** Where an output came from, in one line: who did it, the conversation (a link while the user has it) and when. */
export function OutputSource({ item, showConversation = true, showWhen = true }: { item: OutputItem; showConversation?: boolean; showWhen?: boolean }) {
  const conversation = showConversation && item.from?.title ? item.from : null;
  const removed = showConversation && item.source.conversation_removed;
  const owner = item.from?.conversation ?? item.conversation ?? undefined;
  const source = item.source;
  const agent = typeof source.agent?.id === "string" ? source.agent : undefined;
  const work = typeof source.unit === "string" && typeof source.unit_conversation === "string" && typeof source.mode === "string" ? { name: source.unit, conversation: source.unit_conversation, mode: source.mode, agent } : undefined;
  const portrait = work && (owner || agent) ? work : undefined;
  const kind = portrait ? workKind(portrait) : undefined;
  const role = kind ? ({ ...copy.role, general: generalWorkLabel(portrait!.mode) })[kind] : undefined;
  return (
    <span className="faint output-source">
      {portrait ? <span className={`avatar character-avatar output-source-face${portrait.agent ? "" : " work-character"}`} style={{ width: 22, height: 22 }} role="img" aria-label={portrait.agent?.name ?? copy.deliveredBy} title={portrait.agent?.name ?? copy.deliveredBy} data-work-face={`${portrait.conversation}/${portrait.name}`}><WorkFigure identity={portrait.agent?.id ?? `${portrait.conversation}/${portrait.name}`} kind={kind!} state="done" appearance={workAppearance(owner, portrait)} portrait /></span> : null}
      {portrait && !agent && role ? `${role} · ` : ""}
      {item.agent ? `${item.agent}${conversation || removed || showWhen ? " · " : ""}` : ""}
      {conversation ? (
        <a
          className="link-button"
          {...pageLink({ page: "conversation", params: { id: conversation.conversation } })}
        >
          {conversation.title}
        </a>
      ) : removed ? copy.deletedConversation : null}
      {showWhen ? <>{conversation || removed ? " · " : ""}{when(item.updated, true)}</> : null}
    </span>
  );
}

/** One output as a list shows it, opening at its page; `extra` follows its source line. */
export function OutputLine({ item, extra, showConversation = true }: { item: OutputItem; extra?: ReactNode; showConversation?: boolean }) {
  const go = useNavigator();
  const open = () => go(outputTarget(item));
  const summary = readable(item.summary, new Map(item.attachments.map(({ id, title }) => [id, title])));
  return (
    <tr className="clickable" onClick={open}>
      <td className="ellipsis">
        <div className="list-title">
          <a className="output-open" {...pageLink(outputTarget(item))}>{item.title}</a>
          <span className="output-labels">
            <OutputLabels item={item} />
          </span>
        </div>
        {summary ? <div className="faint truncate">{summary}</div> : null}
        <div className="output-from">
          <OutputSource item={item} showConversation={showConversation} />
          {item.source.file && item.format ? <span className="faint">{copy.fileFormat(FORMAT_NAMES[item.format])}</span> : null}
          {item.attachments.length ? <span className="faint">{copy.carries(attachmentsText(item.attachments))}</span> : null}
          {extra}
        </div>
      </td>
    </tr>
  );
}

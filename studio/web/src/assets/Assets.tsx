// What agents use and the user decides on: candidates waiting for the user's decision (only those the platform's own
// checks passed; adopt or decline), and adopted assets with their history. The strategies page and the Agent page
// share them.

import { type ReactNode, useEffect, useRef, useState } from "react";
import { CHANGED, domainAffectedBy, get, request } from "../api.ts";
import { pageLink } from "../router.ts";
import { useProposalAnchor } from "../ui/useProposalAnchor.ts";
import { Icon } from "../ui/icons.tsx";
import { ErrorNote, Spinner, useLoad, when } from "../ui/kit.tsx";
import type { Organization } from "../agents/Organization.tsx";
import { DiffView, ProseDiff, proseLines } from "../ui/diff.tsx";
import { Markdown } from "../chat/Markdown.tsx";
import { CAPABILITY, filesOf, type PackageFile, SKILL, textOf } from "./content.ts";
import { organizationChanges } from "../../../src/shared/learning.ts";
import { AgentDefinition } from "./AgentDefinition.tsx";
import { KIND } from "./kinds.ts";
import { assets as copy } from "../i18n/assets.ts";
import { common } from "../i18n/common.ts";
import { wave3 } from "../i18n/wave3.ts";
import { english } from "../i18n/words.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
export { KIND };
const { list, clause } = copy.sep;


type AssetBody = { kind: string; name: string; scope: string; content: Record<string, any> };
/** The engine's figures for a strategy's next version and the version in use, measured alike in one study. */
type Measured = { window: [string, string]; in_use: Record<string, number | null>; candidate: Record<string, number | null> };
/** A strategy's next version beside the version in use, measured alike under the strategy's rules: where it was chosen
 * (search) and on the test after it. `current` says it was measured under the rules in force; `missing` that it never
 * was measured this way (proposed before next versions were measured on a test). */
export type Comparison = {
  current: boolean;
  stale_reasons?: string[];
  missing?: boolean;
  /** Not lined up yet: being measured in the background now, or why that failed. */
  measuring?: boolean;
  failed?: string;
  /** The rules applied to the test: whether the new version is better there, and if not, why. */
  verdict?: { better: boolean; reasons: string[]; better_means: string; period?: "test" | "validation" };
  measured?: string;
  /** The study that found the new version. */
  study?: string;
  search?: Measured;
  /** Earlier looks at the test's days that chose from them, one per run: a search, a holdout check, a comparison of
   * versions or a factor's out-of-sample reading; `followed`, the strategy records followed there, which do not count. */
  test?: Measured & { earlier_looks: { kind: string; study_id: string; title: string }[]; followed?: { kind: string; study_id: string; title: string }[] };
};
export type Proposal = {
  id: string;
  asset_id: string;
  /** The study that made it. */
  source: string;
  /** The round of automatic research whose study made it; none when it came from the user's own work. */
  round?: string | null;
  /** Where it stands for the user; the engine keeps the one rule for it. */
  standing: "preparing" | "waiting" | "not_offered" | "adopted" | "declined" | "replaced";
  asset: AssetBody;
  parent: AssetBody | null;
  rationale: string;
  reviews: { passed: boolean; reviewer: string; findings?: { aspect?: string; verdict?: string; reasons?: string }[] }[];
  /** Similar skills or agents it was learned as distinct from; `adopted` when the user already has one. */
  distinct_from?: { id: string; name: string; adopted: boolean }[];
  /** What the user already took back or declined for the same problem. */
  follows?: { name: string; how: "taken back" | "declined"; reason: string }[];
  /** The work it was learned from, by the conversation's title; `user` when it is one of the user's conversations. */
  learned_from?: { conversation: string; title: string; user?: boolean }[];
  /** For a new skill learning proposes: the agents it belongs on, and why there, tied to where the cause arose. For a
   * new member: the agent it reports to and the skills it reads. */
  placement?: { nodes: string[]; reason: string; mounts?: string[] } | null;
  /** For a new agent: what it owns and leaves to others, and its working instructions. */
  role?: { owns: string[]; notOwns: string[] };
  playbook?: string;
  /** For an organization candidate: the one sentence the user reads in place of the routing, and where rerouted work goes. */
  notes?: { effect: string; reroute?: { from: string; to: string }; retire?: string };
  /** The candidates it works only together with: its pair on the other layer, or the rest of a package revised as a
   * whole (§302); adopted, declined and rolled back with it. */
  joint?: { id: string; kind: "pair" | "revision"; members: string[]; shadow?: true };
  comparison?: Comparison | null;
  /** A learned candidate's replays: on the work it was learned from, a case the learning did not read, work that went well. */
  replays?: Replay[];
  created: number;
};
export type Replay = { role?: "source" | "held_out" | "protection"; status: "corrected" | "not_corrected" | "undetermined" | "not_replayed" | "kept" | "regressed"; method?: string | null; scope: string; reasons: string; before?: string | null; after?: string | null };

/** How a candidate reads at a glance: a new one, or an update of something the user has. */
function labelOf(item: Proposal): string {
  const words = copy.label;
  if (item.asset.kind === "organization") return words.organization;
  if (item.asset.kind === "playbook") return item.parent ? words.updatesInstructions : words.firstInstructions;
  if (item.asset.kind === "memory_entry") return item.parent ? words.correctsMemory : words.learned;
  if (item.asset.kind === "usercard") return words.preferences;
  const kind = SKILL.has(item.asset.kind) ? words.skill : item.asset.kind === "agent" ? words.agent : ((KIND as Record<string, string>)[item.asset.kind] ?? words.item).toLowerCase();
  return item.parent ? words.updates(item.parent.name) : words.newKind(kind);
}

/** A suggested change to the user's preferences in their terms: the line it adds, or what it changes. */
export function preferenceTitle(item: Proposal): string {
  const lines = (content: unknown) => ((content as { lines?: { id: string; text: string }[] } | undefined)?.lines ?? []);
  const before = new Map(lines(item.parent?.content).map((line) => [line.id, line.text]));
  const added = lines(item.asset.content).filter((line) => !before.has(line.id));
  if (added.length === 1) return added[0]!.text;
  return added.length ? copy.label.newPreferences(added.length) : copy.label.preferenceChange;
}

/** An organization candidate in a sentence: who it gives or takes a skill from first, then what else it changes. */
export function organizationTitle(item: Proposal, organization: Organization): string {
  const changed = organizationChanges(item.asset.content, item.parent?.content);
  const agent = (id: string) => organization.nodes.find((node) => node.id === id)?.name ?? id;
  const skill = (id: string) => organization.skills.find((entry) => entry.id === id)?.name ?? id;
  const words = copy.label;
  const reads = changed.reads.map((change) => [change.given.length ? words.give(change.given.map(skill).join(list), agent(change.node)) : "", change.taken.length ? words.take(change.taken.map(skill).join(list), agent(change.node)) : ""].filter(Boolean).join(clause));
  // What it does for the user's work, in the learner's sentence, comes first: the routing itself is the agents' to read.
  if (item.notes?.effect && !reads.length) return item.notes.effect;
  const more = [changed.routing ? words.routing : "", changed.structure ? words.structure : ""].filter(Boolean);
  if (reads.length) return `${reads.join(clause)}${more.length ? words.andChange(more.join(copy.sep.and)) : ""}`;
  return more.length ? words.change(more.join(copy.sep.and)) : item.asset.name;
}

type TreeNodeBody = { parent?: string | null; role?: { owns: string[]; notOwns: string[] } | null; handoff?: { brief: string; returns: string } | null; mounts?: string[] };

/** What a learned change to the organization changes, agent by agent, in words: what it does (the learner's sentence,
 * in place of the routing text), whom each agent reports to or that it leaves the structure, what it owns, the handoff
 * on its line, and the skills it reads. Names come from the organization in force. */
function OrganizationChanges({ item }: { item: Proposal }) {
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const after = ((item.asset.content as { nodes?: Record<string, TreeNodeBody> }).nodes ?? {}) as Record<string, TreeNodeBody>;
  const before = ((item.parent?.content as { nodes?: Record<string, TreeNodeBody> } | undefined)?.nodes ?? {}) as Record<string, TreeNodeBody>;
  const words = copy.organization;
  const name = (id: string | null | undefined) => (id ? (organization.value?.nodes.find((node) => node.id === id)?.name ?? id) : words.noOne);
  const skill = (id: string) => organization.value?.skills.find((item) => item.id === id)?.name ?? id;
  const place = (parent: string | null | undefined, id: string) => (parent ? name(parent) : id === organization.value?.root ? words.noOne : words.notInStructure);
  const role = (value: TreeNodeBody["role"]) => (value ? [words.owns(value.owns.join(clause)), words.leaves(value.notOwns.join(clause))].join("\n") : "");
  // A line moved reads as from → to; roles and handoffs are prose, read as the text with what changes marked.
  const changes: { who: string; what: string; from: string; to: string; prose: boolean }[] = [];
  if (item.notes?.reroute) changes.push({ who: name(item.notes.reroute.from), what: words.workOfKind, from: "", to: words.goesTo(name(item.notes.reroute.to)), prose: false });
  // Retired with the change: off the roster too, with its Playbook, which a rollback of the agent brings back.
  if (item.notes?.retire) changes.push({ who: name(item.notes.retire), what: words.onRoster, from: "", to: words.retired, prose: false });
  for (const [id, node] of Object.entries(after)) {
    const old = before[id] ?? {};
    if ((old.parent ?? null) !== (node.parent ?? null)) changes.push({ who: name(id), what: words.reportsTo, from: place(old.parent, id), to: place(node.parent, id), prose: false });
    if (JSON.stringify(old.role ?? null) !== JSON.stringify(node.role ?? null)) changes.push({ who: name(id), what: words.role, from: role(old.role), to: role(node.role), prose: true });
    const handoff = (value: TreeNodeBody["handoff"]) => (value ? [value.brief && words.needs(value.brief), value.returns && words.handsBack(value.returns)].filter(Boolean).join("\n") : "");
    if (JSON.stringify(old.handoff ?? null) !== JSON.stringify(node.handoff ?? null)) changes.push({ who: name(id), what: words.handoffFrom(name(node.parent)), from: handoff(old.handoff), to: handoff(node.handoff), prose: true });
    const given = (node.mounts ?? []).filter((ref) => !(old.mounts ?? []).includes(ref));
    const taken = (old.mounts ?? []).filter((ref) => !(node.mounts ?? []).includes(ref));
    if (given.length || taken.length) {
      const said = [given.length ? words.givesIt(given.map(skill).join(list)) : "", taken.length ? words.takesOff(taken.map(skill).join(list)) : ""].filter(Boolean).join(clause);
      changes.push({ who: name(id), what: words.skillsItReads, from: "", to: words.thenReads(said, (node.mounts ?? []).map(skill).join(list) || words.noSkills), prose: false });
    }
  }
  if (!changes.length && !item.notes?.effect) return <div className="faint">{words.changesNothing}</div>;
  // What changes outright (who reads which skill, who reports to whom) first; roles and handoffs, read as text, after.
  changes.sort((a, b) => Number(a.prose) - Number(b.prose));
  const changedSummary = organizationChanges(item.asset.content, item.parent?.content);
  const titled = !changedSummary.reads.length;
  // When the card title already states a pure skill mount/unmount ("Give X to Y"), avoid repeating the same sentence twice below.
  const redundantMountOnly = !titled && !changedSummary.routing && !changedSummary.structure && changes.length === 1 && changes[0]?.what === words.skillsItReads;
  return (
    <div className="stack" style={{ gap: 10 }}>
      {item.notes?.effect && !titled ? (
        <div className="muted" style={{ lineHeight: 1.55 }}>{item.notes.effect}</div>
      ) : null}
      {redundantMountOnly ? null : changes.map((change) => (
        <div key={`${change.who}:${change.what}`} className="stack" style={{ gap: 4 }}>
          <span style={{ fontWeight: 500, fontSize: "0.8125rem" }}>
            {change.who} · {change.what}
          </span>
          {change.prose ? (
            <ProseDiff before={change.from} after={change.to} />
          ) : (
            <span className="inspector-text">{change.from ? `${change.from} → ${change.to}` : change.to}</span>
          )}
        </div>
      ))}
      {(() => {
        const kinds = new Set(changes.filter((change) => change.prose).flatMap((change) => proseLines(change.from, change.to).map((line) => line.kind)));
        return kinds.has("add") || kinds.has("del") ? (
          <div className="faint diff-legend">
            {kinds.has("add") ? <span className="prose-add">{words.added}</span> : null} {kinds.has("del") ? <span className="prose-del">{common.states.removed}</span> : null}
          </div>
        ) : null;
      })()}
    </div>
  );
}

/** Concise, high-signal verification & anti-regression summary for RSI proposals:
 *  (1) Prior / held-out defect case test result, (2) Anti-regression benchmark guard, (3) 1-click Before/After comparison. */
export function ReplayNote({ replays, reviews }: { replays: Replay[]; reviews?: Proposal["reviews"] }) {
  const [compareOpen, setCompareOpen] = useState(false);
  const defectReplays = replays.filter((r) => (r.role ?? "source") !== "protection");
  const protectionReplays = replays.filter((r) => r.role === "protection" && r.status !== "not_replayed");
  const triedDefects = defectReplays.filter((r) => r.status !== "not_replayed");
  const fixedDefects = triedDefects.filter((r) => r.status === "corrected");
  const heldOutFixed = triedDefects.filter((r) => r.role === "held_out" && r.status === "corrected");
  const failedDefects = triedDefects.filter((r) => r.status === "not_corrected");
  const keptProtection = protectionReplays.filter((r) => r.status === "kept");
  const regressedProtection = protectionReplays.filter((r) => r.status === "regressed");
  const passedReviews = (reviews ?? []).filter((r) => r.passed);
  const pairs = replays.filter((r) => Boolean(r.before && r.after));
  const detailReasons = replays.filter((r) => Boolean(r.reasons));

  if (!replays.length && !passedReviews.length) return null;

  return (
    <div className="evolution-evidence">
      <div className="evolution-chips">
        {fixedDefects.length > 0 && failedDefects.length === 0 ? (
          <span className="evolution-chip good" title={fixedDefects.map((r) => r.reasons).join(" · ")}>
            <Icon name="check" size={12} />
            <span>
              {heldOutFixed.length > 0
                ? copy.replay.fixedUnseen(heldOutFixed.length)
                : fixedDefects.length === 1
                  ? copy.replay.priorFixed
                  : copy.replay.fixedOn(fixedDefects.length)}
            </span>
          </span>
        ) : failedDefects.length > 0 ? (
          <span className="evolution-chip warn" title={failedDefects.map((r) => r.reasons).join(" · ")}>
            <Icon name="alert" size={12} />
            <span>{copy.replay.recurred(failedDefects.length)}</span>
          </span>
        ) : triedDefects.length > 0 ? (
          <span className="evolution-chip quiet" title={triedDefects.map((r) => r.reasons).join(" · ")}>
            <Icon name="clock" size={12} />
            <span>{copy.replay.inconclusive}</span>
          </span>
        ) : null}

        {protectionReplays.length > 0 ? (
          regressedProtection.length === 0 ? (
            <span className="evolution-chip good" title={copy.replay.guard}>
              <Icon name="check" size={12} />
              <span>
                {copy.replay.noRegression(keptProtection.length, protectionReplays.length)}
              </span>
            </span>
          ) : (
            <span className="evolution-chip bad" title={regressedProtection.map((r) => r.reasons).join(" · ")}>
              <Icon name="alert" size={12} />
              <span>{copy.replay.regressed(regressedProtection.length)}</span>
            </span>
          )
        ) : passedReviews.length > 0 ? (
          passedReviews.every((r) => r.reviewer === "memory_backfill") ? (
            <span className="evolution-chip quiet" title={copy.replay.backfillExplanation}>
              <Icon name="clock" size={12} />
              <span>{copy.replay.backfillConfirmation}</span>
            </span>
          ) : (
            <span className="evolution-chip quiet" title={copy.replay.verifiedBy(passedReviews.map((r) => r.reviewer).join(list))}>
              <Icon name="check" size={12} />
              <span>{copy.replay.passedCheck}</span>
            </span>
          )
        ) : null}

        {pairs.length > 0 ? (
          <button
            type="button"
            className="link-button evolution-compare-btn"
            aria-expanded={compareOpen}
            onClick={() => setCompareOpen((v) => !v)}
          >
            {compareOpen ? copy.replay.hideCompare : copy.replay.compare} <Icon name="chevron" size={11} />
          </button>
        ) : null}
      </div>

      {compareOpen && pairs.length > 0 ? (
        <div className="evolution-compare-grid">
          {pairs.map((pair, idx) => (
            <div key={idx} className="evolution-compare-pair">
              <div className="evolution-compare-col">
                <span className="evolution-compare-label">{copy.replay.before}</span>
                <div className="inspector-text faint"><Markdown text={pair.before!} source={false} /></div>
              </div>
              <div className="evolution-compare-col after">
                <span className="evolution-compare-label good">{copy.replay.after}</span>
                <div className="inspector-text"><Markdown text={pair.after!} source={false} /></div>
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {detailReasons.length > 0 && (failedDefects.length > 0 || regressedProtection.length > 0) ? (
        <div className="faint" style={{ fontSize: "0.75rem" }}>
          {[...failedDefects, ...regressedProtection][0]?.reasons}
        </div>
      ) : null}
    </div>
  );
}

/** The package a candidate brings, closed until asked for: each file opens on its own, an update shows what changed. */
export function PackageView({ item }: { item: Proposal }) {
  const [open, setOpen] = useState(false);
  const [shown, setShown] = useState<string>();
  if (item.asset.kind === "organization") return <OrganizationChanges item={item} />;
  // Instructions, memory and the user's preferences read as prose: what changes against the version in use, or the
  // new text.
  if (["playbook", "memory_entry", "usercard"].includes(item.asset.kind)) {
    const after = textOf(item.asset.kind, item.asset.content);
    return item.parent ? (
      <details className="more">
        <summary className="faint">{copy.package.textChanges}</summary>
        <ProseDiff before={textOf(item.asset.kind, item.parent.content)} after={after} />
      </details>
    ) : (
      <div className="source-text">{after}</div>
    );
  }
  if (!SKILL.has(item.asset.kind)) {
    const afterText = textOf(item.asset.kind, item.asset.content);
    const beforeText = item.parent ? textOf(item.asset.kind, item.parent.content) : undefined;
    return (
      <details className="more">
        <summary className="faint">{item.parent ? copy.package.changes : copy.package.definition}</summary>
        {item.asset.kind === "agent" ? (
          <>
            <AgentDefinition name={item.asset.name} content={{ ...item.asset.content, ...(item.role ? { role: item.role } : {}), ...(item.playbook ? { instructions: item.playbook } : {}) }} />
            {item.parent ? (
              <details className="more">
                <summary className="faint">{copy.package.previous}</summary>
                <AgentDefinition name={item.parent.name} content={item.parent.content} />
              </details>
            ) : null}
          </>
        ) : beforeText !== undefined && beforeText !== afterText ? (
          <DiffView before={beforeText} after={afterText} />
        ) : (
          <pre className="code-block">{afterText}</pre>
        )}
      </details>
    );
  }
  const files = filesOf(item.asset.content);
  const before = item.parent ? new Map(filesOf(item.parent.content).map((file) => [file.path, file.text])) : undefined;
  const removed = before ? [...before.keys()].filter((path) => !files.some((file) => file.path === path)) : [];
  const change = (file: PackageFile) => (!before ? "" : !before.has(file.path) ? copy.package.new : before.get(file.path) === file.text ? "" : copy.package.changed);
  return (
    <div className="package">
      <button className="link-button package-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Icon name="chevron" size={12} />
        {copy.package.files(files.length)}
      </button>
      {open ? (
        <div className="package-files">
          {files.map((file) => (
            <div key={file.path} className="package-file">
              <button className="package-name" aria-expanded={shown === file.path} onClick={() => setShown(shown === file.path ? undefined : file.path)}>
                <Icon name="file" size={13} />
                <span>{file.path}</span>
                {change(file) ? <span className="badge">{change(file)}</span> : null}
              </button>
              {shown === file.path ? (
                change(file) === copy.package.changed ? (
                  // An update shows what it changes; the whole new text is one click away.
                  <div className="package-change">
                    <DiffView before={before!.get(file.path)!} after={file.text} />
                    <details>
                      <summary className="faint">{copy.package.fullText}</summary>
                      <pre className="code-block">{file.text}</pre>
                    </details>
                  </div>
                ) : (
                  <pre className="code-block">{file.text}</pre>
                )
              ) : null}
            </div>
          ))}
          {removed.map((path) => (
            <div key={path} className="package-file faint">
              <span className="package-name">
                <Icon name="file" size={13} />
                <span>{path}</span>
                <span className="badge">{common.states.removed}</span>
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** Quiet provenance & full rationale line: source conversation link visible at a glance, detailed rationale on demand. */
function Provenance({ item }: { item: Proposal }) {
  const sources = item.learned_from ?? [];
  const words = copy.provenance;
  const replayNotes = (item.replays ?? []).filter((r) => r.reasons).map((r) => words.note(r.role === "protection" ? words.benchmark : r.role === "held_out" ? words.unseen : words.source, r.reasons));
  return (
    <details className="provenance more">
      <summary className="faint">
        {sources.length
          ? words.whySource(sources[0]!.title || words.earlierWork, when(item.created))
          : words.whyProvenance(when(item.created, true))}
      </summary>
      <div className="stack" style={{ gap: 6, marginTop: 6 }}>
        {sources.length ? (
          <div className="faint" style={{ fontSize: "0.78125rem" }}>
            {words.learnedFrom}{" "}
            {sources.map((source, index) => (
              <span key={source.conversation}>
                {index ? list : ""}
                {source.user ? (
                  <a className="link-button" {...pageLink({ page: "conversation", params: { id: source.conversation } })}>
                    {source.title}
                  </a>
                ) : (
                  source.title || words.earlierWork
                )}
              </span>
            ))}{" "}
            · {when(item.created)}
          </div>
        ) : null}
        {item.rationale ? <div className="muted" style={{ fontSize: "0.8125rem" }}>{item.rationale}</div> : null}
        {replayNotes.length ? (
          <div className="stack" style={{ gap: 3 }}>
            {replayNotes.map((line, i) => (
              <div key={i} className="faint" style={{ fontSize: "0.75rem" }}>{line}</div>
            ))}
          </div>
        ) : null}
      </div>
    </details>
  );
}

/** What the platform's checks noted on a candidate they did not offer, in a line each. */
export const notesOf = (item: Proposal) => (item.reviews.at(-1)?.findings ?? []).filter((finding) => /fail|not|no\b/i.test(finding.verdict ?? "")).map((finding) => finding.reasons ?? "").filter(Boolean);

export const EDITABLE_PROPOSAL_KINDS = new Set(["skill", "playbook", "agent"]);

export type ProposalEditDraft = {
  name: string;
  scope: string;
  instructions: string;
  owns: string;
  notOwns: string;
};

function initialEditDraft(item: Proposal): ProposalEditDraft {
  const skillMarkdown = SKILL.has(item.asset.kind)
    ? (typeof item.asset.content.instructions === "string"
        ? item.asset.content.instructions
        : (filesOf(item.asset.content).find((f) => f.path.endsWith("SKILL.md")) ?? filesOf(item.asset.content)[0])?.text ?? "")
    : undefined;
  const instructions = item.asset.kind === "agent"
    ? (item.playbook ?? String(item.asset.content.instructions ?? ""))
    : (skillMarkdown ?? textOf(item.asset.kind, item.asset.content));
  const role = item.role ?? (item.asset.content.role as { owns?: string[]; notOwns?: string[] } | undefined);
  return {
    name: item.asset.name,
    scope: item.asset.scope,
    instructions,
    owns: (role?.owns ?? []).join("\n"),
    notOwns: (role?.notOwns ?? []).join("\n"),
  };
}

/** One candidate for the user's decision: what it is, why the checks did not offer it if they did not, its content,
 * adopt or decline, and where it came from. `children` adds what a page shows about it, such as a comparison. */
export function Candidate({
  item,
  notes,
  busy,
  onDecide,
  onEdit,
  title,
  plain,
  children,
  alternative,
  lead,
  foldScope,
  adoptLeads = true,
  adoptLabel,
  titled = true,
  highlighted = false,
  adoptionBlocked,
  onRerunCheck,
}: {
  item: Proposal;
  notes?: string[];
  busy: boolean;
  /** `reason` is why the user declines it, when they say: the next learning for it reads that. */
  onDecide(approve: boolean, reason?: string): void;
  /** Optional inline save before adopting (creates a superseding proposal). */
  onEdit?(patch: { name: string; scope: string; instructions: string; role?: { owns: string[]; notOwns: string[] } }): Promise<void>;
  title?: ReactNode;
  plain?: boolean;
  children?: ReactNode;
  /** Another way to take it besides adopting it, such as keeping a strategy's next version as a strategy of its own. */
  alternative?: { label: string; onClick(): void; blocked?: string };
  /** What decides it, first under the title: a strategy's verdict under its rules. */
  lead?: ReactNode;
  /** The scope as a fold, when the figures below already say where it was tested. */
  foldScope?: boolean;
  /** Adopting is the suggested action; not when the evidence says the candidate is no better. */
  adoptLeads?: boolean;
  /** The adopt button's words, such as "Adopt both" for a joint pair. */
  adoptLabel?: string;
  /** False inside a fold whose summary already names it: the card keeps only its kind. */
  titled?: boolean;
  /** True when the viewer navigated directly to this proposal via #proposal:<id> (RAQS-U14). */
  highlighted?: boolean;
  /** A required user-facing input, such as a new skill's mounting place, is not available yet. */
  adoptionBlocked?: string;
  /** Quiet re-check action only when a draft review failed or stalled. */
  onRerunCheck?(): void;
}) {
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<ProposalEditDraft>(() => initialEditDraft(item));
  const canEdit = Boolean(onEdit) && EDITABLE_PROPOSAL_KINDS.has(item.asset.kind);
  const saveEdit = async () => {
    if (!onEdit) return;
    const split = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);
    await onEdit({
      name: draft.name.trim() || item.asset.name,
      scope: draft.scope.trim() || item.asset.scope,
      instructions: draft.instructions,
      ...(item.asset.kind === "agent" ? { role: { owns: split(draft.owns), notOwns: split(draft.notOwns) } } : {}),
    });
    setEditing(false);
  };
  const resolvedTitle = title ?? item.asset.name;
  const redundantMemoryBody =
    item.asset.kind === "memory_entry" &&
    !item.parent &&
    typeof resolvedTitle === "string" &&
    textOf(item.asset.kind, item.asset.content).trim() === resolvedTitle.trim();
  const displayScope = item.asset.scope === "All research" ? wave3.agents.allResearchScope : item.asset.scope;
  return (
    <div className={`candidate${highlighted ? " highlighted" : ""}`} data-proposal-id={item.id} data-proposal-highlighted={highlighted ? "true" : undefined}>
      <div className="row between wrap" style={{ gap: 8 }}>
        {titled ? <span className="list-title">{resolvedTitle}</span> : null}
        {plain ? null : <span className="badge">{labelOf(item)}</span>}
      </div>
      {lead}
      {/* 1. What evolved — concise human description first */}
      {foldScope || item.asset.kind === "organization" || item.asset.kind === "usercard" ? null : <div className="muted">{displayScope}</div>}
      {item.asset.kind === "organization" ? <PackageView item={item} /> : null}
      {/* 2. Verification & anti-regression strip right under what evolved */}
      {(item.replays?.length || item.reviews?.some((r) => r.passed)) && item.asset.kind !== "strategy" ? (
        <ReplayNote replays={item.replays ?? []} reviews={item.reviews} />
      ) : null}
      {item.follows?.length ? (
        <div className="faint">{item.follows.map((earlier) => copy.candidate.follows(earlier.name, earlier.how === "taken back" ? copy.candidate.tookBack : copy.candidate.declined, earlier.reason ? earlier.reason.replace(/[.\s]+$/, "") : undefined)).join(" ")}</div>
      ) : null}
      {item.distinct_from?.some((other) => other.adopted) ? (
        <div className="faint">{copy.candidate.distinct(item.distinct_from.filter((other) => other.adopted).map((other) => other.name).join(list))}</div>
      ) : null}
      {children}
      {notes?.length ? (
        <div className="review-note">
          {copy.candidate.notOffered}
          {notes.map((note, index) => (
            <div key={index} className="faint">
              {note}
            </div>
          ))}
        </div>
      ) : null}
      {foldScope ? (
        <details className="more">
          <summary>{copy.candidate.whereTested}</summary>
          <div className="muted">{item.asset.scope}</div>
        </details>
      ) : null}
      {item.asset.kind !== "organization" && !editing && !redundantMemoryBody ? <PackageView item={item} /> : null}
      {editing ? (
        <div className="forge-editor stack" aria-label={copy.candidate.editor}>
          {item.asset.kind !== "playbook" ? (
            <label className="field"><span>{copy.candidate.name}</span><input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></label>
          ) : null}
          <label className="field"><span>{SKILL.has(item.asset.kind) ? copy.candidate.whenToUse : copy.candidate.summary}</span><input className="input" value={draft.scope} onChange={(e) => setDraft({ ...draft, scope: e.target.value })} /></label>
          {item.asset.kind === "agent" ? (
            <div className="forge-editor-pair">
              <label className="field"><span>{copy.candidate.responsibilities}</span><textarea className="input" rows={4} value={draft.owns} onChange={(e) => setDraft({ ...draft, owns: e.target.value })} /></label>
              <label className="field"><span>{copy.candidate.leaves}</span><textarea className="input" rows={4} value={draft.notOwns} onChange={(e) => setDraft({ ...draft, notOwns: e.target.value })} /></label>
            </div>
          ) : null}
          <label className="field"><span>{copy.candidate.instructions}</span><textarea className="input" rows={10} value={draft.instructions} onChange={(e) => setDraft({ ...draft, instructions: e.target.value })} /></label>
          <div className="row wrap" style={{ gap: 8 }}>
            <button type="button" className="button small" disabled={busy || draft.instructions.trim().length < 10} onClick={() => void saveEdit()}>{copy.candidate.saveChanges}</button>
            <button type="button" className="button quiet small" disabled={busy} onClick={() => { setDraft(initialEditDraft(item)); setEditing(false); }}>{common.actions.cancel}</button>
          </div>
        </div>
      ) : null}
      {adoptionBlocked ? <p className="faint" role="note">{adoptionBlocked}</p> : null}
      {!adoptionBlocked && alternative?.blocked ? <p className="faint" role="note">{copy.candidate.togetherUnavailable} {alternative.blocked}</p> : null}
      {/* 3. Direct Action Bar + quiet Provenance */}
      <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
        <button className={adoptLeads ? "button small" : "button secondary small"} disabled={busy || editing || Boolean(adoptionBlocked)} onClick={() => onDecide(true)}>
          {adoptLabel ?? (notes ? copy.candidate.adoptAnyway : copy.candidate.adopt)}
        </button>
        {alternative ? (
          <button className="button secondary small" disabled={busy || editing || Boolean(adoptionBlocked) || Boolean(alternative.blocked)} onClick={alternative.onClick}>
            {alternative.label}
          </button>
        ) : null}
        {canEdit && !editing ? (
          <button type="button" className="button quiet small" disabled={busy} onClick={() => { setDraft(initialEditDraft(item)); setEditing(true); }}>
            {copy.candidate.edit}
          </button>
        ) : null}
        {declining || editing ? null : (
          <button className="button quiet small" disabled={busy} onClick={() => setDeclining(true)}>
            {copy.candidate.decline}
          </button>
        )}
        {onRerunCheck && !editing ? (
          <button type="button" className="button quiet small" disabled={busy} onClick={onRerunCheck} title={copy.candidate.rerunTitle}>
            {copy.candidate.rerun}
          </button>
        ) : null}
        {item.asset.kind === "strategy" && /^(?:study|task)-/.test(item.source) && !editing ? (
          <a className="button quiet small" {...pageLink({ page: "study", params: { id: item.source } })}>
            {copy.candidate.viewSourceReport} <Icon name="open" size={12} />
          </a>
        ) : null}
      </div>
      {declining ? (
        <form
          className="decline"
          onSubmit={(event) => {
            event.preventDefault();
            onDecide(false, reason.trim());
          }}
        >
          <label className="faint" htmlFor={`decline-${item.id}`}>
            {copy.candidate.whyDecline}
          </label>
          <div className="row">
            <input id={`decline-${item.id}`} className="input" value={reason} maxLength={600} placeholder={copy.candidate.reason} autoFocus onChange={(event) => setReason(event.target.value)} />
            <button className="button secondary small" type="submit" disabled={busy}>
              {copy.candidate.confirmDecline}
            </button>
            <button className="button quiet small" type="button" disabled={busy} onClick={() => setDeclining(false)}>
              {common.actions.cancel}
            </button>
          </div>
        </form>
      ) : null}
      <Provenance item={item} />
    </div>
  );
}

/** Candidates of these kinds that wait for the user: those the platform's checks passed, and folded below them those
 * still short of the bar after refinement, which the user can read and adopt anyway. `exclude` leaves out those a page
 * shows elsewhere. Its closed entry reserves its place while results arrive, so the page does not move a target. */
/** `quiet`: nothing is shown until something waits, is being checked or was not offered, so a page whose own rows carry
 * their proposals (a strategy's next version on its card) does not also say "None waiting" above them. */
type ActiveForgeBuild = {
  id: string;
  title: string;
  kind: "agent" | "plugin";
  mode: "new" | "improve";
  phase: string;
  busy: boolean;
  revision: number;
  round: number;
  draftName: string;
  summary: string;
  passedCount: number;
  trialCount: number;
  reason: string | null;
  updated: number;
};

const EMPTY_FORGE_BUILDS: { builds: ActiveForgeBuild[] } = { builds: [] };

export function Pending({ kinds, includeForgeKind, exclude, compact = false, quiet = false, title = copy.pending.title, onChange, onError }: { kinds: readonly string[]; includeForgeKind?: "agent" | "plugin"; exclude?: (item: Proposal) => boolean; compact?: boolean; quiet?: boolean; title?: string; onChange(): void; onError(error: unknown): void }) {
  const container = useRef<HTMLDetailsElement>(null);
  const proposals = useLoad(get<{ proposals: Proposal[] }>("/api/proposals?state=draft"), []);
  const forgeBuilds = useLoad(includeForgeKind ? get<{ builds: ActiveForgeBuild[] }>("/api/forge/active") : async () => EMPTY_FORGE_BUILDS, [includeForgeKind]);
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const [busy, setBusy] = useState<string>();
  const [places, setPlaces] = useState<Record<string, string>>({});
  // A member learning proposes may do only what the user grants it: what it asks for, until the user unticks some.
  const [grants, setGrants] = useState<Record<string, string[]>>({});
  const member = (item: Proposal) => item.asset.kind === "agent" && !item.parent && Boolean(item.placement?.nodes.length);
  const asked = (item: Proposal): string[] => item.asset.content.capabilities ?? [];
  const grantOf = (item: Proposal) => grants[item.id] ?? asked(item);
  const skillName = (id: string) => organization.value?.skills.find((skill) => skill.id === id)?.name ?? id;
  const root = organization.value?.root;
  const SUGGESTED = "suggested";
  const suggested = (item: Proposal) => (item.placement?.nodes ?? []).filter((node) => organization.value?.nodes.some((other) => other.id === node));
  const choiceOf = (item: Proposal) => places[item.id] ?? (suggested(item).length ? SUGGESTED : root);
  const placeOf = (item: Proposal): string[] => {
    const choice = choiceOf(item);
    return choice === SUGGESTED ? suggested(item) : choice && organization.value?.nodes.some((node) => node.id === choice) ? [choice] : [];
  };
  const nameOf = (id: string) => organization.value?.nodes.find((node) => node.id === id)?.name ?? id;
  const needsPlacement = (item: Proposal) => SKILL.has(item.asset.kind) && !item.parent;
  const placed = (item: Proposal) => needsPlacement(item) && Boolean(organization.value);
  const all = proposals.value?.proposals ?? [];
  const mine = all.filter((item) => kinds.includes(item.asset.kind) && !exclude?.(item));
  const linkedId = useProposalAnchor(container, proposals.value);
  const requested = all.find((item) => item.id === linkedId);
  const pending = mine.filter((item) => item.standing === "waiting");
  const together = (item: Proposal) => all.filter((other) => other.source === item.source && other.id !== item.id && !item.joint?.members.includes(other.id) && other.source.startsWith("study-") && (other.standing === "waiting" || other.standing === "not_offered"));
  const jointOf = (item: Proposal) => (item.joint ? all.filter((other) => item.joint!.members.includes(other.id)) : []);
  const words = copy.pending;
  const where = (other: Proposal) => (kinds.includes(other.asset.kind) ? "" : SKILL.has(other.asset.kind) ? words.onSkills : other.asset.kind === "organization" ? words.onOrganization : words.onAgent);
  const unoffered = mine.filter((item) => item.standing === "not_offered");
  const preparing = mine.filter((item) => item.standing === "preparing");
  const isStalledPreparing = (item: Proposal): boolean => {
    if (item.reviews.some((r) => !r.passed)) return true;
    const createdMs = item.created > 1e12 ? item.created : item.created * 1000;
    return item.reviews.length === 0 && Date.now() - createdMs > 5 * 60_000;
  };
  const livePreparing = preparing.filter((item) => !isStalledPreparing(item));
  const activeBuilds = (forgeBuilds.value?.builds ?? []).filter((build) => build.kind === includeForgeKind);
  const isBuildLive = (build: ActiveForgeBuild): boolean => build.busy;
  const readyBuilds = activeBuilds.filter((build) => build.phase === "ready");
  const liveBuilds = activeBuilds.filter((build) => build.phase !== "ready" && isBuildLive(build));
  const pausedBuilds = activeBuilds.filter((build) => build.phase !== "ready" && !isBuildLive(build));
  const liveVerifying = livePreparing.length > 0 || liveBuilds.length > 0;

  useEffect(() => {
    if (!liveVerifying) return;
    const timer = setInterval(() => {
      if (document.hidden) return;
      proposals.reload();
      if (includeForgeKind) forgeBuilds.reload();
    }, 2000);
    return () => clearInterval(timer);
  }, [liveVerifying, includeForgeKind]);

  useEffect(() => {
    const sync = (event: Event) => {
      const domain = (event as CustomEvent<{ domain?: string }>).detail?.domain;
      if (domain && !domainAffectedBy("/api/proposals", domain)) return;
      proposals.reload();
      if (includeForgeKind) forgeBuilds.reload();
    };
    window.addEventListener(CHANGED, sync);
    return () => window.removeEventListener(CHANGED, sync);
  }, [includeForgeKind]);

  const blocked = (items: Proposal[]) => {
    if (!items.some(needsPlacement)) return undefined;
    if (!organization.value || organization.error) return words.loadOrganization;
    return items.some((item) => needsPlacement(item) && !placeOf(item).length) ? words.chooseAgent : undefined;
  };
  const decide = async (item: Proposal, approve: boolean, reason?: string) => {
    const others = jointOf(item);
    const unavailable = approve ? blocked([item, ...others]) : undefined;
    if (unavailable) throw new Error(unavailable);
    if (approve && others.length) {
      await request("POST", "/api/proposals/decide-together", { decisions: [item, ...others].map((other) => ({ proposal_id: other.id, mount_on: placed(other) ? placeOf(other) : [], ...(member(other) ? { grant: grantOf(other) } : {}) })) });
      return;
    }
    const place = approve && placed(item) ? placeOf(item) : [];
    await request("POST", `/api/proposals/${item.id}/decide`, { approve, ...(place.length ? { mount_on: place } : {}), ...(approve && member(item) ? { grant: grantOf(item) } : {}), ...(reason ? { reason } : {}) });
  };
  const act = async (id: string, run: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(id);
    onError(undefined);
    try {
      await run();
      proposals.reload();
      if (includeForgeKind) forgeBuilds.reload();
      organization.reload();
      onChange();
    } catch (failure) {
      onError(failure);
    } finally {
      setBusy(undefined);
    }
  };
  const rerunReview = (item: Proposal) => void act(item.id, () => request("POST", `/api/proposals/${encodeURIComponent(item.id)}/review`));
  const canRerunCheck = (item: Proposal): boolean => {
    if (item.standing === "not_offered") return true;
    if (item.standing === "preparing") {
      if (item.reviews.some((r) => !r.passed)) return true;
      const createdMs = item.created > 1e12 ? item.created : item.created * 1000;
      return item.reviews.length === 0 && Date.now() - createdMs > 5 * 60_000;
    }
    return false;
  };
  const card = (item: Proposal, notes?: string[], titled = true) => (
    <Candidate
      key={item.id}
      item={item}
      titled={titled}
      highlighted={linkedId === item.id}
      {...(item.asset.kind === "organization" && organization.value ? { title: organizationTitle(item, organization.value) } : item.asset.kind === "usercard" ? { title: preferenceTitle(item) } : {})}
      {...(notes ? { notes } : {})}
      busy={Boolean(busy)}
      adoptionBlocked={blocked([item, ...jointOf(item)])}
      {...(jointOf(item).length ? { adoptLabel: jointOf(item).length === 1 ? words.adoptBoth : words.adoptAll(jointOf(item).length + 1) } : {})}
      onDecide={(approve, reason) => void act(item.id, () => decide(item, approve, reason))}
      {...(EDITABLE_PROPOSAL_KINDS.has(item.asset.kind)
        ? {
            onEdit: (patch) => act(item.id, () => request("POST", `/api/proposals/${encodeURIComponent(item.id)}/edit`, patch)),
          }
        : {})}
      {...(canRerunCheck(item) ? { onRerunCheck: () => rerunReview(item) } : {})}
      {...(item.joint?.kind === "revision" && jointOf(item).length
        ? {
            // Part of a package (§303): the rest is judged again as a package of its own before it is offered.
            alternative: {
              label: words.leaveOut,
              blocked: undefined,
              onClick: () => void act(item.id, async () => {
                await request("POST", `/api/proposals/${item.id}/split`, { keep: jointOf(item).map((other) => other.id), reason: english(copy).pending.leftOut(item.asset.name) });
              }),
            },
          }
        : together(item).length
          ? {
              alternative: {
                label: words.adoptTogether(together(item).length + 1),
                blocked: blocked([item, ...together(item)]),
                onClick: () => void act(item.id, async () => {
                  const reason = blocked([item, ...together(item)]);
                  if (reason) throw new Error(reason);
                  await request("POST", "/api/proposals/decide-together", {
                    decisions: [item, ...together(item)].map((other) => ({ proposal_id: other.id, mount_on: placed(other) ? placeOf(other) : [], ...(member(other) ? { grant: grantOf(other) } : {}) })),
                  });
                }),
              },
            }
          : {})}
    >
      {item.joint?.kind === "revision" && jointOf(item).length ? (
        <span className="joint-note">
          <Icon name="link" size={12} />
          {words.revisedWith(jointOf(item).map((other) => `${other.asset.name}${where(other)}`).join(list))}
        </span>
      ) : item.joint && jointOf(item).length ? (
        <span className="joint-note">
          <Icon name="link" size={12} />
          {words.pairedWith(jointOf(item)[0]!.asset.kind === "organization" && organization.value ? organizationTitle(jointOf(item)[0]!, organization.value) : jointOf(item)[0]!.asset.name, where(jointOf(item)[0]!))}
        </span>
      ) : null}
      {together(item).length ? (
        <span className="faint" style={{ fontSize: "0.78125rem" }}>
          {words.alongside(together(item).map((other) => `${other.asset.name}${where(other)}`).join(list))}
        </span>
      ) : null}
      {member(item) ? (
        <div className="stack" style={{ gap: 6 }}>
          <span className="faint">
            {words.joins(nameOf(item.placement!.nodes[0]!), item.placement!.mounts?.length ? words.reading(item.placement!.mounts.map(skillName).join(list)) : "", item.placement!.reason.replace(/[.\s]+$/, ""))}
          </span>
          {asked(item).length ? (
            <fieldset className="member-grant">
              <legend className="faint">{words.grant}</legend>
              {asked(item).map((capability) => (
                <label key={capability} className="row" style={{ gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={grantOf(item).includes(capability)}
                    disabled={Boolean(busy)}
                    onChange={(event) => setGrants({ ...grants, [item.id]: event.target.checked ? [...grantOf(item), capability] : grantOf(item).filter((other) => other !== capability) })}
                  />
                  {CAPABILITY[capability] ?? capability}
                </label>
              ))}
            </fieldset>
          ) : null}
        </div>
      ) : null}
      {placed(item) ? (
        <div className="stack" style={{ gap: 4 }}>
          <label className="row faint wrap" style={{ gap: 8 }}>
            {words.putOn}
            <select className="inspector-select" disabled={Boolean(busy) || Boolean(organization.error)} value={choiceOf(item) ?? ""} aria-label={words.placeAria} onChange={(event) => setPlaces({ ...places, [item.id]: event.target.value })}>
              {suggested(item).length ? <option value={SUGGESTED}>{words.suggested(suggested(item).map(nameOf).join(list))}</option> : null}
              {organization.value!.nodes.filter((node) => node.id !== "agent-builder").map((node) => (
                <option key={node.id} value={node.id}>
                  {node.name}
                </option>
              ))}
            </select>
          </label>
          {item.placement?.reason && choiceOf(item) === SUGGESTED ? <span className="faint">{words.whyThere(item.placement.reason)}</span> : null}
          <span className="faint">{placeOf(item).includes(root ?? "") ? words.forAssistant : words.forMounted}</span>
        </div>
      ) : null}
    </Candidate>
  );
  // Auto-open once when waiting proposals or live verifications arrive so users immediately see progress & what evolved.
  const waitingCount = pending.length + readyBuilds.length;
  const verifyingTotal = livePreparing.length + liveBuilds.length;
  const stalledCount = preparing.length - livePreparing.length + pausedBuilds.length;
  const activeCount = waitingCount + verifyingTotal;
  const visibleProposalCount = activeCount + unoffered.length + stalledCount;
  const autoOpened = useRef(false);
  const unofferedRef = useRef<HTMLDetailsElement>(null);
  const unofferedLinked = Boolean(linkedId && unoffered.some((item) => item.id === linkedId));
  useEffect(() => {
    if ((visibleProposalCount > 0 || linkedId) && !autoOpened.current && container.current) {
      autoOpened.current = true;
      container.current.open = true;
    } else if (visibleProposalCount === 0 && !linkedId) {
      autoOpened.current = false;
    }
  }, [visibleProposalCount, linkedId]);
  useEffect(() => {
    if (unofferedRef.current && (unofferedLinked || (pending.length === 0 && unoffered.length > 0))) {
      unofferedRef.current.open = true;
    }
  }, [unofferedLinked, pending.length, unoffered.length]);

  if (quiet && !proposals.error && !linkedId && !waitingCount && !preparing.length && !liveBuilds.length && !pausedBuilds.length && !unoffered.length) return null;
  const status = proposals.error
    ? (proposals.value ? words.refreshUnavailable : words.unavailable)
    : !proposals.value && proposals.loading
      ? words.checking
      : [
          waitingCount ? words.waiting(waitingCount) : "",
          verifyingTotal ? words.verifying(verifyingTotal) : "",
          stalledCount ? words.incomplete(stalledCount) : "",
          unoffered.length ? words.notOffered(unoffered.length) : "",
        ].filter(Boolean).join(" · ") || words.noneWaiting;
  const foldEachPending = compact && waitingCount > 2;
  return (
    <details ref={container} className={`pending-proposals${compact ? " compact" : ""}${waitingCount > 0 ? " has-waiting" : ""}`}>
      <summary><span>{title}</span><span className="faint pending-count" role="status">{status}</span><Icon name="chevron" size={14} /></summary>
      <div className="pending-body">
      {linkedId && proposals.value && !proposals.error && !requested ? <p className="note" role="status">{words.linkedGone}</p> : null}
      {proposals.error ? <div className="stack"><ErrorNote error={proposals.error} />{proposals.value ? <span className="faint">{words.lastLoaded}</span> : null}<button className="button secondary small" onClick={proposals.reload}>{words.retry}</button></div> : null}
      {organization.error && mine.some(needsPlacement) ? <div className="stack"><ErrorNote error={organization.error} /><button className="button secondary small" onClick={organization.reload}>{words.retryPlaces}</button></div> : null}
      <div className="stack" style={{ gap: 18 }}>
        {/* Live Agent Builder builds (ready or verifying in sandbox) */}
        {readyBuilds.map((build) => (
          <div key={`forge:${build.id}`} className="candidate" data-forge-id={build.id}>
            <div className="row between wrap" style={{ gap: 8 }}>
              <span className="list-title">{build.draftName}</span>
              <span className="badge">{build.kind === "plugin" ? (build.mode === "improve" ? words.pluginUpdate : words.newPlugin) : build.mode === "improve" ? words.updatesAgent : words.newAgent}</span>
            </div>
            {build.summary ? <div className="muted">{build.summary}</div> : null}
            <div className="evolution-evidence">
              <div className="evolution-chips">
                <span className="evolution-chip good">
                  <Icon name="check" size={12} />
                  <span>{words.passedTrials(build.passedCount, build.trialCount || build.passedCount)}</span>
                </span>
              </div>
            </div>
            <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
              <button className="button small" disabled={Boolean(busy)} onClick={() => void act(`forge:${build.id}`, () => request("POST", `/api/conversations/${encodeURIComponent(build.id)}/forge/publish`, { revision: build.revision }))}>
                {build.kind === "plugin" ? words.adoptInstall : copy.candidate.adopt}
              </button>
              <a className="button secondary small" {...pageLink({ page: "conversation", params: { id: build.id } })}>
                {words.inspectEdit}
              </a>
              <button className="button quiet small" disabled={Boolean(busy)} onClick={() => void confirmDialog(words.discardConfirm(build.draftName)).then((ok) => { if (ok) void act(`forge:${build.id}`, () => request("POST", `/api/conversations/${encodeURIComponent(build.id)}/forge/cancel`, { revision: build.revision })); })}>
                {words.discard}
              </button>
            </div>
          </div>
        ))}
        {pending.map((item) => foldEachPending ? <details key={item.id} className="candidate-disclosure" data-proposal-id={item.id}><summary>{item.asset.kind === "organization" && organization.value ? organizationTitle(item, organization.value) : item.asset.kind === "usercard" ? preferenceTitle(item) : item.asset.name} <span className="faint">{words.review}</span></summary><div style={{ paddingTop: 12 }}>{card(item, undefined, false)}</div></details> : <div key={item.id} data-proposal-id={item.id}>{card(item)}</div>)}
        {liveBuilds.map((build) => (
          <div key={`forge:${build.id}`} className="candidate" data-forge-id={build.id}>
            <div className="row between wrap" style={{ gap: 8 }}>
              <span className="list-title">{build.draftName}</span>
              <span className="evolution-chip quiet" role="status">
                <Spinner />
                <span>
                  {build.phase === "draft" && build.round > 0
                    ? words.repairing(build.round)
                    : build.phase === "smoke"
                      ? build.trialCount ? words.verifyingTrials(build.trialCount) : words.verifyingSandbox
                      : build.phase === "review"
                        ? words.needsReview
                        : words.drafting}
                </span>
              </span>
            </div>
            {build.summary ? <div className="muted">{build.summary}</div> : null}
            <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
              <a className="link-button" {...pageLink({ page: "conversation", params: { id: build.id } })}>
                {words.openBuilder} <Icon name="open" size={12} />
              </a>
            </div>
          </div>
        ))}
        {pausedBuilds.map((build) => (
          <div key={`forge:${build.id}`} className="candidate" data-forge-id={build.id}>
            <div className="row between wrap" style={{ gap: 8 }}>
              <span className="list-title">{build.draftName}</span>
              <span className="evolution-chip warn" role="status">
                <Icon name="clock" size={12} />
                <span>{words.needsReview}</span>
              </span>
            </div>
            {build.summary ? <div className="muted">{build.summary}</div> : null}
            <div className="row wrap" style={{ gap: 10, alignItems: "center" }}>
              <a className="link-button" {...pageLink({ page: "conversation", params: { id: build.id } })}>
                {words.openBuilder} <Icon name="open" size={12} />
              </a>
              <button
                type="button"
                className="button quiet small"
                disabled={Boolean(busy)}
                onClick={() => void confirmDialog(words.discardConfirm(build.draftName)).then((ok) => { if (ok) void act(`forge:${build.id}`, () => request("POST", `/api/conversations/${encodeURIComponent(build.id)}/forge/cancel`, { revision: build.revision })); })}
              >
                {words.discard}
              </button>
            </div>
          </div>
        ))}
        {preparing.map((item) => {
          const stalled = isStalledPreparing(item);
          return (
            <div key={item.id} className="candidate" data-proposal-id={item.id}>
              <div className="row between wrap" style={{ gap: 8 }}>
                <span className="list-title">{item.asset.name}</span>
                {stalled ? (
                  <span className="evolution-chip warn" role="status">
                    <Icon name="clock" size={12} />
                    <span>{words.checkIncomplete}</span>
                  </span>
                ) : (
                  <span className="evolution-chip quiet" role="status">
                    <Spinner />
                    <span>{words.verifyingSandbox}</span>
                  </span>
                )}
              </div>
              {item.asset.scope ? <div className="muted">{item.asset.scope}</div> : null}
              <div className="row wrap" style={{ gap: 10, alignItems: "center" }}>
                <span className="faint" style={{ fontSize: "0.78125rem" }}>
                  {stalled ? words.unfinished : words.running}
                </span>
                {item.learned_from?.[0]?.user ? (
                  <a className="link-button" style={{ fontSize: "0.78125rem" }} {...pageLink({ page: "conversation", params: { id: item.learned_from[0].conversation } })}>
                    {words.from(item.learned_from[0].title || words.conversation)}
                  </a>
                ) : null}
                {canRerunCheck(item) ? (
                  <button type="button" className="button secondary small" disabled={Boolean(busy)} onClick={() => rerunReview(item)}>
                    {busy === item.id ? words.checking : copy.candidate.rerun}
                  </button>
                ) : null}
              </div>
            </div>
          );
        })}
        {!proposals.error && !proposals.loading && !waitingCount && !preparing.length && !liveBuilds.length && !pausedBuilds.length && !unoffered.length ? <div className="faint">{words.none}</div> : null}
        {!proposals.value && proposals.loading ? <div className="faint">{words.loading}</div> : null}
        {unoffered.length ? (
          <details ref={unofferedRef} className="unoffered" open={unofferedLinked || pending.length === 0 ? true : undefined}>
            <summary className="faint">{words.notOfferedFold(unoffered.length)}</summary>
            <div className="stack" style={{ gap: 18, marginTop: 10 }}>
              {unoffered.map((item) => card(item, notesOf(item)))}
            </div>
          </details>
        ) : null}
      </div>
      </div>
    </details>
  );
}

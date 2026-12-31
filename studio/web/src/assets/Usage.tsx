// What one adopted version did in work since (platform design §30.7 step 5, T6): in how many pieces of work it was
// shown, read or loaded, on which agents, and how the platform judged it did there, with the latest concern kept beside
// earlier good results. A user may try a skill elsewhere after positive observations; transfer is not yet measured.

import { useState } from "react";
import { get, request, type ConversationSummary } from "../api.ts";
import type { Organization } from "../agents/Organization.tsx";
import { ErrorNote, useLoad, when } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { pageLink } from "../router.ts";
import "./usage.css";
import { usageConversations } from "./usageReading.ts";
import { assets } from "../i18n/assets.ts";
import { common } from "../i18n/common.ts";
import { english } from "../i18n/words.ts";
import { localizeAgentName } from "../ui/builtinAgents.ts";

const copy = assets.usage;
const { list } = assets.sep;

type Usage = {
  roots: { loaded: number; listed: number; read: number };
  nodes: string[];
  judged: Record<"effective" | "used_ineffective" | "used_poorly" | "not_selected" | "unknown", number>;
  latest_negative: { verdict: string; reasons: string; at: number } | null;
  observations: { roots: number; judged: number; unjudged: number; unknown: number; meaning: string };
  may_try_elsewhere: boolean;
  recent_roots?: string[];
};

const CONCERN: Record<string, string> = copy.concern;
const times = copy.requests;

export function UsageLine({ id, version, kind, compact = false }: { id: string; version: string; kind: "skill" | "agent" | "organization"; compact?: boolean }) {
  const usage = useLoad(get<Usage>(`/api/assets/${id}/usage?version=${encodeURIComponent(version)}`), [id, version]);
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const conversations = useLoad(get<{ conversations: ConversationSummary[] }>("/api/conversations"), []);
  const [error, setError] = useState<unknown>();
  const [offered, setOffered] = useState(false);
  const [reading, setReading] = useViewState(`usage-reading:${id}:${version}:${kind}`, () => ({ explanation: false, compact: false, all: false }));
  const value = usage.value;
  if (!value) return <div className={compact ? "usage-preview faint" : "faint"} role="status">
    {usage.error ? <><span>{copy.unavailable}</span> <button className="link-button" onClick={usage.reload}>{common.actions.retry}</button></> : copy.loading}
  </div>;
  const name = (node: string) => organization.value?.nodes.find((item) => item.id === node)?.name ?? node;
  const used = kind === "skill" ? value.roots.read : value.roots.loaded;
  const recent = usageConversations(value.recent_roots ?? [], conversations.value?.conversations ?? []);
  const accessAgents = value.nodes.flatMap(node => {
    const found = organization.value?.nodes.find(item => item.id === node && !item.serves);
    return found ? [found] : [];
  });
  const judged = value.judged;
  // How the work went with it, in words a reader follows: "it helped in 2; the platform could not tell in 1".
  const counted = [
    judged.effective ? copy.helpful(times(judged.effective)) : "",
    judged.used_ineffective ? copy.ineffective(times(judged.used_ineffective)) : "",
    judged.used_poorly ? copy.poorly(times(judged.used_poorly)) : "",
    judged.not_selected ? copy.notSelected(times(judged.not_selected)) : "",
    judged.unknown ? copy.unknown(times(judged.unknown)) : "",
  ].filter(Boolean);
  // A possible place to try it, not a claim that its effects transfer to that place.
  const tree = organization.value?.tree.nodes ?? {};
  const above = [...new Set(value.nodes.map((node) => tree[node]?.parent).filter((parent): parent is string => Boolean(parent)))].filter((parent) => {
    const entry = tree[parent];
    return entry && !(entry.mount_all ? !(entry.excluded ?? []).includes(id) : entry.mounts.includes(id));
  });
  const offer = async (parent: string) => {
    setError(undefined);
    try {
      const current = organization.value!;
      const nodes = structuredClone(current.tree.nodes);
      const entry = nodes[parent]!;
      if (entry.mount_all) entry.excluded = (entry.excluded ?? []).filter((item) => item !== id);
      else entry.mounts = [...entry.mounts, id];
      await request("PUT", "/api/organization", { tree: { nodes }, parent_version: current.version, reason: english(assets).usage.tryReason(name(parent), value.nodes.map(name).join(english(assets).sep.list)) });
      setOffered(true);
      organization.reload();
    } catch (failure) {
      setError(failure);
    }
  };
  const detail = (
    <div className="usage-observations stack" data-usage={`${id}@${version}`} style={{ gap: 12 }}>
      {usage.error ? <span className="faint">{copy.stale}</span> : null}
      <div className="usage-heading"><span>{copy.heading}</span><button className="link-button" disabled={usage.loading} onClick={usage.reload}>{usage.loading ? copy.refreshing : usage.error ? copy.retry : copy.refresh}</button></div>
      <div className="usage-reading-grid">
      <div className="usage-access">
      <dl className="usage-metrics" aria-label={copy.metrics}>
        {kind === "skill" ? <>
          <div><dt title={copy.offeredTitle}>{copy.offered}</dt><dd>{value.roots.listed}</dd></div>
          <div><dt title={copy.readTitle}>{copy.read}</dt><dd>{value.roots.read}</dd></div>
        </> : null}
        <div><dt title={copy.loadedTitle}>{copy.loaded}</dt><dd>{value.roots.loaded}</dd></div>
      </dl>
      <details className="more usage-meaning" open={reading.explanation} onToggle={event => setReading(previous => ({ ...previous, explanation: event.currentTarget.open }))}>
        <summary>{copy.meaningTitle}</summary>
        <div className="faint">{kind === "skill" ? copy.meaningSkill : ""}{copy.meaning}</div>
      </details>
      {accessAgents.length ? <div className="usage-agents"><span>{copy.agents}</span><div>{accessAgents.map(agent => <a key={agent.id} {...pageLink({ page: "agent", params: { id: agent.id } })}>{localizeAgentName(agent.id, agent.name)}</a>)}</div>{organization.error ? <span className="faint">{copy.lastAgents}</span> : null}</div> : organization.error && value.nodes.length ? <span className="faint">{copy.agentsUnavailable} <button className="link-button" onClick={organization.reload}>{copy.retryNames}</button></span> : null}
      {recent.length ? <section className="usage-recent" aria-label={copy.recent}>
        <span>{copy.recent}</span>
        <ul>{recent.slice(0, reading.all ? undefined : 5).map(conversation => <li key={conversation.id}><a {...pageLink({ page: "conversation", params: { id: conversation.id } })}>{conversation.title || copy.untitled}</a></li>)}</ul>
        <p className="faint">{copy.recentNote}</p>
        {recent.length > 5 ? <button className="link-button" onClick={() => setReading(previous => ({ ...previous, all: !previous.all }))}>{reading.all ? copy.fewer : copy.all(recent.length)}</button> : null}
        {conversations.error ? <p className="faint">{copy.lastConversations} <button className="link-button" onClick={conversations.reload}>{copy.retryConversations}</button></p> : null}
      </section> : conversations.error && value.recent_roots?.length ? <p className="faint">{copy.recentUnavailable} <button className="link-button" onClick={conversations.reload}>{copy.retryConversations}</button></p> : null}
      </div>
      <div className="usage-outcomes">
      <div className="usage-assessments">
        <span>{copy.assessments}</span>
        {counted.length ? <ul>{counted.map(text => <li key={text}>{text}</li>)}</ul> : <p>{copy.noAssessments}</p>}
        {value.observations?.unjudged ? <p className="faint">{copy.unjudged(times(value.observations.unjudged))}</p> : null}
        <p className="faint">{copy.assessmentsNote}</p>
      </div>
      {value.latest_negative ? (
        <span className="faint">
          {copy.latestConcern(when(value.latest_negative.at, true), CONCERN[value.latest_negative.verdict] ?? value.latest_negative.verdict, value.latest_negative.reasons)}
        </span>
      ) : null}
      {kind === "skill" && value.may_try_elsewhere && above.length && !offered ? (
        <div className="row wrap" style={{ gap: 8 }}>
          <span>
            {copy.helpfulOn(judged.effective, value.nodes.map(name).join(list))}
          </span>
          {above.map((parent) => (
            <button key={parent} className="button secondary small" onClick={() => void offer(parent)}>
              {copy.tryOn(name(parent))}
            </button>
          ))}
        </div>
      ) : null}
      </div>
      </div>
      <ErrorNote error={error} />
    </div>
  );
  return compact ? <details className="more usage-detail usage-preview" open={reading.compact} onToggle={event => setReading(previous => ({ ...previous, compact: event.currentTarget.open }))}>
    <summary>{used === 0 ? copy.compactEmpty : `${kind === "skill" ? copy.readIn(times(used)) : copy.loadedIn(times(used))}${copy.observations}`}{usage.error ? copy.refreshUnavailable : ""}{value.latest_negative ? <span style={{ color: "var(--warn)" }}>{copy.latestShort(CONCERN[value.latest_negative.verdict] ?? value.latest_negative.verdict)}</span> : null}</summary>
    <div style={{ paddingTop: 8 }}>{detail}</div>
  </details> : detail;
}

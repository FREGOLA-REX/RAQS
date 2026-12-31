// One skill as the user reads it, wherever it appears (an agent's workbench, the organization, a plugin, the skills
// list): when it applies, which version is in use and where that came from, its files to open, the agents that mount
// it, and its history. `actions` adds what the place offers, such as mounting it on the agent being edited.

import { type ReactNode, useEffect, useId, useMemo, useRef } from "react";
import { get, request } from "../api.ts";
import type { Organization } from "../agents/Organization.tsx";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Details, ErrorNote, Spinner, useLoad, when } from "../ui/kit.tsx";
import { SKILL, versionToRead } from "./content.ts";
import { SkillFiles } from "./SkillFiles.tsx";
import { type Lineage, LineageContent } from "./Lineage.tsx";
import { UsageLine } from "./Usage.tsx";
import { useViewState } from "../ui/viewState.ts";
import { exportSkill } from "./packages.ts";
import { assets } from "../i18n/assets.ts";
import { common } from "../i18n/common.ts";

const copy = assets.skill;

type Plugin = { id: string; name: string };

/** A skill as the user writes it: what it is called, when to use it, and its SKILL.md. */
export type SkillDraft = { name: string; when: string; method: string };

/** The form a skill is written in, new or edited. References and scripts come in an imported package. */
export function SkillForm({ title, value, busy, saveLabel = copy.save, onChange, onSave, onCancel }: { title: string; value: SkillDraft; busy: boolean; saveLabel?: string; onChange(value: SkillDraft): void; onSave(value: SkillDraft): void; onCancel?(): void }) {
  const { name, when, method } = value;
  const field = useId();
  return (
    <Card title={title}>
      <div className="stack">
        <div className="field">
          <label htmlFor={`${field}-name`}>{copy.name}</label>
          <input id={`${field}-name`} className="input" value={name} onChange={(event) => onChange({ ...value, name: event.target.value })} placeholder={copy.namePlaceholder} />
        </div>
        <div className="field">
          <label htmlFor={`${field}-when`}>{copy.when}</label>
          <input id={`${field}-when`} className="input" value={when} onChange={(event) => onChange({ ...value, when: event.target.value })} placeholder={copy.whenPlaceholder} />
        </div>
        <div className="field">
          <label htmlFor={`${field}-method`}>SKILL.md</label>
          <textarea id={`${field}-method`} className="input" rows={6} value={method} onChange={(event) => onChange({ ...value, method: event.target.value })} placeholder={copy.methodPlaceholder} />
        </div>
        <div className="row">
          <button className="button small" disabled={busy || !name.trim() || !when.trim() || !method.trim()} onClick={() => onSave(value)}>
            {saveLabel}
          </button>
          {onCancel ? <button className="button quiet small" disabled={busy} onClick={onCancel}>{common.actions.cancel}</button> : null}
        </div>
      </div>
    </Card>
  );
}

/** Where a version came from, in the reader's words, with the way to the work behind it when there is one. */
function OriginLine({ lineage, version, plugins }: { lineage: Lineage; version: Lineage["versions"][number]; plugins: Plugin[] }) {
  const origin = version.origin;
  const sources = lineage.sources;
  if (origin.kind === "learning") {
    return (
      <span>
        {copy.learnedFromWork}
        {sources.length
          ? sources.slice(0, 3).map((source, index) => (
              <span key={source.id}>
                {index ? assets.sep.list : copy.firstSource}
                <a className="link-button" {...pageLink(source.kind === "study" ? { page: "study", params: { id: source.ref } } : { page: "conversation", params: { id: source.ref } })}>
                  {source.title || (source.kind === "study" ? copy.aStudy : copy.aConversation)}
                </a>
              </span>
            ))
          : null}
      </span>
    );
  }
  if (origin.kind === "study" && origin.ref) {
    return (
      <span>
        {copy.savedFrom}{" "}
        <a className="link-button" {...pageLink({ page: "study", params: { id: origin.ref! } })}>
          {origin.title || copy.aStudy}
        </a>
      </span>
    );
  }
  if (origin.kind === "plugin") {
    return (
      <span>
        {copy.fromPlugin}{" "}
        <a className="link-button" {...pageLink({ page: "agents", params: { tab: "plugins" } })}>
          {plugins.find((plugin) => plugin.id === origin.ref)?.name ?? copy.aPlugin}
        </a>
      </span>
    );
  }
  const words: Record<string, string> = copy.origin;
  return <span>{words[origin.kind] ?? copy.added}</span>;
}

export function SkillView({ id, actions, compact = false, showTitle = true, showScope = true, retireNote, onChange }: { id: string; actions?: ReactNode; compact?: boolean; showTitle?: boolean; showScope?: boolean; retireNote?: string; onChange?(): void }) {
  const lineage = useLoad(get<Lineage>(`/api/assets/${id}/lineage`), [id]);
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const plugins = useLoad(get<{ plugins: Plugin[] }>("/api/packages/plugins"), []);
  const [reading, setReading] = useViewState<{ history: boolean; chose?: boolean; about: boolean; usage: boolean }>(`skill-reading:${id}`, () => ({ history: false, about: false, usage: false }));
  const usageSection = useRef<HTMLDivElement>(null);
  const usageId = useId();
  // A retired skill opens on its history, where it is restored from; a collapse the reader chose is kept.
  const retired = Boolean(lineage.value && !lineage.value.active);
  useEffect(() => { if (retired) setReading((previous) => previous.history || previous.chose ? previous : { ...previous, history: true }); }, [id, retired, setReading]);
  const [edit, setEdit] = useViewState<{ draft?: SkillDraft; from?: string; saving: boolean; saved?: string; error?: unknown; notice?: string }>(`skill-edit:${id}`, () => ({ saving: false }));
  const [download, setDownload] = useViewState<{ busy: boolean; error?: unknown }>(`skill-export:${id}`, () => ({ busy: false }));
  const lock = useMemo(() => ({ saving: false, downloading: false }), [id]);
  const value = lineage.value;
  useEffect(() => {
    if (edit.saved && value?.versions.some((version) => version.version === edit.saved)) setEdit((previous) => ({ ...previous, saved: undefined }));
  }, [value, edit.saved, setEdit]);
  if (!value) return <div className="skill-loading stack">{lineage.error ? <><ErrorNote error={lineage.error} /><button className="button secondary small" disabled={lineage.loading} onClick={lineage.reload}>{copy.retry}</button></> : <div className="row faint" role="status"><Spinner /> {copy.reading}</div>}</div>;
  if (!SKILL.has(value.kind)) return <div className="stack"><span className="faint">{copy.notSkill}</span>{value.kind === "agent" || value.kind === "strategy" ? <a className="link-button" {...pageLink({ page: value.kind === "agent" ? "agent" : "strategy", params: { id } })}>{copy.open(value.name)}</a> : null}</div>;
  const active = versionToRead(value);
  if (!active) return <div className="faint">{copy.noVersion}</div>;
  const number = value.versions.findIndex((version) => version.version === active.version) + 1;
  const first = value.versions[0]!;
  const saveEdit = async (draft: SkillDraft) => {
    if (edit.saving || lock.saving || !edit.from) return;
    lock.saving = true;
    setEdit((previous) => ({ ...previous, saving: true, error: undefined, notice: undefined }));
    try {
      const receipt = await request<{ asset_id: string; version: string }>("PUT", `/api/packages/skills/${encodeURIComponent(id)}`, { name: draft.name, description: draft.when, instructions: draft.method, version: edit.from });
      if (receipt.asset_id !== id || typeof receipt.version !== "string" || !receipt.version) throw new Error(copy.unconfirmed);
      setEdit((previous) => {
        const same = previous.draft?.name === draft.name && previous.draft.when === draft.when && previous.draft.method === draft.method;
        return { ...previous, draft: same ? undefined : previous.draft, from: same ? undefined : receipt.version, saving: false, saved: receipt.version, notice: same ? copy.saved : copy.savedOlder };
      });
      lineage.reload();
      onChange?.();
    } catch (error) { setEdit((previous) => ({ ...previous, saving: false, error })); }
    finally { lock.saving = false; }
  };
  const exportPackage = async () => {
    if (download.busy || lock.downloading) return;
    lock.downloading = true;
    setDownload({ busy: true });
    try { await exportSkill(id); setDownload({ busy: false }); }
    catch (error) { setDownload({ busy: false, error }); }
    finally { lock.downloading = false; }
  };
  const tree = organization.value?.tree.nodes ?? {};
  const mountedOn = (organization.value?.nodes ?? []).filter((node) => {
    if (node.serves) return false;
    const entry = tree[node.id];
    return entry ? (entry.mount_all ? !(entry.excluded ?? []).includes(id) : entry.mounts.includes(id)) : false;
  });
  return <div className={`skill-view${compact ? " skill-compact" : ""}`} data-skill={id}>
    {lineage.error ? <div className="note"><span>{copy.stale}</span><ErrorNote error={lineage.error} /><button className="button secondary small" disabled={lineage.loading} onClick={lineage.reload}>{copy.retry}</button></div> : null}
    {edit.notice ? <div className="note" role="status">{edit.notice}{edit.saved ? copy.untilRead : ""}</div> : null}
    <ErrorNote error={edit.error} /><ErrorNote error={download.error} />
    <header className="skill-detail-header">
      <div className="skill-detail-heading">{showTitle ? <h2>{active.asset.name}</h2> : null}{showScope ? <p>{active.asset.scope}</p> : null}<span className="faint">{value.active ? copy.inUse(number) : copy.retiredVersion(number)}</span></div>
      <div className="skill-detail-actions">{value.active && !compact && !edit.draft ? <button className="button secondary small" onClick={() => setEdit({ draft: { name: active.asset.name, when: active.asset.scope, method: String(active.asset.content.instructions ?? "") }, from: active.version, saving: false })}><Icon name="pencil" size={14} /> {copy.edit}</button> : null}{value.active && !compact ? <button className="button secondary small" disabled={download.busy} onClick={() => void exportPackage()}><Icon name="download" size={14} /> {download.busy ? copy.exporting : copy.export}</button> : null}{value.active ? actions : null}{compact ? <a className="link-button skill-full-link" {...pageLink({ page: "agents", params: { tab: "skills", skill: id } })}>{copy.fullDetails} <Icon name="open" size={12} /></a> : null}</div>
    </header>
    <div className="skill-detail-layout">
      <div className="skill-main">
        {edit.draft ? <div className="stack"><div className="note skill-edit-scope">{copy.preserved}</div><SkillForm title={copy.edit} value={edit.draft} busy={edit.saving} saveLabel={edit.saving ? common.actions.saving : copy.saveVersion} onChange={(draft) => setEdit((previous) => ({ ...previous, draft }))} onSave={saveEdit} onCancel={() => setEdit({ saving: false })} /></div> : <SkillFiles identity={`${id}:${active.version}`} readingKey={id} content={active.asset.content} title={active.asset.name} compact={compact} />}
      </div>
      <aside className="skill-context" aria-label={copy.details}>
        <section><h3>{copy.mountedOn}</h3>{!value.active ? <p className="faint">{copy.retiredNote}</p> : !organization.value ? <p className="faint">{organization.error ? <>{copy.mountsUnavailable} <button className="link-button" onClick={organization.reload}>{copy.retryMounts}</button></> : copy.readingMounts}</p> : mountedOn.length ? <ul>{mountedOn.map((node) => <li key={node.id}><a {...pageLink({ page: "agent", params: { id: node.id } })}><Icon name="person" size={13} />{node.name}<Icon name="open" size={11} /></a></li>)}</ul> : <p className="faint">{copy.notMounted}</p>}{organization.value && organization.error ? <p className="faint">{copy.lastMounts} <button className="link-button" onClick={organization.reload}>{copy.retryMounts}</button></p> : null}{value.active && !compact ? <a className="link-button skill-manage-mounts" {...pageLink({ page: "agents", params: {} }, false, `mount-skill:${id}`)}>{copy.manageMounts} <Icon name="open" size={12} /></a> : null}</section>
        <Details title={copy.versionOrigin} open={reading.about} onOpenChange={(about) => setReading((previous) => ({ ...previous, about }))}><div className="stack faint"><span>{when(active.created, true)}</span><OriginLine lineage={value} version={active} plugins={plugins.value?.plugins ?? []} />{first.version !== active.version ? <span>{copy.firstVersion} <OriginLine lineage={value} version={first} plugins={plugins.value?.plugins ?? []} /></span> : null}</div></Details>
        {value.active ? <button className="link-button skill-usage-link" aria-controls={usageId} aria-expanded={reading.usage} onClick={() => {
          setReading(previous => ({ ...previous, usage: true }));
          requestAnimationFrame(() => {
            usageSection.current?.querySelector<HTMLElement>("summary")?.focus({ preventScroll: true });
            usageSection.current?.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth" });
          });
        }}>{copy.viewUsage} <Icon name="chevron" size={12} /></button> : null}
      </aside>
    </div>
    {value.active ? <div className="skill-usage-section" ref={usageSection} id={usageId}><Details title={copy.usage} open={reading.usage} onOpenChange={usage => setReading(previous => ({ ...previous, usage }))}><UsageLine id={id} version={active.version} kind="skill" /></Details></div> : null}
    {compact ? null : <Details title={assets.lineage.versionHistory} open={reading.history} onOpenChange={(history) => setReading((previous) => ({ ...previous, history, chose: true }))}><LineageContent key={id} id={id} lineage={lineage} retireNote={retireNote} onChange={() => onChange?.()} /></Details>}
  </div>;
}

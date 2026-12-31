// What the user works with besides their research: agents, the skills agents use, and the connectors data comes
// from. Agents and skills are adopted exact versions with their history; a candidate improvement waits for the
// user's decision. Returning to an earlier version or retiring changes new work only; running work keeps its own.

import { useEffect, useRef, useState } from "react";
import { call, get, patchQuery, request } from "../api.ts";
import { Learning } from "../agents/Learning.tsx";
import { Memory } from "../agents/Memory.tsx";
import { type Organization, OrgChart, PluginUsers } from "../agents/Organization.tsx";
import { type PackageFile, save, skillFile, upload } from "../assets/packages.ts";
import { Pending } from "../assets/Assets.tsx";
import { Connectors } from "../agents/Connectors.tsx";
import { type SkillDraft, SkillForm, SkillView } from "../assets/SkillView.tsx";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Empty, ErrorNote, Page, PageNav, SearchField, Spinner, useLoad } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { CopyText } from "../ui/CopyText.tsx";
import { installedPluginQuery, pluginContentsLabel, PluginConnectorDetails, PluginPreviewContent, type PluginItem, type PluginPreview, usePluginView } from "../agents/PluginPreview.tsx";
import { MethodView } from "../assets/MethodView.tsx";
import { ConversationOpeningFeedback, type ConversationStartPath, useNewConversation } from "../ui/NewConversation.tsx";
import { SKILL_KINDS } from "../../../src/shared/asset-kinds.ts";
import { SkeletonCards, SkeletonRows } from "../ui/Skeleton.tsx";
import { agents as copy } from "../i18n/agents.ts";
import { common } from "../i18n/common.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { locale } from "../i18n/locale.ts";
import { wave3 } from "../i18n/wave3.ts";
import { localizeAgentName } from "../ui/builtinAgents.ts";

type AgentItem = { id: string; name: string; summary: string; owns: string[]; capabilities: string[]; version: string };
type Tab = "agents" | "skills" | "memory" | "plugins" | "connectors" | "learning";

const TABS: { tab: Tab; label: string }[] = [
  { tab: "agents", label: copy.page.tabs.agents },
  { tab: "skills", label: copy.page.tabs.skills },
  { tab: "memory", label: copy.page.tabs.memory },
  { tab: "plugins", label: copy.page.tabs.plugins },
  { tab: "connectors", label: copy.page.tabs.connectors },
  { tab: "learning", label: copy.page.tabs.learning },
];

export function Agents({ tab = "agents", skill, onConversations }: { tab?: string; skill?: string; onConversations(): void }) {
  const current: Tab = TABS.some((item) => item.tab === tab) ? (tab as Tab) : "agents";
  const [error, setError] = useState<unknown>();
  const opening = useNewConversation("agents", onConversations);
  const open = (path: ConversationStartPath, body: Record<string, unknown>) => opening.start(path, body, path === "/api/forge" ? copy.page.openingBuilder : copy.page.creatingConversation);
  return (
    <Page
      wide
      title={common.pages.agents}
      documentTitle={current === "agents" ? common.pages.agents : copy.page.documentTitle(TABS.find((item) => item.tab === current)!.label)}
      actions={
        current === "agents" ? (
          <button className="button" disabled={opening.busy} onClick={() => void open("/api/forge", {})}>
            <Icon name="plus" size={15} />
            {copy.page.newAgent}
          </button>
        ) : current === "plugins" ? (
          <button className="button" disabled={opening.busy} onClick={() => void open("/api/forge", { kind: "plugin" })}>
            <Icon name="plus" size={15} />
            {copy.page.newPlugin}
          </button>
        ) : null
      }
    >
      <PageNav<Tab> label={copy.page.sections} value={current} options={TABS.map(({ tab, label }) => ({ value: tab, label, target: { page: "agents", params: tab === "agents" ? {} as Record<string, string> : { tab } } }))} />
      <ErrorNote error={error} />
      <ConversationOpeningFeedback opening={opening} />
      {current === "agents" ? <AgentList open={open} starting={opening.busy} onError={setError} /> : null}
      {current === "skills" ? <Skills opened={skill} /> : null}
      {current === "memory" ? <Memory /> : null}
      {current === "plugins" ? <Plugins /> : null}
      {current === "connectors" ? <Connectors /> : null}
      {current === "learning" ? <Learning /> : null}
    </Page>
  );
}

function AgentList({ open, starting, onError }: { open(path: ConversationStartPath, body: Record<string, unknown>): void; starting: boolean; onError(error: unknown): void }) {
  const roster = useLoad(get<{ agents: AgentItem[] }>("/api/agents"), []);
  const agents = roster.value?.agents ?? [];
  return (
    <>
      {roster.error ? <div className="stack"><ErrorNote error={roster.error} /><div className="row"><span className="faint">{roster.value ? copy.page.lastAgents : copy.page.agentsUnreadable}</span><button className="button secondary small" disabled={roster.loading} onClick={roster.reload}>{roster.loading ? common.actions.retrying : copy.page.retryAgents}</button></div></div> : null}
      <Pending kinds={["agent", "playbook", "memory_entry", "organization", "usercard"]} includeForgeKind="agent" compact onChange={roster.reload} onError={onError} />
      {roster.value ? (
        <OrgChart starting={starting} onStart={(node) => open("/api/conversations", node.built_in ? {} : { title: node.name, agent: node.id })} onError={onError} />
      ) : (
        roster.loading ? <SkeletonCards label={copy.page.readingAgents} count={2} /> : null
      )}
      {!roster.error && roster.value && agents.length === 0 ? <div className="faint" style={{ marginTop: 12 }}>{copy.page.useNewAgent}</div> : null}
    </>
  );
}

const emptySkill = (): SkillDraft => ({ name: "", when: "", method: "" });

function Skills({ opened }: { opened?: string }) {
  const overview = useLoad(call<{ assets: { id: string; name: string; scope: string; kind: string }[] }>("workspace.overview"), []);
  const [query, setQuery] = useViewState("skill-catalog-search", () => "");
  const [view, setView] = useViewState<{ writing: boolean; form: SkillDraft; pending?: string; error?: unknown; notice?: string }>("skill-page", () => ({ writing: false, form: emptySkill() }));
  const { writing } = view;
  const busy = Boolean(view.pending);
  const onError = (error: unknown) => setView((previous) => ({ ...previous, error }));
  const picker = useRef<HTMLInputElement>(null);
  const skills = (overview.value?.assets ?? []).filter((asset) => (SKILL_KINDS as readonly string[]).includes(asset.kind));
  const visible = skills.filter((asset) => `${asset.name} ${asset.scope}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const send = async (prepare: () => Promise<{ filename: string; data: string }>, submitted?: SkillDraft) => {
    if (busy) return;
    setView((previous) => ({ ...previous, pending: submitted ? copy.skills.saving(submitted.name) : copy.skills.importing, error: undefined, notice: undefined }));
    try {
      const file = await prepare();
      const adopted = await request<{ asset_id: string; name: string }>("POST", "/api/packages/skills", file);
      overview.reload();
      setView((previous) => {
        const consumed = submitted && previous.form.name === submitted.name && previous.form.when === submitted.when && previous.form.method === submitted.method;
        return consumed ? { ...previous, form: emptySkill(), writing: false, notice: copy.skills.saved(adopted.name) } : { ...previous, notice: submitted ? copy.skills.submittedSaved(adopted.name) : copy.skills.imported(adopted.name) };
      });
    } catch (failure) {
      onError(failure);
    } finally {
      setView((previous) => ({ ...previous, pending: undefined }));
    }
  };
  if (opened) return <div className="skill-detail-page">
    <a className="link-button skill-back" {...pageLink({ page: "agents", params: { tab: "skills" } })}><span aria-hidden="true">←</span> {copy.skills.back}</a>
    <SkillView key={opened} id={opened} retireNote={copy.skills.retireNote} onChange={overview.reload} />
  </div>;
  return (
    <>
      <ErrorNote error={overview.error} />
      <ErrorNote error={view.error} />
      {overview.error ? <div className="row"><span className="faint">{overview.value ? copy.skills.last : copy.skills.unreadable}</span><button className="button secondary small" disabled={overview.loading} onClick={overview.reload}>{overview.loading ? common.actions.retrying : copy.skills.retry}</button></div> : null}
      {view.pending || view.notice ? <div className="faint" role="status">{view.pending ?? view.notice}</div> : null}
      <div className="row capability-actions">
        <button className="button secondary small" disabled={busy} onClick={() => picker.current?.click()}>
          <Icon name="upload" size={14} />
          {copy.skills.import}
        </button>
        <button className="button secondary small" aria-expanded={writing} onClick={() => setView((previous) => ({ ...previous, writing: !previous.writing }))}>
          <Icon name="plus" size={14} />
          {writing ? copy.skills.hideDraft : copy.skills.newSkill}
        </button>
        <span className="faint">{copy.skills.formats}</span>
        <input ref={picker} type="file" accept=".md,.zip" hidden onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (file) await send(() => upload(file));
        }} />
      </div>
      {writing ? <SkillForm title={copy.skills.newSkill} busy={busy} value={view.form} onChange={(form) => setView((previous) => ({ ...previous, form }))} onSave={(submitted) => send(async () => skillFile(submitted.name, submitted.when, submitted.method), submitted)} /> : null}
      <Pending kinds={SKILL_KINDS} onChange={overview.reload} onError={onError} />
      {overview.value ? (
        <div className="skill-catalog">
          <div className="skill-catalog-search"><SearchField className="memory-search" label={copy.skills.search} placeholder={copy.skills.searchPlaceholder} value={query} onChange={setQuery} /><span className="faint" role="status">{copy.shared.skills(visible.length)}</span></div>
          {skills.length ? <div className="skill-catalog-grid">{visible.map((asset) => <a key={asset.id} className="skill-catalog-card" {...pageLink({ page: "agents", params: { tab: "skills", skill: asset.id } })}>
            <span className="skill-catalog-icon"><Icon name="book" size={20} /></span>
            <span className="skill-catalog-name">{asset.name}</span>
            <span className="skill-catalog-description">{asset.scope}</span>
            <span className="skill-catalog-entry">{copy.skills.read} <Icon name="chevron" size={14} /></span>
          </a>)}</div> : <Empty title={copy.skills.none}>{copy.skills.noneHint}</Empty>}
          {skills.length && !visible.length ? <Empty title={copy.skills.noMatch}><button className="button quiet small" onClick={() => setQuery("")}>{copy.skills.clearSearch}</button></Empty> : null}
        </div>
      ) : (
        overview.loading ? <SkeletonRows label={copy.skills.reading} count={4} /> : null
      )}

    </>
  );
}

type PreparedPlugin = { file: { filename: string; data: string }; preview: PluginPreview; reading: string };

// Acknowledgements name the package's exact included items, independently of their response ordering.
const samePluginItems = (expected: { id: string }[], actual: { id: string }[]) => Array.isArray(actual) && actual.every((item) => typeof item?.id === "string") && JSON.stringify(expected.map((item) => item.id).sort()) === JSON.stringify(actual.map((item) => item.id).sort());

/** Plugins: local packages of agents, skills, connector mounts and example questions; no online market. */
function Plugins() {
  const changing = useNewConversation("plugin-change", () => undefined);
  const pluginQuery = installedPluginQuery;
  const installed = useLoad(pluginQuery, []);
  const organization = useLoad(get<Organization>("/api/organization"), []);
  const metadata = useLoad(call<{ assets: { id: string; name: string }[] }>("workspace.overview"), []);
  const [picked, setPicked] = useViewState<PreparedPlugin | undefined>("plugin-import-preview", () => undefined);
  const [previewing, setPreviewing] = useState<string>();
  // The settings the package's MCP servers ask for, given at installation and kept by Studio, never shown again.
  const [settings, setSettings] = useState<Record<string, string>>({});
  const [conflictResolution, setConflictResolution] = useState<Record<string, "keep" | "replace">>({});
  const [pluginVersions, setPluginVersions] = useState<Record<string, { active: string | null; versions: { version: string; created: number; active: boolean }[] }>>({});
  const methodsList = useLoad(get<{ methods: { id: string; name: string; scope?: string; version?: string }[] }>("/api/methods"), []);
  const previewAttempt = useRef<AbortController | undefined>(undefined);
  const operation = useRef(false);
  const [view, setView] = usePluginView();
  const { pending, exporting, opened, item: openedItem } = view;
  const busy = Boolean(pending);
  const onError = (error: unknown) => setView((previous) => ({ ...previous, error }));
  const setExporting = (exporting: boolean) => setView((previous) => ({ ...previous, exporting }));
  const setOpened = (opened: string | undefined) => setView((previous) => ({ ...previous, opened }));
  const setItem = (item: string | undefined) => setView((previous) => ({ ...previous, item }));
  const picker = useRef<HTMLInputElement>(null);
  const cancelPreview = () => {
    previewAttempt.current?.abort();
    previewAttempt.current = undefined;
    setPreviewing(undefined);
    setPicked(undefined);
    setSettings({});
  };
  useEffect(() => () => { previewAttempt.current?.abort(); previewAttempt.current = undefined; }, []);
  const names = new Map([...(metadata.value?.assets ?? []).map((asset) => [asset.id, asset.name] as const), ...(organization.value?.nodes ?? []).map((node) => [node.id, node.name] as const), ...(organization.value?.skills ?? []).map((skill) => [skill.id, skill.name] as const), ...(organization.value?.connectors ?? []).map((connector) => [connector.id, connector.name] as const)]);
  const nameOf = (id: string) => names.get(id) ?? picked?.preview.agents.find((agent) => agent.id === id)?.name ?? picked?.preview.skills.find((skill) => skill.id === id)?.name ?? picked?.preview.methods?.find((method) => method.id === id)?.name ?? picked?.preview.mcp?.find((connector) => connector.id === id)?.server;
  const readingNames = organization.loading || metadata.loading || (!organization.value && !organization.error) || (!metadata.value && !metadata.error);
  const label = (id: string) => nameOf(id) ?? (readingNames ? copy.plugins.readingName : copy.plugins.nameUnavailable);
  const unresolved = picked ? [...new Set([
    ...Object.entries(picked.preview.mounts).flatMap(([node, skills]) => [node, ...skills]),
    ...Object.entries(picked.preview.connectors).flatMap(([node, connectors]) => [node, ...connectors]),
    ...picked.preview.replaces,
  ])].filter((id) => !nameOf(id)) : [];
  const act = async (pending: string, work: () => Promise<string>) => {
    if (busy || operation.current) return;
    operation.current = true;
    setView((previous) => ({ ...previous, pending, error: undefined, notice: undefined }));
    try {
      const notice = await work();
      setView((previous) => ({ ...previous, notice }));
      installed.reload();
      organization.reload();
    } catch (failure) {
      onError(failure);
    } finally {
      operation.current = false;
      setView((previous) => ({ ...previous, pending: undefined }));
    }
  };
  const installPrepared = () => {
    if (!picked) return;
    const submitted = picked;
    const resolutionEntries = Object.entries(conflictResolution);
    return act(copy.plugins.installing(submitted.preview.name), async () => {
      const confirmed = await request<PluginPreview>("POST", "/api/packages/plugins", {
        ...submitted.file,
        config: settings,
        ...(resolutionEntries.length ? { resolution: Object.fromEntries(resolutionEntries) } : {}),
      });
      if (confirmed.id !== submitted.preview.id || !samePluginItems(submitted.preview.agents, confirmed.agents) || !samePluginItems(submitted.preview.skills, confirmed.skills) || !samePluginItems(submitted.preview.methods ?? [], confirmed.methods ?? []) || !samePluginItems(submitted.preview.mcp ?? [], confirmed.mcp ?? [])) throw new Error(copy.plugins.notConfirmed);
      setSettings({});
      setConflictResolution({});
      const row: PluginItem = { id: confirmed.id, name: confirmed.name, description: confirmed.description ?? "", version: confirmed.version ?? null, agents: confirmed.agents.map((agent) => agent.id), skills: confirmed.skills.map((skill) => skill.id), methods: confirmed.methods?.map((method) => method.id) ?? [], mcp: confirmed.mcp ?? [], examples: confirmed.examples ?? [] };
      patchQuery(pluginQuery, (current) => ({ plugins: current.plugins.some((plugin) => plugin.id === row.id) ? current.plugins.map((plugin) => plugin.id === row.id ? row : plugin) : [...current.plugins, row] }));
      setPicked((current) => current?.reading === submitted.reading ? undefined : current);
      return copy.plugins.installed(confirmed.name);
    });
  };
  const loadVersions = async (pluginId: string) => {
    try {
      const history = await request<{ active: string | null; versions: { version: string; created: number; active: boolean }[] }>(
        "GET",
        `/api/packages/plugins/${encodeURIComponent(pluginId)}/versions`,
      );
      setPluginVersions((prev) => ({ ...prev, [pluginId]: history }));
    } catch (failure) {
      onError(failure);
    }
  };
  const downloadPluginZip = (plugin: PluginItem) =>
    act(locale === "zh" ? `正在下载 ${plugin.name}…` : `Downloading ${plugin.name}…`, async () => {
      const ref = plugin.version ? `${plugin.id}@${plugin.version}` : plugin.id;
      const file = await request<PackageFile>("GET", `/api/packages/plugins/${encodeURIComponent(ref)}/download`);
      save(file);
      return locale === "zh" ? `已下载 ${file.filename}` : `Downloaded ${file.filename}`;
    });
  const exportCurrentPlugin = (plugin: PluginItem) =>
    act(locale === "zh" ? `正在导出 ${plugin.name} 当前版本…` : `Exporting current ${plugin.name}…`, async () => {
      const file = await request<PackageFile>("GET", `/api/packages/plugins/${encodeURIComponent(plugin.id)}/current-export`);
      save(file);
      return locale === "zh" ? `已导出 ${file.filename}` : `Exported ${file.filename}`;
    });
  const publishPlugin = (plugin: PluginItem) =>
    act(locale === "zh" ? `正在发布 ${plugin.name}…` : `Publishing ${plugin.name}…`, async () => {
      await request("POST", `/api/packages/plugins/${encodeURIComponent(plugin.id)}/publish`, { reason: "Published from Plugins UI" });
      return locale === "zh" ? `已发布 ${plugin.name} 新版本` : `Published ${plugin.name}`;
    });
  const rollbackPlugin = (plugin: PluginItem, version: string) =>
    act(locale === "zh" ? `正在回滚 ${plugin.name}…` : `Rolling back ${plugin.name}…`, async () => {
      await request("GET", `/api/packages/plugins/${encodeURIComponent(plugin.id)}/rollback/${encodeURIComponent(version)}`).catch(() => undefined);
      await request("POST", `/api/packages/plugins/${encodeURIComponent(plugin.id)}/rollback`, { version, reason: "Rolled back from Plugins UI" });
      await loadVersions(plugin.id);
      return locale === "zh" ? `已回滚 ${plugin.name} 至 ${version.slice(0, 12)}` : `Rolled back ${plugin.name} to ${version.slice(0, 12)}`;
    });
  const affectedAgents = picked ? (organization.value?.nodes ?? []).filter((node) => !node.serves && node.mounts.some((skill) => picked.preview.replaces.includes(skill.id))) : [];
  return (
    <>
      <ErrorNote error={installed.error} />
      {view.error ? <div className="stack"><ErrorNote error={view.error} /><button className="button secondary small" disabled={busy || installed.loading} onClick={() => { installed.reload(); organization.reload(); }}>{copy.plugins.refresh}</button></div> : null}
      {pending || view.notice ? <div className="faint" role="status">{pending ?? view.notice}</div> : null}
      <ErrorNote error={organization.error} />
      {metadata.error ? <div className="row wrap"><span className="faint">{copy.plugins.namesStale}</span><button className="button secondary small" disabled={metadata.loading} onClick={metadata.reload}>{metadata.loading ? common.actions.retrying : copy.plugins.retryNames}</button></div> : null}
      {installed.error ? <div className="row"><span className="faint">{installed.value ? copy.plugins.last : copy.plugins.unreadable}</span><button className="button secondary small" disabled={installed.loading} onClick={installed.reload}>{installed.loading ? common.actions.retrying : copy.plugins.retry}</button></div> : null}
      {organization.error ? <button className="button secondary small" disabled={organization.loading} onClick={organization.reload}>{organization.loading ? common.actions.retrying : copy.shared.retryOrganization}</button> : null}
      <div className="row capability-actions">
        <button className="button secondary small" disabled={busy} onClick={() => picker.current?.click()}>
          <Icon name="upload" size={14} />
          {copy.plugins.import}
        </button>
        <button className="button secondary small" aria-expanded={exporting} disabled={busy} onClick={() => setExporting(!exporting)}>
          <Icon name="download" size={14} />
          {copy.plugins.export}
        </button>
        <span className="faint">{copy.plugins.previewFirst}</span>
        <input ref={picker} type="file" accept=".zip" hidden onChange={async (event) => {
          const file = event.target.files?.[0];
          event.target.value = "";
          if (!file) return;
          cancelPreview();
          const attempt = new AbortController();
          previewAttempt.current = attempt;
          setPreviewing(file.name);
          onError(undefined);
          try {
            const read = await upload(file);
            if (attempt.signal.aborted) return;
            const preview = await request<PluginPreview>("POST", "/api/packages/plugins/preview", read, attempt.signal);
            if (!preview || typeof preview.id !== "string" || !preview.id || !Array.isArray(preview.agents) || !Array.isArray(preview.skills)) throw new Error(copy.plugins.incomplete);
            if (previewAttempt.current === attempt && !attempt.signal.aborted) setPicked({ file: read, preview, reading: crypto.randomUUID() });
          } catch (failure) {
            if (previewAttempt.current === attempt && !attempt.signal.aborted) onError(failure);
          } finally {
            if (previewAttempt.current === attempt) {
              previewAttempt.current = undefined;
              setPreviewing(undefined);
            }
          }
        }} />
      </div>
      {previewing ? <div className="row" style={{ marginBottom: 12 }}><span className="row faint" role="status"><Spinner />{copy.plugins.preparing(previewing)}</span><button className="button quiet small" onClick={cancelPreview}>{copy.plugins.cancelPreview}</button></div> : null}
      {picked ? (
        <Card title={copy.plugins.review(picked.preview.name)} className="plugin-import-preview" actions={<div className="row"><button className="button quiet small" disabled={busy} onClick={cancelPreview}>{common.actions.cancel}</button><button className="button small" disabled={busy || unresolved.length > 0 || Boolean(organization.error) || Object.entries(picked.preview.user_config ?? {}).some(([key, spec]) => spec.required && !settings[key]?.trim())} onClick={() => void installPrepared()}>{pending === copy.plugins.installing(picked.preview.name) ? copy.plugins.installingShort : copy.plugins.install}</button></div>}>
          <div className="stack" style={{ gap: 8 }}>
            {picked.preview.description ? <div className="muted">{picked.preview.description}</div> : null}
            {unresolved.length ? <div className="row faint" role="status">
              {organization.loading ? <><Spinner />{copy.plugins.readingReferences}</> : <>{copy.plugins.unavailable}<button className="link-button" onClick={organization.reload}>{copy.plugins.refreshReferences}</button></>}
            </div> : null}
            <div className="row wrap plugin-preview-summary"><span className="badge">{copy.plugins.previewOnly}</span><span className="faint">{pluginContentsLabel(picked.preview)}</span></div>
            {picked.preview.not_installed?.length ? <div className="note">{copy.plugins.notInstalled(picked.preview.not_installed.map((item) => copy.plugins.notInstalledItem(item.part, item.why)).join(copy.shared.semicolon))}</div> : null}
            {picked.preview.mcp?.length ? <p className="note">{copy.plugins.includesConnectors}</p> : null}
            {Object.keys(picked.preview.user_config ?? {}).length ? <p className="faint">{copy.plugins.settingsNote}</p> : null}
            {Object.entries(picked.preview.user_config ?? {}).map(([key, spec]) => (
              <div key={key} className="field">
                <label htmlFor={`plugin-setting-${key}`}>{copy.plugins.setting(spec.description, Boolean(spec.required))}</label>
                <input id={`plugin-setting-${key}`} className="input" type={spec.sensitive ? "password" : "text"} autoComplete="off" required={spec.required} disabled={busy} value={settings[key] ?? ""} onChange={(event) => setSettings((current) => ({ ...current, [key]: event.target.value }))} />
              </div>
            ))}
            {Object.entries(picked.preview.mounts).map(([node, skills]) => (
              <div key={node} className="faint">{copy.plugins.willMount(label(node), skills.map(label).join(copy.shared.comma))}</div>
            ))}
            {Object.entries(picked.preview.connectors).map(([node, keys]) => (
              <div key={node} className="faint">{copy.plugins.willConnect(label(node), keys.map(label).join(copy.shared.comma))}</div>
            ))}
            {picked.preview.replaces.length ? (
              <div className="note plugin-existing-items stack" style={{ gap: 6 }} data-plugin-conflict-ui="true">
                <div>
                  {copy.plugins.alreadyInWorkspace(picked.preview.replaces.map(label).join(copy.shared.comma))}
                  {affectedAgents.length ? <span className="plugin-affected-agents">{copy.plugins.sharedMountedOn(affectedAgents.map((agent) => localizeAgentName(agent.id, agent.name)).join(copy.shared.comma))}</span> : null}
                </div>
                <div className="stack" style={{ gap: 4 }}>
                  <span className="faint" style={{ fontSize: "0.75rem" }}>
                    {wave3.agents.conflictAdjudication}
                  </span>
                  {picked.preview.replaces.map((compId) => (
                    <label key={compId} className="row between wrap" style={{ gap: 8, fontSize: "0.78125rem" }}>
                      <span>{label(compId)}</span>
                      <select
                        className="input"
                        value={conflictResolution[compId] ?? "replace"}
                        onChange={(e) => setConflictResolution((prev) => ({ ...prev, [compId]: e.target.value as "keep" | "replace" }))}
                      >
                        <option value="replace">{wave3.agents.replaceWithPackage}</option>
                        <option value="keep">{wave3.agents.keepExistingLocal}</option>
                      </select>
                    </label>
                  ))}
                </div>
              </div>
            ) : null}
            <PluginPreviewContent key={picked.reading} preview={picked.preview} identity={picked.reading} />
          </div>
        </Card>
      ) : null}
      {exporting && organization.value ? <ExportPlugin organization={organization.value} mcpIds={new Set((installed.value?.plugins ?? []).flatMap((plugin) => plugin.mcp?.map((connector) => connector.id) ?? []))} busy={busy || Boolean(organization.error) || Boolean(installed.error) || !installed.value} onExport={(name, description, agents, skills) => act(copy.plugins.preparing(name), async () => {
        const file = await request<PackageFile>("POST", "/api/packages/plugins/export", { name, ...(description ? { description } : {}), agents, skills });
        save(file);
        return copy.plugins.prepared(file.filename);
      })} /> : null}
      <Pending kinds={["plugin"]} includeForgeKind="plugin" quiet onChange={() => { installed.reload(); organization.reload(); }} onError={onError} />
      <Card title={copy.plugins.installedTitle}>
        {installed.loading && !installed.value ? <span className="row faint" role="status"><Spinner />{copy.plugins.readingInstalled}</span> : null}
        {installed.value?.plugins.length === 0 ? <div className="faint">{copy.plugins.noneInstalled}</div> : null}
        {(installed.value?.plugins ?? []).map((plugin) => (
          <div key={plugin.id} className="plugin-item">
            <div className="list-item">
              <button className="plugin-toggle" aria-expanded={opened === plugin.id} onClick={() => setOpened(opened === plugin.id ? undefined : plugin.id)}>
                <Icon name="chevron" size={12} />
                <span className="stack" style={{ gap: 2 }}>
                  <span className="list-title">{plugin.name}{plugin.version ? ` · v${plugin.version}` : ""}</span>
                  {plugin.description ? <span className="faint">{plugin.description}</span> : null}
                  <span className="faint">{pluginContentsLabel(plugin)}</span>
                </span>
              </button>
            </div>
            {opened === plugin.id ? (
              // What the plugin brought, each opening where it lives: agents on their own page, skills where they are mounted.
              <div className="plugin-details">
                <div className="faint">{copy.plugins.brought}</div>
                {plugin.agents.map((agent) => (
                  <a key={agent} className="plugin-object-link" {...pageLink({ page: "agent", params: { id: agent } })}><Icon name="person" size={15} /><span>{label(agent)}</span><span className="faint">{copy.shared.agent}</span><Icon name="open" size={12} /></a>
                ))}
                {plugin.skills.map((skill) => (
                  <div key={skill} className="stack" style={{ gap: 4, alignSelf: "stretch" }}>
                    <button className="plugin-skill-entry" aria-expanded={openedItem === skill} onClick={() => setItem(skill === openedItem ? undefined : skill)}><Icon name="book" size={15} /><span>{label(skill)}</span><span className="faint">{copy.shared.skill}</span><Icon name="chevron" size={12} /></button>
                    {openedItem === skill ? <SkillView id={skill} compact showTitle={false} /> : null}
                  </div>
                ))}
                {(plugin.methods ?? []).map((method) => <div key={method} className="stack plugin-method-item">
                  <button className="plugin-skill-entry" aria-expanded={openedItem === method} onClick={() => setItem(openedItem === method ? undefined : method)}><Icon name="code" size={15} /><span>{label(method)}</span><span className="faint">{copy.shared.method}</span><Icon name="chevron" size={12} /></button>
                  {openedItem === method ? <MethodView id={method} /> : null}
                </div>)}
                {(plugin.mcp ?? []).map((connector) => <div key={connector.id} className="stack plugin-connector-item">
                  <button className="plugin-skill-entry" aria-expanded={openedItem === connector.id} onClick={() => setItem(openedItem === connector.id ? undefined : connector.id)}><Icon name="link" size={15} /><span>{connector.server}</span><span className="faint">{copy.shared.connector}</span><Icon name="chevron" size={12} /></button>
                  {openedItem === connector.id ? <PluginConnectorDetails connector={connector} installed /> : null}
                </div>)}
                {!plugin.agents.length && !plugin.skills.length && !plugin.methods?.length && !plugin.mcp?.length ? <span className="faint">{copy.plugins.noComponents}</span> : null}
                <PluginUsers plugin={plugin.id} connectors={(plugin.mcp ?? []).map((connector) => connector.id)} onError={onError} />
                <div className="row wrap" style={{ gap: 8, marginTop: 6 }} data-plugin-lifecycle="true">
                  {plugin.format === "standard" ? (
                    // A change goes through Agent Builder from the plugin's installed version (§210.4).
                    <button className="button secondary small" disabled={changing.busy} onClick={() => void changing.start("/api/forge", { kind: "plugin", target: plugin.id }, copy.plugins.openingChange(plugin.name))}>{copy.plugins.change}</button>
                  ) : null}
                  <button type="button" className="button secondary small" disabled={busy} onClick={() => void downloadPluginZip(plugin)}>
                    {wave3.agents.downloadZip}
                  </button>
                  <button type="button" className="button secondary small" disabled={busy} onClick={() => void exportCurrentPlugin(plugin)}>
                    {wave3.agents.exportCurrent}
                  </button>
                  <button type="button" className="button secondary small" disabled={busy} onClick={() => void publishPlugin(plugin)}>
                    {wave3.agents.publish}
                  </button>
                  <button type="button" className="button quiet small" disabled={busy} onClick={() => void loadVersions(plugin.id)}>
                    {wave3.agents.versionsRollback}
                  </button>
                </div>
                {pluginVersions[plugin.id] ? (
                  <div className="stack" style={{ gap: 4, marginTop: 6 }} data-plugin-versions={plugin.id}>
                    <span className="faint" style={{ fontSize: "0.75rem" }}>
                      {wave3.agents.recordedVersions(pluginVersions[plugin.id]!.versions.length)}
                    </span>
                    {pluginVersions[plugin.id]!.versions.map((ver) => (
                      <div key={ver.version} className="row between wrap" style={{ gap: 8, fontSize: "0.78125rem" }}>
                        <span><code>{ver.version.slice(0, 12)}</code> {ver.active ? <span className="badge good">{wave3.agents.active}</span> : null}</span>
                        {!ver.active ? (
                          <button type="button" className="button quiet small" disabled={busy} onClick={() => void rollbackPlugin(plugin, ver.version)}>
                            {wave3.agents.rollback}
                          </button>
                        ) : null}
                      </div>
                    ))}
                  </div>
                ) : null}
                <ConversationOpeningFeedback opening={changing} />
                {plugin.examples.length ? (
                  <>
                    <div className="faint" style={{ marginTop: 6 }}>{copy.plugins.tryAsking}</div>
                    {plugin.examples.map((example) => (
                      <div key={example} className="plugin-example"><span className="muted">“{example}”</span><CopyText text={example} label={copy.plugins.copyExample} /></div>
                    ))}
                  </>
                ) : null}
                <div className="plugin-uninstall-action">
                  <button className="button quiet small" disabled={busy} onClick={() => void confirmDialog(copy.plugins.uninstallConfirm(plugin.name)).then((ok) => { if (ok) void act(copy.plugins.uninstalling(plugin.name), async () => {
                    const confirmed = await request<{ plugin: string; kept: string[]; connectors?: string[] }>("DELETE", `/api/packages/plugins/${plugin.id}`);
                    if (confirmed.plugin !== plugin.id || !Array.isArray(confirmed.kept) || !confirmed.kept.every((id) => typeof id === "string") || !samePluginItems(plugin.mcp ?? [], (Array.isArray(confirmed.connectors) ? confirmed.connectors : []).map((id) => ({ id })))) throw new Error(copy.plugins.removalNotConfirmed);
                    setView((current) => current.opened === plugin.id ? { ...current, opened: undefined, item: undefined } : current);
                    patchQuery(pluginQuery, (current) => ({ plugins: current.plugins.filter((item) => item.id !== confirmed.plugin) }));
                    return copy.plugins.uninstalled(plugin.name, confirmed.kept.length);
                  }); })}>
                    {copy.plugins.uninstall}
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ))}
      </Card>
      <Card title={wave3.agents.customMethodsTitle} id="custom-methods-card">
        {methodsList.loading && !methodsList.value ? <Spinner /> : null}
        {methodsList.error ? <ErrorNote error={methodsList.error} /> : null}
        {methodsList.value && methodsList.value.methods.length === 0 ? (
          <div className="faint">{wave3.agents.noCustomMethods}</div>
        ) : null}
        {(methodsList.value?.methods ?? []).map((method) => (
          <div key={method.id} className="stack" style={{ gap: 4, padding: "6px 0" }}>
            <button
              type="button"
              className="plugin-skill-entry"
              aria-expanded={openedItem === method.id}
              onClick={() => setItem(openedItem === method.id ? undefined : method.id)}
            >
              <Icon name="code" size={15} />
              <span>{method.name}</span>
              {method.scope ? <span className="faint">{method.scope}</span> : null}
              <Icon name="chevron" size={12} />
            </button>
            {openedItem === method.id ? <MethodView id={method.id} /> : null}
          </div>
        ))}
      </Card>
    </>
  );
}

/** Choose agents and skills to share as a plugin, with the mounts they have now. */
function ExportPlugin({ organization, mcpIds, busy, onExport }: { organization: Organization; mcpIds: Set<string>; busy: boolean; onExport(name: string, description: string, agents: string[], skills: string[]): Promise<void> }) {
  const [view, setView] = useViewState<{ name: string; description: string; chosen: Set<string> }>("plugin-export", () => ({ name: "", description: "", chosen: new Set() }));
  const { name, description, chosen } = view;
  const setName = (name: string) => setView((previous) => ({ ...previous, name }));
  const setDescription = (description: string) => setView((previous) => ({ ...previous, description }));
  const agents = organization.nodes.filter((node) => !node.built_in && !node.serves);
  const toggle = (id: string) => setView((previous) => {
    const next = new Set(previous.chosen);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return { ...previous, chosen: next };
  });
  const skills = organization.skills.filter((skill) => skill.kind !== "strategy");
  const selectedAgents = agents.filter((agent) => chosen.has(agent.id)).map((agent) => agent.id);
  const selectedSkills = skills.filter((skill) => chosen.has(skill.id)).map((skill) => skill.id);
  const missingDependencies = agents.filter((agent) => chosen.has(agent.id) && agent.connectors.some((connector) => mcpIds.has(connector.id)));
  return (
    <Card title={copy.plugins.export}>
      <div className="stack">
        <p className="faint">{copy.plugins.exportNote}</p>
        {missingDependencies.length ? <div className="note">{copy.plugins.usesPluginConnector(missingDependencies.map((agent) => localizeAgentName(agent.id, agent.name)).join(copy.shared.comma))}</div> : null}
        <div className="field">
          <label htmlFor="plugin-export-name">{copy.plugins.name}</label>
          <input id="plugin-export-name" className="input" value={name} onChange={(event) => setName(event.target.value)} placeholder={copy.plugins.namePlaceholder} />
        </div>
        <div className="field">
          <label htmlFor="plugin-export-description">{copy.plugins.purpose}</label>
          <input id="plugin-export-description" className="input" value={description} onChange={(event) => setDescription(event.target.value)} placeholder={copy.plugins.purposePlaceholder} />
        </div>
        <div className="grid two">
          <div className="stack" style={{ gap: 4 }}>
            <span className="muted">{copy.shared.agentsTitle}</span>
            {agents.map((agent) => (
              <label key={agent.id} className="row" style={{ gap: 6 }}>
                <input type="checkbox" checked={chosen.has(agent.id)} onChange={() => toggle(agent.id)} />
                {localizeAgentName(agent.id, agent.name)}
              </label>
            ))}
            {!agents.length ? <span className="faint">{copy.plugins.noOwnAgents}</span> : null}
          </div>
          <div className="stack" style={{ gap: 4 }}>
            <span className="muted">{copy.shared.skillsTitle}</span>
            {skills.map((skill) => (
              <label key={skill.id} className="row" style={{ gap: 6 }}>
                <input type="checkbox" checked={chosen.has(skill.id)} onChange={() => toggle(skill.id)} />
                {skill.name}
              </label>
            ))}
          </div>
        </div>
        <div className="row">
          <button className="button small" disabled={busy || missingDependencies.length > 0 || !name.trim() || !selectedAgents.length && !selectedSkills.length} onClick={() => onExport(name, description.trim(), selectedAgents, selectedSkills)}>
            {copy.plugins.download}
          </button>
        </div>
      </div>
    </Card>
  );
}

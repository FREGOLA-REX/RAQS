// The controls a conversation's composer carries wherever the conversation is shown, its own page or a project's reading
// canvas: how its work proceeds (its mode) and which model it uses. Each change is kept in the conversation lists
// already read, so every place showing the conversation agrees at once.
import { useEffect, useRef } from "react";
import { type ConversationSummary, get, patchQuery, type Provider, request } from "../api.ts";
import type { ConversationViewState } from "./model.ts";
import { useConversationComposer, useConversationSettings } from "../ui/conversationSettings.ts";
import { Icon } from "../ui/icons.tsx";
import { useLoad } from "../ui/kit.tsx";
import { modelLabel } from "../ui/names.ts";
import { MenuButton, MenuChoices, MenuSection, MenuSeparator } from "../ui/menu.tsx";
import { conversation as words } from "../i18n/conversation.ts";

const copy = words.controls;

/** A conversation's project, model or mode as just changed here, kept in the conversation lists already read. */
export function keepConversationField(updated: Pick<ConversationSummary, "id"> & Partial<Pick<ConversationSummary, "project" | "model" | "decisions">>, field: "project" | "model" | "decisions") {
  for (const suffix of ["", "?archived=1"]) {
    const query = get<{ conversations: ConversationSummary[] }>(`/api/conversations${suffix}`);
    patchQuery(query, (current) => ({
      conversations: current.conversations.map((item) => {
        if (item.id !== updated.id) return item;
        if (field === "project") return { ...item, project: updated.project };
        if (field === "model") return { ...item, model: updated.model };
        return { ...item, decisions: updated.decisions };
      }),
    }));
  }
}

/** How the conversation's work proceeds (§191), named and shown as Claude's modes are (maintainer 2026-10-30): the composer
 * always says which one is on; the menu says what each does; Shift+Tab in the composer moves to the next. */
const MODES: { value: Mode; label: string; icon: string; hint: string }[] = [
  { value: "auto", label: copy.modes.auto, icon: "bolt", hint: copy.modes.autoHint },
  { value: "approve", label: copy.modes.approve, icon: "ask", hint: copy.modes.approveHint },
  // §191.6: the platform holds a plan conversation to reading and asking until the user chooses how its plan runs.
  { value: "plan", label: copy.modes.plan, icon: "plan", hint: copy.modes.planHint },
];
type Mode = NonNullable<ConversationSummary["decisions"]>;

export function DecisionPicker({ conversation, view, onChange }: { conversation?: ConversationSummary; view: ConversationViewState; onChange(): void }) {
  const [settings, setSettings] = useConversationSettings(conversation?.id);
  const [composer] = useConversationComposer(view);
  const box = useRef<HTMLDivElement>(null);
  const busy = Boolean(settings.pending || composer.sending || composer.uploading);
  // The mode the conversation is in, as stored: one the menu did not list read as Auto (X1: a Plan conversation did).
  const value: Mode = conversation?.decisions ?? "auto";
  const change = async (next: Mode) => {
    if (!conversation || busy || next === value) return;
    setSettings({ pending: "decisions" });
    try {
      // The server answers without a body; the setting is kept here and the conversation list read again confirms it.
      await request("PATCH", `/api/conversations/${conversation.id}`, { decisions: next });
      keepConversationField({ id: conversation.id, decisions: next }, "decisions");
      onChange();
    } catch (error) {
      setSettings((previous) => ({ ...previous, error }));
      onChange();
    } finally {
      setSettings((previous) => ({ ...previous, pending: undefined }));
    }
  };
  const latest = useRef({ value, change });
  latest.current = { value, change };
  // Shift+Tab in this conversation's composer moves to the next mode, as in Claude.
  // Empty deps with ref prevents detaching/re-attaching window keydown listener on every keystroke (DTS-R-UX-10).
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Tab" || !event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
      const composerBox = box.current?.closest(".composer-box");
      if (!composerBox || !composerBox.contains(document.activeElement) || (document.activeElement as HTMLElement).tagName !== "TEXTAREA") return;
      event.preventDefault();
      const at = MODES.findIndex((mode) => mode.value === latest.current.value);
      void latest.current.change(MODES[(at + 1) % MODES.length]!.value);
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, []);
  if (!conversation) return null;
  const current = MODES.find((mode) => mode.value === value)!;
  return (
    <div className="row-menu composer-mode" ref={box}>
      <MenuButton trigger={<><Icon name={current.icon} size={13} /> {current.label}</>} triggerClass={`composer-toggle${value !== "auto" ? " on" : ""}`}
        triggerTitle={settings.error instanceof Error ? settings.error.message : copy.trigger(current.label, current.hint)} disabled={busy}
        popupClass="composer-mode-menu" placement={{ side: "top", align: "end" }}>
        <MenuSection className="composer-mode-head" label={<><span>{copy.modesTitle}</span><span><kbd>⇧</kbd> + <kbd>Tab</kbd> {copy.toSwitch}</span></>}>
          <MenuChoices value={value} options={MODES} onChange={(next) => void change(next)} render={(mode) => {
            const full = MODES.find((option) => option.value === mode.value)!;
            return <><Icon name={full.icon} size={16} /><span className="composer-mode-text"><span className="composer-mode-name">{full.label}</span><span className="composer-mode-hint">{full.hint}</span></span></>;
          }} />
        </MenuSection>
        <MenuSeparator />
        <div className="menu-label composer-mode-note">{copy.alwaysWait}</div>
      </MenuButton>
    </div>
  );
}

/** The conversation's model; switching helps when a provider is down. Lists models of signed-in providers. */
export function ModelPicker({ conversation, view, onChange }: { conversation?: ConversationSummary; view: ConversationViewState; onChange(): void }) {
  const providers = useLoad(get<{ providers: Provider[] }>("/api/auth"), []);
  const [settings, setSettings] = useConversationSettings(conversation?.id);
  const [composer] = useConversationComposer(view);
  const busy = Boolean(settings.pending || composer.sending || composer.uploading);
  const current = conversation?.model;
  if (!conversation || !current) return null;
  const options = (providers.value?.providers ?? [])
    .filter((provider) => provider.signedIn)
    .flatMap((provider) => provider.models.map((model) => ({ value: `${provider.id}/${model.id}`, label: modelLabel({ provider: provider.id, modelId: model.id }) })));
  // The chosen model reads as its name and thinking; the list names each model's channel.
  const shown = modelLabel({ modelId: current.modelId, ...(current.thinking ? { thinking: current.thinking } : {}) });
  const value = `${current.provider}/${current.modelId}`;
  if (!options.some((option) => option.value === value)) options.unshift({ value, label: modelLabel({ provider: current.provider, modelId: current.modelId }) });
  const change = async (next: string) => {
    if (busy || providers.error) return;
    setSettings({ pending: "model" });
    try {
      const [provider, ...rest] = next.split("/");
      const updated = await request<ConversationSummary>("PUT", `/api/conversations/${conversation.id}/model`, { provider, modelId: rest.join("/"), thinking: current.thinking });
      keepConversationField(updated, "model");
      onChange();
    } catch (error) {
      setSettings((previous) => ({ ...previous, error }));
      onChange();
    } finally {
      setSettings((previous) => ({ ...previous, pending: undefined }));
    }
  };
  return (
    <span className="composer-model-wrap"><label className="composer-model" title={settings.error instanceof Error ? settings.error.message : copy.modelTitle(modelLabel({ provider: current.provider, modelId: current.modelId, ...(current.thinking ? { thinking: current.thinking } : {}) }))}><span aria-hidden="true">{shown}</span><select aria-label={copy.model} disabled={Boolean(busy || providers.error || providers.loading && !providers.value)} value={value} onChange={(event) => void change(event.target.value)}>
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select></label>{providers.error ? <button className="button quiet small" onClick={providers.reload} title={copy.modelsUnreadable}>{copy.retryModels}</button> : null}</span>
  );
}

/** The composer's controls for one conversation: its mode, then its model. */
export function ConversationControls(props: { conversation?: ConversationSummary; view: ConversationViewState; onChange(): void }) {
  return <><DecisionPicker {...props} /><ModelPicker {...props} /></>;
}

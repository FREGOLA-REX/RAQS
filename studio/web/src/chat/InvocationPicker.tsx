// The caller's existing catalog supplies choices. Choosing only edits the normal message draft.
import { type Ref, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { get, type Query } from "../api.ts";
import { Icon } from "../ui/icons.tsx";
import { isImeComposing } from "../ui/ime.ts";
import { ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import type { InvocationChoice } from "../../../src/shared/invocation.ts";
import { WorkFigure } from "./WorkFigure.tsx";
import "./invocation-picker.css";
import { work } from "../i18n/work.ts";
import { common } from "../i18n/common.ts";

type Catalog = { choices: InvocationChoice[] };
export type InvocationPickerHandle = { focus(edge: "first" | "last"): void; choose(): void };
export function InvocationPicker({ conversation, query, onChoose, onDismiss, ref }: {
  conversation: string; query: string; onChoose(choice: InvocationChoice): void; onDismiss(): void; ref?: Ref<InvocationPickerHandle>;
}) {
  const catalog = useLoad({ ...get<Catalog>(`/api/conversations/${conversation}/invocations`), maxAge: 0 } as Query<Catalog>, [conversation]);
  const uid = useId(), list = useRef<HTMLDivElement>(null), retryButton = useRef<HTMLButtonElement>(null), retrying = useRef(false);
  const popup = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState("");
  const terms = query.toLocaleLowerCase().split(/\s+/).filter(Boolean);
  // Refreshing or failed reads cannot supply a new draft choice from their previous snapshot.
  const choices = catalog.error || catalog.loading ? [] : (catalog.value?.choices ?? []).filter(item => terms.every(term => `${item.name} ${item.id} ${item.description}`.toLocaleLowerCase().includes(term)));
  const key = (choice: InvocationChoice) => `${choice.kind}:${choice.id}`;
  const index = Math.max(0, choices.findIndex(choice => key(choice) === selected));
  const current = choices[index];
  const choose = () => { if (current) onChoose(current); };
  useImperativeHandle(ref, () => ({
    focus(edge) { const choice = edge === "last" ? choices.at(-1) : choices[0]; if (choice) { setSelected(key(choice)); list.current?.focus(); } }, choose,
  }));
  useEffect(() => {
    const viewport = list.current, option = viewport?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!viewport || !option) return;
    const top = option.offsetTop, bottom = top + option.offsetHeight;
    if (top < viewport.scrollTop || option.offsetHeight > viewport.clientHeight) viewport.scrollTop = top;
    else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight;
  }, [current && key(current)]);
  useEffect(() => {
    if (retrying.current && !catalog.loading) { retrying.current = false; (list.current ?? retryButton.current)?.focus(); }
  }, [catalog.loading]);
  // Only presentation geometry: bound the anchored popup to the visible conversation, including expanded help.
  useLayoutEffect(() => {
    const element = popup.current, entry = element?.closest(".composer-entry"), surface = element?.closest(".chat");
    if (!element || !entry || !surface) return;
    const fit = () => element.style.setProperty("--invocation-space", Math.max(0, entry.getBoundingClientRect().top - surface.getBoundingClientRect().top - 16) + "px");
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(entry); observer.observe(surface);
    if (entry.parentElement) observer.observe(entry.parentElement);
    window.addEventListener("resize", fit);
    return () => { observer.disconnect(); window.removeEventListener("resize", fit); };
  }, []);
  return <section ref={popup} className="invocation-picker" aria-labelledby={`${uid}-title`} onKeyDown={event => {
    if (event.key === "Escape" && !isImeComposing(event)) { event.preventDefault(); event.stopPropagation(); onDismiss(); }
  }}>
    <header className="invocation-head"><div><h3 id={`${uid}-title`}>{work.invocation.title}</h3><p>{work.invocation.available}</p></div><button type="button" className="icon-button" aria-label={work.invocation.close} title={common.actions.close} onClick={onDismiss}><Icon name="close" size={16} /></button></header>
    {catalog.loading ? <div className="invocation-feedback" role="status"><Spinner /><span>{work.invocation.reading}</span></div> : catalog.error ? <div className="invocation-feedback invocation-failure" role="status">
      <Icon name="alert" size={18} /><div><strong>{work.invocation.unreadable}</strong><p>{work.invocation.kept}</p><button ref={retryButton} type="button" className="button secondary small" onClick={() => { retrying.current = true; catalog.reload(); }}>{work.invocation.retry}</button><details><summary>{work.errorDetails}</summary><ErrorNote error={catalog.error} /></details></div>
    </div> : choices.length ? <div ref={list} className="invocation-options" role="listbox" tabIndex={0} aria-label={work.invocation.list} aria-describedby={`${uid}-help`} aria-activedescendant={`${uid}-option-${index}`} onKeyDown={event => {
      if (isImeComposing(event)) return;
      if (event.key === "Enter") { event.preventDefault(); choose(); return; }
      const next = event.key === "ArrowDown" ? (index + 1) % choices.length : event.key === "ArrowUp" ? (index + choices.length - 1) % choices.length : event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : undefined;
      if (next !== undefined) { event.preventDefault(); setSelected(key(choices[next]!)); }
    }}>
      {choices.map((choice, position) => <button type="button" role="option" aria-selected={position === index} id={`${uid}-option-${position}`} key={key(choice)} tabIndex={-1} className="invocation-option" onClick={() => onChoose(choice)}>
        <span className={`invocation-face ${choice.kind === "agent" ? "avatar character-avatar" : "invocation-skill"}`}>{choice.kind === "agent" ? <WorkFigure identity={choice.id} kind="agent" state="done" portrait /> : <Icon name="book" size={19} />}</span>
        <span className="invocation-option-body"><span className="invocation-option-title"><strong>{choice.name}</strong><span className="invocation-kind">{choice.kind === "skill" ? work.invocation.skill : work.invocation.agent}</span></span><span className="invocation-description">{choice.description}</span></span><Icon name="chevron" size={14} />
      </button>)}
    </div> : <div className="invocation-feedback invocation-empty" role="status"><Icon name={query ? "search" : "book"} size={20} /><div><strong>{query ? work.invocation.noMatch : work.invocation.none}</strong><p>{query ? work.invocation.noMatchHint : work.invocation.noneHint}</p></div></div>}
    <footer className="invocation-foot" id={`${uid}-help`}><span>{work.invocation.help}</span><button type="button" onClick={onDismiss}>{work.invocation.keep} <kbd>Esc</kbd></button></footer>
  </section>;
}

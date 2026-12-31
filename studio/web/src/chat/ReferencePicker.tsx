// @ references (platform design §134): the composer offers objects that already exist, and choosing one writes its
// page link into the visible draft, as `/` writes a request for a skill. Candidates come from the lists the app already
// reads; nothing is resolved or read for the agent here. The picker shares the `/` picker's look and keys.
import { type Ref, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { call, get } from "../api.ts";
import { pageLinkText, type PageTarget } from "../../../src/shared/pages.ts";
import { Icon } from "../ui/icons.tsx";
import { isImeComposing } from "../ui/ime.ts";
import { ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import type { OutputItem } from "../ui/outputs.tsx";
import { noteName, type Note, type Project } from "../ui/projects.tsx";
import { type DatasetSource } from "../../../src/shared/names.ts";
import { datasetName } from "../ui/sharedText.ts";
import "./invocation-picker.css";
import "./references.css";
import { work } from "../i18n/work.ts";
import { common } from "../i18n/common.ts";

/** The word being typed after an @ at the caret, with where it starts; null when the caret is not in one. */
export function referenceQuery(text: string, caret: number): { start: number; query: string } | null {
  const match = /(^|\s)@([^\s@[\]()]{0,40})$/.exec(text.slice(0, caret));
  return match ? { start: match.index + match[1]!.length, query: match[2]! } : null;
}

export type ReferenceChoice = { key: string; kind: Kind; title: string; detail: string; insert: string };
type Kind = "folder" | "material" | "artifact" | "report" | "strategy" | "factor" | "dataset" | "file";
const KINDS: { kind: Kind; label: string; icon: string }[] = [
  { kind: "folder", label: work.reference.kinds.folder, icon: "folder" },
  { kind: "material", label: work.reference.kinds.material, icon: "book" },
  { kind: "artifact", label: work.reference.kinds.artifact, icon: "flask" },
  { kind: "report", label: work.reference.kinds.report, icon: "chart" },
  // What research is built on can be named too (X1): a strategy, a factor, a dataset.
  { kind: "strategy", label: work.reference.kinds.strategy, icon: "branch" },
  { kind: "factor", label: work.reference.kinds.factor, icon: "factor" },
  { kind: "dataset", label: work.reference.kinds.dataset, icon: "database" },
  { kind: "file", label: work.reference.kinds.file, icon: "file" },
];
const PER_KIND = 5;
const link = (title: string, target: PageTarget) => pageLinkText(title, target);

type Overview = { resources?: { id: string; title: string; projects?: string[] }[]; studies?: { study_id: string; title: string | null; objective: string; state: string }[]; datasets?: { id: string; start: string; end: string; source?: DatasetSource; newer_snapshot?: unknown }[] };

/** Every object the user might point at here, newest first within its kind. */
function useCandidates(project: string | undefined) {
  const overview = useLoad(call<Overview>("workspace.overview"), []);
  const outputs = useLoad(get<{ outputs: OutputItem[] }>("/api/outputs?limit=100&kept=true"), []);
  const files = useLoad(get<{ files: Note[] }>("/api/files"), []);
  const owner = useLoad(project ? get<Project>(`/api/projects/${project}`) : async () => undefined, [project]);
  const strategies = useLoad(get<{ strategies: { strategy: string; name: string }[] }>("/api/strategies/tracking"), []);
  const factors = useLoad(get<{ factors: { id: string; name: string; definition: string }[] }>("/api/factors?limit=50"), []);
  const loading = overview.loading || outputs.loading || files.loading || owner.loading || strategies.loading || factors.loading;
  const error = overview.error ?? outputs.error ?? files.error ?? owner.error ?? strategies.error ?? factors.error;
  const studies = owner.value?.studies ?? overview.value?.studies ?? [];
  const choices: ReferenceChoice[] = [
    ...(owner.value?.folders ?? []).map((path): ReferenceChoice => ({ key: `folder:${path}`, kind: "folder", title: path, detail: work.reference.folderDetail, insert: work.reference.folderInsert(path) })),
    ...(overview.value?.resources ?? []).map((item): ReferenceChoice => ({ key: `material:${item.id}`, kind: "material", title: item.title, detail: item.projects?.length ? work.reference.material : work.reference.materialLoose, insert: link(item.title, { page: "resource", params: { id: item.id } }) })),
    ...(outputs.value?.outputs ?? []).map((item): ReferenceChoice => ({ key: `artifact:${item.id}`, kind: "artifact", title: item.title, detail: [item.state === "current" ? null : item.state === "replaced" ? work.reference.replaced : common.states.takenBack, item.from?.title ? work.reference.from(item.from.title) : null].filter(Boolean).join(" · ") || work.reference.artifact, insert: link(item.title, { page: "artifact", params: { id: item.id } }) })),
    ...studies.map((item): ReferenceChoice => ({ key: `report:${item.study_id}`, kind: "report", title: item.title || item.objective, detail: item.state, insert: link(item.title || item.objective, { page: "study", params: { id: item.study_id } }) })),
    ...(strategies.value?.strategies ?? []).map((item): ReferenceChoice => ({ key: `strategy:${item.strategy}`, kind: "strategy", title: item.name, detail: work.reference.strategy, insert: link(item.name, { page: "strategy", params: { id: item.strategy } }) })),
    ...(factors.value?.factors ?? []).map((item): ReferenceChoice => ({ key: `factor:${item.id}`, kind: "factor", title: item.name, detail: item.definition, insert: link(item.name, { page: "factor", params: { id: item.id } }) })),
    // The current snapshots: an older one a refresh brought further is read through its newer one.
    ...(overview.value?.datasets ?? []).filter((item) => !item.newer_snapshot).map((item): ReferenceChoice => {
      const title = datasetName(item.source, item.end);
      return { key: `dataset:${item.id}`, kind: "dataset", title, detail: work.reference.range(item.start, item.end), insert: link(title, { page: "dataset", params: { id: item.id } }) };
    }),
    ...(files.value?.files ?? []).filter((item) => !item.artifact).map((item): ReferenceChoice => ({ key: `file:${item.path}`, kind: "file", title: noteName(item.path), detail: item.path, insert: link(noteName(item.path), { page: "note", params: { path: item.path } }) })),
  ];
  const reload = () => { overview.reload(); outputs.reload(); files.reload(); owner.reload(); strategies.reload(); factors.reload(); };
  return { choices, loading: loading && !choices.length, error, reload };
}

/** `choose` says whether there was a choice to take, so Enter with nothing to choose can send the message instead. */
export type ReferencePickerHandle = { focus(edge: "first" | "last"): void; choose(): boolean };

export function ReferencePicker({ project, query, onChoose, onDismiss, ref }: {
  project: string | undefined; query: string; onChoose(choice: ReferenceChoice): void; onDismiss(): void; ref?: Ref<ReferencePickerHandle>;
}) {
  const candidates = useCandidates(project);
  const uid = useId(), list = useRef<HTMLDivElement>(null), popup = useRef<HTMLElement>(null);
  const [selected, setSelected] = useState("");
  const terms = query.toLocaleLowerCase().split(/[\s_-]+/).filter(Boolean);
  const matching = candidates.choices.filter((choice) => terms.every((term) => `${choice.title} ${choice.detail}`.toLocaleLowerCase().includes(term)));
  const groups = KINDS.map((kind) => ({ ...kind, items: matching.filter((choice) => choice.kind === kind.kind).slice(0, PER_KIND) })).filter((group) => group.items.length);
  const choices = groups.flatMap((group) => group.items);
  const index = Math.max(0, choices.findIndex((choice) => choice.key === selected));
  const current = choices[index];
  useImperativeHandle(ref, () => ({
    focus(edge) { const choice = edge === "last" ? choices.at(-1) : choices[0]; if (choice) { setSelected(choice.key); list.current?.focus(); } },
    choose() { if (!current) return false; onChoose(current); return true; },
  }));
  useEffect(() => {
    const viewport = list.current, option = viewport?.querySelector<HTMLElement>('[aria-selected="true"]');
    if (!viewport || !option) return;
    const top = option.offsetTop, bottom = top + option.offsetHeight;
    if (top < viewport.scrollTop) viewport.scrollTop = top;
    else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight;
  }, [current?.key]);
  // Only presentation geometry, as the `/` picker: bound the anchored popup to the visible conversation.
  useLayoutEffect(() => {
    const element = popup.current, entry = element?.closest(".composer-entry"), surface = element?.closest(".chat");
    if (!element || !entry || !surface) return;
    const fit = () => element.style.setProperty("--invocation-space", Math.max(0, entry.getBoundingClientRect().top - surface.getBoundingClientRect().top - 16) + "px");
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(entry); observer.observe(surface);
    window.addEventListener("resize", fit);
    return () => { observer.disconnect(); window.removeEventListener("resize", fit); };
  }, []);
  let position = -1;
  return <section ref={popup} className="invocation-picker reference-picker" aria-labelledby={`${uid}-title`} onKeyDown={(event) => {
    if (event.key === "Escape" && !isImeComposing(event)) { event.preventDefault(); event.stopPropagation(); onDismiss(); }
  }}>
    <header className="invocation-head"><div><h3 id={`${uid}-title`}>{work.reference.title}</h3></div><button type="button" className="icon-button" aria-label={work.reference.close} title={common.actions.close} onClick={onDismiss}><Icon name="close" size={16} /></button></header>
    {candidates.loading ? <div className="invocation-feedback" role="status"><Spinner /><span>{work.reference.reading}</span></div> : candidates.error && !choices.length ? <div className="invocation-feedback invocation-failure" role="status">
      <Icon name="alert" size={18} /><div><strong>{work.reference.unreadable}</strong><p>{work.reference.kept}</p><button type="button" className="button secondary small" onClick={candidates.reload}>{common.actions.retry}</button><details><summary>{work.errorDetails}</summary><ErrorNote error={candidates.error} /></details></div>
    </div> : choices.length ? <div ref={list} className="invocation-options" role="listbox" tabIndex={0} aria-label={work.reference.list} aria-activedescendant={`${uid}-option-${index}`} onKeyDown={(event) => {
      if (isImeComposing(event)) return;
      if (event.key === "Enter") { event.preventDefault(); if (current) onChoose(current); return; }
      const next = event.key === "ArrowDown" ? (index + 1) % choices.length : event.key === "ArrowUp" ? (index + choices.length - 1) % choices.length : event.key === "Home" ? 0 : event.key === "End" ? choices.length - 1 : undefined;
      if (next !== undefined) { event.preventDefault(); setSelected(choices[next]!.key); }
    }}>
      {groups.map((group) => <div key={group.kind} role="group" aria-label={group.label}>
        <div className="reference-group" aria-hidden="true">{group.label}</div>
        {group.items.map((choice) => { position += 1; const at = position; return <button type="button" role="option" aria-selected={at === index} id={`${uid}-option-${at}`} key={choice.key} tabIndex={-1} className="invocation-option reference-option" onClick={() => onChoose(choice)}>
          <span className="invocation-face invocation-skill"><Icon name={group.icon} size={16} /></span>
          <span className="invocation-option-body"><span className="invocation-option-title"><strong>{choice.title}</strong></span><span className="invocation-description">{choice.detail}</span></span><Icon name="chevron" size={14} />
        </button>; })}
      </div>)}
    </div> : <div className="invocation-feedback invocation-empty" role="status"><Icon name="search" size={20} /><div><strong>{query ? work.reference.noMatch : work.reference.none}</strong><p>{query ? work.reference.noMatchHint : work.reference.noneHint}</p></div></div>}
    <footer className="invocation-foot"><span>{work.reference.insert}</span><button type="button" onClick={onDismiss}>{work.reference.keep} <kbd>Esc</kbd></button></footer>
  </section>;
}

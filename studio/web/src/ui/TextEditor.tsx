import type { ReactNode } from "react";
import { ErrorNote } from "./kit.tsx";
import { useViewState } from "./viewState.ts";
import { common } from "../i18n/common.ts";
import { ui } from "../i18n/ui.ts";

const copy = ui.textEditor;

export function DraftConflict({ current, disabled, onUseCurrent, onKeep }: { current: ReactNode; disabled?: boolean; onUseCurrent(): void; onKeep(): void }) {
  return <div className="instruction-conflict" role="status">
    <p>{copy.changedWhileEditing}</p>
    <details><summary>{copy.viewCurrent}</summary><div className="inspector-text">{current}</div></details>
    <div className="row wrap"><button className="button quiet small" disabled={disabled} onClick={onUseCurrent}>{copy.useCurrent}</button><button className="button quiet small" disabled={disabled} onClick={onKeep}>{copy.keepDraft}</button></div>
  </div>;
}

type Draft = { text: string; base: string };
type View = { draft?: Draft; saving: boolean; error?: unknown };

/** A shared editor, not a writer: the owner supplies its scope, current value and existing save contract. */
export function TextEditor({ scope, label, value, limit, empty, placeholder, onSave, busy = false, heading = false }: { scope: string; label: string; value: string; limit: number; empty: string; placeholder: string; onSave(text: string): Promise<boolean>; busy?: boolean; heading?: boolean }) {
  const [view, setView] = useViewState<View>(scope, () => ({ saving: false }));
  const { draft, saving, error } = view;
  const conflict = draft !== undefined && draft.base !== value;
  const clear = () => setView({ saving: false });
  const save = async () => {
    if (!draft || conflict || busy || saving) return;
    const submitted = draft;
    setView((previous) => ({ ...previous, error: undefined, saving: true }));
    try {
      if (await onSave(submitted.text.trim())) setView((previous) => previous.draft === submitted ? { saving: false } : { ...previous, saving: false });
      else setView((previous) => ({ ...previous, saving: false, error: new Error(copy.notSaved) }));
    } catch (failure) { setView((previous) => ({ ...previous, saving: false, error: failure })); }
  };
  return <div className="stack" style={{ gap: 6 }}>
    <div className="row between" style={{ gap: 8 }}>
      {heading ? <h2 className="card-title" style={{ margin: 0 }}>{label}</h2> : <span className="inspector-label">{label}</span>}
      {!draft ? <button className="button quiet small" aria-label={copy.editLabel(label)} disabled={busy} onClick={() => setView({ saving: false, draft: { text: value, base: value } })}>{copy.edit}</button> : null}
    </div>
    {draft ? <>
      {conflict && !saving ? <DraftConflict current={value || copy.noContent} disabled={busy} onUseCurrent={clear} onKeep={() => setView((previous) => ({ ...previous, error: undefined, draft: { ...draft, base: value } }))} /> : null}
      <textarea className="input" rows={heading ? 6 : 4} autoFocus value={draft.text} disabled={busy || saving} maxLength={limit} aria-label={label} placeholder={placeholder} onChange={(event) => setView((previous) => ({ ...previous, error: undefined, draft: { ...draft, text: event.target.value } }))} />
      <ErrorNote error={error} />
      <div className="row" style={{ gap: 8 }}><button className="button small" aria-label={copy.saveLabel(label)} disabled={busy || saving || conflict} onClick={() => void save()}>{saving ? common.actions.saving : common.actions.save}</button><button className="button secondary small" aria-label={copy.cancelLabel(label)} disabled={busy || saving} onClick={clear}>{common.actions.cancel}</button></div>
    </> : <div className={value ? "inspector-text" : "faint"}>{value || empty}</div>}
  </div>;
}

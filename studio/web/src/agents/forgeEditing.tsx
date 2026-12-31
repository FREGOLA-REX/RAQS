// Agent Builder's hand-editing, saved versions and trial attempts (platform design §204, on §197.14–15 contracts).
// The build's state stays the server's: every save is acknowledged with its revision, a refusal keeps what was typed,
// and a request that may not have arrived is retried under the same operation id.

import { useEffect, useState } from "react";
import { get, request } from "../api.ts";
import { Markdown } from "../chat/Markdown.tsx";
import { ErrorNote, Spinner, useLoad } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { agents as copy } from "../i18n/agents.ts";
import { common } from "../i18n/common.ts";

const said = copy.editor;
const tried = copy.trials;

export type DraftDefinition = {
  name: string;
  role: { owns: string[]; notOwns: string[] };
  instructions: string;
  capabilities: string[];
  card: { summary: string; tags?: string[] };
  samples: string[];
  model?: { provider: string; modelId: string; thinking: string };
};

const CAPABILITIES: { id: string; label: string }[] = [
  { id: "read_research", label: said.capabilities.readResearch },
  { id: "research", label: said.capabilities.research },
  { id: "web", label: said.capabilities.web },
  { id: "read_files", label: said.capabilities.readFiles },
  { id: "files", label: said.capabilities.files },
  { id: "delegate", label: said.capabilities.delegate },
  { id: "pages", label: said.capabilities.pages },
];

type Fields = { name: string; summary: string; owns: string; notOwns: string; instructions: string; capabilities: string[]; samples: string[] };
type Receipt = { operation: { id: string; action: string; revision: number; editor: string | null; saved?: { revision: number } } };

const lines = (text: string) => text.split("\n").map((line) => line.trim()).filter(Boolean);
const fieldsOf = (draft: DraftDefinition): Fields => ({ name: draft.name, summary: draft.card.summary, owns: draft.role.owns.join("\n"), notOwns: draft.role.notOwns.join("\n"), instructions: draft.instructions, capabilities: [...draft.capabilities], samples: [...draft.samples] });
const definitionOf = (fields: Fields, draft: DraftDefinition): DraftDefinition => ({
  name: fields.name.trim(),
  role: { owns: lines(fields.owns), notOwns: lines(fields.notOwns) },
  instructions: fields.instructions,
  capabilities: fields.capabilities,
  card: { summary: fields.summary.trim(), tags: draft.card.tags ?? [] },
  samples: fields.samples.map((sample) => sample.trim()).filter(Boolean),
  // A save is the whole definition: the agent's own model stays unless the user removes it.
  ...(draft.model ? { model: draft.model } : {}),
});

/** One edit command, retried under its own id when its answer did not arrive (§197.15). */
async function edit(conversation: string, body: Record<string, unknown>): Promise<Receipt> {
  return request<Receipt>("POST", `/api/conversations/${conversation}/forge/edit`, body);
}

export function DraftEditor({ conversation, draft, revision, editor, onChanged }: { conversation: string; draft: DraftDefinition; revision: number; editor: string | null; onChanged(): void }) {
  // The editor epoch this browser holds, and its unsaved text: kept per build across navigation, never sent unasked.
  const [view, setView] = useViewState<{ mine?: string; fields?: Fields; saving?: string; saved?: number; error?: unknown }>(`forge-editor:${conversation}`, () => ({}));
  const [busy, setBusy] = useState(false);
  const mine = Boolean(view.mine && editor === view.mine);
  const elsewhere = Boolean(editor && editor !== view.mine);
  const run = async (body: Record<string, unknown>, label: string) => {
    if (busy) return undefined;
    setBusy(true);
    setView((previous) => ({ ...previous, saving: label, error: undefined }));
    try {
      const receipt = await edit(conversation, { ...body, revision });
      onChanged();
      return receipt;
    } catch (error) {
      setView((previous) => ({ ...previous, error }));
      return undefined;
    } finally {
      setBusy(false);
      setView((previous) => ({ ...previous, saving: undefined }));
    }
  };
  const begin = async (takeover = false) => {
    const receipt = await run({ action: "begin", operation: crypto.randomUUID(), ...(takeover ? { takeover: true } : {}) }, said.opening);
    if (receipt?.operation.editor) setView((previous) => ({ ...previous, mine: receipt.operation.editor!, fields: previous.fields ?? fieldsOf(draft), saved: undefined }));
  };
  const save = async (verify = true) => {
    if (!view.fields || !view.mine) return;
    const receipt = await run(
      { action: "save", operation: crypto.randomUUID(), editor: view.mine, definition: definitionOf(view.fields, draft), verify },
      verify ? said.savingVerify : common.actions.saving,
    );
    if (receipt) {
      if (verify && !receipt.operation.editor) {
        setView({ saved: receipt.operation.saved?.revision });
      } else if (receipt.operation.saved) {
        setView((previous) => ({ ...previous, saved: receipt.operation.saved!.revision }));
      }
    }
  };
  const release = async () => {
    if (!view.mine) return;
    const receipt = await run({ action: "release", operation: crypto.randomUUID(), editor: view.mine }, said.closing);
    if (receipt) setView({});
  };
  const set = (patch: Partial<Fields>) => setView((previous) => ({ ...previous, fields: { ...(previous.fields ?? fieldsOf(draft)), ...patch } }));
  if (!mine) {
    return <div className="stack" style={{ gap: 6 }}>
      {elsewhere ? <div className="faint">{said.elsewhere}</div> : null}
      <div className="row">
        <button className="button secondary small" disabled={busy} onClick={() => void begin(elsewhere)}>{elsewhere ? said.takeOver : said.editDetails}</button>
        {view.saving ? <span className="faint" role="status">{view.saving}</span> : null}
      </div>
      <ErrorNote error={view.error} />
    </div>;
  }
  const fields = view.fields ?? fieldsOf(draft);
  return <div className="forge-editor stack" aria-label={said.label}>
    <div className="faint">{said.intro}</div>
    <label className="field"><span>{said.name}</span><input className="input" value={fields.name} onChange={(event) => set({ name: event.target.value })} /></label>
    <label className="field"><span>{said.summary}</span><input className="input" value={fields.summary} onChange={(event) => set({ summary: event.target.value })} /></label>
    <div className="forge-editor-pair">
      <label className="field"><span>{said.owns}</span><textarea className="input" rows={5} value={fields.owns} onChange={(event) => set({ owns: event.target.value })} /></label>
      <label className="field"><span>{said.notOwns}</span><textarea className="input" rows={5} value={fields.notOwns} onChange={(event) => set({ notOwns: event.target.value })} /></label>
    </div>
    <label className="field"><span>{said.instructions}</span><textarea className="input" rows={14} value={fields.instructions} onChange={(event) => set({ instructions: event.target.value })} /></label>
    <fieldset className="field"><legend>{said.may}</legend>
      <div className="forge-editor-capabilities">
        {CAPABILITIES.map((capability) => <label key={capability.id} className="row" style={{ gap: 6 }}>
          <input type="checkbox" checked={fields.capabilities.includes(capability.id)} onChange={(event) => set({ capabilities: event.target.checked ? [...fields.capabilities, capability.id] : fields.capabilities.filter((item) => item !== capability.id) })} />
          <span>{capability.label}</span>
        </label>)}
      </div>
    </fieldset>
    <fieldset className="field"><legend>{said.samples}</legend>
      {fields.samples.map((sample, index) => <div key={index} className="row" style={{ alignItems: "flex-start", gap: 6 }}>
        <textarea className="input" rows={3} aria-label={said.sample(index + 1)} value={sample} onChange={(event) => set({ samples: fields.samples.map((item, at) => (at === index ? event.target.value : item)) })} />
        <button className="button quiet small" disabled={fields.samples.length <= 2} onClick={() => set({ samples: fields.samples.filter((_, at) => at !== index) })}>{said.remove}</button>
      </div>)}
      {fields.samples.length < 5 ? <button className="button quiet small" style={{ alignSelf: "flex-start" }} onClick={() => set({ samples: [...fields.samples, ""] })}>{said.addSample}</button> : null}
    </fieldset>
    <div className="row wrap" style={{ gap: 8 }}>
      <button className="button small" disabled={busy} onClick={() => void save(true)}>{said.saveVerify}</button>
      <button className="button secondary small" disabled={busy} onClick={() => void save(false)}>{said.saveDraft}</button>
      <button className="button quiet small" disabled={busy} onClick={() => void release()}>{common.actions.cancel}</button>
      <button className="button quiet small" disabled={busy} onClick={() => setView((previous) => ({ ...previous, fields: fieldsOf(draft), error: undefined }))}>{said.resetFields}</button>
      <span className="faint" role="status">{view.saving ?? (view.saved !== undefined ? said.savedAs(view.saved) : "")}</span>
    </div>
    <ErrorNote error={view.error} />
    <SavedVersions conversation={conversation} editor={view.mine!} revision={revision} onRestored={onChanged} />
  </div>;
}

/** The build's saved revisions; while editing, one can be restored as a new revision under the current base. */
function SavedVersions({ conversation, editor, revision, onRestored }: { conversation: string; editor: string; revision: number; onRestored(): void }) {
  const list = useLoad(get<{ revisions: { revision: number; version: string; entry: number }[] }>(`/api/conversations/${conversation}/forge/revisions`), [conversation, revision]);
  const [state, setState] = useState<{ busy?: boolean; error?: unknown; done?: number }>({});
  const restore = async (entry: number) => {
    setState({ busy: true });
    try {
      const receipt = await edit(conversation, { action: "restore", operation: crypto.randomUUID(), editor, entry, revision });
      setState({ done: receipt.operation.saved?.revision });
      onRestored();
    } catch (error) {
      setState({ error });
    }
  };
  const revisions = list.value?.revisions ?? [];
  if (revisions.length < 2) return null;
  return <details className="more">
    <summary>{said.savedVersions(revisions.length)}</summary>
    <ul className="steps">
      {[...revisions].reverse().map((item, index) => <li key={item.entry} className="row" style={{ justifyContent: "space-between" }}>
        <span>{said.revision(item.revision, index === 0)}</span>
        {index === 0 ? null : <button className="button quiet small" disabled={state.busy} onClick={() => void restore(item.entry)}>{said.restore}</button>}
      </li>)}
    </ul>
    {state.done !== undefined ? <div className="faint" role="status">{said.restored(state.done)}</div> : null}
    <ErrorNote error={state.error} />
  </details>;
}

type Attempt = { id: number; input: { revision?: number } | null; state: { status: string; outcome?: { status: string; result?: { results?: { passed: boolean }[] } | null } } };
type Trials = { current?: boolean; attempt?: number; trials: { number: number; task: string; process: string; answer: string; verdict?: { passed: boolean; reasons: string } }[] };

/** Every trial attempt of this build, newest first; a failed attempt stays readable after a repair (§197.14). */
export function TrialAttempts({ conversation, running, currentRevision }: { conversation: string; running: boolean; currentRevision: number | undefined }) {
  const attempts = useLoad(get<{ attempts: Attempt[] }>(`/api/conversations/${conversation}/forge/attempts`), [conversation, running]);
  const [chosen, setChosen] = useState<number | undefined>(undefined);
  const list = attempts.value?.attempts ?? [];
  const selected = chosen ?? list[0]?.id;
  useEffect(() => { if (!running) return; const timer = setInterval(() => { if (document.visibilityState === "visible") attempts.reload(); }, 5000); return () => clearInterval(timer); }, [conversation, running]);
  const summary = (attempt: Attempt) => {
    const results = attempt.state.outcome?.result?.results;
    const verdict = attempt.state.status !== "terminal" ? tried.running : results ? tried.passed(results.filter((result) => result.passed).length, results.length) : attempt.state.outcome?.status === "aborted" ? tried.stopped : tried.noReview;
    const draft = attempt.input?.revision !== undefined && attempt.input.revision !== currentRevision ? tried.earlier : "";
    return `${verdict}${draft}`;
  };
  return <div className="stack" style={{ gap: 10 }}>
    <ErrorNote error={attempts.error} />
    {attempts.loading && !attempts.value ? <span className="row faint" role="status"><Spinner />{tried.reading}</span> : null}
    {list.length > 1 ? <div className="forge-attempts" role="tablist" aria-label={tried.label} onKeyDown={(event) => {
      const idx = list.findIndex((item) => item.id === selected);
      if (idx < 0) return;
      const next = event.key === "ArrowRight" ? (idx + 1) % list.length : event.key === "ArrowLeft" ? (idx - 1 + list.length) % list.length : event.key === "Home" ? 0 : event.key === "End" ? list.length - 1 : -1;
      if (next < 0) return;
      event.preventDefault();
      setChosen(list[next]!.id);
      const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
      buttons[next]?.focus();
    }}>
      {list.map((attempt, index) => <button key={attempt.id} role="tab" aria-selected={attempt.id === selected} tabIndex={attempt.id === selected ? 0 : -1} className={`button quiet small${attempt.id === selected ? " active" : ""}`} onClick={() => setChosen(attempt.id)}>
        {tried.attempt(list.length - index, summary(attempt))}
      </button>)}
    </div> : null}
    {selected !== undefined ? <AttemptWork conversation={conversation} attempt={selected} running={running && selected === list[0]?.id} /> : list.length === 0 && !attempts.loading ? <span className="faint">{tried.none}</span> : null}
  </div>;
}

function AttemptWork({ conversation, attempt, running }: { conversation: string; attempt: number; running: boolean }) {
  const result = useLoad(get<Trials>(`/api/conversations/${conversation}/forge/trials?attempt=${attempt}`), [conversation, attempt, running]);
  useEffect(() => { if (!running) return; const timer = setInterval(() => { if (document.visibilityState === "visible") result.reload(); }, 5000); return () => clearInterval(timer); }, [conversation, attempt, running]);
  return <div className="stack" style={{ gap: 10 }}>
    <ErrorNote error={result.error} />
    {result.loading && !result.value ? <span className="row faint" role="status"><Spinner />{tried.readingWork}</span> : null}
    {result.value?.current === false ? <div className="faint">{tried.earlierDraft}</div> : null}
    {result.value?.trials.length === 0 ? <span className="faint">{tried.preparing}</span> : null}
    {result.value?.trials.map((trial) => <details className="more" key={trial.number}>
      <summary>{tried.trial(trial.number, trial.verdict ? (trial.verdict.passed ? tried.passedVerdict : tried.notPassed) : running ? common.states.working : tried.noReviewVerdict)}</summary>
      <div className="stack" style={{ gap: 10, marginTop: 8 }}>
        <details className="more"><summary>{tried.requestGiven}</summary><div className="source-text">{trial.task}</div></details>
        {trial.answer ? <Markdown text={trial.answer} /> : <div className="faint">{tried.noAnswer}</div>}
        {trial.verdict ? <div className="faint">{tried.review(trial.verdict.reasons)}</div> : null}
        <details className="more"><summary>{tried.evidence}</summary><pre className="tool-detail">{trial.process}</pre></details>
      </div>
    </details>)}
  </div>;
}

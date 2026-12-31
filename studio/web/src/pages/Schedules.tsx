// Existing scheduled work: clear timing, the original conversation and confirmed controls. No client scheduler.
import { useEffect, useRef } from "react";
import { call, get, request } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { Card, Empty, ErrorNote, Page, useLoad } from "../ui/kit.tsx";
import { workspaceNames, type WorkspaceNameCatalog } from "../ui/names.ts";
import { datasetName } from "../ui/sharedText.ts";
import { setViewState, useViewState } from "../ui/viewState.ts";
import { localizeRuntimeNote, readable } from "../ui/readable.ts";
import { SkeletonCards } from "../ui/Skeleton.tsx";
import { browserTimeZone, controlledSchedule, draftTiming, mergeSchedule, runReading, savedSchedule, SCHEDULE_STARTS, scheduleDate, scheduleDraft, scheduleWrite, startDraft, timingText, WEEKDAYS, type Schedule, type ScheduleDraft, type ScheduleRun } from "./scheduleReading.ts";
import { common } from "../i18n/common.ts";
import { data } from "../i18n/data.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { wave3 } from "../i18n/wave3.ts";
import { localizeAgentName } from "../ui/builtinAgents.ts";
import "./schedules.css";
export { timingText };

const copy = data.schedules;
type Listed = { schedules: Schedule[] };
type Action = { pending?: string; error?: unknown; notice?: string; attemptedGeneration?: number; acknowledgedGeneration?: number; requestedRun?: { generation: number; after: number } };
const query = get<Listed>("/api/schedules");
const recentRunning = (schedule: Schedule) => schedule.runs.some(run => run.outcome === "running");
const unresolvedPrevious = (schedule: Schedule) => schedule.runs.length > 0 && schedule.runs.every(run => run.outcome === "skipped");
const refreshable = (dataset: NonNullable<WorkspaceNameCatalog["datasets"]>[number]) => {
  const source = dataset.source as (NonNullable<typeof dataset.source> & { retrieved_at?: unknown; derived_from?: unknown }) | undefined;
  return source?.kind === "public" && Boolean(source.retrieved_at) && !source.derived && !source.derived_from;
};

function RunLine({ run, zone, names }: { run: ScheduleRun; zone: string; names: Map<string, string> }) {
  const state = runReading(run);
  return <li className={`schedule-run ${state.tone}`}>
    <span className="schedule-run-mark"><Icon name={state.icon} size={14} /></span>
    <div className="schedule-run-copy">
      <div className="schedule-run-head"><strong>{copy.run(run.n)}</strong><span>{state.label}</span>{run.late ? <span className="schedule-late">{copy.startedLate}</span> : null}</div>
      <div className="schedule-run-time"><span>{copy.due}<time dateTime={run.due}>{scheduleDate(run.due, zone)}</time></span>{run.started !== undefined ? <span>{copy.started(scheduleDate(run.started, zone))}</span> : null}{run.ended !== undefined ? <span>{copy.ended(scheduleDate(run.ended, zone))}</span> : null}</div>
      {run.note ? <p className="schedule-run-note">{localizeRuntimeNote(readable(run.note, names))}</p> : null}
    </div>
  </li>;
}

function ScheduleRow({ schedule, action, stale, names, onAct, onEdit }: { schedule: Schedule; action: Action; stale: boolean; names: Map<string, string>; onAct(action: "pause" | "resume" | "run" | "delete"): void; onEdit(): void }) {
  const [history, setHistory] = useViewState(`schedule-history:${schedule.id}`, () => false);
  const [instructionsOpen, setInstructionsOpen] = useViewState(`schedule-instructions:${schedule.id}`, () => false);
  const last = schedule.runs.at(-1), running = recentRunning(schedule), uncertain = unresolvedPrevious(schedule);
  const changing = Boolean(action.pending), queued = Boolean(action.requestedRun) || (schedule.timing.kind === "manual" && schedule.state === "active" && schedule.next !== null && !running);
  const zone = schedule.timing.kind === "cron" ? schedule.timing.zone : browserTimeZone();
  const blocked = changing || running || queued || uncertain;
  const headline = schedule.runs.findLast(run => run.outcome === "running") ?? last;
  const outcome = headline ? runReading(headline) : undefined;
  const notice = action.acknowledgedGeneration !== undefined && schedule.generation > action.acknowledgedGeneration ? undefined : action.notice;
  const error = action.attemptedGeneration !== undefined && schedule.generation > action.attemptedGeneration ? undefined : action.error;
  const next = schedule.state === "paused" ? copy.futurePaused : schedule.next ? copy.next(scheduleDate(schedule.next, zone), zone) : schedule.timing.kind === "manual" ? copy.ready : copy.noFurther;
  return <section data-schedule={schedule.id} aria-labelledby={`schedule-title-${schedule.id}`}><Card className="schedule-card">
    <div className="schedule-card-head">
      <span className="schedule-symbol"><Icon name={schedule.kind === "refresh" ? "database" : "clock"} size={19} /></span>
      <div className="schedule-heading"><span className="schedule-kicker">{schedule.kind === "refresh" ? copy.dataRefresh : copy.researchRequest}</span><h2 id={`schedule-title-${schedule.id}`}>{schedule.name}</h2></div>
      <span className={`schedule-state ${schedule.state}`}>{schedule.state === "paused" ? common.states.paused : schedule.timing.kind === "manual" ? copy.manual : schedule.timing.kind === "once" ? copy.oneTime : copy.active}</span>
    </div>
    {schedule.kind === "refresh" ? <p className="schedule-purpose">{copy.keepBefore}{schedule.dataset ? <a {...pageLink({ page: "dataset", params: { id: schedule.dataset } })}>{names.get(schedule.dataset) ?? copy.savedDataset}</a> : copy.savedDataset}{copy.keepAfter}</p> : <details className="schedule-instructions" open={instructionsOpen} onToggle={event => setInstructionsOpen(event.currentTarget.open)}><summary><span className="schedule-instructions-label">{copy.instructions} <Icon name="chevron" size={12} /></span><span className="schedule-instructions-preview" aria-hidden="true">{schedule.request}</span></summary><p>{schedule.request}</p>{schedule.agent || schedule.project ? <p className="faint">{copy.contextKept}</p> : null}</details>}
    <div className="schedule-timing"><Icon name="clock" size={13} /><span>{timingText(schedule.timing, zone)}</span>{schedule.kind === "request" ? <span className="schedule-limit">{copy.perRun(schedule.wallMinutes)}</span> : null}</div>
    <div className="schedule-next">{next}</div>
    {schedule.kind === "request" ? <p className="schedule-autonomy">{copy.approvals}</p> : null}
    {running && schedule.state === "paused" ? <p className="schedule-inline-note">{copy.pausedRunning}</p> : null}
    {uncertain ? <p className="schedule-inline-note">{copy.uncertain}</p> : null}
    <div className="schedule-actions">
      <button className="button secondary small" disabled={changing || running || queued || uncertain || stale} onClick={() => onAct("run")} title={schedule.state === "paused" ? copy.resumeRunHint : copy.runHint}>{queued ? copy.awaitingRecord : schedule.state === "paused" ? copy.resumeRun : copy.runNow}</button>
      <button className="button quiet small" disabled={changing || (stale && schedule.state === "paused")} onClick={() => onAct(schedule.state === "paused" ? "resume" : "pause")}>{schedule.state === "paused" ? copy.resume : copy.pause}</button>
      <button className="button quiet small" disabled={blocked || stale} onClick={onEdit}>{copy.edit}</button>
      {schedule.conversation ? <a className="button quiet small" {...pageLink({ page: "conversation", params: { id: schedule.conversation } })}>{headline?.outcome === "waits" ? copy.answer : copy.openConversation}<Icon name="open" size={12} /></a> : null}
      <button className="icon-button small schedule-delete" aria-label={copy.deleteLabel(schedule.name)} title={running || queued || uncertain ? copy.deleteWait : copy.deleteHint} disabled={blocked || stale} onClick={() => onAct("delete")}><Icon name="trash" size={14} /></button>
    </div>
    {action.pending || notice ? <p className="schedule-action-notice" role="status">{action.pending ?? notice}</p> : null}
    {error ? <div className="schedule-action-error"><p>{copy.notConfirmed}</p><ErrorNote error={error} /></div> : null}
    {last ? <details className={`schedule-history ${outcome!.tone}`} open={history} onToggle={event => setHistory(event.currentTarget.open)}><summary><span><Icon name={outcome!.icon} size={13} />{running ? copy.inProgress : outcome!.label}</span><span>{copy.recentRuns} <Icon name="chevron" size={12} /></span></summary><ol aria-label={copy.recentRunsFor(schedule.name)}>{[...schedule.runs].reverse().map(run => <RunLine key={run.n} run={run} zone={zone} names={names} />)}</ol><p className="schedule-history-zone">{copy.timesIn(zone)}{schedule.kind === "request" ? copy.readResponse : copy.refreshDetails}</p></details> : <p className="schedule-no-runs">{queued ? copy.sentUnrecorded : copy.noRuns}</p>}
  </Card></section>;
}

function ScheduleEditor({ initial, current, catalog, stale, known, onSaved, onCancel, onRefresh, onReload }: { initial?: Schedule; current?: Schedule; catalog: ReturnType<typeof useLoad<WorkspaceNameCatalog>>; stale: boolean; known: boolean; onSaved(schedule: Schedule): void; onCancel(): void; onRefresh(): void; onReload(schedule: Schedule): void }) {
  const [draft, setDraft] = useViewState<ScheduleDraft>(`schedule-draft:${initial?.id ?? "new"}`, () => scheduleDraft(initial, browserTimeZone()));
  const [status, setStatus] = useViewState<{ pending?: boolean; error?: unknown }>(`schedule-save:${initial?.id ?? "new"}`, () => ({}));
  const agents = useLoad(get<{ agents: { id: string; name: string }[] }>("/api/agents"), []);
  const projects = useLoad(get<{ projects: { id: string; name: string }[] }>("/api/projects"), []);
  const lock = useRef(false);
  const field = <K extends keyof ScheduleDraft>(name: K, value: ScheduleDraft[K]) => setDraft(previous => ({ ...previous, [name]: value }));
  const changed = Boolean(initial && current && current.generation !== draft.baseGeneration), missing = Boolean(initial && known && !stale && !current);
  const runBlocked = Boolean(current && (recentRunning(current) || unresolvedPrevious(current) || (current.state === "active" && current.timing.kind === "manual" && current.next !== null)));
  const datasets = (catalog.value?.datasets ?? []).filter(refreshable).sort((a, b) => b.end.localeCompare(a.end));
  const selectedKnown = datasets.some(row => row.id === draft.dataset);
  let preview = copy.previewIncomplete;
  try { preview = timingText(draftTiming(draft, initial)); } catch {}
  const save = async () => {
    if (lock.current || status.pending || changed || missing || runBlocked || (initial && (stale || !known))) return;
    let input;
    try { input = scheduleWrite(draft, initial); } catch (error) { setStatus({ error }); return; }
    lock.current = true; setStatus({ pending: true });
    try {
      const value = await request<unknown>(initial ? "PATCH" : "POST", initial ? `/api/schedules/${encodeURIComponent(initial.id)}` : "/api/schedules", input);
      const saved = savedSchedule(value, input, initial?.id);
      setDraft(scheduleDraft(initial ? saved : undefined, browserTimeZone())); setStatus({}); onSaved(saved);
    } catch (error) { setStatus({ error }); }
    finally { lock.current = false; setStatus(previous => ({ ...previous, pending: false })); }
  };
  return <Card className="schedule-editor" title={initial ? copy.editTitle : copy.newTitle}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <fieldset disabled={status.pending}>
        <div className="schedule-form-grid">
          <label className="schedule-field name">{copy.name}<input className="input" aria-label={copy.nameLabel} maxLength={120} required value={draft.name} onChange={event => field("name", event.target.value)} placeholder={copy.nameHint} /></label>
          <label className="schedule-field">{copy.whatItRuns}<select className="input" aria-label={copy.whatItRuns} value={draft.kind} onChange={event => field("kind", event.target.value as Schedule["kind"])}><option value="request">{copy.instructions}</option><option value="refresh">{copy.refreshMarket}</option></select></label>
          {draft.kind === "request" ? <label className="schedule-field wide">{copy.instructions}<textarea className="input" rows={4} aria-label={copy.instructions} maxLength={4000} required value={draft.request} onChange={event => field("request", event.target.value)} placeholder={copy.instructionsHint} /></label> : <div className="schedule-field wide"><label htmlFor="schedule-data">{copy.dataToRefresh}</label><select id="schedule-data" className="input" value={draft.dataset} required onChange={event => field("dataset", event.target.value)}><option value="">{copy.chooseData}</option>{draft.dataset && !selectedKnown ? <option value={draft.dataset}>{copy.previouslySaved}</option> : null}{datasets.map(row => <option key={row.id} value={row.id}>{datasetName(row.source, row.end)}</option>)}</select>{catalog.loading && !catalog.value ? <span className="faint">{copy.readingData}</span> : null}{catalog.error ? <><ErrorNote error={catalog.error} /><button type="button" className="link-button" onClick={catalog.reload}>{copy.retryData}</button></> : !datasets.length && catalog.value ? <span className="faint">{copy.noRefreshable}<a {...pageLink({ page: "data", params: {} })}>{copy.openData}</a>{copy.openDataAfter}</span> : null}</div>}
          <label className="schedule-field">{copy.when}<select className="input" aria-label={copy.when} value={draft.cadence} onChange={event => field("cadence", event.target.value as ScheduleDraft["cadence"])}><option value="weekdays">{copy.cadence.weekdays}</option><option value="daily">{copy.cadence.daily}</option><option value="weekly">{copy.cadence.weekly}</option><option value="every">{copy.cadence.every}</option><option value="once">{copy.cadence.once}</option><option value="manual">{copy.cadence.manual}</option><option value="custom">{copy.cadence.custom}</option></select></label>
          {draft.cadence === "weekly" ? <label className="schedule-field">{copy.day}<select className="input" aria-label={copy.dayLabel} value={draft.weekday} onChange={event => field("weekday", event.target.value)}>{[1, 2, 3, 4, 5, 6, 0].map(day => <option key={day} value={String(day)}>{WEEKDAYS[day]}</option>)}</select></label> : null}
          {draft.cadence === "weekdays" || draft.cadence === "daily" || draft.cadence === "weekly" ? <label className="schedule-field">{copy.time}<input className="input" type="time" aria-label={copy.timeLabel} required value={draft.time} onChange={event => field("time", event.target.value)} /></label> : null}
          {draft.cadence === "weekdays" || draft.cadence === "daily" || draft.cadence === "weekly" || draft.cadence === "custom" ? <label className="schedule-field">{copy.zone}<input className="input" list="schedule-zones" aria-label={copy.zone} required value={draft.zone} onChange={event => field("zone", event.target.value)} /><datalist id="schedule-zones">{["Asia/Shanghai", "America/New_York", "Europe/London", "Asia/Tokyo", "UTC"].map(zone => <option key={zone} value={zone} />)}</datalist></label> : null}
          {draft.cadence === "every" ? <label className="schedule-field">{copy.minutes}<input className="input" type="number" aria-label={copy.minutes} min={5} max={44640} step={1} required value={draft.minutes} onChange={event => field("minutes", event.target.value)} /></label> : null}
          {draft.cadence === "once" ? <label className="schedule-field wide">{copy.dateTime(browserTimeZone())}<input className="input" type="datetime-local" aria-label={copy.onceLabel} required value={draft.once} onChange={event => field("once", event.target.value)} /></label> : null}
          {draft.cadence === "custom" ? <label className="schedule-field wide">{copy.cron}<input className="input" aria-label={copy.cron} required value={draft.expression} onChange={event => field("expression", event.target.value)} placeholder="30 16 * * 1-5" /><span className="faint">{copy.cronFields}</span></label> : null}
          {draft.kind === "request" ? <label className="schedule-field">{copy.maxMinutes}<input className="input" type="number" aria-label={copy.maxMinutes} min={5} max={240} step="any" required value={draft.wallMinutes} onChange={event => field("wallMinutes", event.target.value)} /></label> : null}
          {draft.kind === "request" ? <label className="schedule-field">{wave3.schedules.tokenCap}<input className="input" type="number" min={1000} step={1000} placeholder="400000" value={draft.tokenCap} onChange={event => field("tokenCap", event.target.value)} /></label> : null}
          {draft.kind === "request" ? (
            <label className="schedule-field">
              {wave3.schedules.agent}
              <select className="input" value={draft.agent} onChange={event => field("agent", event.target.value)}>
                <option value="">{wave3.schedules.defaultAgent}</option>
                {(agents.value?.agents ?? []).map(a => <option key={a.id} value={a.id}>{localizeAgentName(a.id, a.name)}</option>)}
              </select>
            </label>
          ) : null}
          {draft.kind === "request" ? (
            <label className="schedule-field">
              {wave3.schedules.project}
              <select className="input" value={draft.project} onChange={event => field("project", event.target.value)}>
                <option value="">{wave3.schedules.noProject}</option>
                {(projects.value?.projects ?? []).map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </label>
          ) : null}
        </div>
        <div className="schedule-preview"><Icon name="clock" size={15} /><span>{preview}</span></div>
        {draft.cadence === "weekdays" ? <p className="schedule-form-note">{copy.weekdaysNote}</p> : null}
        {initial ? <p className="schedule-form-note">{copy.futureOnly}</p> : null}
        {changed || missing ? <div className="schedule-action-error"><p>{missing ? copy.missing : copy.changed}</p>{current ? <button type="button" className="button secondary small" onClick={() => { setDraft(scheduleDraft(current, browserTimeZone())); setStatus({}); onReload(current); }}>{copy.reload}</button> : null}</div> : null}
        {runBlocked ? <p className="schedule-inline-note">{copy.runBlocked}</p> : null}
        {status.error ? <div className="schedule-action-error"><ErrorNote error={status.error} /><button type="button" className="link-button" onClick={onRefresh}>{copy.refreshSaved}</button></div> : null}
        <div className="schedule-form-actions"><button className="button small" type="submit" disabled={changed || missing || runBlocked || Boolean(initial && (stale || !known))}>{status.pending ? common.actions.saving : initial ? copy.saveChanges : copy.create}</button><button className="button quiet small" type="button" onClick={() => { setDraft(scheduleDraft(current ?? initial, browserTimeZone())); setStatus({}); onCancel(); }}>{common.actions.cancel}</button></div>
      </fieldset>
    </form>
  </Card>;
}

export function Schedules() {
  const loaded = useLoad(query, []), catalog = useLoad(call<WorkspaceNameCatalog>("workspace.overview"), []);
  const [editor, setEditor] = useViewState<Schedule | "new" | undefined>("schedules:editor", () => undefined);
  const [actions, setActions] = useViewState<Record<string, Action>>("schedules:actions", () => ({}));
  const [notice, setNotice] = useViewState("schedules:notice", () => "");
  const locks = useRef(new Set<string>()), refresh = useRef(loaded.reload); refresh.current = loaded.reload;
  const rows = loaded.value?.schedules ?? [], names = workspaceNames(catalog.value ?? {});
  const fast = rows.some(recentRunning) || Object.values(actions).some(value => value.requestedRun) || rows.some(row => row.state === "active" && row.timing.kind === "manual" && row.next !== null);
  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;
    const start = () => { clearInterval(timer); if (!document.hidden) timer = setInterval(() => refresh.current(), fast ? 2500 : 30000); };
    const visible = () => { start(); if (!document.hidden) refresh.current(); };
    start(); document.addEventListener("visibilitychange", visible);
    return () => { clearInterval(timer); document.removeEventListener("visibilitychange", visible); };
  }, [fast]);
  useEffect(() => {
    if (!loaded.value) return;
    setActions(previous => {
      let changed = false; const next = { ...previous };
      for (const row of loaded.value!.schedules) {
        const asked = previous[row.id]?.requestedRun;
        if (asked && (row.runs.some(run => run.n > asked.after) || (row.state === "paused" && row.generation > asked.generation))) { next[row.id] = { ...previous[row.id], requestedRun: undefined, notice: row.runs.some(run => run.n > asked.after) ? copy.recordReceived : copy.pausedNotice }; changed = true; }
      }
      return changed ? next : previous;
    });
  }, [loaded.value, setActions]);
  const keep = (saved: Schedule) => loaded.patch(value => ({ schedules: mergeSchedule(value.schedules, saved) }));
  const act = async (schedule: Schedule, action: "pause" | "resume" | "run" | "delete") => {
    if (locks.current.has(schedule.id) || actions[schedule.id]?.pending || (action === "run" && (actions[schedule.id]?.requestedRun || recentRunning(schedule) || unresolvedPrevious(schedule)))) return;
    if (action === "delete" && !(await confirmDialog(copy.confirmDelete(schedule.name)))) return;
    locks.current.add(schedule.id);
    setActions(previous => ({ ...previous, [schedule.id]: { ...previous[schedule.id], attemptedGeneration: schedule.generation, pending: action === "run" ? copy.sendingRun : action === "delete" ? copy.deleting : action === "pause" ? copy.pausing : copy.resuming, error: undefined, notice: undefined } }));
    try {
      if (action === "delete") {
        const removed = await request<{ removed?: string }>("DELETE", `/api/schedules/${encodeURIComponent(schedule.id)}`);
        if (removed?.removed !== schedule.id) throw Error(copy.deleteUnconfirmed);
        loaded.patch(value => ({ schedules: value.schedules.filter(row => row.id !== schedule.id) })); setEditor(previous => previous !== "new" && previous?.id === schedule.id ? undefined : previous); setNotice(copy.deleted); setActions(previous => { const next = { ...previous }; delete next[schedule.id]; return next; });
      } else {
        const saved = controlledSchedule(await request<unknown>("POST", `/api/schedules/${encodeURIComponent(schedule.id)}/${action}`), schedule, action);
        keep(saved); setActions(previous => ({ ...previous, [schedule.id]: { acknowledgedGeneration: saved.generation, notice: action === "run" ? copy.runReceived : action === "pause" ? copy.pausedNotice : copy.resumedNotice, ...(action === "run" ? { requestedRun: { generation: saved.generation, after: Math.max(0, ...schedule.runs.map(run => run.n)) } } : previous[schedule.id]?.requestedRun ? { requestedRun: previous[schedule.id]!.requestedRun } : {}) } }));
      }
      loaded.reload();
    } catch (error) { setActions(previous => ({ ...previous, [schedule.id]: { ...previous[schedule.id], error, notice: undefined } })); }
    finally { locks.current.delete(schedule.id); setActions(previous => previous[schedule.id]?.pending ? ({ ...previous, [schedule.id]: { ...previous[schedule.id], pending: undefined } }) : previous); }
  };
  return <Page title={common.pages.schedules} actions={<button className="button small" disabled={!loaded.value || Boolean(loaded.error) || Boolean(editor)} onClick={() => { setNotice(""); setEditor("new"); }}><Icon name="plus" size={14} />{copy.newTitle}</button>}>
    {editor ? <ScheduleEditor key={editor === "new" ? "new" : editor.id} initial={editor === "new" ? undefined : editor} current={editor === "new" ? undefined : rows.find(row => row.id === editor.id)} catalog={catalog} stale={Boolean(loaded.error)} known={loaded.value !== undefined} onSaved={saved => { keep(saved); setEditor(previous => previous === editor ? undefined : previous); setNotice(copy.saved(saved.name)); loaded.reload(); }} onCancel={() => setEditor(undefined)} onRefresh={loaded.reload} onReload={saved => setEditor(saved)} /> : null}
    {notice ? <p className="schedule-page-notice" role="status">{notice}</p> : null}
    {loaded.error ? <div className="schedule-read-error"><span>{loaded.value ? copy.lastLoaded : copy.unreadable}</span><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{copy.retry}</button></div> : null}
    {!loaded.value && !loaded.error ? <SkeletonCards label={copy.reading} count={2} /> : null}
    {loaded.value && rows.length === 0 && !loaded.error && !editor ? <div className="schedule-empty"><span className="schedule-empty-mark"><Icon name="clock" size={28} /></span><Empty title={copy.none}>{copy.noneHint}</Empty><div className="schedule-starts" aria-label={copy.waysToStart}>{SCHEDULE_STARTS.map(start => <button key={start.key} type="button" className={`schedule-start ${start.key}`} onClick={() => { const newest = (catalog.value?.datasets ?? []).filter(refreshable).sort((a, b) => b.end.localeCompare(a.end))[0]; setViewState("schedule-draft:new", startDraft(start.key, browserTimeZone(), newest?.id)); setNotice(""); setEditor("new"); }}><span className="schedule-start-icon"><Icon name={start.icon} size={16} /></span><span><strong>{start.title}</strong><span>{start.detail}</span></span></button>)}</div><button className="link-button" onClick={() => { setViewState("schedule-draft:new", scheduleDraft(undefined, browserTimeZone())); setEditor("new"); }}>{copy.blank}</button></div> : null}
    {/* The two starts stay at hand once schedules exist, as compact choices above the list (§166). */}
    {loaded.value && rows.length > 0 && !editor ? <div className="schedule-starts-compact" aria-label={copy.startFromLabel}>
      <span className="faint">{copy.startFrom}</span>
      {SCHEDULE_STARTS.map(start => <button key={start.key} type="button" className={`button quiet small schedule-start-chip ${start.key}`} onClick={() => { const newest = (catalog.value?.datasets ?? []).filter(refreshable).sort((a, b) => b.end.localeCompare(a.end))[0]; setViewState("schedule-draft:new", startDraft(start.key, browserTimeZone(), newest?.id)); setNotice(""); setEditor("new"); }}><Icon name={start.icon} size={13} /> {start.title}</button>)}
    </div> : null}
    <div className="schedule-list">{rows.map(schedule => <ScheduleRow key={schedule.id} schedule={schedule} action={actions[schedule.id] ?? {}} stale={Boolean(loaded.error)} names={names} onEdit={() => { setNotice(""); setEditor(schedule); }} onAct={action => void act(schedule, action)} />)}</div>
  </Page>;
}

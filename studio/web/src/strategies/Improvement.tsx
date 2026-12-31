// A strategy's automatic research (platform design §32, product decision 20). The user starts it with a goal, the
// constraints a better version must keep, where to look and a budget; the goal and constraints are the strategy's rules.
// It then runs round after round: the Strategy Researcher varies a starting point the platform draws from the strongest
// configurations so far, every configuration is scored across blocks of the search period against the version in use,
// and when search finishes, its best runs once on the test within the remaining time. A time limit interrupts work
// and keeps completed evidence without offering an incompletely validated version. A confirmed version waits for the user. The user can pause, finish, adjust the
// goal or stop it at any time.

import { useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import { call, get, request } from "../api.ts";
import { pageLink } from "../router.ts";
import { Icon } from "../ui/icons.tsx";
import { ErrorNote, TableViewport, useLoad, when } from "../ui/kit.tsx";
import { percent, probability, signed } from "../ui/numbers.ts";
import { useViewState } from "../ui/viewState.ts";
import { DraftConflict } from "../ui/TextEditor.tsx";
import { type Figures, FiguresTable, span } from "./Period.tsx";
import { describeBetterMeans, describeRulesCosts } from "./rulesForm.ts";
import "./research-rounds.css";
import { roundActivity } from "./roundActivity.ts";
import { currentResearchDraft, researchAgainst, researchConclusion, researchDifference, researchDraftArguments, researchOutcomeLabel, researchSchedule, researchTestQualification, researchTestRows, type ResearchSubject } from "./researchReading.ts";
import { usePageReadingPosition } from "../ui/usePageReadingPosition.ts";
import { common } from "../i18n/common.ts";
import { confirmDialog } from "../ui/ConfirmDialog.tsx";
import { strategies as copy } from "../i18n/strategies.ts";
import { english } from "../i18n/words.ts";

const words = copy.improvement, shared = copy.shared;

type Objective = "excess_return" | "net_return" | "sharpe";
type Direction = "holdings" | "signal" | "costs" | "composition" | "construction";
export type Settings = { experiments: number; hours: number; round_experiments: number; patience: number; directions: Direction[]; after: "stop" | "fresh_test"; agent: string };
type Rules = { digest: string; objective: Objective; drawdown_not_worse: boolean; max_features: number; max_turnover: number | null; described: string; better_means: string; measurement?: Record<string,unknown> };
/** Where a campaign searches and what it keeps as its test, on the newest data; or why there is no room for one yet. */
export type Windows = { search_start: string; search_end: string; accept_start: string; accept_end: string; search_days: number; test_days: number; notes: string[] } | { waiting: string };
type Score = { blocks: { start: string; end: string; candidate: number | null; in_use: number | null; difference: number | null }[]; mean: number | null; wins: number; lower: number | null };
/** `versus`: a question's other controls, each scored the same way as against its baseline. */
type Entry = { round: number | null; described: string; direction: Direction; parent: string | null; figures: Figures; cv: Score | null; versus?: { name: string; cv: Score | null }[]; constraints: string[]; qualified: boolean };
type Round = {
  id: string;
  index: number | null;
  number: number;
  direction: Direction;
  parent: { kind: "in_use" | "archive"; described: string; round: number | null; cv: Score | null } | null;
  state: "open" | "dispatched" | "running" | "settled";
  study_id: string | null;
  outcome: { result: "improved" | "no_gain" | "rejected" | "failed"; reasons?: string[]; tried?: unknown[]; repeated?: number } | null;
  created: number;
};
type DiagnosticsStatus = "measured_ok" | "adverse" | "uncomputable";
type DiagnosticsLedger = {
  family_id: string | null;
  total_raw: number;
  unique_candidates: number;
  by_status: { completed: number; below_threshold: number; failed: number; cancelled: number; abandoned: number; running: number };
};
type Diagnostics = {
  trials: number;
  trials_raw?: number;
  assumed_independent_trials?: number | null;
  trials_effective?: number | null;
  effective_trials_used?: number | null;
  n_eff_status?: string;
  pbo: number | null;
  pbo_status?: string;
  deflated_sharpe: number | null;
  dsr_status?: string;
  configurations: number;
  purge_bars?: number;
  embargo_bars?: number;
  status?: DiagnosticsStatus;
  claims_robustness?: boolean;
  proof_required?: boolean;
  gate_action?: "allow" | "block" | "require_proof";
  reasons?: string[];
  ledger_summary?: DiagnosticsLedger | null;
};
type Outcome = {
  result: "proposed" | "found" | "not_confirmed" | "nothing_qualified" | "stopped" | "failed" | "time_limit";
  /** For a question's search that found something: the study and run to keep it from. */
  study?: string;
  run?: string;
  reasons?: string[];
  tried?: number;
  best?: Entry;
  against?: string;
  test?: { window: [string, string]; in_use: Figures; candidate: Figures; baseline?: string; controls?: { name: string; figures: Figures; confidence?: number | null }[]; confidence?: number | null; confidence_basis?: string };
  proposal_id?: string;
  /** What the user did with the version it proposed. */
  decision?: "draft" | "adopted" | "rejected" | "superseded";
  diagnostics?: Diagnostics;
};
/** Each sentence leads with its own space in English, since it follows the conclusion. */
const DECISION: Record<NonNullable<Outcome["decision"]>, string> = words.decision;
export type Campaign = {
  id: string;
  strategy: string;
  number: number;
  state: "running" | "paused" | "finishing" | "done" | "stopped";
  reason: string | null;
  windows: Exclude<Windows, { waiting: string }>;
  /** Looks at its test's days by other work before it started. */
  earlier_looks: number;
  settings: Settings;
  used: { experiments: number; seconds: number; rounds: number };
  baseline: { figures: Figures } | null;
  best: Entry | null;
  leaders: Entry[];
  tried: number;
  directions: { direction: Direction; rounds: number; improved: number; allowed: boolean }[];
  rounds: Round[];
  rules: string;
  objective: Objective;
  started: number;
  ended: number | null;
  outcome: Outcome | null;
};
export type Status = {
  strategy: string;
  kind?: "strategy" | "question";
  question?: { text: string; baseline: string; controls?: string[]; against?: string; ideas: string[]; origin: string | null };
  name: string;
  state: "off" | "on" | "paused" | "stopped";
  conversation: string | null;
  rules: Rules;
  settings: Settings;
  windows: Windows;
  test_looks: unknown[];
  campaign: Campaign | null;
  campaigns: { id: string; number: number; state: string; reason: string | null; started: number; ended: number | null; result: Outcome["result"] | null; rounds: number }[];
  next: { due: boolean; why: string };
};
export type Draft = { strategy: string; name: string; rules: Rules; changes: Record<string, unknown>; windows: Windows; test_looks: unknown[]; settings: Settings; running: Campaign | null; waiting: string[] };
/** Automatic research on a question (platform design §43.9): searched on its own measurement against a baseline, from
 * starting ideas; it proposes no version. */
export type QuestionDraft = {
  line: string;
  name: string;
  rules: Rules;
  windows: Exclude<Windows, { waiting: string }>;
  test_looks: unknown[];
  baseline: { name: string; described: string; strategy?: string };
  /** Every control a better configuration must beat, the baseline first. */
  controls?: { name: string; described: string }[];
  ideas: { name: string; described: string }[];
  settings: Settings;
  request: Record<string, unknown>;
  running: Campaign | null;
};

export const DIRECTIONS: Record<Direction, { label: string; meaning: string }> = words.directions;
const GOALS: Record<Objective, string> = {
  excess_return: words.goals.excessReturn,
  net_return: words.goals.netReturn,
  sharpe: words.goals.sharpe,
};
export const RESULT: Record<Outcome["result"], string> = {
  proposed: words.outcomes.proposed,
  found: words.outcomes.found,
  not_confirmed: words.outcomes.notConfirmed,
  nothing_qualified: words.outcomes.nothingQualified,
  time_limit: words.outcomes.timeLimit,
  stopped: words.outcomes.stopped,
  failed: words.outcomes.failed,
};
const ACTIVE = new Set(["running", "paused", "finishing"]);

const INSUFFICIENT_DAYS_RE =
  /^(\d+) trading days since the research \(its data ended ([^)]+)\): too few to search on at least (\d+) and hold out (\d+) as the test\./;
const TEST_TOO_SHORT_RE = /^A test of (\d+) trading days measures too little; use at least (\d+)$/;
const NOT_TRADING_DAY_RE = /^(.+) is not a trading day of the data$/;
const FRESH_TEST_NEEDED_RE =
  /^Waiting for newer data: a fresh test needs (\d+) trading days no work has looked at$/;

/** Translate engine-emitted strategy_windows / unattended waiting reasons into the active UI locale (UX-POLISH-05). */
export function localizeImprovementMessage(raw: string): string {
  const m = words.waitingMessages;
  const text = raw.trim();
  const insuff = INSUFFICIENT_DAYS_RE.exec(text);
  if (insuff) {
    return m.insufficientDays(Number(insuff[1]), insuff[2]!, Number(insuff[3]), Number(insuff[4]));
  }
  const tooShort = TEST_TOO_SHORT_RE.exec(text);
  if (tooShort) return m.testTooShort(Number(tooShort[1]), Number(tooShort[2]));
  const badDay = NOT_TRADING_DAY_RE.exec(text);
  if (badDay) return m.notTradingDay(badDay[1]!);
  const fresh = FRESH_TEST_NEEDED_RE.exec(text);
  if (fresh) return m.freshTestNeeded(Number(fresh[1]));
  switch (text) {
    case "Nothing has measured the version in use yet; a study of it comes first":
      return m.unmeasuredInUse;
    case "The strategy is not in use, so there is nothing to improve":
      return m.notInUse;
    case "A better version waits for your decision":
      return m.betterWaiting;
    case "Automatic research is off":
      return m.researchOff;
    case "Automatic research is paused":
      return m.researchPaused;
    case "Automatic research is stopped":
      return m.researchStopped;
    case "A campaign is under way":
      return m.campaignUnderWay;
    case "A question's search starts when you start it":
      return m.questionManualStart;
    case "The next campaign starts when you start it":
      return m.nextManualStart;
    case "The first campaign starts when you start it":
      return m.firstManualStart;
    case "Newer data gives a test nothing has looked at":
      return m.freshTestReady;
    default:
      return raw;
  }
}

/** A sentence from the engine continued inside another one. */
const lower = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
const hours = (seconds: number) => {
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? words.minutes(minutes) : minutes % 60 ? words.hoursMinutes(Math.floor(minutes / 60), minutes % 60) : words.hours(Math.floor(minutes / 60));
};
/** How far a configuration is ahead of the version in use per block, in the goal's own unit. */
const ahead = researchDifference;
const blocks = (score: Score | null) => (score && score.mean != null ? words.ofTotal(Math.round(score.wins * score.blocks.length), score.blocks.length) : "—");
/** Where a configuration was ahead: of `first` (the version in use, or a question's baseline) and of each other control. */
export const aheadIn = (entry: Entry, first: string) => [{ name: first, cv: entry.cv }, ...(entry.versus ?? [])].map((item) => words.aheadInBlocks(item.name, blocks(item.cv))).join(words.aheadJoin);

// Setting it up

type Form = { objective: Objective; drawdown: boolean; features: string; turnover: string; directions: Direction[]; experiments: string; hours: string; round: string; patience: string; after: Settings["after"] };
type SetupView = { form?: Form; base?: string; busy: boolean; error?: unknown };

const formOf = (rules: Rules, settings: Settings, changes: Record<string, unknown> = {}): Form => ({
  objective: (changes.objective as Objective) ?? rules.objective,
  drawdown: (changes.drawdown_not_worse as boolean) ?? rules.drawdown_not_worse,
  features: String(changes.max_features ?? rules.max_features),
  turnover: changes.max_turnover != null ? String(changes.max_turnover) : rules.max_turnover != null ? String(rules.max_turnover) : "",
  directions: [...settings.directions],
  experiments: String(settings.experiments),
  hours: String(settings.hours),
  round: String(settings.round_experiments),
  patience: String(settings.patience),
  after: settings.after,
});

/** What the form changes in the strategy's rules, and the campaign settings it sets; or what is wrong with it. */
function read(form: Form, rules: Rules, suggested: Record<string, unknown> = {}): { changes: Record<string, unknown>; settings: Partial<Settings> } | { problem: string } {
  const value = (text: string) => (text.trim() === "" ? NaN : Number(text));
  const [features, turnover, experiments, time, round, patience] = [value(form.features), form.turnover.trim() ? value(form.turnover) : null, value(form.experiments), value(form.hours), value(form.round), value(form.patience)];
  const problems = words.problems;
  if (!Number.isInteger(features) || features < 1 || features > 64) return { problem: problems.features };
  if (turnover !== null && !(turnover > 0 && turnover <= 500)) return { problem: problems.turnover };
  if (!Number.isInteger(experiments) || experiments < 20 || experiments > 600) return { problem: problems.experiments };
  if (!(time >= 0.5 && time <= 48)) return { problem: problems.hours };
  if (!Number.isInteger(round) || round < 4 || round > 60) return { problem: problems.round };
  if (!Number.isInteger(patience) || patience < 2 || patience > 20) return { problem: problems.patience };
  if (!form.directions.length) return { problem: problems.directions };
  const changes: Record<string, unknown> = {};
  if (form.objective !== rules.objective) changes.objective = form.objective;
  if (form.drawdown !== rules.drawdown_not_worse) changes.drawdown_not_worse = form.drawdown;
  if (features !== rules.max_features) changes.max_features = features;
  if (turnover !== rules.max_turnover) changes.max_turnover = turnover;
  if (suggested.measurement) changes.measurement = suggested.measurement;
  return { changes, settings: { experiments, hours: time, round_experiments: round, patience, directions: form.directions, after: form.after } };
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <label className="auto-field">
      <span className="auto-field-label">{label}</span>
      {children}
      {hint ? <span className="faint">{hint}</span> : null}
    </label>
  );
}

function ResearchActionError({ error }: { error: unknown }) {
  if (!error) return null;
  return <div className="research-action-error" role="alert"><strong>{words.actionError.title}</strong><p>{words.actionError.body}</p><details className="more"><summary>{words.actionError.reason}</summary><ErrorNote error={error}/></details></div>;
}

/** The goal and the constraints a better configuration keeps, measured against `against`: one form for a strategy's
 * automatic research and a question's. */
function RulesFields({ form, setForm, described, against, better }: { form: Form; setForm(form: Form): void; described: string; against: string; better: string }) {
  return (
    <div className="auto-basics">
      <section className="auto-group">
        <span className="section-label">{words.goal}</span>
        <div className="auto-row">
          <Field label={words.betterHigher}>
            <select className="input small" value={form.objective} onChange={(event) => setForm({ ...form, objective: event.target.value as Objective })}>
              {Object.entries(GOALS).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <span className="faint">{described}</span>
      </section>
      <section className="auto-group">
        <span className="section-label">{words.constraintsKept(better)}</span>
        <div className="auto-row">
          <label className="auto-check">
            <input type="checkbox" checked={form.drawdown} onChange={(event) => setForm({ ...form, drawdown: event.target.checked })} />
            {words.drawdownNoWorse(against)}
          </label>
        </div>
        <div className="auto-row">
          <Field label={words.featuresAtMost}>
            <input className="input small" type="number" min={1} max={64} value={form.features} onChange={(event) => setForm({ ...form, features: event.target.value })} />
          </Field>
          <Field label={words.turnoverAtMost} hint={words.turnoverHint}>
            <input className="input small" type="number" min={0} step="any" placeholder={shared.noLimit} value={form.turnover} onChange={(event) => setForm({ ...form, turnover: event.target.value })} />
          </Field>
        </div>
      </section>
    </div>
  );
}

function ResearchMeasurement({ rules, scope, summary = true }: { rules: Rules; scope: string; summary?: boolean }) {
  const cadence = researchSchedule(rules.measurement);
  const [open,setOpen] = useViewState(`research-measurement:${scope}:${rules.digest ?? "draft"}`,()=>false);
  if (!rules.measurement) return summary ? <p className="muted">{describeRulesCosts(rules)}</p> : null;
  return <section className="research-measurement" aria-label={words.measurementLabel}>
    {summary ? <p className="faint">{describeRulesCosts(rules)}</p> : null}
    {cadence ? <p><strong>{words.sharedRebalancing(cadence)}</strong>{words.scheduleGoverns}</p> : null}
    <details className="more" open={open} onToggle={event=>setOpen(event.currentTarget.open)}><summary>{words.definition}</summary><p className="faint">{words.definitionNote}</p><pre className="code-block">{JSON.stringify(rules.measurement,null,2)}</pre></details>
  </section>;
}

/** The goal, constraints, places to look and budget, for starting automatic research or adjusting the one under way. */
export function Setup({ scope, strategy, rules, settings, windows, testLooks, waiting: earlier, suggested, mode, onDone, onCancel, disabled = false }: { scope: string; strategy: string; rules: Rules; settings: Settings; windows?: Windows; testLooks?: unknown[]; waiting?: string[]; suggested?: Record<string, unknown>; mode: "start" | "adjust"; onDone(status: Status): void; onCancel?(): void; disabled?: boolean }) {
  const [view, setView] = useViewState<SetupView>(`automatic-research:${scope}:${strategy}:${mode}`, () => ({ busy: false }));
  const base = JSON.stringify([rules.digest, settings, windows ?? null, testLooks ?? [], earlier ?? [], suggested ?? {}]);
  const form = view.form ?? formOf(rules, settings, suggested);
  const { busy, error } = view;
  const conflict = view.form !== undefined && view.base !== base;
  const setForm = (form: Form) => setView((previous) => ({ ...previous, form, base: previous.base ?? base, error: undefined }));
  const setBusy = (busy: boolean) => setView((previous) => ({ ...previous, busy }));
  const setError = (error: unknown) => setView((previous) => ({ ...previous, error }));
  const parsed = read(form, rules, suggested);
  const waiting = windows && "waiting" in windows ? windows.waiting : null;
  const changing = "changes" in parsed && Object.keys(parsed.changes).length > 0;
  const toggle = (direction: Direction) => setForm({ ...form, directions: form.directions.includes(direction) ? form.directions.filter((item) => item !== direction) : [...form.directions, direction] });
  const submit = async () => {
    if (!("changes" in parsed) || busy || disabled || conflict) return;
    const submitted = view.form;
    const done = (status: Status) => {
      setView((previous) => previous.form === submitted ? { busy: false } : { ...previous, busy: false });
      onDone(status);
    };
    setBusy(true);
    setError(undefined);
    let rulesAcknowledged = false;
    try {
      if (mode === "start") {
        const started = await request<{ loop: Status }>("POST", `/api/strategies/${strategy}/improvement`, { settings: {...settings,...parsed.settings}, changes: parsed.changes, reason: english(copy).improvement.reasonStart });
        done(started.loop);
      } else {
        if (changing) {
          await request("PUT", `/api/strategies/${strategy}/rules`, { changes: parsed.changes, reason: english(copy).improvement.reasonAdjust });
          rulesAcknowledged = true;
        }
        const adjusted = await request<{ loop: Status }>("PUT", `/api/strategies/${strategy}/improvement/settings`, { settings: {...settings,...parsed.settings} });
        done(adjusted.loop);
      }
    } catch (failure) {
      setError(rulesAcknowledged ? new Error(words.settingsUnconfirmed(failure instanceof Error ? failure.message : String(failure)), { cause: failure }) : failure);
    } finally {
      setBusy(false);
    }
  };
  return (
    <fieldset className="auto-setup" aria-label={mode === "start" ? words.setupLabel : words.adjustLabel} disabled={busy || disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      {conflict && !busy ? <DraftConflict current={<><p>{describeBetterMeans(rules)}; {describeRulesCosts(rules)}.</p><pre className="code-block">{JSON.stringify({ settings, windows, suggested }, null, 2)}</pre></>} onUseCurrent={() => setView({ busy: false })} onKeep={() => setView((previous) => ({ ...previous, base, error: undefined }))} /> : null}
      <RulesFields form={form} setForm={setForm} described={words.measuredLikeInUse(describeRulesCosts(rules))} against={words.theVersionInUse} better={words.aBetterVersion} />
      <section className="auto-group">
        <span className="section-label">{words.whereToLook}</span>
        <div className="auto-directions">
          {(Object.keys(DIRECTIONS) as Direction[]).map((direction) => (
            <label key={direction} className={`auto-direction${form.directions.includes(direction) ? " on" : ""}`} title={DIRECTIONS[direction].meaning}>
              <input type="checkbox" checked={form.directions.includes(direction)} onChange={() => toggle(direction)} />
              <span>{DIRECTIONS[direction].label}</span>
              <span className="faint">{DIRECTIONS[direction].meaning}</span>
            </label>
          ))}
        </div>
      </section>
      <section className="auto-group">
        <span className="section-label">{words.budget}</span>
        <span className="faint">{words.budgetNote}</span>
        <div className="auto-row">
          <Field label={words.backtestsAll}>
            <input className="input small" type="number" min={20} max={600} value={form.experiments} onChange={(event) => setForm({ ...form, experiments: event.target.value })} />
          </Field>
          <Field label={words.hoursAtMost}>
            <input className="input small" type="number" min={0.5} max={48} step={0.5} value={form.hours} onChange={(event) => setForm({ ...form, hours: event.target.value })} />
          </Field>
          <Field label={words.backtestsRound} hint={words.roundHint}>
            <input className="input small" type="number" min={4} max={60} value={form.round} onChange={(event) => setForm({ ...form, round: event.target.value })} />
          </Field>
          <Field label={words.patience}>
            <input className="input small" type="number" min={2} max={20} value={form.patience} onChange={(event) => setForm({ ...form, patience: event.target.value })} />
          </Field>
        </div>
        <div className="auto-row">
          <label className="auto-check">
            <input type="radio" name={`after-${strategy}-${mode}`} checked={form.after === "fresh_test"} onChange={() => setForm({ ...form, after: "fresh_test" })} />
            {words.freshTest}
          </label>
          <label className="auto-check">
            <input type="radio" name={`after-${strategy}-${mode}`} checked={form.after === "stop"} onChange={() => setForm({ ...form, after: "stop" })} />
            {words.stopWhenDone}
          </label>
        </div>
      </section>
      {mode === "start" && windows ? (
        <div className="auto-note">
          {waiting ? (
            <span>{localizeImprovementMessage(waiting)}</span>
          ) : "search_start" in windows ? (
            <span>
              {words.searches(span([windows.search_start, windows.search_end]), windows.search_days, words.theVersionInUse, span([windows.accept_start, windows.accept_end]), windows.test_days)}
              {testLooks?.length ? <span className="draft-warning">{words.lookedTest}</span> : null}
            </span>
          ) : null}
        </div>
      ) : null}
      {mode === "start" && earlier?.length ? <div className="faint">{words.earlierWaiting}</div> : null}
      {mode === "adjust" ? <div className="faint">{words.adjustNote}</div> : null}
      {changing ? <div className="draft-warning">{words.changesRules}</div> : null}
      {"problem" in parsed ? <div className="draft-warning">{parsed.problem}</div> : null}
      <ResearchActionError error={error} />
      <div className="row" style={{ gap: 8 }}>
        <button className="button small" disabled={busy || conflict || "problem" in parsed || Boolean(waiting && mode === "start")} onClick={() => void submit()}>
          <Icon name={mode === "start" ? "play" : "check"} size={14} />
          {busy ? (mode === "start" ? words.starting : common.actions.saving) : mode === "start" ? words.start : words.apply}
        </button>
        {onCancel ? (
          <button className="button secondary small" disabled={busy} onClick={() => { setView({ busy: false }); onCancel(); }}>
            {common.actions.cancel}
          </button>
        ) : null}
        {!onCancel && view.form ? <button className="button secondary small" disabled={busy} onClick={() => setView({ busy: false })}>{words.resetDraft}</button> : null}
      </div>
    </fieldset>
  );
}

/** Refresh historical draft descriptions through their existing owner before another campaign; retain the original request and unsent form. */
function QuestionReview({ scope, draft, status, disabled, onDone, onReload }: {
  scope: string; draft: QuestionDraft; status: Status; disabled: boolean; onDone(status: Status): void; onReload(): void;
}) {
  const args = researchDraftArguments(draft.request, status.rules, status.settings);
  const preview = useLoad<QuestionDraft | undefined>(args ? call<QuestionDraft>("improvement.draft", args) : async () => undefined, [status.strategy, JSON.stringify(args)]);
  const current = currentResearchDraft(preview.value, draft, status.strategy);
  const unavailable = !args || Boolean(preview.error) || (!preview.loading && !current);
  const running = Boolean(current?.running);
  const review = words.review;
  return <div className="stack research-question-review" style={{ gap: 10 }}>
    <p className="faint">{review.kept}</p>
    {preview.loading ? <p className="faint" role="status">{review.refreshing}</p> : null}
    {unavailable ? <div role="alert" className="note">
      <p>{preview.error ? review.failed : !args ? review.incomplete : review.mismatch}{review.retained}</p>
      {preview.error ? <details className="more"><summary>{review.errorDetails}</summary><ErrorNote error={preview.error}/></details> : null}
    </div> : null}
    {running ? <div className="note" role="status">{review.running}<button className="link-button" onClick={onReload}>{review.refreshStatus}</button></div> : null}
    {!current ? <span className="section-label">{review.readOnly}</span> : null}
    <QuestionSetup scope={scope} draft={current ?? draft} disabled={disabled || preview.loading || unavailable || !current || running} onDone={onDone}/>
    <div><button className="button quiet small" disabled={preview.loading || !args} onClick={preview.reload}>{unavailable ? review.retry : review.refresh}</button></div>
  </div>;
}

/** Automatic research on a question, drafted by the assistant: what it is measured on and against, the ideas its first
 * round tries, where it looks and its budget, for the user to start. Its measurement and baseline are the draft's. */
export function QuestionSetup({ scope, draft, onDone, disabled = false }: { scope: string; draft: QuestionDraft; onDone(status: Status): void; disabled?: boolean }) {
  const [view, setView] = useViewState<SetupView>(`automatic-research:${scope}:${draft.line}:question`, () => ({ busy: false }));
  const form = view.form ?? formOf(draft.rules, draft.settings);
  const { busy, error } = view;
  const setForm = (next: Form) => setView((previous) => ({ ...previous, form: next, error: undefined }));
  const parsed = read(form, draft.rules);
  const toggle = (direction: Direction) => setForm({ ...form, directions: form.directions.includes(direction) ? form.directions.filter((item) => item !== direction) : [...form.directions, direction] });
  const several = (draft.controls?.length ?? 1) > 1;
  const start = async () => {
    if (!("settings" in parsed) || busy || disabled) return;
    setView((previous) => ({ ...previous, busy: true, error: undefined }));
    // The goal and constraints as the form has them; the engine keeps only what differs from its defaults.
    const rules = { ...draft.rules, ...parsed.changes } as Rules;
    const asked = { ...draft.request, objective: rules.objective, changes: { drawdown_not_worse: rules.drawdown_not_worse, max_features: rules.max_features, max_turnover: rules.max_turnover } };
    try {
      const started = await request<{ loop: Status }>("POST", "/api/improvement/lines", { request: asked, settings: { ...draft.settings, ...parsed.settings, after: "stop" } });
      if (started.loop.kind !== "question" || typeof started.loop.strategy !== "string" || !started.loop.strategy) throw Error(words.questionUnidentified);
      setView({ busy: false });
      onDone(started.loop);
    } catch (failure) {
      setView((previous) => ({ ...previous, busy: false, error: failure }));
    }
  };
  const windows = draft.windows;
  return (
    <fieldset className="auto-setup" aria-label={words.questionLabel} disabled={busy || disabled} style={{ border: 0, padding: 0, margin: 0, minWidth: 0 }}>
      <RulesFields form={form} setForm={setForm} described={words.measuredAs(describeRulesCosts(draft.rules))} against={several ? words.eachControl : words.theBaseline} better={words.aBetterConfiguration} />
      <ResearchMeasurement rules={draft.rules} scope={draft.line} summary={false}/>
      <section className="auto-group">
        <span className="section-label">{several ? words.controlsToBeat : words.baselineToBeat}</span>
        {several ? (
          <ul className="auto-ideas">
            {draft.controls!.map((control) => (
              <li key={control.name}>
                <strong>{control.name}</strong>: {control.described}
              </li>
            ))}
          </ul>
        ) : (
          <span>
            {draft.baseline.name}: {draft.baseline.described}
          </span>
        )}
      </section>
      <section className="auto-group">
        <span className="section-label">{words.startingIdeas}</span>
        <ul className="auto-ideas">
          {draft.ideas.map((idea) => (
            <li key={idea.name}>
              <strong>{idea.name}</strong>: {idea.described}
            </li>
          ))}
        </ul>
      </section>
      <section className="auto-group">
        <span className="section-label">{words.whereNext}</span>
        <div className="auto-directions">
          {(Object.keys(DIRECTIONS) as Direction[]).map((direction) => (
            <label key={direction} className={`auto-direction${form.directions.includes(direction) ? " on" : ""}`} title={DIRECTIONS[direction].meaning}>
              <input type="checkbox" checked={form.directions.includes(direction)} onChange={() => toggle(direction)} />
              <span>{DIRECTIONS[direction].label}</span>
              <span className="faint">{DIRECTIONS[direction].meaning}</span>
            </label>
          ))}
        </div>
      </section>
      <section className="auto-group">
        <span className="section-label">{words.budget}</span>
        <div className="auto-row">
          <Field label={words.backtestsAll}>
            <input className="input small" type="number" min={20} max={600} value={form.experiments} onChange={(event) => setForm({ ...form, experiments: event.target.value })} />
          </Field>
          <Field label={words.hoursAtMost}>
            <input className="input small" type="number" min={0.5} max={48} step={0.5} value={form.hours} onChange={(event) => setForm({ ...form, hours: event.target.value })} />
          </Field>
          <Field label={words.backtestsRound} hint={words.roundHint}>
            <input className="input small" type="number" min={4} max={60} value={form.round} onChange={(event) => setForm({ ...form, round: event.target.value })} />
          </Field>
          <Field label={words.patience}>
            <input className="input small" type="number" min={2} max={20} value={form.patience} onChange={(event) => setForm({ ...form, patience: event.target.value })} />
          </Field>
        </div>
      </section>
      <div className="auto-note">
        <span>
          {words.searches(span([windows.search_start, windows.search_end]), windows.search_days, several ? words.eachControl : words.theBaseline, span([windows.accept_start, windows.accept_end]), windows.test_days)}
          {draft.test_looks.length ? <span className="draft-warning">{words.lookedTest}</span> : null}
        </span>
      </div>
      <div className="faint">{words.noVersion}</div>
      {"problem" in parsed ? <div className="draft-warning">{parsed.problem}</div> : null}
      <ResearchActionError error={error} />
      <div className="row" style={{ gap: 8 }}>
        <button className="button small" disabled={busy || "problem" in parsed} onClick={() => void start()}>
          <Icon name="play" size={14} />
          {busy ? words.starting : words.start}
        </button>
      </div>
    </fieldset>
  );
}

// Under way

function Meter({ label, used, of, text }: { label: string; used: number; of: number; text: string }) {
  const share = Math.max(0, Math.min(1, of ? used / of : 0));
  return (
    <div className="auto-meter">
      <div className="row between">
        <span className="faint">{label}</span>
        <span className="auto-meter-text">{text}</span>
      </div>
      <div className="auto-meter-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={of} aria-valuenow={Math.min(used, of)}>
        <div className="auto-meter-fill" style={{ width: `${share * 100}%` }} />
      </div>
    </div>
  );
}

function roundText(round: Round): string {
  const text = words.roundText;
  if (round.state !== "settled") return round.study_id ? text.studyRunning : text.starting;
  const outcome = round.outcome!;
  const tried = outcome.tried?.length ?? 0;
  const measured = text.configurations(tried);
  if (outcome.result === "improved") return text.improved(measured);
  if (outcome.result === "no_gain") return `${text.noGain(measured)}${outcome.reasons?.length ? text.noGainReason(outcome.reasons[0]!) : ""}`;
  if (outcome.result === "rejected") return text.notCounted(outcome.reasons?.[0] ?? text.brokeRules);
  return text.didNotFinish(outcome.reasons?.[0] ?? text.unknownReason);
}

/** The strongest configurations so far, ranked by how consistently they beat the version in use. */
function Leaders({ entries, objective, first = shared.versionInUse }: { entries: Entry[]; objective: Objective; first?: string }) {
  const leaders = words.leaders;
  if (!entries.length) return <div className="faint">{leaders.empty}</div>;
  return (
    <TableViewport label={leaders.label}>
      <table className="table auto-leaders">
        <thead>
          <tr>
            <th scope="col">{leaders.configuration}</th>
            <th scope="col">{leaders.aheadInBlocks}</th>
            <th scope="col">{leaders.meanAdvantage}</th>
            <th scope="col" title={leaders.seTitle}>{leaders.se}</th>
            <th scope="col">{leaders.eligibility}</th>
          </tr>
        </thead>
        <tbody>
          {entries.map((entry, index) => (
            <tr key={`${entry.round}-${index}`}>
              <td className="auto-config">
                <span>{entry.described}</span>
                <span className="faint">
                  {leaders.roundDirection(entry.round ?? "", DIRECTIONS[entry.direction]?.label ?? entry.direction)}
                </span>
              </td>
              <td>{[{name:first,cv:entry.cv},...(entry.versus??[])].map((control,index)=><div key={`${index}:${control.name}`} className="research-control-score"><span>{control.name}</span><strong>{blocks(control.cv)}</strong></div>)}</td>
              <td>{[{name:first,cv:entry.cv},...(entry.versus??[])].map((control,index)=><div key={`${index}:${control.name}`} className={`research-control-score ${control.cv?.mean==null || control.cv.mean===0 ? "" : control.cv.mean>0 ? "rise":"fall"}`}><span className="sr-only">{control.name}: </span>{ahead(control.cv?.mean,objective)}</div>)}</td>
              <td>{[{name:first,cv:entry.cv},...(entry.versus??[])].map((control,index)=><div key={`${index}:${control.name}`} className="research-control-score"><span className="sr-only">{control.name}: </span>{ahead(control.cv?.lower,objective)}</div>)}</td>
              <td className="auto-qualifies">{entry.qualified ? <span className="status good"><Icon name="check" size={13} /> {leaders.yes}</span> : <span className="faint">{entry.constraints[0] ?? (entry.cv?.mean != null && entry.cv.mean > 0 ? leaders.notConsistent : leaders.notAhead)}</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableViewport>
  );
}

function Running({ status, campaign, busy, act, onAdjust, onNavigate }: { status: Status; campaign: Campaign; busy: boolean; act(run: () => Promise<{ loop: Status }>): void; onAdjust?(): void; onNavigate?(): void }) {
  const strategy = status.strategy;
  const settings = campaign.settings;
  const open = campaign.rounds.find((round) => round.state !== "settled");
  const settled = campaign.rounds.filter((round) => round.state === "settled");
  let stalled = 0;
  for (const round of [...settled].reverse()) {
    if (round.outcome?.result !== "no_gain" && round.outcome?.result !== "rejected") break;
    stalled += 1;
  }
  const text = words.running;
  const line =
    campaign.state === "finishing"
      ? text.finishing(campaign.reason ?? text.testingBest)
      : campaign.state === "paused"
        ? text.paused
        : open
          ? text.round(open.index ?? open.number, DIRECTIONS[open.direction]?.label.toLowerCase() ?? open.direction)
          : text.next;
  return (
    <div className="stack" style={{ gap: 14 }}>
      <div className="row between wrap" style={{ gap: 8 }}>
        <span className={`status ${campaign.state === "paused" ? "quiet" : "accent"}`}>
          {campaign.state === "paused" ? <Icon name="pause" size={13} /> : <span className="dot live" />}
          {line}
        </span>
        <div className="row wrap" style={{ gap: 4 }}>
          {status.conversation ? (
            <a className="button quiet small" {...pageLink({ page: "conversation", params: { id: status.conversation! } })} onClick={event => { pageLink({ page: "conversation", params: { id: status.conversation! } }).onClick(event); if(event.defaultPrevented) onNavigate?.(); }}>
              <Icon name="chat" size={14} /> {common.pages.conversation}
            </a>
          ) : null}
          {campaign.state !== "finishing" ? (
            <>
              {onAdjust ? <button className="button quiet small" disabled={busy} onClick={onAdjust}>
                <Icon name="pencil" size={14} /> {text.adjust}
              </button> : null}
              <button className="button quiet small" disabled={busy} onClick={() => act(() => request<{ loop: Status }>("PUT", `/api/strategies/${strategy}/improvement/settings`, { state: campaign.state === "paused" ? "on" : "paused" }))}>
                <Icon name={campaign.state === "paused" ? "play" : "pause"} size={14} /> {campaign.state === "paused" ? text.resume : text.pause}
              </button>
              <button className="button secondary small" disabled={busy || !campaign.tried} title={campaign.tried ? text.finishTitle : text.nothingYet} onClick={() => act(() => request<{ loop: Status }>("POST", `/api/strategies/${strategy}/improvement/finish`))}>
                <Icon name="check" size={14} /> {text.finish}
              </button>
              <button
                className="button quiet danger small"
                disabled={busy}
                onClick={() => void confirmDialog(text.stopConfirm).then((ok) => ok && act(() => request<{ loop: Status }>("PUT", `/api/strategies/${strategy}/improvement/settings`, { state: "stopped" })))}
              >
                <Icon name="stop" size={14} /> {text.stop}
              </button>
            </>
          ) : null}
        </div>
      </div>
      {campaign.state === "paused" ? <p className="faint">{text.pausedNote}</p> : null}
      <div className="auto-meters">
        <Meter label={text.backtests} used={campaign.used.experiments} of={settings.experiments} text={words.ofTotal(campaign.used.experiments, settings.experiments)} />
        <Meter label={text.time} used={campaign.used.seconds} of={settings.hours * 3600} text={words.ofTotal(hours(campaign.used.seconds), hours(settings.hours * 3600))} />
        <Meter label={text.stalled} used={stalled} of={settings.patience} text={words.ofTotal(stalled, settings.patience)} />
      </div>
      <dl className="facts compact">
        <dt>{words.goal}</dt>
        <dd>{text.betterMeans(describeBetterMeans(status.rules))}</dd>
        {status.kind === "question" ? <><dt>{text.comparedAgainst}</dt><dd>{researchAgainst(status)}</dd></> : null}
        <dt>{text.searches}</dt>
        <dd>
          {text.searchesBlock(span([campaign.windows.search_start, campaign.windows.search_end]))}
        </dd>
        <dt>{text.test}</dt>
        <dd>
          {text.testSpan(span([campaign.windows.accept_start, campaign.windows.accept_end]))}
          {campaign.earlier_looks ? (
            <>
              {text.keptAside}<span className="draft-warning">{text.lookedBefore}</span>
            </>
          ) : (
            text.unseen
          )}
        </dd>
        {campaign.baseline ? (
          <>
            <dt>{status.kind === "question" ? words.baseline : shared.versionInUse}</dt>
            <dd>
              {status.kind === "question" ? text.named(status.question?.baseline ?? words.baseline) : ""}{text.baselineFigures(signed(campaign.baseline.figures.net_return), signed(campaign.baseline.figures.excess_return), signed(campaign.baseline.figures.max_drawdown))}
            </dd>
          </>
        ) : null}
      </dl>
      <div className="stack" style={{ gap: 6 }}>
        <span className="section-label">{text.leaders(campaign.tried)}</span>
        <Leaders entries={campaign.leaders} objective={status.rules.objective} first={status.kind === "question" ? status.question?.baseline ?? words.baseline : shared.versionInUse} />
      </div>
      <Directions campaign={campaign} />
      <Rounds rounds={campaign.rounds} campaignState={campaign.state} />
    </div>
  );
}

function Directions({ campaign }: { campaign: Campaign }) {
  const shown = campaign.directions.filter((item) => item.allowed || item.rounds);
  return (
    <div className="auto-directions-used">
      {shown.map((item) => (
        <span key={item.direction} className={`badge${item.improved ? " good" : ""}`} title={DIRECTIONS[item.direction]?.meaning}>
          {DIRECTIONS[item.direction]?.label ?? item.direction} · {item.rounds ? `${words.used.rounds(item.rounds)}${item.improved ? words.used.better(item.improved) : ""}` : words.used.notTried}
        </span>
      ))}
    </div>
  );
}

function Rounds({ rounds, campaignState, open = rounds.length <= 3 }: { rounds: Round[]; campaignState: Campaign["state"]; open?: boolean }) {
  const [opened, setOpened] = useViewState<Record<string, boolean>>("research-rounds:reading", () => ({}));
  if (!rounds.length) return null;
  const list = words.roundList;
  return (
    <section className="research-rounds" aria-label={list.label}>
      <div className="row between wrap"><h3>{list.label} <span className="faint">{list.count(rounds.length)}</span></h3><span className="faint">{list.latest}</span></div>
      <div className="rounds-track" role="region" aria-label={list.recorded} tabIndex={0}>
        {[...rounds].reverse().map((round) => (
          <details key={round.id} className="research-round" open={opened[round.id] ?? open} onToggle={event=>{const shown=event.currentTarget.open;setOpened(previous=>previous[round.id]===shown?previous:{...previous,[round.id]:shown});}}>
            <summary><span className="round-token"><Icon name={round.state === "settled" && round.outcome?.result === "improved" ? "chart" : round.state === "settled" ? "file" : "flask"} size={17} /></span><span><strong>{list.round(round.index ?? round.number)}</strong><span>{DIRECTIONS[round.direction]?.label ?? round.direction}</span><span>{roundActivity(round,campaignState)}</span></span><Icon name="chevron" size={12} /></summary>
            <div className="round-row">
            <div className="row between wrap">
              <span>
                <span className="faint">{when(round.created)}</span>
              </span>
              {round.study_id ? (
                <a className="link-button" {...pageLink({ page: "study", params: { id: round.study_id! } })}>
                  {list.report}
                </a>
              ) : null}
            </div>
            <div className="faint">{!round.parent ? list.noStart : round.parent.kind === "archive" ? list.fromRound(round.parent.round, round.parent.described) : list.fromInUse}</div>
            <div className="faint">{round.state !== "settled" && ["paused","stopped","done"].includes(campaignState) ? list.noSettled : round.state === "settled" && !round.outcome ? copy.rounds.outcomeNotRecorded : roundText(round)}</div>
            </div>
          </details>
        ))}
      </div>
    </section>
  );
}

// Finished

/** What a finished campaign found, its one look at the test, and how much its choice may owe to luck. */
export function Result({ campaign, subject, onNavigate }: { campaign: Campaign; subject?: ResearchSubject; onNavigate?(): void }) {
  const measured = useRef<HTMLDetailsElement>(null);
  const [reading,setReading] = useViewState(`research-result:${campaign.id}`,()=>({measured:false,reasons:false}));
  const outcome = campaign.outcome;
  const objective = campaign.objective;
  const text = words.result;
  if (!outcome) return <p className="faint">{text.none}</p>;
  const diagnostics = outcome.diagnostics;
  const best = outcome.best ?? campaign.best;
  const testRows = outcome.test ? researchTestRows(outcome.test,subject) : [];
  const tone = outcome.result === "proposed" ? "accent" : outcome.result === "found" ? "good" : outcome.result === "failed" ? "bad" : "quiet";
  return (
    <div className="stack" style={{ gap: 10 }}>
      {/* The outcome as the campaign's headline, then what it used (platform design §154). */}
      <header className={`research-result-head ${tone}`}>
        <span className="research-result-icon" aria-hidden="true">
          <Icon name={outcome.result === "proposed" ? "spark" : outcome.result === "failed" ? "close" : outcome.result === "stopped" || outcome.result === "time_limit" ? "stop" : "check"} size={18} />
        </span>
        <span className="research-result-title">
          <strong>{researchOutcomeLabel(outcome.result, subject)}</strong>
          <span className="faint">{text.campaign(campaign.number)}{campaign.ended ? text.ended(when(campaign.ended)) : ""}</span>
        </span>
        <dl className="research-result-used">
          <div><dt>{text.roundsLabel(campaign.used.rounds)}</dt><dd>{campaign.used.rounds}</dd></div>
          <div><dt>{text.backtestsLabel(campaign.used.experiments)}</dt><dd>{campaign.used.experiments}</dd></div>
          <div><dt>{words.running.time}</dt><dd>{hours(campaign.used.seconds)}</dd></div>
        </dl>
      </header>
      {['failed','stopped','time_limit'].includes(outcome.result) && (campaign.reason || outcome.reasons?.length) ? <details className="more" open={reading.reasons} onToggle={event=>{const reasons=event.currentTarget.open;setReading(previous=>previous.reasons===reasons?previous:{...previous,reasons});}}><summary>{text.whyEnded}</summary>{[...new Set([campaign.reason,...(outcome.reasons??[])].filter((reason):reason is string=>Boolean(reason)))].map(reason=><p key={reason}>{reason}</p>)}</details> : null}
      <div className="research-result-conclusion">
        {researchConclusion(outcome, campaign.reason, subject)}
        {outcome.result === "proposed" ? DECISION[outcome.decision ?? "draft"] : null}
        {campaign.reason && (outcome.result === "proposed" || outcome.result === "not_confirmed" || outcome.result === "nothing_qualified") ? <span className="faint">{text.finishedBecause(lower(campaign.reason))}</span> : null}
      </div>
      {outcome.result === "proposed" && (outcome.decision ?? "draft") === "draft" ? (
        <div>
          <a className="button small" {...pageLink({ page: "strategy", params: { id: campaign.strategy } }, false, outcome.proposal_id ? `proposal:${outcome.proposal_id}` : undefined)} onClick={event => { pageLink({ page: "strategy", params: { id: campaign.strategy } }, false, outcome.proposal_id ? `proposal:${outcome.proposal_id}` : undefined).onClick(event); if(event.defaultPrevented) onNavigate?.(); }}>
            <Icon name="open" size={14} /> {text.reviewNew}
          </a>
        </div>
      ) : null}
      {outcome.result === "found" && outcome.study ? <div><a className="button small" {...pageLink({ page: "study", params: { id: outcome.study } })} onClick={event=>{pageLink({page:"study",params:{id:outcome.study!}}).onClick(event);if(event.defaultPrevented)onNavigate?.();}}>{text.openSelected} <Icon name="open" size={13}/></a></div> : null}
      {!outcome.test && campaign.tried > 0 ? <section className="research-retained"><strong>{text.retainedTitle}</strong><p>{text.retained(campaign.tried)}</p><div className="row wrap" style={{gap:14}}><button className="link-button" onClick={()=>{setReading(previous=>({...previous,measured:true}));requestAnimationFrame(()=>{const target=measured.current?.querySelector<HTMLElement>('summary');target?.focus({preventScroll:true});target?.scrollIntoView({block:'nearest',behavior:matchMedia('(prefers-reduced-motion: reduce)').matches?'instant':'smooth'});});}}>{text.readEvidence} <Icon name="chevron" size={12}/></button>{campaign.rounds.filter(round=>round.study_id).slice(-3).map(round=><a key={round.id} className="link-button" {...pageLink({page:"study",params:{id:round.study_id!}})}>{text.roundReport(round.index ?? round.number)} <Icon name="open" size={11}/></a>)}</div></section> : null}
      {best ? (
        <dl className="facts compact">
          <dt>{text.best}</dt>
          <dd>
            {text.bestAhead(best.described, aheadIn(best, subject?.kind === "question" ? subject.question?.baseline ?? words.theBaseline : words.theVersionInUse))}
          </dd>
        </dl>
      ) : null}
      {outcome.test ? <p className={`research-test-note ${campaign.earlier_looks ? "draft-warning" : "faint"}`}>{researchTestQualification(campaign.earlier_looks)}</p> : null}
      {testRows.some(row=>row.note) ? <p className="draft-warning">{text.missing}</p> : null}
      {outcome.test ? (
        <FiguresTable
          caption={`${text.caption(span(outcome.test.window))}${outcome.test.confidence != null ? text.confidence(percent(outcome.test.confidence)) : ""}`}
          rows={testRows}
        />
      ) : null}
      {outcome.test ? <p className="faint">{outcome.test.confidence_basis ?? text.resampling}</p> : null}
      {diagnostics ? (() => {
        const status: DiagnosticsStatus | null = diagnostics.status ?? (diagnostics.pbo == null && diagnostics.deflated_sharpe == null ? "uncomputable" : null);
        const statusTone = status === "measured_ok" ? "good" : status === "adverse" ? "bad" : "warn";
        const rawTrials = diagnostics.trials_raw ?? diagnostics.trials;
        const ledger = diagnostics.ledger_summary?.by_status;
        const nonCompleted = ledger ? (ledger.failed + ledger.cancelled + ledger.abandoned + ledger.below_threshold) : 0;
        const hasFacts =
          diagnostics.trials_effective != null
          || nonCompleted > 0
          || diagnostics.pbo != null
          || diagnostics.purge_bars != null
          || diagnostics.deflated_sharpe != null;
        return (
          <div className="auto-luck" data-mt-status={status ?? "legacy"}>
            <div className="row wrap" style={{ gap: 8, alignItems: "center" }}>
              <span className="section-label">{text.luck}</span>
              {status ? <span className={`badge ${statusTone}`}>{text.luckStatus[status]}</span> : null}
            </div>
            <span className="faint">
              {text.luckNote(diagnostics.configurations, rawTrials)}
            </span>
            {status === "adverse" ? <p className="draft-warning">{text.luckAdverseNote}</p> : null}
            {status === "uncomputable" ? <p className="draft-warning">{text.luckUncomputableNote}</p> : null}
            {hasFacts ? (
              <dl className="facts compact">
                {diagnostics.trials_effective != null ? (
                  <>
                    <dt>{text.trialsLabel}</dt>
                    <dd>
                      {text.luckEffective(rawTrials, diagnostics.trials_effective.toFixed(1))}
                      {nonCompleted > 0 ? ` ${text.luckLedgerNonCompleted(nonCompleted)}` : ""}
                    </dd>
                  </>
                ) : nonCompleted > 0 ? (
                  <>
                    <dt>{text.trialsLabel}</dt>
                    <dd>{text.luckLedgerNonCompleted(nonCompleted)}</dd>
                  </>
                ) : null}
                {diagnostics.pbo != null ? (
                  <>
                    <dt>{text.overfitting}</dt>
                    <dd>{text.pbo(probability(diagnostics.pbo))}</dd>
                  </>
                ) : null}
                {diagnostics.purge_bars != null ? (
                  <>
                    <dt>{text.validationWindowLabel}</dt>
                    <dd>{text.luckPurge(diagnostics.purge_bars, diagnostics.embargo_bars ?? 0)}</dd>
                  </>
                ) : null}
                {diagnostics.deflated_sharpe != null ? (
                  <>
                    <dt>{text.beyond}</dt>
                    <dd>{text.dsr(probability(diagnostics.deflated_sharpe))}</dd>
                  </>
                ) : null}
              </dl>
            ) : null}
            <p className="faint">{text.estimates}</p>
          </div>
        );
      })() : null}
      {campaign.leaders.length ? (
        <details ref={measured} className="more" open={reading.measured} onToggle={event=>{const open=event.currentTarget.open;setReading(previous=>previous.measured===open?previous:{...previous,measured:open});}}>
          <summary>{text.measured(campaign.tried)}</summary>
          <p className="faint">{text.measuredNote(GOALS[objective])}</p>
          <Leaders entries={campaign.leaders} objective={objective} first={subject?.kind === "question" ? subject.question?.baseline ?? words.baseline : shared.versionInUse} />
        </details>
      ) : null}
      <Rounds rounds={campaign.rounds} campaignState={campaign.state} open={false} />
    </div>
  );
}

// The panel

function CampaignHistory({ strategy, item, subject }: { strategy: string; item: Status["campaigns"][number]; subject?: ResearchSubject }) {
  const [open, setOpen] = useViewState(`research-history:${strategy}:${item.id}`,()=>false);
  return <details className="more" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary>{words.result.campaign(item.number)} · {item.result ? RESULT[item.result] : item.state} · {words.used.rounds(item.rounds)} · {when(item.started, true)}</summary>
    {open ? <PastCampaign strategy={strategy} id={item.id} {...(subject?{subject}: {})} /> : null}
  </details>;
}

function PastCampaign({ strategy, id, subject }: { strategy: string; id: string; subject?: ResearchSubject }) {
  const loaded = useLoad(get<{ campaign: Campaign }>(`/api/strategies/${strategy}/improvement/campaigns/${id}`), [strategy, id]);
  const campaign = loaded.value?.campaign;
  return <div className="stack">
    <ErrorNote error={loaded.error} />
    {loaded.error ? <div className="row wrap"><span className="faint">{campaign ? words.past.last : words.past.unreadable}</span><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{words.past.retry}</button></div> : null}
    {campaign ? <Result campaign={campaign} {...(subject?{subject}: {})} /> : loaded.loading ? <div className="faint">{words.past.loading}</div> : null}
  </div>;
}

export function ImprovementPanel({ strategy, onChange, onError }: { strategy: string; onChange(): void; onError(error: unknown): void }) {
  const loaded = useLoad(get<{ loop: Status }>(`/api/strategies/${strategy}/improvement`), [strategy]);
  const [view, setView] = useViewState<{ busy: boolean; mode?: "setup" | "adjust" }>(`strategy:${strategy}:automatic-research:${loaded.value?.loop.campaign?.id ?? "none"}`, () => ({ busy: false }));
  const { busy, mode } = view;
  const setBusy = (busy: boolean) => setView((previous) => ({ ...previous, busy }));
  const setMode = (mode?: "setup" | "adjust") => setView((previous) => ({ ...previous, mode }));
  const status = loaded.value?.loop;
  const campaign = status?.campaign;
  const actionLock = useMemo(() => ({ pending: false }), [strategy, campaign?.id]);
  const live = Boolean(campaign && ACTIVE.has(campaign.state));
  // What starting it would set, on the newest data; read again whenever a campaign starts or ends.
  const draft = useLoad(get<{ draft: Draft }>(`/api/strategies/${strategy}/improvement/draft`), [strategy, live, campaign?.id, mode]);
  // A campaign under way changes by itself; look again while it runs.
  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") loaded.reload(); }, 5000);
    return () => clearInterval(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [live]);
  const act = async (run: () => Promise<{ loop: Status }>) => {
    if (busy || actionLock.pending || loaded.error) return;
    actionLock.pending = true;
    setBusy(true);
    onError(undefined);
    try {
      const receipt = await run();
      loaded.set(receipt);
      loaded.reload();
      onChange();
    } catch (failure) {
      onError(failure);
    } finally {
      actionLock.pending = false;
      setBusy(false);
    }
  };
  const done = (next: Status) => {
    setMode(undefined);
    loaded.set({ loop: next });
    onChange();
  };
  const panel = words.panel;
  const feedback = loaded.error ? <div className="stack"><ErrorNote error={loaded.error} /><div className="row wrap"><span className="faint">{status ? panel.lastStatus : panel.statusUnreadable}</span><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{panel.retryStatus}</button></div></div> : null;
  if (!status) return feedback ?? <div className="faint">{panel.loading}</div>;
  if (live && campaign) {
    return <div className="stack">{feedback}{mode === "adjust" ? (
      <div className="stack" style={{ gap: 10 }}>
        <span className="section-label">{panel.adjust}</span>
        <Setup scope={`campaign:${campaign.id}`} strategy={strategy} rules={status.rules} settings={campaign.settings} mode="adjust" disabled={Boolean(loaded.error)} onDone={done} onCancel={() => setMode(undefined)} />
      </div>
    ) : (
      <Running status={status} campaign={campaign} busy={busy || Boolean(loaded.error)} act={(run) => void act(run)} onAdjust={() => setMode("adjust")} />
    )}</div>;
  }
  const setup = draft.value?.draft;
  const first = !campaign;
  return (
    <div className="stack" style={{ gap: 16 }}>
      {feedback}
      {first ? (
        <div className="auto-intro">
          <p>{panel.intro}</p>
          <ol><li>{panel.step1}</li><li>{panel.step2}</li><li>{panel.step3}</li></ol>
        </div>
      ) : (
        <Result campaign={campaign} />
      )}
      {!first && mode !== "setup" ? (
        <div className="row wrap" style={{ gap: 8 }}>
          <button className="button small" disabled={Boolean(loaded.error)} onClick={() => setMode("setup")}>
            <Icon name="play" size={14} /> {panel.startAgain}
          </button>
          {status.state === "on" ? <span className="faint">{localizeImprovementMessage(status.next.why)}</span> : null}
        </div>
      ) : null}
      {first || mode === "setup" ? (
        <div className="stack" style={{ gap: 10 }}>
        {draft.error ? <div className="stack"><ErrorNote error={draft.error} /><div className="row wrap"><span className="faint">{setup ? panel.lastSetup : panel.setupUnreadable}</span><button className="button secondary small" disabled={draft.loading} onClick={draft.reload}>{panel.retrySetup}</button></div></div> : null}
        {setup ? (
          <Setup scope={`strategy-page:${campaign?.id ?? "first"}`} strategy={strategy} rules={setup.rules} settings={setup.settings} windows={setup.windows} testLooks={setup.test_looks} waiting={setup.waiting} mode="start" disabled={Boolean(loaded.error || draft.error)} onDone={done} onCancel={first ? undefined : () => setMode(undefined)} />
        ) : draft.loading ? (
          <div className="faint">{panel.loading}</div>
        ) : null}
        </div>
      ) : null}
      {status.campaigns.length ? (
        <details className="more">
          <summary>{panel.earlier(status.campaigns.length)}</summary>
          <div className="stack" style={{ gap: 4 }}>
            {status.campaigns.map((item) => (
              <CampaignHistory key={item.id} strategy={strategy} item={item} />
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

/** Where a strategy's automatic research stands, in a line: for the strategies list and the strategy's header. */
export function standing(loop: { campaign: { state: string; open_round: { index: number | null; number: number } | null } | null } | undefined): string | null {
  if (!loop?.campaign) return null;
  if (loop.campaign.state === "paused") return words.standing.paused;
  if (loop.campaign.state === "finishing") return words.standing.finishing;
  return loop.campaign.open_round ? words.standing.round(loop.campaign.open_round.index ?? loop.campaign.open_round.number) : words.standing.improving;
}

/** The selected reader reuses its card's status/query and the same campaign controls; no second poll or writer. */
export function ResearchDetails({ status, draft, onStarted, error, actionError, loading, busy, onReload, act, onClose, initialTop = 0 }: {
  status: Status; error?: unknown; actionError?: unknown; loading: boolean; busy: boolean; onReload(): void;
  draft?: QuestionDraft; onStarted?(status:Status):void;
  act(run: () => Promise<{ loop: Status }>): void; onClose(top: number): void; initialTop?: number;
}) {
  const dialog = useRef<HTMLDialogElement>(null), head = useRef<HTMLElement>(null), title = useRef<HTMLHeadingElement>(null), restart = useRef<HTMLButtonElement>(null), top = useRef(initialTop), id = useId();
  const campaign = status.campaign;
  const [reviewing,setReviewing] = useViewState(`research-reader:${status.strategy}:${campaign?.id ?? "none"}:setup`,()=>false);
  usePageReadingPosition(dialog, `${status.strategy}:${campaign?.id ?? "none"}`, initialTop);
  useLayoutEffect(()=>{const element=head.current;if(!element)return;const update=()=>{if(dialog.current)dialog.current.style.scrollPaddingTop=`${Math.ceil(element.getBoundingClientRect().height)+16}px`;};const observer=new ResizeObserver(update);observer.observe(element);update();return()=>observer.disconnect();},[]);
  useEffect(() => { dialog.current?.showModal(); title.current?.focus({preventScroll:true}); return () => dialog.current?.close(); }, []);
  const remember = () => { top.current = dialog.current?.scrollTop ?? 0; };
  const close = () => { remember(); dialog.current?.close(); };
  const details = words.details;
  return <dialog ref={dialog} className="reader-dialog research-reader" data-stale={Boolean(error)} aria-labelledby={id} onCancel={remember} onClose={() => onClose(top.current)} onClick={event => {
    if (event.defaultPrevented && event.target instanceof Element && event.target.closest('a[href]')) close();
  }}>
    <header ref={head} className="research-reader-head"><div><span className="section-label">{status.kind === "question" ? details.titleQuestion : details.title}</span><h2 id={id} ref={title} tabIndex={-1}>{status.name}</h2></div><button className="button quiet small" onClick={close}>{common.actions.close} <Icon name="close" size={13}/></button></header>
    <div className="research-reader-body stack">
      {error ? <div className="note"><p>{details.stale}</p><ErrorNote error={error}/><button className="button secondary small" disabled={loading} onClick={onReload}>{details.retry}</button></div> : null}
      <ErrorNote error={actionError}/>
      {!campaign || campaign.rules===status.rules.digest ? <ResearchMeasurement rules={status.rules} scope={status.strategy}/> : <p className="note">{details.differs}</p>}
      {campaign ? ACTIVE.has(campaign.state)
        ? <Running status={status} campaign={campaign} busy={busy || Boolean(error)} act={act}/>
        : <Result campaign={campaign} subject={status}/>
        : <p className="faint">{details.none}</p>}
      {draft && onStarted && campaign && !ACTIVE.has(campaign.state) ? <section className="research-restart">{reviewing ? <><h3>{details.reviewNew}</h3><QuestionReview scope={`reader:${status.strategy}:${campaign.id}`} draft={draft} status={status} disabled={busy || loading || Boolean(error)} onReload={onReload} onDone={next=>{onStarted(next);setReviewing(false);}}/><button className="button quiet small" onClick={()=>{setReviewing(false);requestAnimationFrame(()=>restart.current?.focus());}}>{details.keepDraft}</button></> : <button ref={restart} className="button secondary small" disabled={busy || loading || Boolean(error)} onClick={()=>setReviewing(true)}>{details.reviewAnother} <Icon name="open" size={12}/></button>}</section> : null}
      {status.campaigns.length ? <section className="research-past stack"><h3>{details.earlier}</h3>{status.campaigns.map(item=><CampaignHistory key={item.id} strategy={status.strategy} item={item} subject={status}/>)}</section> : null}
      <footer className="research-reader-footer row wrap">
        {status.conversation ? <a className="button secondary small" {...pageLink({page:"conversation",params:{id:status.conversation}})}>{details.conversation} <Icon name="open" size={12}/></a> : null}
        {status.kind !== "question" ? <a className="link-button" {...pageLink({page:"strategy",params:{id:status.strategy,view:"improvement"}})}>{details.improvement}</a> : null}
        {status.question?.origin && status.question.origin !== status.conversation ? <a className="link-button" {...pageLink({page:"conversation",params:{id:status.question.origin}})}>{details.origin}</a> : null}
        {status.kind === "question" ? <span className="faint">{details.separate}</span> : null}
      </footer>
    </div>
  </dialog>;
}

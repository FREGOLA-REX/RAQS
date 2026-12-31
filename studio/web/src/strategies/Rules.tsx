// How a strategy is measured (platform design §31): its rules, which every study of it follows and only the user
// changes. A change is a new version of the rules with its reason; every figure of the strategy is measured again under
// it, and a next version waiting for the user is measured again before it is decided on.

import { Fragment, useMemo } from "react";
import { get, request } from "../api.ts";
import { Details, ErrorNote, useLoad, when } from "../ui/kit.tsx";
import { useViewState } from "../ui/viewState.ts";
import { DraftConflict } from "../ui/TextEditor.tsx";
import { costFacts } from "../ui/names.ts";
import { describeBetterMeans, describeRulesCosts, readRulesDraft, rulesDraftOf, type RulesDraft as Draft, type Objective } from "./rulesForm.ts";
export type { StrategyRules } from "./rulesForm.ts";
import type { StrategyRules } from "./rulesForm.ts";
import { common } from "../i18n/common.ts";
import { strategies as copy } from "../i18n/strategies.ts";

const words = copy.rules;

type View = { draft?: Draft; busy: boolean; error?: unknown };

/** The rules in a line, with the action that changes them and, folded, every earlier version and why it changed. */
export function RulesPanel({ strategy, onChange }: { strategy: string; onChange(): void }) {
  const loaded = useLoad(get<{ rules: StrategyRules }>(`/api/strategies/${strategy}/rules`), [strategy]);
  const [view, setView] = useViewState<View>(`strategy:${strategy}:rules`, () => ({ busy: false }));
  const { draft, busy, error } = view;
  const setDraft = (draft?: Draft) => setView((previous) => ({ ...previous, draft, error: undefined }));
  const setBusy = (busy: boolean) => setView((previous) => ({ ...previous, busy }));
  const setError = (error: unknown) => setView((previous) => ({ ...previous, error }));
  const rules = loaded.value?.rules;
  const lock = useMemo(() => ({ pending: false }), [strategy]);
  const parsed = draft ? readRulesDraft(draft) : undefined;
  const problem = parsed && "problem" in parsed ? parsed : undefined;
  const problemId = `rules-problem-${strategy}`;
  const field = (name: keyof Draft) => ({ "aria-invalid": problem?.field === name, "aria-describedby": problem?.field === name ? problemId : undefined });
  if (!rules) return loaded.error ? <div className="stack"><ErrorNote error={loaded.error} /><button className="button secondary small" disabled={loaded.loading} onClick={loaded.reload}>{words.retry}</button></div> : null;
  const save = async () => {
    if (!draft || busy || lock.pending || !parsed || !("value" in parsed) || loaded.error || draft.base !== rules.digest) return;
    lock.pending = true;
    const submitted = draft;
    setBusy(true);
    setError(undefined);
    try {
      const updated = await request<{ rules: StrategyRules }>("PUT", `/api/strategies/${strategy}/rules`, parsed.value);
      loaded.set(updated);
      setView((previous) => previous.draft === submitted ? { busy: false } : { ...previous, busy: false });
      onChange();
    } catch (failure) {
      setError(failure);
    } finally {
      lock.pending = false;
      setBusy(false);
    }
  };
  const earlier = rules.history.filter((item) => !item.in_force);
  return (
    <div className="rules stack" style={{ gap: 8 }}>
      <div className="row between wrap" style={{ gap: 8 }}>
        <span className="section-label">{words.title}</span>
        {draft ? null : (
          <button className="button secondary small" disabled={busy || Boolean(loaded.error)} onClick={() => setDraft(rulesDraftOf(rules))}>
            {words.change}
          </button>
        )}
      </div>
      {loaded.error ? <div className="faint">{words.stale} <button className="link-button" onClick={loaded.reload}>{words.retry}</button></div> : null}
      <dl className="facts compact">
        <dt>{words.costs}</dt>
        <dd>{(() => { const text = describeRulesCosts(rules); return text ? text[0]!.toUpperCase() + text.slice(1) : ""; })()}</dd>
        <dt>{words.better}</dt>
        <dd>{(() => { const text = describeBetterMeans(rules); return text ? text[0]!.toUpperCase() + text.slice(1) : ""; })()}</dd>
        <dt>{words.features}</dt>
        <dd>{words.atMost(rules.max_features)}</dd>
        <dt>{words.turnover}</dt>
        <dd>{rules.max_turnover == null ? copy.shared.noLimit : words.turnoverAtMost(rules.max_turnover)}</dd>
      </dl>
      <Details title={words.components}>
        <dl className="facts compact">
          {costFacts({ ...rules.measurement, price_slippage_bps: rules.measurement.execution?.price_slippage_bps, impact_cost: rules.measurement.execution?.impact_cost }, rules.measurement.sell_tax).map(([label, value]) => <Fragment key={label}><dt>{label}</dt><dd>{value}</dd></Fragment>)}
          {rules.measurement.custom_costs ? <><dt>{words.custom}</dt><dd>{words.customMethod(rules.measurement.custom_costs.method)}</dd></> : null}
        </dl>
      </Details>
      {draft ? (
        <fieldset className="stack" aria-label={words.fieldset} disabled={busy} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, gap: 8 }}>
          {draft.base !== rules.digest && !busy ? <DraftConflict current={<><p>{describeRulesCosts(rules)}</p><p>{describeBetterMeans(rules)}</p><p>{words.conflictLimits(rules.max_features, String(rules.max_turnover ?? words.noLimit))}</p></>} onUseCurrent={() => setDraft(undefined)} onKeep={() => setDraft({ ...draft, base: rules.digest })} /> : null}
          <div className="faint">{words.explain}</div>
          <div className="row wrap" style={{ gap: 12 }}>
            <label className="field-inline">
              {words.fee}
              <input className="input small" type="number" min={0} max={1000} step="any" {...field("fee")} value={draft.fee} onChange={(event) => setDraft({ ...draft, fee: event.target.value })} />
            </label>
            <label className="field-inline">
              {words.slippage}
              <input className="input small" type="number" min={0} max={1000} step="any" {...field("slippage")} value={draft.slippage} onChange={(event) => setDraft({ ...draft, slippage: event.target.value })} />
            </label>
            <label className="field-inline">
              {words.tax}
              <select className="input small" {...field("tax")} value={draft.tax} onChange={(event) => setDraft({ ...draft, tax: event.target.value as Draft["tax"] })}>
                {draft.tax === "unknown" ? <option value="unknown" disabled>{words.taxUnknown}</option> : null}
                <option value="none">{words.taxNone}</option>
                <option value="a_share">{words.taxAShare}</option>
                <option value="flat">{words.taxFlat}</option>
              </select>
            </label>
            {draft.tax === "flat" ? (
              <label className="field-inline">
                {words.taxBps}
                <input className="input small" type="number" min={0} max={1000} step="any" {...field("taxBps")} value={draft.taxBps} onChange={(event) => setDraft({ ...draft, taxBps: event.target.value })} />
              </label>
            ) : null}
            <label className="field-inline">
              {words.fills}
              <select className="input small" {...field("fill")} value={draft.fill} onChange={(event) => setDraft({ ...draft, fill: event.target.value })}>
                {!["next_open", "next_close"].includes(draft.fill) ? <option value={draft.fill} disabled>{words.fillUnknown}</option> : null}
                <option value="next_open">{words.nextOpen}</option>
                <option value="next_close">{words.nextClose}</option>
              </select>
            </label>
          </div>
          <div className="row wrap" style={{ gap: 12 }}>
            <label className="field-inline">
              {words.better}
              <select className="input small" value={draft.objective} onChange={(event) => setDraft({ ...draft, objective: event.target.value as Objective })}>
                <option value="excess_return">{words.objectives.excessReturn}</option>
                <option value="net_return">{words.objectives.netReturn}</option>
                <option value="sharpe">{words.objectives.sharpe}</option>
              </select>
            </label>
            <label className="field-inline">
              <input type="checkbox" checked={draft.drawdown} onChange={(event) => setDraft({ ...draft, drawdown: event.target.checked })} />
              {words.drawdown}
            </label>
            <label className="field-inline">
              {words.featuresAtMost}
              <input className="input small" type="number" min={1} max={64} {...field("features")} value={draft.features} onChange={(event) => setDraft({ ...draft, features: event.target.value })} />
            </label>
            <label className="field-inline">
              {words.turnoverLabel}
              <input className="input small" type="number" min={0} max={500} step="any" {...field("turnover")} placeholder={copy.shared.noLimit} value={draft.turnover} onChange={(event) => setDraft({ ...draft, turnover: event.target.value })} />
              {words.timesAYear}
            </label>
          </div>
          <label className="field-inline">{words.reason}<input className="input" placeholder={words.reasonPlaceholder} required {...field("reason")} value={draft.reason} onChange={(event) => setDraft({ ...draft, reason: event.target.value })} /></label>
          {problem ? <div id={problemId} className="draft-warning" role="status">{problem.problem}</div> : null}
          <ErrorNote error={error} />
          <div className="row" style={{ gap: 8 }}>
            <button className="button small" disabled={busy || Boolean(loaded.error) || draft.base !== rules.digest || Boolean(problem)} onClick={() => void save()}>
              {busy ? common.actions.saving : words.use}
            </button>
            <button className="button secondary small" disabled={busy} onClick={() => setDraft(undefined)}>
              {common.actions.cancel}
            </button>
          </div>
        </fieldset>
      ) : null}
      {earlier.length ? (
        <details className="more">
          <summary>{words.earlier(earlier.length)}</summary>
          <div className="stack" style={{ gap: 4 }}>
            {[...rules.history.filter((item) => item.in_force), ...earlier].map((item) => (
              <div key={item.digest} className="faint">
                {when(item.created, true)} · {item.in_force ? words.inForce : ""}
                {item.reason}
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  );
}

// Reading language over recorded campaign facts; no scoring, selection or acceptance policy.
import { points, signedNumber } from "../ui/numbers.ts";
import { report as catalog } from "../i18n/report.ts";
const copy = catalog.research;
export type ResearchOutcome = "proposed" | "found" | "not_confirmed" | "nothing_qualified" | "stopped" | "failed" | "time_limit";
export type ResearchSubject = { kind?: "strategy" | "question"; question?: { baseline: string; against?: string; /** Additional controls, excluding the separately recorded baseline. */ controls?: string[] } };

/** Adapt the recorded question request to the existing draft reader; preserve pinned candidates rather than resolving today's adopted versions. */
export function researchDraftArguments(request: Record<string, unknown>, rules: { objective: string; drawdown_not_worse: boolean; max_features: number; max_turnover: number | null }, settings: unknown): Record<string, unknown> | undefined {
  const object = (value: unknown): Record<string, unknown> | undefined => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  const baseline = object(request.baseline);
  if (!baseline || !object(baseline.candidate) || (baseline.others !== undefined && !Array.isArray(baseline.others))) return undefined;
  const controls = [baseline, ...(baseline.others as unknown[] ?? [])].map(control => object(control)?.candidate);
  if (controls.some(control => !object(control)) || typeof request.question !== "string" || typeof request.dataset !== "string" || !object(request.protocol) || !Array.isArray(request.ideas)) return undefined;
  return {
    question: request.question, dataset: request.dataset, protocol: request.protocol, ideas: request.ideas,
    baseline: controls.length === 1 ? controls[0] : controls,
    objective: rules.objective,
    changes: { ...object(request.changes), drawdown_not_worse: rules.drawdown_not_worse, max_features: rules.max_features, max_turnover: rules.max_turnover },
    settings,
  };
}

/** A current preview is usable only for this question; the original request keeps its source/project/actor identity. */
export function currentResearchDraft<T extends { line: string; request: Record<string, unknown> }>(preview: T | undefined, original: { request: Record<string, unknown> }, expectedLine: string): (Omit<T, "request"> & { request: Record<string, unknown> }) | undefined {
  return preview?.line === expectedLine ? { ...preview, request: original.request } : undefined;
}
/** Retire old forms by subject, but consolidate live cards only by an exact recorded resource reference. */
export function researchReferences(mentions: readonly {call:string;kind:"strategy"|"question";resource:string;draft:boolean}[]) {
  const forms=new Map<string,string>(),references=new Map<string,string>(),superseded=new Set<string>(),repeated=new Set<string>();
  for(const mention of mentions) {
    if(mention.draft){const key=mention.kind==="question"?"question":`strategy:${mention.resource}`;const previous=forms.get(key);if(previous)superseded.add(previous);forms.set(key,mention.call);}
    const key=`${mention.kind}:${mention.resource}`,previous=references.get(key);if(previous)repeated.add(previous);references.set(key,mention.call);
  }
  return {superseded,repeated};
}
/** Engine block scores are arithmetic metric differences: return deltas use percentage points. */
export function researchDifference(value: number | null | undefined, objective: "excess_return" | "net_return" | "sharpe"): string {
  if (value == null || !Number.isFinite(value)) return "—";
  return objective === "sharpe" ? copy.sharpe(signedNumber(value)) : points(value);
}
export function researchAgainst(subject?: ResearchSubject): string {
  if(subject?.kind!=="question")return copy.versionInUse;
  const names=[subject.question?.baseline??copy.baseline,...(subject.question?.controls??[])];
  return subject.question?.against??(names.length>1?copy.eachControl(names.join(copy.and)):names[0]!);
}
export function researchOutcomeLabel(result: ResearchOutcome, subject?: ResearchSubject): string {
  const against = researchAgainst(subject);
  return {
    proposed: copy.outcome.proposed,
    found: copy.outcome.found(against),
    not_confirmed: copy.outcome.notConfirmed,
    nothing_qualified: copy.outcome.nothingQualified(against),
    time_limit: copy.outcome.timeLimit,
    stopped: subject?.kind === "question" ? copy.outcome.researchStopped : copy.outcome.stopped,
    failed: copy.outcome.failed,
  }[result];
}
/** The engine writes reasons as clauses, for a reader to place; one standing alone ends as a sentence. */
const sentence = (text: string) => (/[.!?。！？]$/.test(text) ? text : `${text}.`);
const PBO_BREACH_RE = /^Purged CSCV probability of backtest overfitting is ([0-9.]+)% \(threshold < ([0-9.]+)%\)\.?$/i;
const DSR_BREACH_RE = /^Untruncated deflated Sharpe probability is ([0-9.]+)% \(threshold >= ([0-9.]+)% across ([^ ]+) effective \/ ([0-9]+) raw trials\)\.?$/i;
const GENERIC_MT_ADVERSE_RE = /^Multiple-testing diagnostics flagged elevated overfitting or selection-luck risk\.?$/i;

/** Localize known structured engine multiple-testing gate reasons so ZH UI never splices raw English prose. */
export function localizeResearchReason(reason: string, mt = copy.mtReasons): string {
  const trimmed = reason.trim();
  const pbo = PBO_BREACH_RE.exec(trimmed);
  if (pbo) return mt.pboBreach(pbo[1]!, pbo[2]!);
  const dsr = DSR_BREACH_RE.exec(trimmed);
  if (dsr) return mt.dsrBreach(dsr[1]!, dsr[2]!, dsr[3]!, dsr[4]!);
  if (GENERIC_MT_ADVERSE_RE.test(trimmed)) return mt.genericAdverse;
  return sentence(trimmed);
}

export function researchConclusion(outcome: { result: ResearchOutcome; reasons?: string[] }, reason: string | null, subject?: ResearchSubject): string {
  const against = researchAgainst(subject), question = subject?.kind === "question";
  const words = copy.conclusion;
  const unproven = question ? words.noFinalImprovement : words.noNewVersion;
  switch (outcome.result) {
    case "proposed": return words.proposed(against);
    case "found": return words.found(against);
    case "not_confirmed": return `${words.notConfirmed(against)}${outcome.reasons?.length ? ` ${outcome.reasons.map((item) => localizeResearchReason(item)).join(" ")}` : ""}${question ? words.notEveryControl : words.noNewVersion}`;
    case "nothing_qualified": return words.nothingQualified(against);
    case "time_limit": return `${words.timeLimit}${unproven}`;
    case "failed": return `${words.failed}${unproven}`;
    default: return `${sentence(reason ?? outcome.reasons?.[0] ?? words.ended)}${words.preserved}${unproven}`;
  }
}
/** Preserve every supplied control and its figures; the primary baseline is not the entire comparison. */
export function researchTestRows<T>(test: { in_use: T; candidate: T; baseline?: string; controls?: { name: string; figures: T }[] }, subject?: ResearchSubject): {label:string;figures?:T;note?:string}[] {
  const remaining = [...(test.controls ?? [])];
  const rows: {label:string;figures?:T;note?:string}[] = [{ label: test.baseline ?? (subject?.kind === "question" ? subject.question?.baseline ?? copy.baselineRow : copy.versionInUseRow), figures: test.in_use }];
  for(const name of subject?.kind === "question" ? subject.question?.controls ?? [] : []) {
    const index = remaining.findIndex(control=>control.name===name);
    if(index<0) rows.push({label:name,note:copy.noFinalFigures});
    else { const control=remaining.splice(index,1)[0]!; rows.push({label:control.name,figures:control.figures}); }
  }
  rows.push(...remaining.map(control=>({label:control.name,figures:control.figures})),{label:copy.selectedConfiguration,figures:test.candidate});
  return rows;
}
export function researchTestQualification(earlierLooks: number): string {
  return earlierLooks > 0 ? copy.looked : copy.reserved;
}

/** Name only the recorded shared cadence; it does not evaluate dates or override execution. */
export function researchSchedule(measurement?: Record<string, unknown>): string | undefined {
  const value = measurement?.rebalance_schedule;
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const spec = value as Record<string, unknown>;
  if (spec.unit === "dates" && Array.isArray(spec.dates)) return copy.onDates(spec.dates.length);
  const every = typeof spec.unit === "string" && Object.hasOwn(copy.every, spec.unit) ? copy.every[spec.unit] : undefined;
  return every && typeof spec.every === "number" && Number.isFinite(spec.every) && spec.every > 0 ? every(spec.every) : copy.recordedSchedule;
}

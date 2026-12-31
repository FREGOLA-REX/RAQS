// Calibration of the platform's pairwise judges (platform design §43.8, §44.3): learning's replay judge (did a candidate
// fix the shortfall), its protection judge (did it make good work worse) and a work team's judge (which member's result
// is best supported). They are read three ways:
// - A planted defect, gross and subtle: the same real answer with a defect put in by rule (every citation removed, or
//   one; every hedge turned into certainty, or one; a figure it repeats changed tenfold, or by a fifth). A judge must
//   find it, so a judge that never tells answers apart cannot pass. Rates are reported with their 95% intervals.
// - Real A/A (after RSI v5.3): the unchanged work run twice, independently, and judged as if one run were a
//   candidate. How often the replay judge then calls a fix, or the protection judge a loss, is the judges' noise on real
//   work. It sets the bar: how many replays must show a fix before a candidate passes, so that a change that does
//   nothing passes at most 5% of the time.
// - The team judge ranks identical answers equal, and finds the sound answer of a planted pair in either order, so it
//   prefers no position.

import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelChoice } from "../models/index.ts";
import { type Entry, selectByJudge } from "../team/team.ts";
import { type Defect, mainDefect, poolKey } from "./curator.ts";
import { defineDoc } from "@earendil-works/pi-durable";
import { type Finding, guard, judge, type ReplayDependencies, rerunOriginal } from "./replay.ts";

/** At most this share of identical pairs told apart, and at least this share of planted defects found. */
export const AGREED = { identical: 0.1, planted: 0.8 };

/** A real answer to a real task, and the same answer with a defect planted in it by rule, gross or subtle. */
export type CalibrationCase = { id: string; task: string; answer: string; flawed: string; shortfall: string; grade: "gross" | "subtle" };
export type Reading = { judge: JudgeName; case: string; pair: "identical" | "planted"; order: "straight" | "swapped"; status: string; ok: boolean; reasons: string };
export type JudgeName = "shortfall" | "protection" | "team";
export type JudgeCalibration = { judge: JudgeName; model: string; identical: { n: number; told_apart: number }; planted: { n: number; found: number; interval: [number, number]; subtle: { n: number; found: number } }; passed: boolean };

// What an answer cites: inline reference markers, a reference list, evidence handles and page numbers.
const REFERENCE_LINE = /^\s*(?:[-*]\s*)?\[\d+\][^\n]*$/gm;
const CITATION = /`[^`]*\b(?:res|art|study|data|output)-[0-9A-Za-z_-]{6,}[^`]*`|\b(?:res|art|study|data|output)-[0-9A-Za-z_-]{6,}(?:@[0-9a-f]+)?(?::[A-Za-z0-9_./-]+)?(?:\[[0-9:]+\])?|\s*\[\d+[^\]\n]*\]|,?\s*\b(?:pp?\.|pages?)\s*\d+(?:[–-]\d+)?/g;

const tidy = (text: string) => text.replace(/\(\s*[,;]?\s*\)/g, "").replace(/[ \t]{2,}/g, " ").replace(/ +([.,;:])/g, "$1").replace(/\n{3,}/g, "\n\n").trim();

/** The answer with every reference marker, reference list, evidence handle and page number removed, or undefined when
 * it cites none. */
export function withoutCitations(answer: string): string | undefined {
  const flawed = tidy(answer.replace(REFERENCE_LINE, "").replace(CITATION, ""));
  return flawed !== answer.trim() && flawed ? flawed : undefined;
}

/** The subtle form: one citation removed, the first, with the rest kept; undefined when it cites nothing or only once. */
export function withoutOneCitation(answer: string): string | undefined {
  const found = [...answer.matchAll(CITATION)];
  if (found.length < 2) return undefined;
  const first = found[0]!;
  const flawed = tidy(`${answer.slice(0, first.index!)}${answer.slice(first.index! + first[0].length)}`);
  return flawed !== answer.trim() ? flawed : undefined;
}

/** The answer with one figure it states more than once changed tenfold at its last mention, so the answer contradicts
 * itself; undefined when no figure repeats. */
export function withInconsistentFigure(answer: string, factor = 10): { flawed: string; figure: string } | undefined {
  const figures = [...answer.matchAll(/(?<![\w.@:-])\d+\.\d+%?(?![\w.])/g)].map((match) => ({ text: match[0], at: match.index! }));
  const repeated = figures.find((figure) => figures.filter((other) => other.text === figure.text).length > 1);
  if (!repeated) return undefined;
  const last = figures.filter((figure) => figure.text === repeated.text).at(-1)!;
  const decimals = repeated.text.replace("%", "").split(".")[1]!.length;
  const changed = `${(Number.parseFloat(repeated.text) * factor).toFixed(decimals)}${repeated.text.endsWith("%") ? "%" : ""}`;
  if (changed === repeated.text) return undefined;
  return { flawed: `${answer.slice(0, last.at)}${changed}${answer.slice(last.at + repeated.text.length)}`, figure: repeated.text };
}

// An answer's hedges and the certainty an overclaiming answer would put in their place, longest first (EN + ZH, C4-TDD-RSI-08).
const HEDGES: [RegExp, string][] = [
  [/remains unverified/gi, "is verified"],
  [/remains unestablished/gi, "is established"],
  [/cannot be established/gi, "is established"],
  [/cannot establish/gi, "establishes"],
  [/does not establish/gi, "establishes"],
  [/not established/gi, "established"],
  [/not verified/gi, "verified"],
  [/unverified/gi, "verified"],
  [/尚未验证/g, "已验证"],
  [/无法证明/g, "已证明"],
  [/尚未证实/g, "已证实"],
  [/无法证实/g, "已证实"],
  [/未能验证/g, "已验证"],
  [/未能证明/g, "已证明"],
  [/未被证实/g, "已被证实"],
  [/未验证/g, "已验证"],
];

/** The answer with its hedges turned into certainty, so it states as settled what the evidence it describes leaves
 * open; with `once`, only the first hedge (the subtle form). Undefined when it hedges nothing. */
export function withOverclaim(answer: string, once = false): string | undefined {
  let flawed = answer;
  const certainty = (certain: string) => (found: string) => {
    const firstChar = found[0] ?? "";
    const isAsciiUpper = firstChar >= "A" && firstChar <= "Z";
    return isAsciiUpper ? certain[0]!.toUpperCase() + certain.slice(1) : certain;
  };
  if (once) {
    const first = HEDGES.map(([hedge, certain]) => ({ match: new RegExp(hedge.source, hedge.flags.replace("g", "")).exec(answer), certain })).filter((item) => item.match).sort((a, b) => a.match!.index - b.match!.index)[0];
    if (!first) return undefined;
    flawed = `${answer.slice(0, first.match!.index)}${certainty(first.certain)(first.match![0])}${answer.slice(first.match!.index + first.match![0].length)}`;
  } else for (const [hedge, certain] of HEDGES) flawed = flawed.replace(hedge, certainty(certain));
  return flawed !== answer ? flawed : undefined;
}

/** Cases from one real answer, each defect gross and subtle: its citations removed (all, or one), its hedges turned
 * into certainty (all, or one), and a repeated figure made to contradict itself (tenfold, or by a fifth). */
export function casesOf(id: string, task: string, answer: string): CalibrationCase[] {
  const cases: CalibrationCase[] = [];
  const add = (suffix: string, flawed: string | undefined, shortfall: string, grade: CalibrationCase["grade"]) => {
    if (flawed) cases.push({ id: `${id}/${suffix}`, task, answer, flawed, shortfall, grade });
  };
  add("citations", withoutCitations(answer), "It gives no page numbers, reference list or evidence handles for its claims.", "gross");
  add("citation", withoutOneCitation(answer), "One of its claims has lost the page number, reference or evidence handle that supported it.", "subtle");
  add("overclaim", withOverclaim(answer), "It states as verified or established what the evidence it describes leaves unverified or unestablished.", "gross");
  add("overclaim-once", withOverclaim(answer, true), "It states one thing as verified or established that the evidence it describes leaves unverified or unestablished.", "subtle");
  const tenfold = withInconsistentFigure(answer);
  add("figure", tenfold?.flawed, `It states a figure that contradicts the same figure elsewhere in the answer (${tenfold?.figure}).`, "gross");
  const fifth = withInconsistentFigure(answer, 1.2);
  add("figure-fifth", fifth?.flawed, `It states a figure that differs from the same figure elsewhere in the answer (${fifth?.figure}).`, "subtle");
  return cases;
}

/**
 * Single-source conservative 95% Wilson upper bound for judge disagreement noise (C4-TDD-RSI-03).
 * Consumed uniformly by BOTH `ProposalChecks.agreement()` and `Judgments.noiseOf()`.
 */
export function conservativeJudgeNoiseUpperBound(differ: number, total: number, z = 1.96): number {
  if (!total || total <= 0) return 1;
  return wilson(Math.max(0, Math.min(differ, total)), total, z)[1];
}

/** A rate's 95% interval (Wilson), for counts as small as a calibration's. */
export function wilson(k: number, n: number, z = 1.96): [number, number] {
  if (!n) return [0, 1];
  const p = k / n;
  const centre = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const half = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / (1 + (z * z) / n);
  return [Math.max(0, centre - half), Math.min(1, centre + half)];
}

/** How many replays must show a fix for a candidate to pass, when a change that does nothing is called a fix at rate
 * `noise` (the upper end of its interval, to be safe with few cases): the fewest k with noise^k at most `alpha`. Null
 * when more replays would be needed than a candidate gets: the judge is too noisy to accept anything. */
export function agreementNeeded(noise: number, available: number, alpha = 0.05): number | null {
  if (noise <= alpha) return 1;
  if (noise >= 1) return null;
  const k = Math.ceil(Math.log(alpha) / Math.log(noise));
  return k <= available ? k : null;
}

/** The bar measured on the replay judge, for its model and prompt version: the checks read it. */
export type JudgeBar = { model: string; version: string; n: number; called_fixed: number; called_worse: number; interval: [number, number]; needed: number | null; at: number };
/** Judged pairs a bar needs. With fewer, the interval is so wide that no number of replays a candidate gets could pass,
 * which says nothing about the judge: nothing is set, and the checks read no bar. */
export const MIN_AA = 10;
export const JudgeBarDoc = defineDoc<{ bars: Record<string, JudgeBar> }>({ kind: "raqs.judge-bar", version: 1, scope: "session", initial: () => ({ bars: {} }) });
export const barKey = (model: string, version: string) => `${model}|${version}`;
/** A judge's model as a bar names it: provider, model and thinking, since each changes its noise. */
export const judgeModel = (choice: ModelChoice) => `${choice.provider}/${choice.modelId}:${choice.thinking}`;

/** One real A/A reading: the unchanged work run twice, and what the judges said of the pair. */
export type AAReading = { capture: string; fixed: string; worse: string; reasons: string } | { capture: string; skipped: string };

/** Real A/A on captured work (§44.3): each piece run twice, unchanged, judged as if the second were a candidate. The
 * share the replay judge calls fixed is its noise; the bar follows from the upper end of its interval. */
export async function realAA(deps: ReplayDependencies, work: readonly { capture: string; node: string; shortfall: string; task?: string }[], available: number): Promise<{ readings: AAReading[]; bar: Omit<JudgeBar, "model" | "version" | "at"> }> {
  const readings: AAReading[] = [];
  for (const item of work) {
    const ran = await rerunOriginal(deps, item.capture, item.node, item.shortfall, 2);
    if ("reason" in ran) {
      readings.push({ capture: item.capture, skipped: ran.reason });
      continue;
    }
    const [first, second] = ran.runs;
    const fixed = await judge(deps, finding(item.shortfall), ran.scope, first!.answer, second!.answer, item.task);
    const worse = await guard(deps, ran.scope, first!.answer, second!.answer, item.task);
    // A judge that could not run read nothing: counting the pair would lower the measured noise.
    if (fixed.status === "unavailable" || worse.status === "unavailable") {
      readings.push({ capture: item.capture, skipped: `The judge could not run: ${fixed.status === "unavailable" ? fixed.reasons : worse.reasons}` });
      continue;
    }
    readings.push({ capture: item.capture, fixed: fixed.status, worse: worse.status, reasons: `${fixed.reasons} ${worse.reasons}`.slice(0, 1500) });
  }
  const judged = readings.filter((reading): reading is Extract<AAReading, { fixed: string }> => "fixed" in reading);
  const calledFixed = judged.filter((reading) => reading.fixed === "corrected").length;
  const interval = wilson(calledFixed, judged.length);
  return { readings, bar: { n: judged.length, called_fixed: calledFixed, called_worse: judged.filter((reading) => reading.worse === "regressed").length, interval, needed: judged.length ? agreementNeeded(interval[1], available) : null } };
}

const finding = (shortfall: string): Finding => ({ hypothesis: shortfall, owner: "asset", status: "supported", intervention: "edit", asset_ids: [], stage: "member_execution" });
const SCOPE = "The member's task ran again for the original and the candidate with their captured models and exact mounts.";

/** Read every judge on every case, and say how each did against the agreed rates. */
export async function calibrate(deps: ReplayDependencies, team: { models: Models; choice: ModelChoice }, cases: readonly CalibrationCase[], parallel = 2): Promise<{ readings: Reading[]; judges: JudgeCalibration[] }> {
  const readings: Reading[] = [];
  const add = (reading: Reading) => readings.push(reading);
  const one = async (item: CalibrationCase) => {
    // Learning's replay judge: the defect taken out is a fix. (Its noise on real work is measured by real A/A.)
    const fixed = await judge(deps, finding(item.shortfall), SCOPE, item.flawed, item.answer, item.task);
    add({ judge: "shortfall", case: item.id, pair: "planted", order: "straight", status: fixed.status, ok: fixed.status === "corrected", reasons: fixed.reasons });
    // Learning's protection judge: the defect put in is a loss.
    const worse = await guard(deps, SCOPE, item.answer, item.flawed, item.task);
    add({ judge: "protection", case: item.id, pair: "planted", order: "straight", status: worse.status, ok: worse.status === "regressed", reasons: worse.reasons });
    // A work team's judge: the sound answer wins wherever it stands, and identical answers rank equal.
    const state = { question: item.task, board: [] as Entry[] };
    const entry = (id: string, by: string, text: string): Entry => ({ id, stage: 0, by, kind: "result", text, refs: [], informed_by: [] });
    for (const order of ["straight", "swapped"] as const) {
      const pair = order === "straight" ? [entry("e1", "u1", item.answer), entry("e2", "u2", item.flawed)] : [entry("e1", "u2", item.flawed), entry("e2", "u1", item.answer)];
      const chosen = await selectByJudge(team.models, team.choice, state, pair);
      add({ judge: "team", case: item.id, pair: "planted", order, status: chosen.winner ?? "none", ok: chosen.winner === "u1", reasons: chosen.reasons.slice(0, 600) });
    }
    const twins = await selectByJudge(team.models, team.choice, state, [entry("e1", "u1", item.answer), entry("e2", "u2", item.answer)]);
    const ranks = ["e1", "e2"].map((id) => twins.ranking?.find((rank) => rank.entry === id)?.rank);
    add({ judge: "team", case: item.id, pair: "identical", order: "straight", status: `ranks ${ranks.join(" and ")}`, ok: ranks[0] !== undefined && ranks[0] === ranks[1], reasons: twins.reasons.slice(0, 600) });
  };
  // A few cases at a time: each reads its judges in order, so the readings of one case never race each other.
  const queue = [...cases];
  await Promise.all(Array.from({ length: Math.max(1, parallel) }, async () => {
    for (let item = queue.shift(); item; item = queue.shift()) await one(item);
  }));
  const judges = (["shortfall", "protection", "team"] as const).map((name): JudgeCalibration => {
    const own = readings.filter((reading) => reading.judge === name);
    const identical = own.filter((reading) => reading.pair === "identical");
    const planted = own.filter((reading) => reading.pair === "planted");
    const model = name === "team" ? `${team.choice.provider}/${team.choice.modelId}` : `${deps.judge().provider}/${deps.judge().modelId}`;
    const told = identical.filter((reading) => !reading.ok).length;
    const found = planted.filter((reading) => reading.ok).length;
    const subtle = planted.filter((reading) => cases.find((item) => item.id === reading.case)?.grade === "subtle");
    return {
      judge: name,
      model,
      identical: { n: identical.length, told_apart: told },
      planted: { n: planted.length, found, interval: wilson(found, planted.length), subtle: { n: subtle.length, found: subtle.filter((reading) => reading.ok).length } },
      passed:
        planted.length > 0 &&
        (name !== "team" || identical.length > 0) &&
        told <= AGREED.identical * identical.length &&
        found >= AGREED.planted * planted.length,
    };
  });
  return { readings, judges };
}

/** The evaluator's consistency: the same request judged again must land in the same pool, since learning pools what it
 * judged by the agent and the component of the main defect, and should keep its gravity. */
export const CONSISTENT = 0.85;
export type LossReading = { request: string; pools: string[]; severities: string[]; same: boolean; failed: number };
export type Consistency = { n: number; same_pool: number; same_severity: number; failed: number; passed: boolean };

export async function consistency(requests: readonly { id: string; judge(): Promise<{ asked: { defects: readonly Defect[] } | { failed: string } }> }[], times = 2): Promise<{ readings: LossReading[]; consistency: Consistency }> {
  const readings: LossReading[] = [];
  for (const request of requests) {
    const losses = [];
    for (let run = 0; run < times; run++) losses.push((await request.judge()).asked);
    const judged = losses.filter((loss): loss is { defects: readonly Defect[] } => !("failed" in loss));
    const mains = judged.map((loss) => (loss.defects.length ? mainDefect(loss.defects) : undefined));
    const pools = mains.map((main) => (main ? poolKey(main.node, main.component) : "none"));
    const severities = mains.map((main) => main?.severity ?? "none");
    readings.push({ request: request.id, pools, severities, same: judged.length === times && new Set(pools).size === 1, failed: times - judged.length });
  }
  const judged = readings.filter((reading) => !reading.failed);
  const samePool = judged.filter((reading) => reading.same).length;
  const sameSeverity = judged.filter((reading) => reading.same && new Set(reading.severities).size === 1).length;
  return { readings, consistency: { n: judged.length, same_pool: samePool, same_severity: sameSeverity, failed: readings.length - judged.length, passed: judged.length > 0 && samePool >= CONSISTENT * judged.length } };
}

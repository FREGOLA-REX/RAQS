// The runtime control's catalog (platform design §61.7): every switch over a measured mechanism of the agent layer, in
// one typed table, after the reference harness's ConfigSpec (app/config/runtime_control.py) and the RSI framework's ExperimentConfig. A
// switch's values are named, on and off at least; shadow only where the switch says what it would have done instead of
// doing it. Activation says when a changed value takes effect: what is read at call time from the next request, and what
// shapes an agent's assembly or starts a background loop when Studio next opens. Hard rules (anti-cheating, measurement
// honesty, budgets, permissions, the controls, a candidate's checks) are never in the catalog.

import { createHash } from "node:crypto";
import { parseModelChoice } from "../models/index.ts";

/** When a changed value takes effect: from the next request, which reads it as pinned when it began (§61.7); from the
 * next model turn or the next work started, for what is read where no request is known (the Codex prompt, an agent's
 * model); or when Studio next opens, for what shapes an assembly or starts a loop that stops only with the process. */
export type Activation = "next_request" | "next_turn" | "restart";

export type SwitchEntry = {
  values: readonly string[];
  /** The product's state today, and the evidence for it. */
  default: string;
  evidence: string;
  /** What it gates, and the section that built it. */
  gates: string;
  /** A mechanism under measurement and the comparison it serves, or a background loop run for operations. */
  kind: "experiment" | "operational";
  purpose: string;
  activation: Activation;
  /** For a switch with a shadow value: what it records instead of acting. */
  shadow?: string;
};

const ON_OFF = ["on", "off"] as const;
/** A switch that says what it would have done (§61.7): shadow computes the decision, acts as off and records it. */
const ON_OFF_SHADOW = ["on", "off", "shadow"] as const;

export const CATALOG = {
  planner: {
    values: ON_OFF,
    default: "on",
    evidence: "maintainer 10-24: the Planner stays; D1 (§49.11) showed no benefit yet, so it is improved and measured again",
    gates: "plan_make offered to agents that hand work on (§49.8)",
    kind: "experiment",
    purpose: "The Planner's benefit against coordinators planning by themselves",
    activation: "restart",
  },
  plan_review: {
    values: ON_OFF_SHADOW,
    default: "on",
    evidence: "the reference harness's plan critic (orchestration_planner.py); C1 on r47–r52 and finding 152: plan defects found only after the work they started",
    gates: "A review of each plan the Planner hands in, against the words it answers: the first review's issues send it back, the second's go with it (§74); shadow runs the review once and records what it would have flagged without refusing or adding concerns",
    kind: "experiment",
    purpose: "Plan defects caught before work starts, against false objections and the review's cost",
    activation: "next_request",
    shadow: "the Planner review verdict (ok, issues, model, goal) that would have refused or advised the plan, without sending it back or attaching reviewConcerns",
  },
  plan_final_verify: {
    values: ["off", "shadow", "observe"] as const,
    default: "off",
    evidence: "Decoupled post-acceptance read-only check of cross-branch consistency, conclusion-vs-evidence boundaries, and omitted limitations without gating root acceptance",
    gates: "One read-only verification call after root Plan acceptance commits: off runs nothing; shadow records what it would have noted in runtime shadows without mutating the Plan; observe stores non-blocking finalObservations on the Plan for display without ever affecting reviewConcerns, acceptance readiness, or task_status",
    kind: "experiment",
    purpose: "Cross-branch consistency and omitted-limitation detection on delivered plans, against false positives and one extra verification call",
    activation: "next_request",
    shadow: "the post-acceptance read-only verification verdict (acceptanceId, revision, ok, notes, model) without writing finalObservations onto the Plan",
  },
  turn_end_reading: {
    values: ON_OFF_SHADOW,
    default: "on",
    evidence: "Findings 87, 97 and 103: answers that said what they would do and stopped",
    gates: "The documents model's reading of a turn's final answer and its reminder: stopped early, files not submitted (§54, §58.5, §60)",
    kind: "experiment",
    purpose: "Stalls and false reminders, against the reading's cost",
    activation: "next_request",
  },
  reply_language: {
    values: ["match_user", "on", "off"] as const,
    default: "match_user",
    evidence: "RAQS-U03: match user language by default so Chinese prompts receive Chinese replies without 2x English rewrite calls; 'on' restores strict English-only override",
    gates: "The trailing Language section of the folded Codex prompt, and asking a conversation turn once more when its message drifted into another script",
    kind: "experiment",
    purpose: "Match user prompt language by default (Chinese->Chinese, English->English), with opt-in English-only override",
    activation: "next_turn",
  },
  arguments_json_note: {
    values: ON_OFF,
    default: "on",
    evidence: "§60 (88): untyped calls given up fell from 2 of 6 to 0 of 6 on gpt-5-nano with the note",
    gates: "The Codex protocol's sentences naming the arguments_json channel",
    kind: "experiment",
    purpose: "Untyped tool calls given up or malformed",
    activation: "next_turn",
  },
  unit_tools_line: {
    values: ON_OFF,
    default: "on",
    evidence: "Finding 88: units said tools were missing that they held",
    gates: "The tools a unit holds, named in its reminder when it stops with work open (§54)",
    kind: "experiment",
    purpose: "Units claiming their tools are missing",
    activation: "next_request",
  },
  method_entries: {
    values: ON_OFF_SHADOW,
    default: "on",
    evidence: "§55, r27: a stated method reached the delegating turn",
    gates: "Method entries recalled for turns that hand work on, and shown to the Planner (§55)",
    kind: "experiment",
    purpose: "Whether methods the user states change plans and outcomes",
    activation: "next_request",
  },
  memory_maintainer: {
    values: ON_OFF_SHADOW,
    default: "on",
    evidence: "§49.9–§49.10: one Maintainer keeps who reads each entry",
    gates: "The Memory Maintainer's background loop (§49.9)",
    kind: "experiment",
    purpose: "Entry scope and merges against no maintenance",
    activation: "restart",
  },
  memory_backfill: {
    values: ON_OFF_SHADOW,
    default: "on",
    evidence: "C10 release check: matched completed-turn A/B, native foreground deduplication, exact scope and downstream decisions, confirmation adoption, and durable off/shadow/Plan isolation",
    gates: "Background Memory Maintainer batched backfill discovery registered on Harness-committed formal user-turn completion in non-Plan main conversations (Plan mode strictly zero persistent side effects; off leaves zero context-read footprint): shadow records batched decisions without mutating live memory; on auto-admits only safe additive non-organization non-overwriting memories and routes organization-wide rules, existing-rule updates, and user-narrowed scope candidates into the engine confirmation queue before taking effect",
    kind: "experiment",
    purpose: "Missed cross-session lasting requirement recovery and downstream research compliance (including multi-turn convergence and lighter main models) versus temporary/tentative false positives, wrong-scope rate, and background evaluator cost",
    activation: "next_request",
    shadow: "per-conversation batched backfill shadow decisions (admissible/rejected candidates, confirmation-gate classification, superseded cross-turn clarifications, watermark advancement) without creating or mutating active memory assets",
  },
  group_learning: {
    values: ON_OFF_SHADOW,
    default: "off",
    evidence: "§49.13–§49.18 built; the diagnosis validity of the group classes (D6) is not yet measured",
    gates: "Learning that reaches group assets: routing, handoffs, members, the Planner's and the Maintainer's Playbooks (§61.3)",
    kind: "experiment",
    purpose: "Two-layer learning against learning on each agent's own assets only",
    activation: "restart",
  },
  cumulative_protection: {
    values: ON_OFF,
    default: "on",
    evidence: "§220, RSI reader §7.3: changes adopted one by one can add up to a regression no single replay shows",
    gates: "Judgments of configurations on the regression cases in learning's idle rounds: an A/A that measures the judge's noise, then the configuration in force against the reference",
    kind: "experiment",
    purpose: "Whether the cumulative protection catches what adopted changes add up to, for its runs",
    activation: "next_request",
  },
  package_revision: {
    values: ON_OFF_SHADOW,
    default: "off",
    evidence: "§302, RSI reader §7.1: in the RSI design's L3 one change at a time gave +0.010 and a whole package written at once +0.098",
    gates: "Package revision studies of a member's own assets, judged together on the task set (§302): shadow, revised and judged beside the studies of its mechanisms and never offered; on, a member's mechanisms that do not open at once wait for its package",
    kind: "experiment",
    purpose: "Revising a member's package as a whole against one change at a time, on the task set",
    activation: "next_request",
  },
  cross_layer_reevaluation: {
    values: ON_OFF,
    default: "on",
    evidence: "§40.4, §49.15: a change on one layer can leave the other's adopted arrangements unfit",
    gates: "Adopted changes judged for fit in each loss evaluation, and waiting candidates learned again when the other layer moves (§61.3)",
    kind: "experiment",
    purpose: "Whether keeping the layers fitting after a change pays for its extra evaluations and studies",
    activation: "next_request",
  },
  agent_models: {
    values: ["definition", "roles"],
    default: "definition",
    evidence: "§49: an agent's model is part of its definition, the user's asset",
    gates: "Whether roster agents run on the model their definition names, or on the workspace's model roles (§61.7). Work already started keeps its model",
    kind: "experiment",
    purpose: "Test roots that must run on one model whatever their agents carry (fc, 10-24: a fixture's Report Reader ran gpt-5 in lightweight-model-only runs)",
    activation: "next_turn",
  },
  retrieval: {
    values: ["lexical", "hybrid", "shadow"],
    default: "hybrid",
    evidence: "§69.7a / §84 / Batch 3 Hybrid+: on 180 long-section multi-doc queries lexical reaches R@5 0.858/0.605 (with/without summaries, MRR 0.681/0.485); Hybrid+ with local MLX jina-embeddings-v5-text-small-retrieval-mlx + jina-reranker-v3.5-mlx reaches R@5 0.975/0.944 (MRR 0.936/0.879) and 13/13 Rank #1 on 4 real SEC Form 10-Q filings (single-doc tail + cross-filing)",
    gates: "The retrieval core's ranking under find and lookup: lexical only, lexical fused with a local multilingual embedding and reranked, or lexical answered with the hybrid ranking recorded beside it",
    kind: "experiment",
    purpose: "Finding material across languages against an embedding model's memory, indexing time and query latency",
    activation: "restart",
  },
  episodes: {
    values: ["on", "continuous", "restart_only", "shadow", "off"],
    default: "on",
    evidence: "§70 & roadmap §3.4: a restart keeps earlier parts verbatim and only the user's words of the off-track tail; normal compaction in main conversations also archives clean Q&A parts verbatim into Episodes (strictly separate from soft-restart discard rules) so conclusions never drift across summaries of summaries",
    gates: "Episode lifecycle for main user conversations (never sub-Work or Team units): on/continuous archives clean Q&A parts on normal compaction and separates clean vs off-track tail on soft restart; restart_only runs on soft restart only; shadow runs soft restart and logs would-be compaction archives without storing them; off disables both",
    kind: "experiment",
    purpose: "Preserving clean earlier conclusions across both normal compaction and off-track soft restarts without carrying abandoned reasoning or withdrawn memories",
    activation: "next_turn",
    shadow: "the clean parts normal compaction would have archived (part topics and request roots), without modifying EpisodeDoc or the compaction summary",
  },
  tool_ranking: {
    values: ["bm25", "core", "shadow"],
    default: "bm25",
    evidence: "§69.11: on 251 real finds (r57) the core arm offered the right tool 187 of 200 times against BM25's 189, both first 162 times when ranked jointly, the same hand-labelled misses, at about five times the CPU; kept, off by default, with shadow to read it on everyday finds (maintainer, 10-25)",
    gates: "How find ranks tools to load: its own BM25 over names and descriptions, or the retrieval core's reranker, read as probabilities; shadow ranks by BM25 and records what the core would have chosen",
    kind: "experiment",
    purpose: "Whether the retrieval core ranks tools better than find's BM25 on the finds agents really make",
    activation: "restart",
    shadow: "each find's query, the tools BM25 loaded and named as held, and what the core would have loaded and named, ranked after the find answered",
  },
  tool_loading: {
    values: ["full", "tiered"],
    default: "tiered",
    evidence: "§63: maintainer decided tiered (10-24, made the default 10-25); every Studio test runs on it, and full is kept for a later A/B",
    gates: "Every in-scope tool offered in full, or each role's core in full and the rest named and loaded through find (§63)",
    kind: "experiment",
    purpose: "Context and reply-schema size against turns, latency, stops and tools not found",
    activation: "restart",
  },
  codex_streaming: {
    values: ON_OFF,
    default: "on",
    evidence: "§185: through Codex's app-server, 327–420 deltas a gpt-5-nano turn, first text at about 4 s of 8–10, joined equal to the final reply; the same 6,364 input tokens as exec with the owner's MCP servers, service tier and personality kept out; 12 real calls on gpt-5-nano and gpt-5 matched exec; streamed turns watched on QA (10-30), on since",
    gates: "Codex calls through the app-server, the reply's message streamed as it is written, falling back to exec when the server cannot take a call; off, through exec, whole at the end",
    kind: "operational",
    purpose: "Replies seen as they are written, against a second transport to the Codex CLI",
    activation: "next_request",
  },
  auto_followups: {
    values: ON_OFF,
    default: "off",
    evidence: "§192: built 10-30 from how Claude Code, Codex and the reference harness decide (research/2026-10-30-follow-up-suggestions.md); not yet read on real turns, so off until QA shows no quality side effect",
    gates: "After a reply that came back to the user (not waiting, not reminded, ended whole, at least 80 characters), zero to three next questions are made on the turn-end reading's model and kept with the request; off, they come only when the user asks",
    kind: "operational",
    purpose: "The next step offered without a click, against one cheap model call per settled reply",
    activation: "next_request",
  },
  shared_shapes: {
    values: ON_OFF,
    default: "on",
    evidence: "§63, §60, RQ-SUPPLY-P0-3: deduplicates repeated 22K+ candidate schemas shared by backtest_run, factor_analyze, and factor_portfolios in folded Codex prompts while keeping full replySchema validation unchanged",
    gates: "A parameter schema two or more tools of one request share, printed once in the folded Codex prompt and named by those tools",
    kind: "experiment",
    purpose: "Context per request against tool arguments written correctly the first time",
    activation: "next_turn",
  },
  skill_routing_hints: {
    values: ON_OFF,
    default: "on",
    evidence: "2026-12-03 Round 1 single-variable A/B (profiles/local.json Jina-v5-MLX + codex/gpt-5-pro:medium): Tier 1 quick R@1 92.3%->100.0% (multi-intent All@4 83.3%->100.0%, confusable R@1 80.0%->100.0%, +1.8ms); Tier 2 10 pairs/20 live runs: Turn-1 All@4 6/8->8/8, net -21,257 tokens (-3.6%), -4.8s, 0 false-positive reads, 0 version leaks; promoted on with <=80-char compact boundaries and SkillHintsDeriver auto-derivation",
    gates: "When on, Skill first-screen recall and skill_search project version-keyed derived trigger examples into AssetAdapter (asset_hints kind) and show compact applicability boundaries (Not for, <=80 chars) on catalog lines and search results; when off, baseline behavior is untouched",
    kind: "experiment",
    purpose: "Skill routing precision, multi-intent and colloquial recall, and negative-query false-positive suppression against fixed catalog budget",
    activation: "next_turn",
  },
  memory_recall: {
    values: ON_OFF,
    default: "on",
    evidence: "docs/ARCHITECTURE.md: hard-penetration cross-conversation memory control; when off, zero UserCard or memory entries are injected, listed, searched, read, or carried over from earlier memory tool results/quotes",
    gates: "Whether cross-conversation UserCard and memory entries are injected per turn and readable via memory_search/memory_list/memory_read; off blocks all memory reads, injections, and historical memory tool outputs immediately",
    kind: "operational",
    purpose: "Transparent user control and zero-ghost hard penetration for cross-conversation memory",
    activation: "next_turn",
  },
  memory_recall_strategy: {
    values: ["baseline", "adaptive"],
    default: "adaptive",
    evidence: "docs/ARCHITECTURE.md: promoted to adaptive by default (2026-12-04); on 20 fresh zero-overlap held-out queries (profiles/local.json MLX), adaptive lifts positive full-Value coverage 11/16 (68.8%) -> 16/16 (100.0%), multi-memory 0/5 -> 5/5, negative non-pinned noise 1.00 -> 0.00, passes 1-item & 2-item small-pool checks, and falls back to baseline on timeout preserving UserCard and pinned rules",
    gates: "How Memory.recall ranks and allocates full-text Value vs compact Index within BUDGET=1500: adaptive reranks with relative-cliff noise suppression and reserves fair budget for high-relevance turn hits; baseline keeps quick recall with pinned entries first",
    kind: "experiment",
    purpose: "Turn-critical memory recall under pinned crowding and suppression of irrelevant full-text dense noise on unrelated turns",
    activation: "next_turn",
  },
  document_tree_navigation: {
    values: ON_OFF_SHADOW,
    default: "on",
    evidence: "2026-12-04 PageIndex L1 A/B (profiles/local.json MLX + codex/gpt-5-nano:low + gpt-5-pro:medium): promoted to on by default for quality-first long-filing coverage; same-task v6 vs v7 (nav off) cuts T2 tokens -45.9% / wall -20.5% and T3 tokens -50.5% / wall -51.4% with identical accuracy; Tier 1 4-filing SEC 10-Q multi-section full-pass 5/8->8/8 (micro recall 90.6%->100%), negatives 0/2->2/2, Tier 2 MSFT 270K 5-section reconcile -21.9% tokens (-28,249) when nav chosen (wall +15.6s); setting off removes resource_navigate with 0 tool footprint",
    gates: "PageIndex-style L1 tree reasoning and Coverage Auditor tool (`resource_navigate`) over RAQS's single authorized section tree (`resource_sections`), returning selection-only reading plans without building a second parallel tree",
    kind: "experiment",
    purpose: "Multi-section cross-reference recall, long financial filing Note/MD&A navigation, and resolving cross-lingual/doc-type misses against Hybrid+ baseline, versus one lightweight tree-reasoning model call",
    activation: "restart",
    shadow: "the PageIndex tree-navigation selection and coverage audit that would have guided original reads, without exposing resource_navigate to the agent",
  },
  analytical_query: {
    values: ON_OFF,
    default: "on",
    evidence: "2026-12-04/05 L0 DuckDB paired A/B (codex/gpt-5-pro:medium, 18 stocks x 260 days = 4,680 bars + 307 fills, 0 tool-name hints): exact task completion 0/4 -> 4/4 (100%), wall 501.3s -> 163.4s (-67.4%), tokens 3.15M -> 398K (-87.4%), live Study ScopeFilter 0 holdout leakage; promoted on for authorized workspace/work/study roles only (excluded from workspace-bound helpers and learning studies); explicit off keeps 0 tool/catalog footprint",
    gates: "Read-only analytical SQL tool (`analytical_query`) over pre-filtered authorized views of backtest/factor artifacts and market datasets; when off, leaves 0 tool and catalog footprint",
    kind: "experiment",
    purpose: "Exact multi-row aggregations, quantiles, window functions, and fill-to-market joins on large quant tables without paging drift or mental-math error",
    activation: "restart",
  },
  material_lookup: {
    values: ["resident", "named"],
    default: "resident",
    evidence: "§63.2: outputs and material are found with lookup, apart from assets (maintainer 10-24); resident by design, with an A/B of quality against named (§63.5)",
    gates: "With tool_loading=tiered, lookup offered in full in each role that reads material, or only named in the catalog and loaded through find",
    kind: "experiment",
    purpose: "Answers right, earlier results cited and never taken as rules, against context cost",
    activation: "restart",
  },
  asset_recommendations: {
    values: ON_OFF,
    default: "off",
    evidence: "§63.4, after the reference harness's Skill Router recommending skills per turn; skills here already mark those likely relevant now, so this names tools",
    gates: "With tool_loading=tiered, each request names up to five catalog tools likely useful for its words",
    kind: "experiment",
    purpose: "Tools found the first time against context and tools loaded for nothing",
    activation: "next_request",
  },
  recall_translation: {
    values: ON_OFF,
    default: "on",
    evidence: "§65: on the Chinese-question roots a skill was marked likely relevant on 24-29% of the user's requests, 44-63% on the English ones (r36, r40): what is recalled is written in English",
    gates: "English search words for a request in another script, written once per message by the documents model, read beside the user's words by memory recall, skills marked likely relevant and the recommendation lines",
    kind: "experiment",
    purpose: "Recall for requests not in English against one documents-model call per such message and its wait",
    activation: "next_request",
  },
  material_recommendations: {
    values: ON_OFF,
    default: "off",
    evidence: "§63.4: earlier work reused and cited; kept apart from the assets' line, as find and lookup are",
    gates: "With tool_loading=tiered, each request in a role that reads material names up to three earlier outputs for its words",
    kind: "experiment",
    purpose: "Earlier work found and cited against context and material taken as a rule",
    activation: "next_request",
  },
  background_learning: { values: ON_OFF, default: "on", evidence: "§39: learning from finished work, approved by the user", gates: "The curator's automatic learning", kind: "operational", purpose: "Operations", activation: "restart" },
  background_reviews: { values: ON_OFF, default: "on", evidence: "§39: candidates are checked before they reach the user", gates: "Candidate checks in the background", kind: "operational", purpose: "Operations", activation: "restart" },
  background_tracking: { values: ON_OFF, default: "on", evidence: "§25: adopted strategies followed on newer data", gates: "Strategy tracking", kind: "operational", purpose: "Operations", activation: "restart" },
  background_improvement: { values: ON_OFF, default: "on", evidence: "§32: automatic research on adopted strategies", gates: "Automatic research rounds and campaigns", kind: "operational", purpose: "Operations", activation: "restart" },
  background_summaries: { values: ON_OFF, default: "on", evidence: "§24: sections summarized and replies named on the documents model", gates: "Section summaries and output titles", kind: "operational", purpose: "Operations", activation: "restart" },
} as const satisfies Record<string, SwitchEntry>;

/** Model nodes (§61.7), after the reference harness's ModelNodeSpec (app/config/model_control.py): every place the platform calls a
 * model of its own, each following a role by default (the three the Settings page sets, or the model of the work that
 * started it) and set apart in the store as `model.<node>` = provider/model:thinking. A roster agent's model is its
 * definition's, the user's asset, never a node. Read at each call: a change reaches the next call. */
export type Role = "main" | "documents" | "evaluator" | "inherit";
export type ModelNode = { role: Role; gates: string };

export const MODEL_NODES = {
  compaction: { role: "main", gates: "Folding a long conversation's earlier context" },
  titles: { role: "documents", gates: "Conversation titles and the names of kept replies" },
  summaries: { role: "documents", gates: "Section summaries of the Library's sources" },
  turn_end_reading: { role: "documents", gates: "Reading a turn's final answer for a stop or files not submitted" },
  feedback_check: { role: "documents", gates: "Whether a user's message is feedback on the answer before it" },
  episodes: { role: "documents", gates: "Where a restarted conversation's parts begin, and the topic of each (§70)" },
  recall_words: { role: "documents", gates: "English search words for a request in another language, for recall" },
  web_extraction: { role: "documents", gates: "Reading a web page's snapshot for a question, answered only with quotes checked against it" },
  learning_evaluator: { role: "evaluator", gates: "Loss evaluations and the curator's other judgements" },
  learning_study: { role: "evaluator", gates: "Learning studies: diagnosis and drafting" },
  review: { role: "evaluator", gates: "Reviews of learned candidates and custom methods" },
  replay_judge: { role: "evaluator", gates: "Judging replays and reruns" },
  team_judge: { role: "main", gates: "A team's independent judge" },
  agent_builder_judge: { role: "main", gates: "Judging Agent Builder's trial runs" },
  planner: { role: "main", gates: "The Planner, when its definition names no model" },
  plan_review: { role: "inherit", gates: "Reviewing a plan the Planner hands in (§74), by default on the model the planning run runs on" },
  plan_final_verify: { role: "inherit", gates: "Read-only post-acceptance verification of a delivered Plan's cross-branch consistency and limitations, by default on the conversation's model" },
  maintainer: { role: "main", gates: "The Memory Maintainer, when its definition names no model" },
  memory_backfill: { role: "documents", gates: "Batched background discovery and admission of missed lasting user requirements from completed formal user turns (§3.5)" },
  general_unit: { role: "inherit", gates: "Work units with no agent of their own (general and research units), which by default run on their starter's model" },
} as const satisfies Record<string, ModelNode>;

export type NodeName = keyof typeof MODEL_NODES;
export const NODE_NAMES = Object.keys(MODEL_NODES) as NodeName[];

export type SwitchName = keyof typeof CATALOG;
export type SwitchStates = Record<SwitchName, string>;
export const SWITCH_NAMES = Object.keys(CATALOG) as SwitchName[];

/** What each value is and where it came from (after OpenFeature's resolution details). */
export type Source = "default" | "workspace" | "process";

/** One value checked against the catalog; an unknown name or a value it does not take is refused. A node's model is
 * named `model.<node>`. */
export function checkValue(name: string, value: string): string {
  if (name.startsWith("model.")) {
    if (!(name.slice(6) in MODEL_NODES)) throw new Error(`Unknown model node ${name.slice(6)}; nodes: ${NODE_NAMES.join(", ")}`);
    parseModelChoice(value);
    return name;
  }
  if (!(name in CATALOG)) throw new Error(`Unknown switch ${name}; switches: ${SWITCH_NAMES.join(", ")}`);
  const entry: SwitchEntry = CATALOG[name as SwitchName];
  if (!entry.values.includes(value)) throw new Error(`Switch ${name} takes ${entry.values.join(" or ")}, not ${value}`);
  return name as SwitchName;
}

/** The catalog's identity, so a record names the catalog its values were read against. */
export const CATALOG_HASH = createHash("sha256").update(JSON.stringify([CATALOG, MODEL_NODES])).digest("hex").slice(0, 16);

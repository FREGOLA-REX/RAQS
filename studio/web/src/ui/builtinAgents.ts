// Single-source institutional localization for built-in Quant IC / platform agents and built-in connectors (RAQS-U04 / RAQS-UX-002).
// Pure TypeScript (zero JSX) so Organization, DataSources, Workbench, Library, Connectors, and unit tests stay 100% in sync.

import { locale, type Locale } from "../i18n/locale.ts";

export type BuiltinAgentCopy = {
  name: string;
  role: string;
  owns?: string[];
  notOwns?: string[];
};

export type BuiltinConnectorCopy = {
  name: string;
  provides: string;
};

export type BuiltinPlanStepCopy = {
  title: string;
  deliverable: string;
};

/** Exact canonical built-in Quant IC template step copy (matches studio/src/agents/quant-ic.ts buildQuantICPlanSteps). */
export const BUILTIN_PLAN_STEPS: Record<Locale, Record<string, BuiltinPlanStepCopy>> = {
  en: {
    factor_search_a: {
      title: "Search-split factor branch A",
      deliverable: "PIT search-split backtest and trial ledger receipt for hypothesis family A",
    },
    factor_search_b: {
      title: "Search-split factor branch B",
      deliverable: "PIT search-split backtest and trial ledger receipt for hypothesis family B",
    },
    ic_risk_cost_review: {
      title: "Independent Risk & Cost review (blind)",
      deliverable: "Blind attestation of fills, slippage, market impact, concentration, and 2x cost decay",
    },
    ic_quant_audit: {
      title: "Independent Quant Auditor review (blind)",
      deliverable: "Blind attestation of PIT provenance, survivorship, trial_ledger, and DSR/PBO eligibility",
    },
    ic_cohort_gate: {
      title: "Coordinator blind reveal and deterministic cohort gate",
      deliverable: "Reveal blind IC drafts and record deterministic cohort_gate admission (winner, pbo_dsr_state, double_cost_survived, m_holdout, n_eff_active, dsr_active, search_contaminated, study_id)",
    },
    portfolio_oos_promotion: {
      title: "Portfolio construction and single sealed OOS evaluation",
      deliverable: "Gated portfolio construction, single sealed OOS evaluation (study_evaluate), and bounded IC AuditProjection memo",
    },
  },
  zh: {
    factor_search_a: {
      title: "研究样本因子分支 A",
      deliverable: "假设家族 A 的时点研究样本回测与完整试验账本回执",
    },
    factor_search_b: {
      title: "研究样本因子分支 B",
      deliverable: "假设家族 B 的时点研究样本回测与完整试验账本回执",
    },
    ic_risk_cost_review: {
      title: "独立风控与成本复核（盲审）",
      deliverable: "成交、滑点、市场冲击、集中度与双倍成本衰减的盲审签收回执",
    },
    ic_quant_audit: {
      title: "独立量化审计复核（盲审）",
      deliverable: "时点数据溯源、幸存者偏差、完整试验记录与过拟合多重检验门禁的盲审签收回执",
    },
    ic_cohort_gate: {
      title: "统筹盲审揭示与确定性同批准入门禁",
      deliverable: "揭示独立盲审草稿并记录确定性同批准入裁决（胜出候选、多重检验状态、双倍成本存活与样本外准入计数）",
    },
    portfolio_oos_promotion: {
      title: "组合构建与一次性封存样本外验证",
      deliverable: "准入后的组合构建、一次性封存样本外评估与受约束投委会审计备忘录",
    },
  },
};

type CatalogEntry = {
  agents: Record<string, BuiltinAgentCopy>;
  connectors: Record<string, BuiltinConnectorCopy>;
};

export const BUILTIN_CATALOG: Record<Locale, CatalogEntry> = {
  en: {
    agents: {
      "research-assistant": {
        name: "Research Assistant",
        role: "Talks with you, plans the work and hands parts of it to the agents under it.",
      },
      copilot: {
        name: "Research Assistant",
        role: "Talks with you, plans the work and hands parts of it to the agents under it.",
      },
      "agent-research-assistant": {
        name: "Research Assistant",
        role: "Talks with you, plans the work and hands parts of it to the agents under it.",
      },
      "agent-builder": {
        name: "Agent Builder",
        role: "Builds new agents with you and adds them to the organization.",
      },
      "agent-planner": {
        name: "Planner",
        role: "Designs structured multi-step research plans and reviews proposed changes.",
      },
      "agent-memory-maintainer": {
        name: "Memory Maintainer",
        role: "Maintains lasting user preferences, research decisions, and memory hygiene.",
      },
      "agent-strategy-researcher": {
        name: "Strategy Researcher",
        role: "Runs budgeted search rounds to compare and refine strategy candidates under frozen rules.",
        owns: ["Running budgeted search rounds on strategy candidates under frozen rules"],
        notOwns: ["Changing measurement rules or bypassing out-of-sample locks"],
      },
      "agent-factor-researcher": {
        name: "Factor Researcher",
        role: "Designs and tests point-in-time factor hypotheses on the research sample; isolated from sealed out-of-sample evaluation.",
        owns: ["Designing and backtesting point-in-time factor hypotheses within the research sample"],
        notOwns: ["Sealed out-of-sample evaluation", "Self-reviewing own candidates", "Promoting strategies"],
      },
      "agent-risk-cost-reviewer": {
        name: "Risk & Cost Reviewer",
        role: "Independently audits fills, fees, slippage, market impact, concentration, and double-cost stress survival.",
        owns: ["Independently auditing fills, fees, slippage, market impact, and 2× cost stress survival"],
        notOwns: ["Authoring factor candidates", "Running sealed out-of-sample evaluation"],
      },
      "agent-quant-auditor": {
        name: "Quant Auditor",
        role: "Independently audits point-in-time data integrity, survivorship, complete trial accounting, and multiple-testing controls before out-of-sample admission.",
        owns: ["Blind-auditing point-in-time data integrity, complete trial accounting, and multiple-testing controls"],
        notOwns: ["Authoring strategies", "Relaxing point-in-time or transaction-cost rules"],
      },
      "agent-portfolio-constructor": {
        name: "Portfolio Constructor",
        role: "Constructs the final portfolio and runs the single sealed out-of-sample evaluation only after committee sign-off.",
        owns: ["Constructing the final portfolio and running the single sealed out-of-sample check once peer review passes"],
        notOwns: ["Bypassing peer-review admission gates", "Repeated out-of-sample peeking"],
      },
    },
    connectors: {
      "simulated-market": {
        name: "Simulated Market",
        provides: "Generated example markets to try and verify the workflow; never market evidence.",
      },
      "a-share-market": {
        name: "A-share Market Data",
        provides: "Real daily or minute bars from BaoStock, cross-checked with AKShare: prices with adjustment factors, trading status, ST flags, index membership, industry and float market cap.",
      },
      "ths-market": {
        name: "Tonghuashun Market Data",
        provides: "Real daily bars and dividend and bonus events from Tonghuashun's Financial Data API, cross-checked with BaoStock.",
      },
      web: {
        name: "Web",
        provides: "Search the web and read pages and online PDFs, each kept in the Library as a cited snapshot.",
      },
    },
  },
  zh: {
    agents: {
      "research-assistant": {
        name: "研究助理",
        role: "与你协作拆解研究问题、规划研究步骤，并将专项任务分派给下属成员。",
      },
      copilot: {
        name: "研究助理",
        role: "与你协作拆解研究问题、规划研究步骤，并将专项任务分派给下属成员。",
      },
      "agent-research-assistant": {
        name: "研究助理",
        role: "与你协作拆解研究问题、规划研究步骤，并将专项任务分派给下属成员。",
      },
      "agent-builder": {
        name: "智能体构建器",
        role: "与你共同设计和验证新的专长智能体，并将其纳入组织结构。",
      },
      "agent-planner": {
        name: "规划器",
        role: "负责起草结构化多步研究计划并对计划变更进行独立评审。",
      },
      "agent-memory-maintainer": {
        name: "记忆维护员",
        role: "负责整理持久偏好、研究结论与记忆库的准确性和时效性。",
      },
      "agent-strategy-researcher": {
        name: "策略研究员",
        role: "在固定测量口径与预算内开展策略迭代研究，对比候选表现并跟踪样本外验证。",
        owns: ["在固定测量口径和预算内开展策略迭代研究与对比"],
        notOwns: ["擅自修改测量口径", "绕过样本外准入限制"],
      },
      "agent-factor-researcher": {
        name: "因子研究员",
        role: "负责研究样本内的时点因子假设构建与回测验证，与封存样本外评测严格隔离。",
        owns: ["仅限研究样本内的时点因子假设构建与回测验证"],
        notOwns: ["封存样本外评估", "自审自身候选", "策略晋升决策"],
      },
      "agent-risk-cost-reviewer": {
        name: "风控与成本审核员",
        role: "以只读独立身份核查成交、费率、滑点、市场冲击、持仓集中度与双倍成本压力下的存活表现。",
        owns: ["独立核查成交、滑点、市场冲击与双倍成本压力测试"],
        notOwns: ["编写因子候选", "执行封存样本外评估"],
      },
      "agent-quant-auditor": {
        name: "量化审计员",
        role: "以只读盲审身份核验时点数据合规性、幸存者偏差、完整试验记录与多重检验控制，未通过则阻断样本外准入。",
        owns: ["盲审时点数据合规性、核对全部试验记录与多重检验过拟合控制"],
        notOwns: ["编写策略", "放宽时点数据或交易成本规则"],
      },
      "agent-portfolio-constructor": {
        name: "组合构建师",
        role: "仅在风控成本与量化审计全部签收当前候选后，负责最终组合构建与一次性封存样本外验证。",
        owns: ["同批策略通过复核后才可评估，并负责最终组合构建与一次性封存样本外验证"],
        notOwns: ["绕过同批策略复核门禁", "反复窥探样本外数据"],
      },
    },
    connectors: {
      "simulated-market": {
        name: "模拟行情",
        provides: "用于流程演练与功能校验的模拟行情样本，不作为真实市场依据。",
      },
      "a-share-market": {
        name: "A 股行情数据",
        provides: "来自 BaoStock 并经 AKShare 交叉复核的真实 A 股日线与分钟线行情，含复权因子、交易状态、ST 标记、指数成分与流通市值。",
      },
      "ths-market": {
        name: "同花顺行情数据",
        provides: "来自同花顺金融数据接口的真实 A 股日线与分红送转事件，结合 BaoStock 交易状态与成分标记并交叉核对收盘价。",
      },
      web: {
        name: "网页检索",
        provides: "检索网页并读取在线页面与 PDF，每次读取均作为可引用快照留存在资料库中。",
      },
    },
  },
};

const catalog: CatalogEntry = BUILTIN_CATALOG[locale];

const CONNECTOR_BY_ENGLISH_NAME = new Map<string, string>([
  ["Simulated Market", "simulated-market"],
  ["A-share Market Data", "a-share-market"],
  ["Tonghuashun Market Data", "ths-market"],
  ["Web", "web"],
]);

const AGENT_BY_ENGLISH_NAME = new Map<string, string>([
  ["Research Assistant", "agent-research-assistant"],
  ["Agent Builder", "agent-builder"],
  ["Planner", "agent-planner"],
  ["Memory Maintainer", "agent-memory-maintainer"],
  ["Strategy Researcher", "agent-strategy-researcher"],
  ["Factor Researcher", "agent-factor-researcher"],
  ["Risk & Cost Reviewer", "agent-risk-cost-reviewer"],
  ["Quant Auditor", "agent-quant-auditor"],
  ["Portfolio Constructor", "agent-portfolio-constructor"],
]);

/** Localized display name for a built-in agent or Quant IC seat; custom user agents preserve their exact authored name. */
export function localizeAgentName(id: string, fallbackName: string, entryMap: Record<string, BuiltinAgentCopy> = catalog.agents): string {
  if (Object.hasOwn(entryMap, id)) return entryMap[id]!.name;
  const byFallback = AGENT_BY_ENGLISH_NAME.get(fallbackName) ?? AGENT_BY_ENGLISH_NAME.get(id);
  if (byFallback && Object.hasOwn(entryMap, byFallback)) return entryMap[byFallback]!.name;
  return fallbackName;
}

/** Localized display name when only an English agent name or agent ID is available (e.g. DataSources `usedBy` list). */
export function localizeAgentDisplayName(nameOrId: string, entryMap: Record<string, BuiltinAgentCopy> = catalog.agents): string {
  if (Object.hasOwn(entryMap, nameOrId)) return entryMap[nameOrId]!.name;
  const id = AGENT_BY_ENGLISH_NAME.get(nameOrId);
  if (id && Object.hasOwn(entryMap, id)) return entryMap[id]!.name;
  return nameOrId;
}

/** Localized plain-language institutional role description for a built-in agent or Quant IC seat. */
export function localizeAgentRole(id: string, fallbackRole: string, entryMap: Record<string, BuiltinAgentCopy> = catalog.agents): string {
  return Object.hasOwn(entryMap, id) ? entryMap[id]!.role : fallbackRole;
}

/** Localized `owns` / `notOwns` scope lines for built-in Quant IC seats so raw tokens like `cohort_gate`/`trial_ledger` never leak into main Chinese copy. */
export function localizeAgentScope(
  id: string,
  fallback: { owns: string[]; notOwns: string[] } | null,
  entryMap: Record<string, BuiltinAgentCopy> = catalog.agents,
): { owns: string[]; notOwns: string[] } | null {
  const entry = Object.hasOwn(entryMap, id) ? entryMap[id] : undefined;
  if (entry?.owns?.length && entry.notOwns?.length) {
    return { owns: entry.owns, notOwns: entry.notOwns };
  }
  return fallback;
}

/** Localized display name for a built-in connector (by id or canonical English name). */
export function localizeConnectorName(idOrName: string, fallbackName = idOrName, entryMap: Record<string, BuiltinConnectorCopy> = catalog.connectors): string {
  if (Object.hasOwn(entryMap, idOrName)) return entryMap[idOrName]!.name;
  const byName = CONNECTOR_BY_ENGLISH_NAME.get(fallbackName) ?? CONNECTOR_BY_ENGLISH_NAME.get(idOrName);
  if (byName && Object.hasOwn(entryMap, byName)) return entryMap[byName]!.name;
  return fallbackName;
}

/** Localized description for a built-in connector; MCP/custom connectors keep their own `provides` text. */
export function localizeConnectorProvides(id: string, fallbackProvides: string, entryMap: Record<string, BuiltinConnectorCopy> = catalog.connectors): string {
  return Object.hasOwn(entryMap, id) ? entryMap[id]!.provides : fallbackProvides;
}

export const BUILTIN_AGENT_IDS = Object.keys(catalog.agents);

const PLAN_STEP_ID_BY_ENGLISH_TITLE = new Map<string, string>(
  Object.entries(BUILTIN_PLAN_STEPS.en).map(([id, item]) => [item.title, id]),
);

const PLAN_STEP_ID_BY_ENGLISH_DELIVERABLE = new Map<string, string>(
  Object.entries(BUILTIN_PLAN_STEPS.en).map(([id, item]) => [item.deliverable, id]),
);

/** Localize ONLY exact built-in Quant IC template step titles; custom user/agent-authored step titles stay untouched (CODEX-W3-V6-P1-LIVE-I18N-LEAK). */
export function localizePlanStepTitle(step: { id?: string; title: string }, loc: Locale = locale): string {
  const trimmed = step.title.trim();
  const enEntry = step.id && Object.hasOwn(BUILTIN_PLAN_STEPS.en, step.id) ? BUILTIN_PLAN_STEPS.en[step.id] : undefined;
  if (enEntry && enEntry.title === trimmed) {
    return BUILTIN_PLAN_STEPS[loc][step.id!]?.title ?? step.title;
  }
  const matchedId = PLAN_STEP_ID_BY_ENGLISH_TITLE.get(trimmed);
  if (matchedId) {
    return BUILTIN_PLAN_STEPS[loc][matchedId]?.title ?? step.title;
  }
  return step.title;
}

/** Localize ONLY exact built-in Quant IC template step deliverables; custom authored deliverables stay untouched. */
export function localizePlanStepDeliverable(
  step: { id?: string; deliverable?: string },
  loc: Locale = locale,
): string | undefined {
  if (!step.deliverable) return step.deliverable;
  const trimmed = step.deliverable.trim();
  const enEntry = step.id && Object.hasOwn(BUILTIN_PLAN_STEPS.en, step.id) ? BUILTIN_PLAN_STEPS.en[step.id] : undefined;
  if (enEntry && enEntry.deliverable === trimmed) {
    return BUILTIN_PLAN_STEPS[loc][step.id!]?.deliverable ?? step.deliverable;
  }
  const matchedId = PLAN_STEP_ID_BY_ENGLISH_DELIVERABLE.get(trimmed);
  if (matchedId) {
    return BUILTIN_PLAN_STEPS[loc][matchedId]?.deliverable ?? step.deliverable;
  }
  return step.deliverable;
}

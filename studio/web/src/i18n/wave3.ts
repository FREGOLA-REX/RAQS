// Wave 3 bilingual workbench catalog: institutional Quant IC controls, reconciliation, stress testing,
// subledgers, plugin lifecycle, runtime governance, and telemetry.

import { words } from "./words.ts";

export const wave3 = words({
  en: {
    organization: {
      protectedSubtreeTitle: "Protected reporting subtree",
      protectedSubtreeChip: "Protected subtree",
      installQuantIc: "Install Quant IC",
      subtreeGateLabel: "Subtree gate",
      protectSubtreeCheck: "Protect subordinate reporting line",
      gateReportsEnabled: (name: string) => `Enabled subordinate reporting line protection for ${String(name ?? "")}`,
      gateReportsDisabled: (name: string) => `Disabled subordinate reporting line protection for ${String(name ?? "")}`,
      invalidSubtreeGateError: "Only an active manager node with subordinate reports can enable reporting line protection.",
    },
    aside: {
      partialCrossStore: "Note: Cross-store snapshot was partially degraded; some live study or memory state was omitted to fail closed.",
    },
    task: {
      mandatoryGateTitle: (reviewer: string, stepPart: string, revision: number) =>
        `Mandatory Independent Review Gate (${reviewer}${stepPart}${revision > 1 ? ` · Round ${revision}` : ""})`,
      round: (n: number) => `Round ${n}`,
      openOriginal: "Open original",
      earlierVersions: (count: number) => `${count} earlier version${count === 1 ? "" : "s"}`,
      latestVersion: "Latest",
      defaultReviewer: "reviewer",
      approve: "Approve",
      rejectRework: "Reject / rework",
      markUnavailable: "Mark unavailable",
      auditMemoTitle: (lines: number, bytes: number) => `IC Audit Projection Memo (${lines} lines · ${bytes} B)`,
      handoffBriefTitle: "Handoff Brief",
      close: "Close",
      auditMemoButton: "IC Audit Memo",
      handoffBriefButton: "Handoff Brief",
      quantIcPanelTitle: "Quant IC Governance",
      cohortGateAdmitted: "Cohort gate admitted",
      cohortGateBlocked: "Cohort gate blocked",
      attestationsLabel: "Independent attestations",
      blindDraftsLabel: "Blind drafts",
      spilledToArtifact: "Spilled to immutable artifact",
      rawJsonDetails: "Inspect raw JSON payload",
      attestationState: (state: string) => {
        const key = String(state ?? "");
        return (
          {
            approved: "Approved",
            needs_changes: "Needs changes",
            rejected: "Rejected",
            gap: "Review gap",
            pending: "Pending",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
      formatGateReason: (reason: string) => {
        const clean = String(reason || "").trim();
        if (clean.startsWith("cohort_double_cost_failed")) return "Failed 2× transaction cost stress survival";
        if (clean.startsWith("holdout_contaminated_by_search")) return "Holdout window contaminated by overlapping search runs";
        if (clean.startsWith("holdout_budget_exhausted")) return "Holdout evaluation budget exhausted";
        if (clean.startsWith("holdout_budget_invalid")) return "Invalid holdout evaluation budget";
        if (clean.startsWith("cohort_selection_blocked")) return "Blocked by multiple-testing overfitting check";
        if (clean.startsWith("cohort_no_winner")) return "No winning candidate established in cohort comparison";
        if (clean.startsWith("cohort_dsr_active_failed")) return "Active-excess deflated Sharpe below threshold";
        if (clean.startsWith("cohort_n_eff_active_invalid")) return "Active-excess effective trial count unavailable";
        if (clean.startsWith("missing_ic_attestation")) return "Missing required independent committee attestation";
        if (clean.startsWith("open_change_requests")) return "Open blocking change requests remain unresolved";
        if (clean.startsWith("review_gap_blocking")) return "Blocking review gap recorded";
        if (clean.startsWith("candidate_not_delivered")) return "Candidate step not yet delivered";
        if (clean.startsWith("missing_study_id")) return "Missing study reference";
        return clean.replace(/^[a-z0-9_]+:\s*/i, "").replace(/_/g, " ");
      },
    },
    cards: {
      tryInNew: "Try in new conversation",
      takeBack: "Take back",
      retry: "Retry",
      noLongerPending: "Proposal no longer pending",
      inspectSandboxTrials: (passed: number, total: number) => `Inspect sandbox trial details (${passed}/${total} passed)`,
      passed: "Passed",
      failed: "Failed",
    },
    agents: {
      conflictAdjudication: "Per-component conflict resolution:",
      replaceWithPackage: "Replace with package version",
      keepExistingLocal: "Keep existing local version",
      downloadZip: "Download ZIP",
      exportCurrent: "Export current",
      publish: "Publish",
      versionsRollback: "Versions & rollback",
      recordedVersions: (count: number) => `${count} recorded version(s):`,
      active: "Active",
      rollback: "Roll back",
      customMethodsTitle: "Custom Methods",
      noCustomMethods: "No custom methods installed yet. Methods adopted from studies or plugins appear here with version history and rollback.",
      allResearchScope: "All research",
    },
    factors: {
      formula: "Formula",
    },
    report: {
      reconVerified: (diffSuffix: string) => `Internal account reconciliation: verified${diffSuffix}`,
      reconMismatch: (diffSuffix: string) => `Internal account reconciliation: mismatch detected${diffSuffix}`,
      maxDiff: (value: string) => ` (max diff ${value})`,
      delistingSettlements: (count: number) => `Delisting settlements: ${count} forced liquidation event(s) booked into the ledger.`,
      delistingExitBadge: "Delisting settlement",
      ledgerIntegrityTitle: "Ledger integrity",
      reconLabel: "Internal reconciliation",
      reconStatusVerified: "verified",
      reconStatusMismatch: "mismatch",
      delistingLabel: "Delisting settlements",
      holdoutReconLabel: "Holdout ledger reconciliation",
      activeSelectionLabel: "Active-excess selection",
      activeEffectiveTrials: (nEff: string, dsrActive: string) => `Active-excess N_eff ${nEff}, DSR_active ${dsrActive}`,
      holdoutBudgetLine: (used: number, max: number, contaminated: boolean) =>
        `Holdout budget: ${used}/${max} looks${contaminated ? " (search-contaminated)" : ""}`,
      stressTitle: "Cost & execution delay stress test (1.5× / 2× costs, +1 bar delay, AUM capacity)",
      runStress: "Run stress test",
      runningStress: "Running stress…",
      stressTableLabel: "Stress test scenarios",
      capacityTableLabel: "AUM capacity scaling",
      scaleCol: "AUM scale",
      initialCashCol: "Initial capital",
      reconciledCol: "Reconciled",
      scenario: "Scenario",
      netReturn: "Net return",
      sharpe: "Sharpe",
      maxDrawdown: "Max drawdown",
      scenarioFallback: (mult: number, delay: number) => `${mult}× / +${delay} bar`,
      windowWarningsHeading: "Window & design notices",
      formatStudyWarning: (item: string | { code?: string; [k: string]: unknown }) => {
        if (typeof item === "object" && item !== null) {
          switch (item.code) {
            case "short_search_window":
              return `Search window covers ${item.sessions} trading sessions (recommended institutional minimum: ${item.minimum_sessions ?? 756} sessions, ~3 years).`;
            case "short_holdout_window":
              return `Holdout window covers ${item.sessions} trading sessions (recommended minimum: ${item.minimum_sessions ?? 252} sessions).`;
            case "mirror_expression_pairs":
              return `Detected ${item.pairs} symmetric positive/negative signal pair(s) in the same search family.`;
            case "thesis_turnover_band_mismatch":
              return `Realized annualized turnover (${item.realized_annual_turnover}×) falls outside the declared thesis band (${item.band_low}×–${item.band_high}×).`;
            case "thesis_horizon_mismatch":
              return `Declared holding horizon (${item.protocol_horizon_days} days) diverges materially from the thesis horizon (${item.expected_horizon_days} days).`;
          }
        }
        const raw = String(typeof item === "string" ? item : "");
        const mSearch = /T_search=(\d+)[^<]*<\s*(\d+)/i.exec(raw);
        if (mSearch) return `Search window covers ${mSearch[1]} trading sessions (recommended institutional minimum: ${mSearch[2]} sessions, ~3 years).`;
        const mOos = /T_oos=(\d+)[^<]*<\s*(\d+)/i.exec(raw);
        if (mOos) return `Holdout window covers ${mOos[1]} trading sessions (recommended minimum: ${mOos[2]} sessions).`;
        const mMir = /(\d+)\s+symmetric/i.exec(raw);
        if (mMir) return `Detected ${mMir[1]} symmetric positive/negative signal pair(s) in the same search family.`;
        return raw.replace(/\bD-[125]\s+(?:window|mirror-pair)\s+warning:\s*/gi, "").replace(/\bStage D\+\b/gi, "institutional");
      },
    },
    library: {
      pitGradesTitle: "Field-level PIT provenance",
      survivorshipLabel: "Survivorship handling",
      survivorshipStatus: (status: string) => {
        const key = String(status ?? "");
        return (
          {
            survivorship_free_with_delisting_settlements: "Survivorship-free (includes delisting settlements)",
            pit_membership_with_delisting_settlements: "Point-in-time membership with delisting settlements",
            pit_membership_no_delisting_events: "Point-in-time membership (no delisting events in sample)",
            current_constituents_only: "Current constituents only (survivorship bias risk)",
            unverified: "Survivorship status unverified",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
      pitGrade: (grade: string) => {
        const key = String(grade ?? "");
        return (
          {
            pit_verified: "PIT verified",
            pit_partial: "PIT partial",
            current_only: "Current snapshot only",
            missing: "Missing",
            unknown: "Unknown",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
      fieldName: (field: string) => {
        const key = String(field ?? "");
        return (
          {
            industry: "Industry",
            market_cap: "Market cap",
            member: "Index membership",
            st: "ST flag",
            tradable: "Tradability",
            delisted: "Delisting status",
            liquidation_price: "Liquidation price",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
    },
    schedules: {
      tokenCap: "Token cap",
      agent: "Agent",
      defaultAgent: "Default (Research Assistant)",
      project: "Project",
      noProject: "No project",
    },
    settings: {
      secondaryRoles: "Secondary model roles (Documents / Evaluator / Fallback)",
      unifiedUsageTitle: "Unified Usage & Compute Telemetry",
      refresh: "Refresh",
      totalCalls: "Total model calls (main + auxiliary)",
      reportedTokens: "Reported tokens",
      chargedReserved: "Charged / reserved (USD)",
      learningRuns: "Daily learning extra runs",
      workRequestsUnits: "14-day work requests / units",
      runtimeGovTitle: "Privacy, Runtime Controls & PIT Audit",
      runtimeGovSummary: "Open advanced runtime switches, rollback, cache revocation & PIT audit",
      activeRevision: (rev: number) => `Active runtime revision: v${rev}`,
      revisionTag: (rev: number) => `Rev ${rev}`,
      switchMemoryRecall: "Cross-conversation memory recall",
      switchMemoryBackfill: "Memory backfill discovery",
      switchPlanReview: "Planner independent review",
      switchAutoFollowups: "Suggested follow-ups",
      switchOn: "On (turn off)",
      switchOff: "Off (turn on)",
      switchUpdated: (label: string, on: boolean) => `${label}: ${on ? "On" : "Off"}`,
      formatHistoryReason: (reason: string) => {
        const text = String(reason ?? "");
        const mSwitch = /^Settings UI switched ([a-z_]+) to (on|off)$/i.exec(text.trim());
        if (mSwitch) {
          const labels: Record<string, string> = {
            memory_recall: "Cross-conversation memory recall",
            memory_backfill: "Memory backfill discovery",
            plan_review: "Planner independent review",
            auto_followups: "Suggested follow-ups",
          };
          return `Switched ${labels[mSwitch[1]!] ?? mSwitch[1]!.replace(/_/g, " ")} ${mSwitch[2]!.toLowerCase()}`;
        }
        const mRb = /^Rolled back runtime to revision (\d+)/i.exec(text.trim());
        if (mRb) return `Rolled back runtime to revision v${mRb[1]}`;
        return text;
      },
      revokeCache: "Revoke compute cache",
      runPitAudit: "Run non-PIT industry audit",
      cacheRevoked: "Revoked compute and feature caches",
      runtimeRolledBack: (rev: number) => `Rolled back runtime to revision v${rev}`,
      pitAuditSummary: (total: number, affected: number) => `Audit complete: inspected ${total} run(s); non-PIT industry findings: ${affected}.`,
      recentRevisions: "Recent runtime revisions:",
      rollback: "Rollback",
      codexBinaryMissing: "Codex CLI not found in PATH or standard install locations (set RAQS_CODEX or install Codex CLI).",
      codexAuthMissing: (authPath: string) => `Codex CLI found, but sign-in file is missing (${authPath}). Run codex login or set CODEX_HOME.`,
    },
    strategy: {
      trackingReconVerified: (diffSuffix: string) => `Tracking ledger reconciliation: verified${diffSuffix}`,
      trackingReconMismatch: (diffSuffix: string) => `Tracking ledger reconciliation: mismatch${diffSuffix}`,
      trackingDelistings: (count: number) => `Tracking delisting settlements: ${count}.`,
      cusumAlarm: " · Sustained performance decay detected — consider deweighting or retiring",
      quantToolsSummary: "Subledgers & Filing Alpha Tools",
      subledgerModeLabel: "Subledger mode",
      subledgerIndexEnhanced: "Index-enhanced subledger",
      subledgerBorrowable: "Borrowable long-short subledger",
      subledgerFutures: "Futures overlay subledger",
      reconcileSubledger: "Reconcile subledger",
      extractFilingAlpha: "Extract PIT filing alpha",
      filingResourceLabel: "Library filing resource",
      filingInstrumentPlaceholder: "Instrument (e.g. SH600519)",
      filingPeriodPlaceholder: "Fiscal period (e.g. 2024Q1)",
      noFilingResources: "No Library filing resources available yet. Upload an announcement or filing PDF/Markdown in Library first.",
      resultSummaryTitle: "Verification Summary",
      rawJsonDetails: "Inspect raw JSON payload",
      summaryLabels: {
        passed: "Verification passed",
        kind: "Subledger mode",
        benchmark_weights_basis: "Benchmark weights basis",
        observations: "Observations",
        max_benchmark_weight_sum_err: "Max benchmark weight sum error",
        max_cash_residual: "Max cash residual",
        max_combined_nav_residual: "Max combined NAV residual",
        source_artifact_id: "Source artifact",
        instrument: "Instrument",
        fiscal_period: "Fiscal period",
        available_at: "Available time (PIT)",
        effective_at: "Effective time",
        pit_eligible: "PIT eligible",
        status: "Status",
      } as Record<string, string>,
      formatSummaryValue: (_key: string, value: string) => {
        const v = String(value ?? "");
        return (
          {
            index_enhanced: "Index-enhanced",
            borrowable_long_short: "Borrowable long-short",
            index_futures_overlay: "Futures overlay",
            ok: "OK",
            passed: "Passed",
            failed: "Failed",
            pit_verified: "PIT verified",
            pit_partial: "PIT partial",
            current_only: "Current snapshot only",
          }[v] ?? v
        );
      },
    },
  },
  zh: {
    organization: {
      protectedSubtreeTitle: "受保护的子汇报线",
      protectedSubtreeChip: "汇报门禁保护",
      installQuantIc: "一键安装量化投委会",
      subtreeGateLabel: "汇报门禁保护",
      protectSubtreeCheck: "保护下属汇报线",
      gateReportsEnabled: (name) => `已为「${String(name ?? "")}」开启下属汇报线保护`,
      gateReportsDisabled: (name) => `已为「${String(name ?? "")}」关闭下属汇报线保护`,
      invalidSubtreeGateError: "仅可为拥有下属成员的非根主管节点开启汇报线保护。",
    },
    aside: {
      partialCrossStore: "注意：跨存储快照部分降级，部分在途研究或记忆状态未能完全读取，回答仅基于可验证快照。",
    },
    task: {
      mandatoryGateTitle: (reviewer, stepPart, revision) =>
        `强制独立审核门禁（${reviewer}${stepPart}${revision > 1 ? ` · 第 ${revision} 轮` : ""}）`,
      round: (n) => `第 ${n} 轮`,
      openOriginal: "点击查看原件",
      earlierVersions: (count) => `${count} 个历史版本`,
      latestVersion: "当前版",
      defaultReviewer: "审核人",
      approve: "审核通过",
      rejectRework: "驳回返工",
      markUnavailable: "审核不可用阻断",
      auditMemoTitle: (lines, bytes) => `投委会审计备忘录（${lines} 行 · ${bytes} B）`,
      handoffBriefTitle: "交接摘要",
      close: "收起",
      auditMemoButton: "投委会审计备忘",
      handoffBriefButton: "交接摘要",
      quantIcPanelTitle: "量化投委会治理记录",
      cohortGateAdmitted: "队列门禁已放行",
      cohortGateBlocked: "队列门禁已阻断",
      attestationsLabel: "独立审核背书",
      blindDraftsLabel: "盲审草稿",
      spilledToArtifact: "已溢出至不可变成果句柄",
      rawJsonDetails: "展开查看原始 JSON",
      attestationState: (state) => {
        const key = String(state ?? "");
        return (
          {
            approved: "已通过",
            needs_changes: "需修改",
            rejected: "已驳回",
            gap: "存在缺口",
            pending: "待审核",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
      formatGateReason: (reason) => {
        const clean = String(reason || "").trim();
        if (clean.startsWith("cohort_double_cost_failed")) return "未通过 2 倍交易成本压力存活检验";
        if (clean.startsWith("holdout_contaminated_by_search")) return "留出期已被搜索期运行污染";
        if (clean.startsWith("holdout_budget_exhausted")) return "留出样本评估预算已用尽";
        if (clean.startsWith("holdout_budget_invalid")) return "留出样本预算参数无效";
        if (clean.startsWith("cohort_selection_blocked")) return "未通过多重检验过拟合门禁";
        if (clean.startsWith("cohort_no_winner")) return "队列对比未产出有效优胜候选";
        if (clean.startsWith("cohort_dsr_active_failed")) return "主动超额平减夏普比率低于门禁阈值";
        if (clean.startsWith("cohort_n_eff_active_invalid")) return "主动超额有效试验数不可计算";
        if (clean.startsWith("missing_ic_attestation")) return "缺少必需的独立投委会审核背书";
        if (clean.startsWith("open_change_requests")) return "存在未关闭的阻断性修改请求";
        if (clean.startsWith("review_gap_blocking")) return "存在阻断性审核缺口";
        if (clean.startsWith("candidate_not_delivered")) return "候选步骤尚未完成交付";
        if (clean.startsWith("missing_study_id")) return "缺少对应研究记录";
        return clean.replace(/^[a-z0-9_]+:\s*/i, "");
      },
    },
    cards: {
      tryInNew: "在新对话中试用",
      takeBack: "撤回采用",
      retry: "重试加载",
      noLongerPending: "提案已处理或不可用",
      inspectSandboxTrials: (passed, total) => `查看沙盒试跑明细（${passed}/${total} 通过）`,
      passed: "通过",
      failed: "未通过",
    },
    agents: {
      conflictAdjudication: "冲突组件逐项裁决：",
      replaceWithPackage: "使用插件新版本替换",
      keepExistingLocal: "保留本地已有版本",
      downloadZip: "下载原包",
      exportCurrent: "导出当前版",
      publish: "发布版本",
      versionsRollback: "版本历史与回滚",
      recordedVersions: (count) => `已记录 ${count} 个版本：`,
      active: "当前",
      rollback: "回滚到此版本",
      customMethodsTitle: "自定义量化方法",
      noCustomMethods: "暂无已安装的自定义量化方法。通过插件导入或研究提案采用后可在此查看、测试与回滚。",
      allResearchScope: "所有研究",
    },
    factors: {
      formula: "查看因子公式",
    },
    report: {
      reconVerified: (diffSuffix) => `内部账户对账：已核对一致${diffSuffix}`,
      reconMismatch: (diffSuffix) => `内部账户对账：存在差异${diffSuffix}`,
      maxDiff: (value) => `（最大偏差 ${value}）`,
      delistingSettlements: (count) => `退市/停牌结算记录：${count} 笔强制清算事件已计入账本。`,
      delistingExitBadge: "退市清算",
      ledgerIntegrityTitle: "账本完整性校验",
      reconLabel: "内部账户对账",
      reconStatusVerified: "核对一致",
      reconStatusMismatch: "存在差异",
      delistingLabel: "退市结算笔数",
      holdoutReconLabel: "留出样本账本对账",
      activeSelectionLabel: "主动超额多重检验",
      activeEffectiveTrials: (nEff, dsrActive) => `主动超额有效试验数 ${nEff}，主动超额 DSR ${dsrActive}`,
      holdoutBudgetLine: (used, max, contaminated) =>
        `留出样本预算：已用 ${used}/${max} 次${contaminated ? "（存在搜索污染）" : ""}`,
      stressTitle: "成本与延迟压力测试（1.5× / 2× 交易成本、+1 K 线延迟、资金容量）",
      runStress: "运行压力测试",
      runningStress: "压力测算中…",
      stressTableLabel: "压力测试场景",
      capacityTableLabel: "资金规模容量曲线",
      scaleCol: "资金倍数",
      initialCashCol: "初始资金",
      reconciledCol: "对账核验",
      scenario: "场景",
      netReturn: "净收益",
      sharpe: "夏普",
      maxDrawdown: "最大回撤",
      scenarioFallback: (mult, delay) => `${mult}× / +${delay} 根 K 线`,
      windowWarningsHeading: "样本窗口与研究设计提示",
      formatStudyWarning: (item) => {
        if (typeof item === "object" && item !== null) {
          switch (item.code) {
            case "short_search_window":
              return `搜索期仅包含 ${item.sessions} 个交易日（机构级研究建议不少于 ${item.minimum_sessions ?? 756} 个交易日，约 3 年）`;
            case "short_holdout_window":
              return `留出评估期仅包含 ${item.sessions} 个交易日（当前评估预算下建议不少于 ${item.minimum_sessions ?? 252} 个交易日）`;
            case "mirror_expression_pairs":
              return `同一研究家族内检测到 ${item.pairs} 组正负镜像对称因子表达式`;
            case "thesis_turnover_band_mismatch":
              return `实测年化换手率（${item.realized_annual_turnover}×）超出声明的经济逻辑换手区间（${item.band_low}×–${item.band_high}×）`;
            case "thesis_horizon_mismatch":
              return `回测持仓周期（${item.protocol_horizon_days} 个交易日）与声明的经济逻辑周期（${item.expected_horizon_days} 天）偏差较大`;
          }
        }
        const raw = String(typeof item === "string" ? item : "");
        const mSearch = /(?:T_search=|Search window has )(\d+)[^0-9]*(\d+)/i.exec(raw);
        if (mSearch) return `搜索期仅包含 ${mSearch[1]} 个交易日（机构级研究建议不少于 ${mSearch[2]} 个交易日，约 3 年）`;
        const mOos = /(?:T_oos=|Holdout window has )(\d+)[^0-9]*(\d+)/i.exec(raw);
        if (mOos) return `留出评估期仅包含 ${mOos[1]} 个交易日（建议不少于 ${mOos[2]} 个交易日）`;
        const mMir = /(\d+)\s+symmetric/i.exec(raw);
        if (mMir) return `同一研究家族内检测到 ${mMir[1]} 组正负镜像对称因子表达式`;
        return raw.replace(/\bD-[125]\s+(?:window|mirror-pair)\s+warning:\s*/gi, "").replace(/\bStage D\+\b/gi, "机构级研究");
      },
    },
    library: {
      pitGradesTitle: "字段级时点（PIT）溯源等级",
      survivorshipLabel: "幸存者偏差处理",
      survivorshipStatus: (status) => {
        const key = String(status ?? "");
        return (
          {
            survivorship_free_with_delisting_settlements: "无幸存者偏差（含退市清算价格）",
            pit_membership_with_delisting_settlements: "时点成分股（含退市清算记录）",
            pit_membership_no_delisting_events: "时点成分股（样本期内无退市事件）",
            current_constituents_only: "仅当前成分股（存在幸存者偏差风险）",
            unverified: "幸存者偏差状态未验证",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
      pitGrade: (grade) => {
        const key = String(grade ?? "");
        return (
          {
            pit_verified: "时点已验证",
            pit_partial: "部分时点验证",
            current_only: "仅当前截面",
            missing: "缺失",
            unknown: "未知",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
      fieldName: (field) => {
        const key = String(field ?? "");
        return (
          {
            industry: "行业",
            market_cap: "市值",
            member: "指数成分",
            st: "ST 标记",
            tradable: "可交易性",
            delisted: "退市状态",
            liquidation_price: "退市清算价",
          }[key] ?? key.replace(/_/g, " ")
        );
      },
    },
    schedules: {
      tokenCap: "单次用量上限",
      agent: "执行智能体",
      defaultAgent: "默认（研究助理）",
      project: "所属项目",
      noProject: "无项目",
    },
    settings: {
      secondaryRoles: "更多角色模型（文档 / 评估 / 备用）",
      unifiedUsageTitle: "统一用量与计算遥测",
      refresh: "刷新",
      totalCalls: "模型调用次数（含辅助与主链）",
      reportedTokens: "已记账用量",
      chargedReserved: "已结算 / 预留费用（美元）",
      learningRuns: "今日学习额外运行配额",
      workRequestsUnits: "近 14 日研究任务 / 工作单元",
      runtimeGovTitle: "隐私、运行时治理与时点审计",
      runtimeGovSummary: "展开高级运行时开关、版本回滚、缓存清理与时点审计",
      activeRevision: (rev) => `当前运行时版本：第 ${rev} 版`,
      revisionTag: (rev) => `第 ${rev} 版`,
      switchMemoryRecall: "跨对话记忆召回",
      switchMemoryBackfill: "历史记忆自动回填",
      switchPlanReview: "规划器独立评审",
      switchAutoFollowups: "自动推荐追问",
      switchOn: "已开启（点击关闭）",
      switchOff: "已关闭（点击开启）",
      switchUpdated: (label, on) => `已${on ? "开启" : "关闭"}「${label}」`,
      formatHistoryReason: (reason) => {
        const text = String(reason ?? "");
        const mSwitch = /^Settings UI switched ([a-z_]+) to (on|off)$/i.exec(text.trim());
        if (mSwitch) {
          const labels: Record<string, string> = {
            memory_recall: "跨对话记忆召回",
            memory_backfill: "历史记忆自动回填",
            plan_review: "规划器独立评审",
            auto_followups: "自动推荐追问",
          };
          const stateText = mSwitch[2]!.toLowerCase() === "on" ? "开启" : "关闭";
          return `已在设置页${stateText}「${labels[mSwitch[1]!] ?? mSwitch[1]!}」`;
        }
        const mRb = /^Rolled back runtime to revision (\d+)/i.exec(text.trim());
        if (mRb) return `已在设置页回滚至第 ${mRb[1]} 版`;
        return text;
      },
      revokeCache: "清除计算缓存",
      runPitAudit: "运行非时点行业审计",
      cacheRevoked: "已清除计算与特征缓存",
      runtimeRolledBack: (rev) => `已回滚运行时配置至第 ${rev} 版`,
      pitAuditSummary: (total, affected) => `审计完成：共检查 ${total} 次历史运行，发现非时点行业污染 ${affected} 次。`,
      recentRevisions: "最近运行时修订历史：",
      rollback: "回滚",
      codexBinaryMissing: "未在 PATH 或常见安装路径找到 Codex CLI（请安装 Codex CLI 或设置 RAQS_CODEX）。",
      codexAuthMissing: (authPath) => `已检测到 Codex CLI，但缺少登录凭证文件（${authPath}）。请执行 codex login 或设置 CODEX_HOME。`,
    },
    strategy: {
      trackingReconVerified: (diffSuffix) => `跟踪账本对账：一致${diffSuffix}`,
      trackingReconMismatch: (diffSuffix) => `跟踪账本对账：发现偏差${diffSuffix}`,
      trackingDelistings: (count) => `跟踪期退市清算：${count} 笔。`,
      cusumAlarm: " · 衰减监控报警已触发，建议降权或停用",
      quantToolsSummary: "专业子账本与公告财报信号工具",
      subledgerModeLabel: "子账本模式",
      subledgerIndexEnhanced: "指数增强子账本",
      subledgerBorrowable: "融券多空子账本",
      subledgerFutures: "股指期货对冲子账本",
      reconcileSubledger: "子账本核对",
      extractFilingAlpha: "提取公告时点信号",
      filingResourceLabel: "资料库公告文档",
      filingInstrumentPlaceholder: "证券代码（如 SH600519）",
      filingPeriodPlaceholder: "报告期（如 2024Q1）",
      noFilingResources: "资料库暂无公告或财报文档，请先在资料库上传公告 PDF/Markdown 文件。",
      resultSummaryTitle: "校验结果摘要",
      rawJsonDetails: "展开查看原始 JSON",
      summaryLabels: {
        passed: "核验通过",
        kind: "子账本模式",
        benchmark_weights_basis: "基准权重口径",
        observations: "观测交易日数",
        max_benchmark_weight_sum_err: "基准权重和最大误差",
        max_cash_residual: "现金最大残差",
        max_combined_nav_residual: "组合净值最大残差",
        source_artifact_id: "来源回测产物",
        instrument: "证券代码",
        fiscal_period: "报告期",
        available_at: "时点可用时间（PIT）",
        effective_at: "生效时间",
        pit_eligible: "时点合规",
        status: "状态",
      },
      formatSummaryValue: (_key, value) => {
        const v = String(value ?? "");
        return (
          {
            index_enhanced: "指数增强",
            borrowable_long_short: "融券多空",
            index_futures_overlay: "股指期货对冲",
            ok: "正常",
            passed: "通过",
            failed: "未通过",
            pit_verified: "时点已验证",
            pit_partial: "部分时点验证",
            current_only: "仅当前截面",
          }[v] ?? v
        );
      },
    },
  },
});

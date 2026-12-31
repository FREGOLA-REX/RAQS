# System Architecture

**RAQS** separates **agent reasoning and orchestration (`studio/`, Node.js + React)** from **deterministic quantitative execution and immutable evidence (`raqs/`, Python)**. Agents propose hypotheses, design plans, and interpret outputs; the Python engine freezes measurement rules and owns every calculation, trial record, and source receipt.

[English](ARCHITECTURE.md) · [简体中文](zh-CN/ARCHITECTURE.md) · [Documentation Index](README.md) · [Back to README](../README.md)

---

## 1. Two-Plane Architecture

![RAQS system boundaries](figures/en/system-boundaries.svg)

```mermaid
flowchart TB
    User["Researcher (Browser UI · EN / 简体中文)"] --> Gateway["RAQS Studio Gateway (Node.js 24 · pi-durable)"]

    subgraph Studio["Agent & Coordination Plane (studio/)"]
        Gateway --> Plan["Plan Mode, InputBinding & Host-Driven DAG"]
        Gateway --> Team["Independent Verification & Team Adjudication"]
        Gateway --> Memory["Micro/Full Compaction, Episodes & Scoped Memory"]
        Gateway --> RSI["Dual-Layer RSI Curator, Probes & Replay Gate"]
        Plan --> Org["Organization Tree, Skills, Plugins & Connectors"]
    end

    Gateway <-->|"Private Unix Domain Socket (JSON-RPC)"| Engine

    subgraph Engine["Quantitative Engine & Immutable Evidence Plane (raqs/)"]
        PIT["Bitemporal PIT Store & Corporate Actions"]
        Sandbox["9-Layer OS Sandbox (Seatbelt / bwrap) + Warm Zygotes"]
        Backtest["Dual-Engine Execution (Qlib ↔ Cerebro) & 10 Optimizers"]
        Ledger["Trial Ledger · DSR / PBO / Holm · Sealed OOS Fence"]
        Library["Document Library (PDF / Office / OCR / Web · L0–L4)"]
    end
```

### Why Separate the Two Planes?

1. **Numerical Authority**: LLMs never compute returns, Sharpe ratios, or IC values in prose. Every metric shown in a report or chart originates from an immutable receipt written by `raqs/`.
2. **Durable Long-Running Tasks**: `studio/` persists conversations, multi-step plans, and background work units through `pi-durable`, surviving browser reloads and process restarts without losing context.
3. **Strict Privilege Separation**: Unverified Python factor code, custom allocation methods, and skill scripts execute inside OS-sandboxed Python worker processes with network disabled and read-only mounts — never inside the Studio gateway process.

---

## 2. Source Layout & Module Ownership

| Directory / Module | Responsibility |
| --- | --- |
| `raqs/market_data.py`, `raqs/sources/` | Bitemporal PIT ingestion (`effective_at` / `available_at`), corporate-action back-adjustment, delisting settlement, simulated markets, BaoStock, AkShare, and optional Tonghuashun plugin |
| `raqs/studies.py`, `raqs/backtest.py`, `raqs/exchange.py` | Frozen study protocols, vectorized Qlib execution, event-driven Backtrader Cerebro parity verification, realistic fee/stamp-duty/market-impact accounting |
| `raqs/allocation.py`, `raqs/risk.py` | 10 portfolio allocators (`top_k`, `min_variance`, `mean_variance`, `erc`, `hrp`, `herc`, `black_litterman`, `dynamic_mpo`, `robust_mvo`, `custom`) and structural multi-factor covariance models |
| `raqs/sandbox.py`, `raqs/engine_zygote.py`, `raqs/qlib_zygote.py` | 9-layer OS sandbox (`sandbox-exec` / `bwrap`), day-by-day causal factor verification, warm Zygote pools, and fail-closed isolation enforcement |
| `raqs/improvement.py`, `raqs/cohorts.py`, `raqs/tracking.py` | Strategy AutoResearch, tamper-evident `trial_ledger`, DSR / PBO / Holm multiple-testing controls, sealed OOS enforcement, and forward tracking |
| `raqs/resources.py`, `raqs/retrieval.py`, `raqs/outline.py`, `raqs/web.py` | Local Document Library (PDF, DOCX, PPTX, OCR, Web snapshots), L0–L4 structured retrieval, and optional Apple Silicon MLX embeddings/reranking |
| `studio/src/studio.ts`, `studio/src/agent/` | Gateway HTTP/SSE API, conversations, Plan Mode, DAG work-unit orchestration, unified sanitization (`aside.ts`), micro/full compaction (`compaction.ts`), scoped memory (`memory.ts`) |
| `studio/src/team/` | Independent planner review, multi-role verification, and adjudication before delivery |
| `studio/src/learning/` | Dual-Layer RSI curator, 4-bucket protection case selector, parameterized mechanism probes, 4-arm ablation subtraction checks, and drift-triggered revalidation |
| `studio/src/runtime/` | Revisioned runtime feature switches (`catalog.ts`, `store.ts`) and per-role model routing |
| `studio/web/src/` | Bilingual (`EN` / `简体中文`) React + Vite workbench with design tokens (`DESIGN.md`), interactive ECharts candlesticks/trade fills, factor diagnostics, and RSI approval queues |

---

## 3. Request Lifecycle: From Question to Immutable Deliverable

![Team handoff and delivery flow](figures/en/team-handoff.svg)

1. **Frame & Plan**: A user states a hypothesis or uploads a broker report. Simple questions answer directly; multi-step studies enter **Plan Mode** with explicit item-level `InputBinding` dependencies and an independent planner review.
2. **Host-Driven DAG Execution**: Studio dispatches independent plan items as durable work units to role-specialized agents (e.g., Factor Researcher, Strategy & Backtest Engineer, Risk & Cost Reviewer) with pinned skill versions.
3. **Engine Measurement & Receipts**: Tool calls cross the private Unix socket into `raqs/`. The engine freezes the measurement protocol, runs sandboxed factor/strategy verification, logs the trial into `trial_ledger`, and returns structured evidence IDs.
4. **Independent Review & Publication**: A reviewer checks evidence alignment, PIT compliance, and cost stress results. Delivered reports are published as **immutable Artifacts** (`raqs/outputs.py`) with verifiable citations back to exact trial and document IDs.

---

## 4. Context Compaction & Scoped Memory

Long quantitative studies easily accumulate hundreds of thousands of tokens of tool output. RAQS manages context in four explicit layers:

- **Micro-Compaction**: Replaces bulky historical tool payloads with compact receipt stubs while keeping live archive handles accessible on demand (measured up to **97.7%** context reduction).
- **Full Compaction & Episodes**: Summarizes older conversation turns into structured episode records preserving numbers, units, windows, costs, and researcher decisions.
- **Scoped Memory**: Separates personal/workspace preferences, project conventions, and agent-scoped operational notes with qualification checks so transient mistakes never pollute permanent memory.
- **Lossless Archive Recall**: Agents can retrieve the exact archived tool payload or episode text whenever a follow-up question challenges a prior number.

---

## 5. Dual-Layer Self-Improvement Architecture

![Dual-layer RSI evidence loop](figures/en/rsi-evidence.svg)

RAQS strictly separates two learning loops that never overwrite each other:

1. **Strategy AutoResearch (`raqs/improvement.py`)**: Searches and compares quantitative assets (factors, models, combinations, portfolio rules, strategies) under frozen protocols, trial budgets, and sealed OOS discipline.
2. **Agent RSI (`studio/src/learning/`)**: Improves agent working methods (skills, playbooks, organization mounts, scoped memory) through experience capture, deterministic 4-bucket protection-case replay (must-pass invariants, high-risk boundaries, stalest rotation, unbiased holdout), 4-arm ablation verification, and explicit researcher approval or rollback.

---

## Related Documentation

- [Getting Started](GETTING-STARTED.md)
- [Quantitative Methodology](QUANT-METHODOLOGY.md)
- [Security Model](SECURITY-MODEL.md)
- [Benchmarks & Verification Scale](BENCHMARKS.md)
- [Design System](../DESIGN.md)

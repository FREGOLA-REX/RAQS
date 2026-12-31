# Changelog

All notable changes to **RAQS** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.5.0] - 2026-12-31

### Added

#### Institutional Quantitative Engine (`raqs/`)
- **Bitemporal Point-in-Time (PIT) Data & Corporate-Action Integrity**:
  - Enforces strict `effective_at` and post-close `available_at` bitemporal provenance across fundamentals, restatements, index constituents, and event pulses.
  - Back-adjusted dividend/split factor history anchored at listing, full-calendar delisting settlement on carried prices, and fail-closed refusal of non-PIT static snapshot endpoints.
  - Field-level PIT eligibility gating blocking non-PIT industry/fundamental fields from historical neutralization, portfolio constraints, and attribution.
- **Dual-Engine Quantitative Execution & Allocation**:
  - Cross-verified vectorized Qlib execution and event-driven Backtrader Cerebro account simulation with numerical terminal NAV parity (`2.3e-8` across 607-stock A-share panels).
  - Institutional portfolio optimizers: Top-K, Minimum Variance, Mean-Variance (MVO), Equal Risk Contribution (ERC), Hierarchical Risk Parity (HRP), Hierarchical Equal Risk Contribution (HERC), Black-Litterman, Dynamic Multi-Period Optimization (MPO), and Robust MVO.
  - Structural multi-factor risk covariance model, realistic A-share stamp duty schedule, square-root ADV market impact, volume participation caps, and explicit 1.5×–2× execution cost stress testing.
  - Fail-closed allocation validation: turnover, industry, and tracking-error constraints are never silently dropped by unconstrained heuristics.
- **Anti-p-Hacking & Sealed Out-of-Sample Discipline**:
  - Tamper-evident `trial_ledger` tracking every unique candidate configuration and exposure family across studies.
  - Deflated Sharpe Ratio (DSR), Probability of Backtest Overfitting (PBO), Holm-Bonferroni multiple-testing control, and paired block bootstrap diagnostics.
  - Strict single-use sealed holdout fence (`holdout_uses` enforcement and contamination refusal) making honest strategy rejection and `abstain_no_edge` first-class outcomes.
- **9-Layer OS-Level Sandbox for Custom Factors, Methods & Skills**:
  - Native OS isolation via macOS Seatbelt (`sandbox-exec`) and Linux bubblewrap (`bwrap`) with read-only mounts, network denial, CPU/memory bounds, module immutability checks, and fail-closed refusal when sandbox isolation is unavailable.
  - Causal day-by-day replay verification of custom factors and custom methods against batch execution to prevent lookahead leakage.
  - Warm Zygote worker pools (`engine_zygote`, `qlib_zygote`, `custom_method_zygote`) with strict isolation and deterministic teardown.
- **Multi-Source Market & Research Data**:
  - Built-in simulated PIT research markets, public market data connectors (BaoStock, AkShare), optional Tonghuashun Financial Data plugin with strict PIT endpoint guards, and local Web/PDF/Office/OCR Library ingestion with L0–L4 structured retrieval and local Apple Silicon MLX embeddings/reranking.

#### Agent Workbench & Dual-Layer RSI (`studio/`)
- **Multi-Agent Research Coordination & Durable Execution**:
  - Studio gateway on `pi-durable` managing conversations, Plan Mode, item-level `InputBinding`, host-driven DAG dispatch, Team verification/adjudication, and immutable Output publications.
  - Unified sanitization across main chat, aside queries, manual follow-ups, and background hooks with RFC 7617 secret redaction and bounded audit export.
  - Context management with micro-compaction and full compaction achieving up to 97.7% context reduction while preserving lossless archive recall and episode indexing.
- **Dual-Layer Recursive Self-Improvement (RSI) & Strategy AutoResearch**:
  - Separate evaluation tracks for **Strategy AutoResearch** (factors, models, portfolios, strategies) and **Agent RSI** (skills, playbooks, organization routing, scoped memory).
  - Deterministic 4-bucket protection case selection, parameterized mechanism probes, 4-arm ablation subtraction verification, drift-triggered revalidation, and explicit researcher-owned adoption and rollback.
- **Refined Bilingual Web Workbench (`EN` & `简体中文`)**:
  - Full desktop workbench covering Home, Projects, Conversations & Task DAGs, Study Reports, Strategies, PIT Factor Library, Interactive Market Charts with trade overlays, Documents/Library, Agents Organization, Learning/RSI Review, Schedules, and Settings.
  - Light/dark themes, four OKLab color presets (Iris, Ocean, Plum, Graphite), green-up/red-up market color convention toggle, and WCAG-aligned accessibility and 400% reflow support.

### Fixed
- Configured `pythonpath = ["."]` in `pyproject.toml` and self-contained test fixtures so `uv run pytest` passes cleanly on any fresh clone.

## [0.4.0] - 2026-10-16

### Added
- Initial local quantitative research workbench combining the Python `raqs` engine with the Node.js `studio` agent plane, frozen study protocols, versioned research assets, and local web interface.

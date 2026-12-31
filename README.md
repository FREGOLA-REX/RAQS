<div align="center">

<img src="docs/assets/logo.svg" width="96" height="96" alt="RAQS logo" />

# RAQS — Reproducible Agentic Quantitative Studio

**Local-first quantitative research workbench pairing cloud, CLI, or air-gapped local LLMs with a deterministic Python bitemporal PIT engine, Qlib ↔ Cerebro parity, and a 9-layer OS sandbox.**

*AI agents plan studies, run DuckDB SQL, and read long filings; a deterministic Python engine freezes every rule, sandboxes custom factor code, cross-checks Qlib against Backtrader Cerebro, and locks your out-of-sample holdout.*

[**English**](README.md) · [**简体中文**](README.zh-CN.md) · [**Getting Started**](docs/GETTING-STARTED.md) · [**Architecture**](docs/ARCHITECTURE.md) · [**Benchmarks**](docs/BENCHMARKS.md) · [**Changelog**](CHANGELOG.md)

[![CI](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-2563EB?style=flat-square)](LICENSE)
[![Python 3.12+](https://img.shields.io/badge/Python-3.12%2B-3776AB?style=flat-square&logo=python&logoColor=white)](pyproject.toml)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-339933?style=flat-square&logo=node.js&logoColor=white)](studio/package.json)
[![Dual-Engine](https://img.shields.io/badge/Dual--Engine-Qlib%20%E2%86%94%20Cerebro-5B5BD6?style=flat-square)](docs/QUANT-METHODOLOGY.md)
[![OS Sandbox](https://img.shields.io/badge/Sandbox-macOS%20Seatbelt%20%7C%20Linux%20bwrap-0B8A5F?style=flat-square)](docs/SECURITY-MODEL.md)
[![Bilingual UI](https://img.shields.io/badge/UI-EN%20%26%20%E7%AE%80%E4%BD%93%E4%B8%AD%E6%96%87-7C3AED?style=flat-square)](DESIGN.md)
[![Research Only](https://img.shields.io/badge/Scope-Local%20Research%20%26%20Simulation-3F3F46?style=flat-square)](#disclaimer)

<br />

<img src="docs/assets/demo.gif" width="920" alt="RAQS — Reproducible Agentic Quantitative Studio live interactive walkthrough" />

</div>

<details>
<summary><b>Watch full 1080p interactive walkthrough (51s HD video)</b></summary>

https://github.com/user-attachments/assets/112f17e6-55b1-4d7a-aec0-b79e5fb99ff0

</details>

---

## Why RAQS

Most LLM-written quant scripts produce unrealistic backtests by accident: leaking restated fundamentals, ignoring liquidity and market impact, or running unlogged retries until one curve looks good. **RAQS separates reasoning from accounting:** agents propose hypotheses and interpret evidence, while a deterministic Python engine freezes every rule and owns every calculation, trial record, and source receipt.

> **Refuting a weak hypothesis matters as much as finding a strong one.** Proving that a strategy fails after 1.5×–2× costs, depends on non-PIT snapshots, or has no edge (`abstain_no_edge`) is recorded and delivered with full auditability.

- **Bitemporal PIT & LLM Hindsight Redline:** Tracks `effective_at` and post-close `available_at`, blocks non-PIT static feeds fail-closed, and enforces `temporal_leakage_redline` banning LLM sentiment scoring on historical filings `<= model_knowledge_cutoff`.
- **Full Factor-to-Portfolio Stack & Dual-Engine Parity (`2.3e-8`):** Ships single-factor diagnostics, 14 ML/quant estimators, a Barra-style 10-style risk model, 10 allocators, Qlib ↔ Cerebro long-only parity, and 3 conservation-verified sub-ledgers.
- **9-Layer OS-Sandboxed Extensibility:** All 9 pipeline layers (`factor` through `objective`) plus skill scripts run in a deny-default OS sandbox (Seatbelt / `bwrap`) with lockstep dual-run `1e-9` determinism and day-by-day causal replay.
- **Hard-Math Anti-p-Hacking & 4-Seat Quant IC:** Permanent `trial_ledger`, spectral-entropy `N_eff`, active-excess DSR, Purged CSCV PBO, `M_max = 5` front-loaded OOS budget, and HTTP 403 4-seat Quant IC SHA-256 `cohort_gate`.
- **Air-Gapped Local Harness, SQL & Filings:** Runs offline with `llama-server`, DuckDB SQL (`-87.4%` tokens), local MLX + RapidOCR filing trees, two-tier compaction (`18/18` recall), MCP + PKCE OAuth, Cron schedules, and `.docx`/PDF/CSV export.
- **Decoupled AutoResearch & Gated Agent RSI:** Separates Strategy AutoResearch (AlphaEvolve archive + R&D-Agent(Q) bandit) from Agent RSI, gated by 4-bucket replay, pre-registered OBF stopping (plus 2×2 four-arm ablation for co-occurring rule pruning), and human approval.

<details>
<summary><b>End-to-End Quantitative Factor &amp; Modeling Stack at a Glance</b></summary>

- **1. PIT Data, Signals & Microstructure (`raqs/factors.py`, `filing_alpha.py`, `intraday_features.py`, `recipes.py`)**: Bitemporal PIT panels + field-level eligibility; declarative Qlib expressions (29 operators + AST canonicalization + built-in `qlib_alpha158_ohlcv` recipes); 8 split/dividend scale-invariant causal intraday features (`intraday_rv`, Amaya `intraday_rskew`/`intraday_rkurt`, `vwap_close_gap`, `smart_money_q`); filing alpha guarded by `temporal_leakage_redline` (verbatim table coords `res-...@rev:t{page}-{idx}` + frozen SHA-256 lexicons).
- **2. Factor Preprocessing & Single-Factor Diagnostics (`factors.py`, `factor_statistics.py`, `transforms.py`, `group_portfolios.py`)**: MAD/quantile winsorization, Z-score standardization, linear & nonlinear style/industry neutralization (`cubic_poly`/`cubic_spline`), training-only PCA/ZCA/orthogonalization; multi-horizon daily **IC / RankIC / ICIR**, Newey-West HAC intervals, IC decay curves, factor stability/exposure, and real transaction-costed **quantile group accounts** (strictly separated from long-short spreads).
- **3. Factor Synthesis & 14 Built-in ML/Quant Estimators (`composition.py`, `estimators.py`, `models.py`, `optimization.py`)**: Equal/IC/ICIR/`icir_net_cost` (dynamic sell-tax & tiered-slippage net ICIR); 14 estimators (`ols`, `ridge`, `lasso`, `elastic_net`, `multi_task_elastic_net`, `huber`, `quantile`, `constrained` CVXPY/CLARABEL, `pls`, `random_forest`, `gradient_boosting`, `lightgbm` MSE/L1/Huber/Quantile + grouped per-date `LambdaRank`/`XE_NDCG`, `linear_rank_ic` Cosine-IC/ListNet, and turnover-penalized `direct_sharpe_linear`); rolling matured-label refits (`fit_index - maximum_horizon - 1`) + bounded Optuna TPE SHA-256 checkpoints.
- **4. Barra-Style Risk, 10 Allocators, Dual-Engine Parity & 3 Sub-Ledgers (`factor_risk.py`, `allocation.py`, `attribution.py`, `subledgers.py`)**: 6 covariance models including 10-style `structural_multifactor` (WLS, dual-HL EWMA, HAC, Menchero-Wang-Orr ERA, causal Factor/Specific VRA, $O(NK)$ CVXPY); 10 allocators (`top_k`..`robust_mvo`, `custom`); long-only Qlib ↔ Cerebro bar-by-bar parity (`2.3e-8`) + exact Carino attribution & drawdown-episode PnL; 3 independent conservation-verified sub-ledger workflows (Index-Enhanced `<= 1e-4` weight-sum / `<= 1e-6` tol, Borrowable L/S Margin, and CFFEX `IC/IM/IF/IH` Futures Overlay with strict T+0 vs T+1 split).
- **5. 9 OS-Sandboxed Custom Layers & 4-Seat Quant IC (`custom.py`, `custom_methods.py`, `selection.py`, `tracking.py`, `quant-ic.ts`)**: All 9 pipeline layers (`factor`, `universe`, `processing`, `transform`, `model`, `composition`, `portfolio`, `costs`, `objective`) verified by lockstep dual-run `1e-9` determinism + runtime interpreter/RNG auditing; 4-seat Quant IC (`Factor Researcher`, read-only `Risk & Cost Reviewer`, read-only `Blind Quant Auditor`, `Portfolio Constructor` gated by SHA-256 `cohort_gate`); post-adoption 60-day block-bootstrap decay tracking with rollback-proof OOS floors.
- **6. Air-Gapped Local Harness (`studio/src/`)**: OpenAI, Anthropic, Codex CLI, or local `llama-server` (`RAQS_LOCAL_MODELS`); ephemeral DuckDB SQL, local MLX + zero-download RapidOCR (PDF/DOCX/PPTX), MCP connectors (stdio/HTTP/SSE + PKCE OAuth), 1-sentence Skill Distillation/Forge, durable Cron schedules, optional local CrispASR voice input, `.docx`/PDF/Markdown report export (`4×` chart resolution) & exact CSV record exports (`records_export`).

</details>

---

## How RAQS Compares

| Platform / Stack | Bitemporal PIT & Hindsight Redline | Quant ML, Risk & Dual-Engine (`Qlib ↔ Cerebro`) | Custom Code OS Sandbox | Anti-p-Hacking (`trial_ledger` + Quant IC + Sealed OOS) | Air-Gapped Harness + Dual-Layer RSI | Local-First & Open Source |
| --- | --- | --- | --- | --- | --- | --- |
| **RAQS** | **Built-in** (`effective_at`/`available_at`, day-by-day replay + **`temporal_leakage_redline`**) | **Built-in** (`2.3e-8` long-only parity, 14 estimators, Barra 10-style risk, 10 allocators, 3 sub-ledgers) | **9-layer fail-closed** (Seatbelt/`bwrap`, **9 extensible layers**, `1e-9` dual-run) | **Built-in** (`trial_ledger`, spectral `N_eff`, active-excess DSR, Purged PBO, **4-seat Quant IC**) | **Built-in** (`llama-server`, DuckDB, L0–L4/OCR, MCP, 4-bucket+OBF RSI) | **100% local · AGPL-3.0** |
| **AI Quant Frameworks (RD-Agent, TradingAgents)** | `RD-Agent`: Qlib loop (no field-level reject guard or causal prefix replay); `TradingAgents`: LLM debate on snapshots | Single Qlib engine (`RD-Agent`) or no institutional fill/risk engine | `RD-Agent`: Docker container (no causal day-by-day replay); `TradingAgents`: host process | No `trial_ledger`, active-excess DSR, Quant IC, or sealed OOS lock | Factor loop or debate; no DuckDB SQL, `18/18` compaction recall, or MCP | Local · MIT / Apache-2.0 |
| **Qlib / Backtrader / VectorBT** | Qlib has optional PIT handler (no field-level reject guard or causal replay); Backtrader/VectorBT manual | Single engine only (no dual reconciliation or Barra USE4/CNE6 risk) | None (runs in host process) | Manual spreadsheets / notebooks | None | Local · Mixed / Paid Pro |
| **Cloud Quant Platforms** | Vendor-managed paid PIT | Vendor black box | Cloud container | Limited / no sealed trial ledger | No local LLM/MCP harness or private filing library | Cloud lock-in · Proprietary |

> **How RAQS differs from RD-Agent, TradingAgents, and classic engines:** `RD-Agent` automates Qlib loops, `TradingAgents` runs multi-role analyst debates, and Qlib/Backtrader are proven single execution engines. **RAQS combines an end-to-end deterministic quant stack (single-factor diagnostics, 14 estimators, Barra-style risk, 10 allocators, `2.3e-8` Qlib ↔ Cerebro parity, 3 conservation-verified sub-ledgers) with hard anti-cheating governance** — `temporal_leakage_redline`, 9 OS-sandboxed custom layers with day-by-day causal replay, 4-seat Quant IC SHA-256 `cohort_gate`, spectral-entropy `N_eff` / active-excess DSR / sealed OOS (`holdout_uses = 0`), and a 100% air-gapped local agent harness (`llama-server`, DuckDB `-87.4%` tokens, `18/18` post-compaction recall).

---

## Verified Empirical Benchmarks

<div align="center">
  <img src="docs/assets/benchmarks.svg" width="960" alt="RAQS v0.5.0 Verified Empirical Benchmarks Dashboard" />
</div>

<br />

Every core subsystem in RAQS is promoted only after paired before → after A/B evaluation or live institutional panel & kernel stress verification:

| Capability & Benchmark Setup | Baseline | RAQS Result | Key Measured Delta |
| --- | --- | --- | --- |
| **8-Year CSI 500 Institutional Panel** (`1,181` stocks × `1,189` trading days) | `39.7 s` cold panel build | **`18.0 s`** warm new-study rerun · **`4.5e-13`** Parquet Sidecar fidelity | **`-54.7%`** rerun wall time · **`21/21`** accounting reconciliation residuals `<= 1e-6` |
| **Dual-Engine Accounting Parity** (`Qlib ↔ Backtrader Cerebro` · `607`-stock dynamic A-share PIT panel; market-agnostic engine) | Unverified single-engine vectorized accounting | **`2.3e-8`** terminal NAV delta | Bar-by-bar cross-engine accounting parity across corporate actions, delistings, stamp duty, `sqrt_adv` impact & volume caps |
| **Analytical SQL over Quant Tables** (`L0 DuckDB` paired A/B · `4,680` bars + `307` fills · `0` tool hints) | `0/4` exact · `501.3s` · `3.15M` tokens | **`4/4 (100%)`** · **`163.4s`** · **`398K`** tokens | **`0/4 → 4/4`** exact (`N=4` paired tasks) · **`-67.4%`** wall · **`-87.4%`** tokens · `0` holdout leakage |
| **Long Financial Filings** (`Hybrid+` local MLX + `PageIndex L1` · `4` real SEC Form 10-Q filings + `180` queries) | `R@5` `0.858 / 0.605` · `5/8` multi-section · `0/2` negatives | **`R@5` `0.975 / 0.944`** · **`13/13 (100%) Rank #1`** · **`8/8`** multi-section · **`2/2`** negatives | **`MRR` `0.681/0.485 → 0.936/0.879`** · **`-21.9%` to `-50.5%`** tokens · up to **`-51.4%`** wall |
| **Dual-Layer RSI & Self-Improvement** (Live RAQS `300`-sample `sign_flip` & `484`-fill group replay; offline `80`-task design notes in `docs/BENCHMARKS.md`) | Unverified prompt tweaks without replay gates | **`0/300`** `sign_flip` mismatch & **`484`-fill** group replay verified live | Missing specialist skill mount diagnosed, replayed & verified live under 4-bucket protection + OBF alpha-spending (co-occurring rule pruning separately gated by 2×2 four-arm ablation) |
| **Adaptive Scoped Memory & Skill Routing** (`20` zero-overlap held-out queries + `20` live routing runs) | `11/16 (68.8%)` full-Value · `0/5` multi-memory · `1.00` noise · `92.3%` Top-1 | **`16/16 (100%)`** full-Value · **`5/5`** multi-memory · **`0.00`** noise · **`100%`** Top-1 (`8/8` Turn-1 `All@4`) | **`+31.2 pp`** memory coverage · **`0`** irrelevant noise · **`0`** false-positive reads & **`0`** version leaks |
| **Context Compaction & Exact Historical Recall** (Long multi-turn sessions · micro + full `/compact` + Dual-QA) | Uncompacted `99.4K`-char payloads & `43.0K`-token history | **`-97.7%`** micro-compaction (`99.4K → 2.3K` chars) · **`-50.9%`** full `/compact` (`43.0K → 21.1K` tokens) | **`18/18 (100%)`** post-compaction exact recall (`7/7` summary handles + `11/11` archived verbatim episode via autonomous `episode_read` with line citations) · **`0`** handle loss · **`0`** withdrawn-memory resurrections |
| **Hostile OS Sandbox & Sealed OOS** (Adversarial custom-factor & escape stress) | Host subprocess / unguarded holdout | **`1.2M`-NaN** hostile input & **8-way** escape suite blocked | Fail-closed OS sandbox verified live on **macOS Seatbelt** & **Linux `bwrap`** (no network, read-only mounts, kernel `RLIMIT_CPU` kill); once-only sealed OOS (`holdout_uses = 0`) |

Full methodology, exact reproduction commands, and automated test-suite scale (`pytest` + Studio `node:test`) are documented in [Benchmarks & Verification](docs/BENCHMARKS.md).

---

## How It Works

<div align="center">
  <img src="docs/assets/how-it-works.svg" width="960" alt="RAQS End-to-End Quantitative Research and Trust Loop" />
</div>

Deep subsystem contracts (module ownership, Plan DAG & `InputBinding`, compaction episodes, and Dual-Layer RSI) live in [System Architecture](docs/ARCHITECTURE.md).

---

## Quick Start (Zero LLM Keys)

### Prerequisites

- **Python 3.12+** with [`uv`](https://docs.astral.sh/uv/) and **Node.js 24+** (`npm`)
- **OS Sandbox**: macOS Seatbelt (`libsandbox` / `sandbox-exec`, plus `brew install libomp` for LightGBM), or Linux `sudo apt install bubblewrap`

### Clone, Seed a Deterministic Demo & Launch Studio (First Run: ~2–5 min)

```sh
git clone https://github.com/FREGOLA-REX/RAQS.git
cd RAQS

# 1. Install the Python quantitative engine
uv sync --extra dev --extra public-data

# 2. Seed a deterministic bitemporal PIT example workspace (zero LLM keys required)
uv run python -m raqs --config profiles/local.json --root .raqs-example prepare-example

# 3. Install, build, and start RAQS Studio against that workspace
cd studio
npm ci
npm run build
npm start -- --root ../.raqs-example
```

Open **<http://127.0.0.1:8780>** in your browser. Studio automatically manages the local Python engine over a private Unix socket.

Connect an OpenAI, Anthropic, or signed-in local Codex CLI provider in **Settings**, or launch directly with a model flag:

```sh
npm start -- --model codex/gpt-5:high
```

For full setup instructions (optional SearXNG + Jina Reader web snapshots, custom ports, runtime switches, and verification commands), see [Getting Started](docs/GETTING-STARTED.md).

---

## Visual Showcase

<table>
  <tr>
    <td width="33.3%" align="center">
      <a href="docs/assets/home-chat.png"><img src="docs/assets/home-chat.png" alt="RAQS Research Workbench Chat and Plan Execution" /></a>
      <br /><sub><strong>Research Workbench &amp; Plan Execution</strong><br />Hypothesis chat, structured multi-step plan &amp; cited evidence links</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/strategy-backtest.png"><img src="docs/assets/strategy-backtest.png" alt="RAQS Study Report and Sealed Out-of-Sample Verdict" /></a>
      <br /><sub><strong>Study Report &amp; Sealed OOS Discipline</strong><br />After-cost equity curve, Sharpe/drawdown &amp; untouched holdout badge</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/factors-pit.png"><img src="docs/assets/factors-pit.png" alt="RAQS Point-in-Time Factor Library and IC Intervals" /></a>
      <br /><sub><strong>PIT Factor Library &amp; IC Diagnostics</strong><br />Measured signals, IC confidence intervals, horizons &amp; significance</sub>
    </td>
  </tr>
  <tr>
    <td width="33.3%" align="center">
      <a href="docs/assets/market-chart.png"><img src="docs/assets/market-chart.png" alt="RAQS Interactive Market Chart with Trade Fills" /></a>
      <br /><sub><strong>Interactive Market Chart &amp; Execution Fills</strong><br />Daily OHLCV candles, holding windows, buy/sell arrows &amp; weights</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/agents-org.png"><img src="docs/assets/agents-org.png" alt="RAQS Multi-Agent Organization and Capabilities" /></a>
      <br /><sub><strong>Multi-Agent Organization &amp; Capabilities</strong><br />Role hierarchy, mounted skills, live activity &amp; pending proposals</sub>
    </td>
    <td width="33.3%" align="center">
      <a href="docs/assets/learning-rsi.png"><img src="docs/assets/learning-rsi.png" alt="RAQS Dual-Layer RSI Learning Funnel and Proposals" /></a>
      <br /><sub><strong>Dual-Layer RSI &amp; Learning Proposals</strong><br />Review funnel, adopted skills/memory &amp; researcher approval queue</sub>
    </td>
  </tr>
</table>

---

## Roadmap

Design feedback, RFCs, and pull requests are welcome across the next milestones:

- [x] **v0.5.0** — Bitemporal PIT engine, Qlib ↔ Backtrader Cerebro parity (`2.3e-8`), 9-layer OS sandbox (Seatbelt & `bwrap`), L0–L4 filing library, compaction with `18/18` exact recall, sealed OOS & Dual-Layer RSI
- [ ] **Pluggable Paper-Trading & Broker Connector Adapters** — Unified opt-in `ExecutionAdapter` interface for simulated live paper trading and external broker/exchange gateways (e.g., IBKR, Alpaca, Futu, QMT/CTP) *(RFC & PRs welcome)*
- [ ] **Full-Market Streaming Panel Engine** — Out-of-core streaming execution for 5,000+ stock multi-decade panels with low resident memory
- [ ] **Built-In Starter Strategy & Factor Templates** — Ready-to-run cross-sectional, trend, and event-driven research baselines *(Good first PRs)*
- [ ] **Community Market & Fundamental Data Connectors** — Additional public, macro, and international data adapters *(PRs welcome)*

Want to shape or build one of these? Browse [`help wanted`](https://github.com/FREGOLA-REX/RAQS/labels/help%20wanted) issues, join [Discussions](https://github.com/FREGOLA-REX/RAQS/discussions), or read [CONTRIBUTING.md](CONTRIBUTING.md).

---

## Documentation

| Guide | What You'll Learn |
| --- | --- |
| [Getting Started](docs/GETTING-STARTED.md) | Prerequisites, zero-LLM-key deterministic example (~2–5 min first setup), model providers, optional SearXNG/Jina & test commands |
| [System Architecture](docs/ARCHITECTURE.md) | Two-plane separation, source layout, Plan/DAG lifecycle, compaction & Dual-Layer RSI |
| [Quantitative Methodology](docs/QUANT-METHODOLOGY.md) | Bitemporal PIT, causal day-by-day replay, Qlib ↔ Cerebro parity, friction & sealed OOS |
| [Security Model](docs/SECURITY-MODEL.md) | 9-layer OS sandbox (Seatbelt `libsandbox`/`sandbox-exec` & `bwrap`), 4-path secret sanitization & threat boundaries |
| [Benchmarks & Verification](docs/BENCHMARKS.md) | Complete A/B tables, `2.3e-8` parity, sandbox stress, automated suite counts & reproduction commands |
| [Design System](DESIGN.md) | Refined Desk UI tokens, presets, typography & accessibility contracts ([DESIGN.md](DESIGN.md)) |
| [Contributing & Security](CONTRIBUTING.md) | Contribution workflow ([CONTRIBUTING.md](CONTRIBUTING.md)), [SECURITY.md](SECURITY.md) & [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |
| [Documentation Index](docs/README.md) | Full bilingual index and release history ([CHANGELOG.md](CHANGELOG.md)) |

---

## Related Local-First Projects

- [**Keelbay**](https://github.com/FREGOLA-REX/keelbay) — Local-first multi-agent coding workbench for Codex, Claude Code, and Antigravity with isolated Git worktrees, exact-byte SHA-256 blind review, and governed SQLite memory (AGPL-3.0).

---

## License & Commercial Licensing

RAQS is dual-licensed under the **[GNU Affero General Public License v3.0 (AGPL-3.0)](LICENSE)** for open-source use, with **Commercial Licenses** available for proprietary embedding or closed-source hosted services (see [NOTICE](NOTICE)). The **RAQS** name and logo are reserved trademarks of `FREGOLA-REX`.

<a id="disclaimer"></a>

## Disclaimer

RAQS **v0.5.0** is a **local quantitative research and simulation workbench** intended solely for research, backtesting, and educational analysis. The current release does **not** perform cloud execution, brokerage order routing, or live trading. Any future optional paper-trading or external broker connector adapters will be strictly user-configured, opt-in extensions where all order routing, compliance, risk control, and financial outcomes remain solely the user's responsibility. Nothing produced by RAQS constitutes investment advice, solicitation, or a guarantee of future performance. Historical and simulated metrics are subject to model, data, liquidity, and market-regime risks.

<div align="center">

<img src="docs/assets/logo.svg" width="96" height="96" alt="RAQS logo" />

# RAQS — Reproducible Agentic Quantitative Studio

**Local-first quantitative research workbench pairing cloud/CLI LLM agents (OpenAI, Anthropic, Codex CLI) with a deterministic Python bitemporal PIT engine, dual-engine accounting checks, and a 9-layer OS sandbox.**

*AI agents plan studies, run DuckDB SQL, and read long filings; a deterministic Python engine freezes every rule, sandboxes custom factor code, cross-checks Qlib against Backtrader Cerebro, and locks your out-of-sample holdout.*

[**English**](README.md) · [**简体中文**](README.zh-CN.md) · [**Getting Started**](docs/GETTING-STARTED.md) · [**Architecture**](docs/ARCHITECTURE.md) · [**Benchmarks**](docs/BENCHMARKS.md) · [**Changelog**](CHANGELOG.md)

[![CI](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/FREGOLA-REX/RAQS/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache--2.0-2563EB?style=flat-square)](LICENSE)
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

- **Bitemporal PIT & Field-Level Eligibility:** Every fundamental, restatement, and index change tracks both `effective_at` and post-close `available_at`; static/non-PIT free feeds are automatically tagged and blocked from historical attribution or neutralization (fail-closed). Custom factors replay day-by-day on strictly historical slices so lookahead fails automatically.
- **Two Independent Backtesters That Agree to `2.3e-8`:** Fast vectorized Qlib portfolio runs cross-check bar-by-bar against event-driven Backtrader Cerebro account fills across 10 portfolio allocators, stamp duty, square-root ADV market impact, volume caps, and delisting/halt rules (market-agnostic engine; full accounting methodology in `docs/BENCHMARKS.md`).
- **Safe Custom Code Execution:** Every custom factor, custom allocator, and skill script runs inside a 9-layer deny-default OS sandbox (macOS Seatbelt / Linux bubblewrap) with no network access and read-only mounts.
- **Built-In Anti-p-Hacking & Sealed Out-of-Sample:** Every candidate variant is logged permanently to a tamper-evident trial ledger, stress-tested at 1.5×–2× costs, evaluated with Deflated Sharpe Ratio (DSR), Probability of Backtest Overfitting (PBO), and Holm-Bonferroni controls, and blocked from silently touching your once-only sealed holdout.
- **Exact Quantitative Tables & Long-Filing Evidence:** Agents run exact analytical SQL (`DuckDB`) over bars and fills instead of mental math, and navigate 200K+ character SEC filings and broker PDFs locally using hybrid MLX retrieval and hierarchical section trees.
- **Research Workflows That Improve Without Silently Breaking:** Separates **Strategy AutoResearch** (factors, models, portfolios) from **Agent Self-Improvement** (skills, playbooks, memory), requiring 4-arm ablation verification and explicit human approval before anything takes effect.

---

## How RAQS Compares

| Platform / Stack | Bitemporal PIT & Causal Replay | Dual-Engine Parity (`Qlib ↔ Cerebro`) | OS Sandbox for Custom Code | Anti-p-Hacking (`trial_ledger` + Sealed OOS) | Multi-Agent Workbench + Dual-Layer RSI | Local-First & Open Source |
| --- | --- | --- | --- | --- | --- | --- |
| **RAQS** | **Built-in** (`effective_at` / `available_at` + day-by-day prefix replay) | **Built-in** (`2.3e-8` verified terminal NAV parity) | **9-layer fail-closed** (macOS Seatbelt / Linux `bwrap`) | **Built-in** (`trial_ledger`, DSR/PBO/Holm, once-only OOS fence) | **Built-in** (Durable DAG, L0–L4 Library, 4-arm RSI) | **100% local · Apache-2.0** |
| **AI Quant Frameworks (RD-Agent, TradingAgents)** | `RD-Agent`: Qlib factor/model loop; `TradingAgents`: multi-role LLM debate (no bitemporal PIT ledger) | Single vectorized engine (`RD-Agent`) or no fill reconciliation (`TradingAgents`) | `RD-Agent` supports Docker container isolation (no day-by-day causal prefix replay); `TradingAgents` runs in host process | No immutable `trial_ledger` or once-only sealed OOS lock | Automated factor loop or role debate; no separated 4-arm Agent RSI + L0–L4 filing library | Local · MIT / Apache-2.0 |
| **Qlib / Backtrader / VectorBT** | Manual per script | Single engine only | None (runs in host process) | Manual spreadsheets / notebooks | None | Local · Mixed / Paid Pro |
| **Generic AI Coding Agents** | None (frequent lookahead) | None | Optional shell sandbox, no causal check | None (silent retry p-hacking) | Single-loop chat, no quant ledger | Local or Cloud · Mixed |
| **Cloud Quant Platforms** | Vendor-managed | Vendor black box | Cloud container | Limited / no sealed trial ledger | No local agent RSI or private filing library | Cloud lock-in · Proprietary |

> **How RAQS differs from RD-Agent, TradingAgents, and classic engines:** Microsoft's `RD-Agent` focuses on automated Qlib factor/model loops (with optional Docker isolation), `TradingAgents` focuses on multi-role LLM analyst debates, and Qlib/Backtrader are proven underlying engines. **RAQS wires an end-to-end deterministic research loop around them**: hard two-plane separation so agents cannot touch metrics or sealed OOS (`holdout_uses = 0`), field-level PIT eligibility + day-by-day causal replay inside a 9-layer OS sandbox, bar-by-bar Qlib ↔ Cerebro cross-engine accounting parity (`2.3e-8`; market-agnostic engine), exact DuckDB SQL + long SEC filing evidence, and two-tier compaction (`-97.7%` / `-50.9%`, `18/18` exact recall).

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
| **Dual-Layer RSI & Self-Improvement** (Live RAQS `300`-sample `sign_flip` & `484`-fill group replay; offline `80`-task design notes in `docs/BENCHMARKS.md`) | Unverified prompt tweaks without replay gates | **`0/300`** `sign_flip` mismatch & **`484`-fill** group replay verified live | Missing specialist skill mount diagnosed, replayed & verified end-to-end in RAQS under 4-bucket protection + OBF alpha-spending + 2×2 four-arm ablation |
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
- **OS Sandbox**: macOS built-in `sandbox-exec` (plus `brew install libomp` for LightGBM), or Linux `sudo apt install bubblewrap`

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
| [Security Model](docs/SECURITY-MODEL.md) | 9-layer OS sandbox (`sandbox-exec` / `bwrap`), 4-path secret sanitization & threat boundaries |
| [Benchmarks & Verification](docs/BENCHMARKS.md) | Complete A/B tables, `2.3e-8` parity, sandbox stress, automated suite counts & reproduction commands |
| [Design System](DESIGN.md) | Refined Desk UI tokens, presets, typography & accessibility contracts ([DESIGN.md](DESIGN.md)) |
| [Contributing & Security](CONTRIBUTING.md) | Contribution workflow ([CONTRIBUTING.md](CONTRIBUTING.md)), [SECURITY.md](SECURITY.md) & [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) |
| [Documentation Index](docs/README.md) | Full bilingual index and release history ([CHANGELOG.md](CHANGELOG.md)) |

---

## Related Local-First Projects

- [**Keelbay**](https://github.com/FREGOLA-REX/keelbay) — Local-first multi-agent coding workbench for Codex, Claude Code, and Antigravity with isolated Git worktrees, exact-byte SHA-256 blind review, and governed SQLite memory (MIT).

---

## License

Licensed under the [Apache License, Version 2.0](LICENSE).

<a id="disclaimer"></a>

## Disclaimer

RAQS **v0.5.0** is a **local quantitative research and simulation workbench** intended solely for research, backtesting, and educational analysis. The current release does **not** perform cloud execution, brokerage order routing, or live trading. Any future optional paper-trading or external broker connector adapters will be strictly user-configured, opt-in extensions where all order routing, compliance, risk control, and financial outcomes remain solely the user's responsibility. Nothing produced by RAQS constitutes investment advice, solicitation, or a guarantee of future performance. Historical and simulated metrics are subject to model, data, liquidity, and market-regime risks.

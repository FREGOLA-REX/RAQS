# Benchmarks & Verification

This page documents the full suite of **empirical paired A/B evaluations**, **dual-engine numerical parity measurements**, **adversarial OS sandbox stress results**, and **automated test-suite scale** for **RAQS v0.5.0**, together with local reproduction commands.

[English](BENCHMARKS.md) · [简体中文](zh-CN/BENCHMARKS.md) · [Documentation Index](README.md) · [Back to README](../README.md)

---

## 1. Empirical Paired A/B Benchmarks

<div align="center">
  <img src="assets/benchmarks.svg" width="920" alt="RAQS v0.5.0 Verified Empirical Benchmarks Dashboard" />
</div>

<br />

Every default-enabled retrieval, SQL, memory, routing, and RSI subsystem in RAQS is gated on paired before → after controlled evaluations with zero hand-tuned shortcuts:

| Subsystem & Evaluation Setup | Baseline | RAQS Result | Measured Impact |
| --- | --- | --- | --- |
| **Analytical SQL over Quant Tables** (`L0 DuckDB` paired A/B · 18 stocks × 260 trading days = 4,680 bars + 307 fills · `0` tool-name hints) | `0/4` exact completion · `501.3s` wall · `3.15M` tokens | **`4/4 (100%)`** exact · **`163.4s`** wall · **`398K`** tokens | **`0/4 → 4/4` exact (`N=4` paired)** · **`-67.4%`** wall time · **`-87.4%`** token spend · `0` holdout leakage under live ScopeFilter |
| **Long Financial Filing Retrieval** (`Hybrid+` local MLX embeddings + reranker · 180 long-section multi-doc queries + 4 real SEC Form 10-Q filings) | Lexical `R@5` `0.858` (with summaries) / `0.605` (without); `MRR` `0.681 / 0.485` | **`R@5` `0.975 / 0.944`** · **`MRR` `0.936 / 0.879`** · **`13/13 (100%) Rank #1`** on 4 real SEC Form 10-Q filings | Eliminates lexical tail misses on single-filing deep notes and cross-filing financial comparisons |
| **Hierarchical Document Tree Navigation** (`PageIndex L1` `resource_navigate` paired A/B · 4 real SEC Form 10-Q filings & 270K-char multi-section reconcile) | Multi-section full-pass `5/8` (micro recall `90.6%`) · negative queries `0/2` | Multi-section full-pass **`8/8 (100%)`** (micro recall **`100%`**) · negatives **`2/2`** | **`-21.9%` to `-50.5%`** tokens (`-45.9%` / `-50.5%` on same-task multi-note tasks; `-21.9%` on 5-section MSFT reconcile) · up to **`-51.4%`** wall time |
| **Adaptive Scoped Memory Recall** (20 fresh zero-overlap held-out queries · local MLX) | Full-Value recall `11/16 (68.8%)` · multi-memory `0/5` · non-pinned dense noise `1.00` | Full-Value recall **`16/16 (100%)`** · multi-memory **`5/5`** · non-pinned dense noise **`0.00`** | **`+31.2 pp`** positive coverage under pinned crowding, zero irrelevant dense leakage, safe timeout fallback |
| **Skill Routing Precision** (`SkillHintsDeriver` paired A/B · 20 live runs across 10 pairs) | Quick `R@1` `92.3%` · confusable `R@1` `80.0%` · Turn-1 multi-intent `All@4` `6/8` | Quick `R@1` **`100.0%`** · confusable `R@1` **`100.0%`** · Turn-1 `All@4` **`8/8`** | **`0`** false-positive skill reads · **`0`** version leaks · net `-21,257` tokens (`-3.6%`) & `-4.8s` wall |
| **Dual-Layer RSI & Self-Improvement** (`80`-task held-out RSI design benchmark motivating RAQS `package_revision` + live RAQS `300`-sample `sign_flip` & `484`-fill group replay) | Single-edit gain `+0.010` (80-task design benchmark) | Whole-package gain **`+0.098`** (`9.8×` on 80-task design benchmark) · RAQS live **`0/300`** `sign_flip` mismatches & **`484`-fill** group-access source replay | Missing specialist skill mount diagnosed, replayed & verified live under 4-bucket protection + OBF alpha-spending (co-occurring rule pruning separately gated by 2×2 four-arm subtraction ablation) |

---

## 2. Quantitative Panel Scale, Numerical Parity & Sandbox Verification

| Dimension | Verified Result | Exact Scope & Honesty Boundary |
| --- | --- | --- |
| **8-Year CSI 500 Institutional Panel** | **`39.7 s` cold → `18.0 s` warm (`-54.7%`)** · **`4.5e-13`** Parquet Sidecar fidelity | **`1,181` stocks × `1,189` trading days** institutional PIT panel with **`21/21`** internal accounting reconciliation residuals `<= 1e-6` |
| **Dual-Engine Parity (`Qlib ↔ Cerebro`)** | **`2.3e-8` terminal NAV delta** | Cross-engine accounting regression check (not a claim of live exchange microstructure fidelity; market-agnostic engine): vectorized Qlib portfolio backtest cross-verified bar-by-bar against event-driven Backtrader Cerebro account fills on a **607-stock historical dynamic A-share PIT panel** with corporate actions, full-calendar delisting settlement, A-share sell stamp duty, `sqrt_adv` market impact, and volume participation caps |
| **OS Sandbox Hostile Stress** | **`1.2M`-NaN hostile input & 8-way escape suite** | Verified fail-closed live on **macOS Seatbelt (`libsandbox` / `sandbox-exec`)** and **Linux bubblewrap (`bwrap`)** (network denial, host filesystem & symlink escape denial, environment secret stripping, open-FD allowlist `{0,1,2}`, PID/process isolation, kernel `RLIMIT_CPU` kill, runtime interpreter/module/RNG immutability auditing, causal day-by-day replay) |
| **Context Compaction & Post-Compaction Exact Recall** | **Micro `-97.7%` · Full `-50.9%` · `18/18 (100%)` exact recall** · **`0` revivals** | Long multi-turn research sessions verified end-to-end: (1) outbound **micro-compaction** cut `99,384 → 2,299 chars` (**`-97.7%`**, `3/3` tool results replaced by receipt handles, `0` handle loss, `sqlite_mutated = false`); (2) real **`/compact`** cut `43,035 → 21,134 est. tokens` (**`-50.9%`** persisted across restart) while archiving `78,987 chars` verbatim into Episode `e1`; (3) **uncoached post-compaction Dual-QA** scored **`7/7 (100%)`** on active summary handles/metrics AND **`11/11 (100%)`** on omitted historical constraints & rejected hypotheses (`H_REV_5D`) by autonomously discovering `episode_read` via tiered `find` and citing exact `e1` line ranges — with **`0`** withdrawn-memory resurrections and **`holdout_uses = 0`** |

---

## 3. Automated Regression & Contract Test Suite Scale

In addition to empirical A/B benchmarks, RAQS ships with full deterministic unit, numerical, and end-to-end contract suites:

| Suite | Verified Passing Count | Coverage |
| --- | --- | --- |
| **Python Quant Engine (`pytest`)** | **1,152+ passing (`0` fail)** | Bitemporal PIT provenance, corporate actions, delistings, dual-engine execution, 10 portfolio allocators, 9-layer OS sandbox, `trial_ledger`, DSR/PBO/Holm, sealed OOS fence, and L0–L4 document retrieval |
| **Studio Agent & Web Workbench (`node:test`)** | **1,442+ passing (`0` fail)** | `pi-durable` execution, Plan Mode & `InputBinding`, Team adjudication, 4-path sanitization, micro/full compaction, Dual-Layer RSI, voice input, and bilingual WCAG UI contracts |

---

## 4. Reproducing the Automated Suites Locally

From the repository root:

```sh
# Python lint + full test suite
PYTHONDONTWRITEBYTECODE=1 uv run ruff check raqs tests
PYTHONDONTWRITEBYTECODE=1 uv run pytest -q -n auto

# Studio typecheck + production bundle + full warm test suite
cd studio
PYTHONDONTWRITEBYTECODE=1 npm run check
PYTHONDONTWRITEBYTECODE=1 npm run build
PYTHONDONTWRITEBYTECODE=1 npm test
```

> **Note on live-model integration tests**: A small number of `*-live.test.ts` and optional host-fixture suites (`RAQS_LIVE_ROOT` / `MEMBER_CARD_ROOT`) are automatically skipped during offline deterministic runs (`0` failures, `8` skipped on macOS, `9` on Linux).

---

## Related Documentation

- [Getting Started](GETTING-STARTED.md)
- [System Architecture](ARCHITECTURE.md)
- [Quantitative Methodology](QUANT-METHODOLOGY.md)
- [Security Model](SECURITY-MODEL.md)

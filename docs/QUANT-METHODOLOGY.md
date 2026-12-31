# Quantitative Methodology

RAQS is engineered around a single scientific rule: **a quantitative result is only valid if another analyst can independently reproduce it with the exact information available at each historical timestamp, realistic execution friction, and honest multiple-testing accounting.**

> **Honest rejection is a first-class outcome.** Concluding that a candidate strategy fails net of costs, violates PIT eligibility, or shows `abstain_no_edge` is treated as a successful, high-value research deliverable.

[English](QUANT-METHODOLOGY.md) · [简体中文](zh-CN/QUANT-METHODOLOGY.md) · [Documentation Index](README.md) · [Back to README](../README.md)

---

## 1. Bitemporal Point-in-Time (PIT) Data Discipline

![Research comparison discipline](figures/en/research-comparison.svg)

Every fundamental record, financial restatement, index membership change, and event pulse in `raqs/` carries two independent timestamps:

- **`effective_at`**: The economic period or corporate-action effective date the value describes.
- **`available_at`**: The exact timestamp when the market could first legally observe the record (with post-close announcements rolled to the next tradable session).

### Mandatory PIT Safeguards

| Safeguard | Enforcement Behavior |
| --- | --- |
| **Field-Level PIT Eligibility** | Non-PIT static snapshot attributes (e.g., today's industry label or inferred market cap from a free public endpoint) are explicitly tagged and **blocked fail-closed** from historical cross-sectional neutralization, portfolio sector constraints, and performance attribution. |
| **Corporate Actions** | Dividends and splits are back-adjusted anchored at listing date so historical price ratios stay consistent across corporate actions without leaking future adjustment factors into raw liquidity filters. |
| **Delisting & Suspension Handling** | Delisted symbols remain in historical universes through their active span and settle on full-calendar carried prices rather than disappearing via survivorship bias. Suspended symbols respect trading halts during rebalancing. |
| **Causal Label Maturity** | Supervised models only train on labels whose forward return horizon has fully matured prior to the training cutoff date. |

---

## 2. Causal Verification for Custom Factors & Methods

Every custom factor implements a clean `compute(prices, attributes)` contract and runs inside the 9-layer OS sandbox. Before any custom factor enters a study or backtest, RAQS executes **day-by-day causal replay verification**:

1. The engine computes the factor in batch mode over the evaluation span.
2. Independently, the host feeds truncated prefix slices day by day (`t = t_0, t_1, ..., t_n`) containing strictly data with `available_at <= t`.
3. Any discrepancy between the batch value at date `t` and the prefix-only causal value at date `t` immediately rejects the factor as lookahead-contaminated.

---

## 3. Dual-Engine Execution & Realistic Friction

Vectorized backtests are fast for exploration; event-driven account simulators catch fill mechanics, cash constraints, lot rounding, and rebalance edge cases. RAQS runs **both** and cross-verifies them:

- **Vectorized Engine (Qlib)**: Fast cross-sectional signal scoring, portfolio weight generation, and turnover accounting.
- **Event-Driven Engine (Backtrader Cerebro)**: Bar-by-bar order generation, cash/position tracking, and round-trip fill ledger.
- **Numerical Parity**: Verified down to **`2.3e-8` terminal NAV delta** across a 607-stock historical A-share PIT panel under matched fill rules.

### Execution Costs & Portfolio Construction

- **Realistic Friction**: Explicit commission schedules, A-share sell-side stamp duty, square-root ADV (`sqrt_adv`) market impact, and volume participation caps.
- **1.5×–2× Cost Stress**: Institutional studies evaluate candidate robustness under 1.5× and 2.0× execution cost multipliers before promotion.
- **10 Portfolio Allocators**: `top_k`, `min_variance`, `mean_variance`, `erc`, `hrp`, `herc`, `black_litterman`, `dynamic_mpo`, `robust_mvo`, and sandboxed `custom` allocators backed by a structural multi-factor risk covariance model.
- **Fail-Closed Constraints**: Turnover, industry exposure, and tracking-error constraints fail closed if infeasible — RAQS never silently falls back to unconstrained weights.
- **Account Fills vs. Signal Quantiles**: Long-short quantile spreads are reported strictly as signal diagnostics and never substituted for tradable net-of-cost account equity.

---

## 4. Anti-p-Hacking: `trial_ledger`, DSR / PBO / Holm, and Sealed OOS

Overfitting by silent iteration is the primary failure mode of automated quant research. RAQS eliminates unlogged retries through three hard mechanisms:

1. **Tamper-Evident `trial_ledger`**: Every unique candidate configuration executed against a data-exposure family increments the ledger permanently. Re-running with slight parameter tweaks cannot erase prior search depth.
2. **Multiple-Testing Diagnostics**:
   - **Deflated Sharpe Ratio (DSR)** adjusting observed Sharpe for trial count, return skewness, and kurtosis.
   - **Probability of Backtest Overfitting (PBO)** via combinatorially symmetric cross-validation.
   - **Holm-Bonferroni** family-wise error control and paired block bootstrap confidence intervals.
3. **Once-Only Sealed Out-of-Sample (OOS) Fence**:
   - Each dataset defines a strictly fenced holdout window tracked by `holdout_uses`.
   - Exploratory search and parameter tuning are blocked from touching the sealed holdout.
   - Once a candidate consumes a sealed holdout evaluation (`holdout_uses >= 1`), the window is permanently marked used; reused windows are explicitly labeled as validation and cannot be promoted as untouched out-of-sample proof.

---

## 5. Frozen Measurement Protocols

Every Study freezes its measurement contract before execution:

- Dataset snapshot & universe membership rule
- Train / validation / sealed holdout windows
- Fill convention (`next_open`, `vwap`, etc. — daily bars never fabricate intraday fills)
- Fee, stamp-duty, slippage, and impact schedule
- Objective function and hard risk constraints

Changing any rule creates a new protocol and new trial lineage; historical comparisons remain anchored to their original contracts.

---

## Related Documentation

- [System Architecture](ARCHITECTURE.md)
- [Security Model](SECURITY-MODEL.md)
- [Benchmarks & Verification Scale](BENCHMARKS.md)
- [Getting Started](GETTING-STARTED.md)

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

## 2. Factor Research Pipeline, Causal Replay & Filing-Alpha Redline

RAQS implements the complete institutional factor research workflow inside deterministic engine controls:

1. **Signal Construction**: Declarative Qlib expressions (29 operators + AST canonicalization + built-in `qlib_alpha158_ohlcv` recipes), sandboxed custom Python factors (`compute(prices, attributes)`), **8 causal intraday microstructure features** (`raqs/intraday_features.py`: `<= 15:00:00+08:00`, 90% coverage, zero interpolation — `intraday_rv`, Amaya `intraday_rskew`/`intraday_rkurt`, `vwap_close_gap`, `open_vol_share`, `close_vol_share`, `am_pm_ret_spread`, `smart_money_q`), and unstructured filing alpha guarded by **`temporal_leakage_redline`** (`raqs/filing_alpha.py`, hard-refusing LLM sentiment scoring on historical windows `<= model_knowledge_cutoff` and enforcing verbatim table coordinates `res-...@rev:t{page}-{idx}` + frozen SHA-256 lexicons).
2. **Preprocessing & Single-Factor Diagnostics (`raqs/factors.py`, `factor_statistics.py`, `transforms.py`, `group_portfolios.py`)**: MAD/quantile winsorization, cross-sectional Z-score standardization, linear and nonlinear industry/style neutralization (`cubic_poly` / `cubic_spline`), training-only PCA/ZCA/orthogonalization; multi-horizon daily **IC / RankIC / ICIR**, Newey-West HAC intervals, IC decay curves, factor stability & style exposure, and real transaction-costed **quantile group accounts** (never conflated with long-short signal spreads).
3. **Day-by-Day Causal Prefix Replay & 9 Extensible Custom Layers (`raqs/custom.py`, `custom_methods.py`)**: Custom factors run batch vs. day-by-day `available_at <= t` prefix replay inside the 9-layer OS sandbox (any discrepancy rejects the factor). Beyond factors, all **9 pipeline layers** (`factor`, `universe`, `processing`, `transform`, `model`, `composition`, `portfolio`, `costs`, `objective`) support sandboxed Python verified by lockstep dual-process `1e-9` determinism and runtime interpreter/RNG immutability audits.

---

## 3. 14 Built-in ML Estimators, Risk Models, Dual-Engine Execution & Sub-Ledgers

Vectorized backtests are fast for exploration; event-driven account simulators catch fill mechanics, cash constraints, lot rounding, and rebalance edge cases. RAQS runs **both** on long-only equity accounts and cross-verifies them:

- **Vectorized Engine (Qlib)**: Fast cross-sectional signal scoring, portfolio weight generation, and turnover accounting.
- **Event-Driven Engine (Backtrader Cerebro)**: Bar-by-bar order generation, cash/position tracking, and round-trip fill ledger.
- **Numerical Parity**: Verified down to **`2.3e-8` terminal NAV delta** across a 607-stock historical A-share PIT panel under matched fill rules.

### 14 Built-in ML / Quant Estimators, Structural Risk & Institutional Sub-Ledgers

- **14 Built-in Estimators (`raqs/estimators.py`, `raqs/models.py`)**: `ols`, `ridge`, `lasso`, `elastic_net`, `multi_task_elastic_net`, `huber`, `quantile` (HiGHS), `constrained` (CVXPY/CLARABEL with box/sum/positivity bounds), `pls`, `random_forest`, `gradient_boosting` (HistGBDT), `lightgbm` (MSE/L1/Huber/Quantile + grouped per-date `LambdaRank` & `XE_NDCG`), `linear_rank_ic` (L-BFGS-B Cosine-IC & ListNet), and `direct_sharpe_linear` (turnover-penalized direct Sharpe). All support fixed or rolling refits (`lookback`, `refit_every`), matured-label cutoff (`fit_index - maximum_horizon - 1`), and bounded Optuna TPE / grid / random search with SHA-256 resumable checkpoints (`raqs/optimization.py`).
- **Barra USE4/CNE6-Style Structural Risk Model (`raqs/factor_risk.py`)**: 6 covariance models including 10-style `structural_multifactor` (market intercept, 6 Tier-A styles, 4 PIT-gated Tier-B fundamental styles, cap-weighted industry, WLS, dual-HL EWMA `42/126`, Newey-West HAC, deterministic Menchero-Wang-Orr Eigenfactor Risk Adjustment, causal Factor & Specific VRA, and low-rank $O(NK)$ CVXPY quadratic forms).
- **10 Portfolio Allocators & Realistic Friction**: `top_k`, `min_variance`, `mean_variance`, `erc`, `hrp`, `herc`, `black_litterman`, `dynamic_mpo`, `robust_mvo`, and sandboxed `custom`, paired with `icir_net_cost`, PIT tiered slippage, A-share sell stamp duty, `sqrt_adv` market impact, volume participation caps, and `1.5×–2×` cost + `+1`-bar delay stress.
- **3 Independent Conservation-Verified Sub-Ledger Workflows (`raqs/subledgers.py`)**: Kept strictly isolated from the long-only main backtest engine: Index-Enhanced reconciliation (`max_weight_sum_err <= 1e-4`, conservation `<= 1e-6`), Borrowable Long/Short Margin (PIT borrowable list, daily borrow fee, forced recall, maintenance margin), and Stock-Index Futures Overlay (CFFEX `IC`/`IM`/`IF`/`IH`, strict T+0 futures vs T+1 equity split accounting, `<= 1e-6` conservation), alongside exact **Carino logarithmic return attribution** and stock-by-stock drawdown-episode PnL (`raqs/attribution.py`).
- **Fail-Closed Constraints & Account Separation**: Turnover, industry exposure, and tracking-error constraints fail closed if infeasible; long-short quantile spreads are reported strictly as signal diagnostics and never substituted for tradable net-of-cost account equity.

---

## 4. Anti-p-Hacking: `trial_ledger`, Active-Excess DSR / Purged PBO, Quant IC & Sealed OOS

Overfitting by silent iteration is the primary failure mode of automated quant research. RAQS eliminates unlogged retries through four hard mechanisms:

1. **Tamper-Evident `trial_ledger` & Mirror-Fishing Guard**: Every unique candidate configuration executed against a data-exposure family increments `N_raw` permanently across studies; `raqs/studies.py` also flags symmetric `+1/-1` mirror-expression fishing.
2. **Institutional Multiple-Testing Diagnostics (`raqs/selection.py`)**:
   - **Shannon Spectral-Entropy `N_eff`**: Adjusts raw trial count by pairwise return correlation rank so near-clone sweeps do not distort penalties.
   - **Correlation-Debiased Active-Excess & Total-Excess DSR**: Total-excess DSR uses full-family untruncated `all_trial_sharpes` dispersion; whenever a non-degenerate benchmark exists, RAQS gates strictly fail-closed on **active-excess DSR** (`r_p - r_b`, using retained-cohort active-excess IR dispersion to preserve unit consistency together with full-family untruncated `N_raw` and `1/sqrt(1 - rho_bar)` correlation debiasing, `DEFAULT_DSR_MIN = 0.75`) so shared market beta cannot fake alpha.
   - **Purged & Embargoed CSCV (PBO) + Anchored Purged Walk-Forward**: Auto-purges `max(1, horizon)` bars before each split and embargoes after (`DEFAULT_PBO_MAX = 0.50`); 3-state fail-closed verdict (`measured_ok` / `adverse` / `uncomputable`).
   - **20,000-Draw Paired Block Bootstrap + 60-Day Block Comparison + Newey-West HAC**: Preserves intraday/serial correlation with Hall-Wilson / Ledoit-Wolf null-centering, plus post-adoption 60-day decay tracking with rollback-proof OOS floors (`raqs/tracking.py`).
3. **Once-Only Sealed OOS & Cross-Study `M_max = 5` Budget (`raqs/studies.py`)**:
   - Exploratory search (`split="search"`) overlapping the holdout immediately triggers `holdout_contaminated_by_search` and permanently invalidates the window.
   - Across studies in the same family, RAQS caps holdout hypotheses at `M_max = 5` with **Holm-Bonferroni** batch control and **front-loaded geometric alpha-spending (`delta = 0.70`)** — explicitly banning back-loaded O'Brien-Fleming (OBF) on strategy OOS (OBF is restricted strictly to Agent RSI evaluation).
4. **4-Seat Institutional Quant IC (`studio/src/agents/quant-ic.ts`)**: Enforces `HTTP 403` runtime separation of duties (`Factor Researcher`, read-only `Risk & Cost Reviewer`, read-only `Blind Quant Auditor`, and `Portfolio Constructor`) gated on a persisted cryptographic SHA-256 `cohort_gate` bound to the exact `candidateDigest`.

---

## 5. Frozen Measurement Protocols

Every Study freezes its measurement contract before execution:

- Dataset snapshot & universe membership rule
- Train / validation / sealed holdout windows
- Fill convention (`next_open` or `next_close`, `ioc` / `gtc`, optional `+1–5` bar execution delay — daily bars never fabricate intraday fills)
- Fee, stamp-duty, slippage, and impact schedule
- Objective function and hard risk constraints

Changing any rule creates a new protocol and new trial lineage; historical comparisons remain anchored to their original contracts.

---

## Related Documentation

- [System Architecture](ARCHITECTURE.md)
- [Security Model](SECURITY-MODEL.md)
- [Benchmarks & Verification Scale](BENCHMARKS.md)
- [Getting Started](GETTING-STARTED.md)

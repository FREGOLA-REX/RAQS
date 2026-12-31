"""Multi-style structural factor risk model (MSCI Barra USE4/CNE5/CNE6 conventions).

Pure CPU deterministic implementation (`seed=0`) with zero lookahead:
- Retains mandatory country/market intercept (`1`) and `f_mkt` inside `(X_t, F_t)` so
  cap-weighted and equal-weight market variance forecasts remain unbiased.
- Tier-A (6 price/volume/PIT-cap styles): `size`, `nonlinear_size`, `beta`, `momentum`,
  `residual_volatility`, `liquidity` (with `<60`-bar IPO/halt smooth degradation and
  explicit `liquidity_basis="dollar_volume"` fallback when `market_cap` is absent).
- Tier-B (4 fundamental styles: `value`, `growth`, `profitability`, `leverage`) and
  `industry` are strictly gated by `raqs.universe.field_pit_status(..., field)["pit_eligible"]`.
  Non-PIT fields are NEVER fabricated or backfilled; they are omitted and recorded in
  `omitted_styles` / `industry_status`.
- 6-step covariance pipeline:
  1. Daily WLS (`sqrt(market_cap)`) with cap-weighted zero-sum industry identifiability;
  2. Dual half-life EWMA (`vol_hl=42`, `corr_hl=126`);
  3. Newey-West HAC (`L=3`, Bartlett kernel) + PSD floor projection;
  4. Deterministic Menchero-Wang-Orr (2011) Eigenfactor Risk Adjustment (`seed=0`, `M=200`);
  5. Strictly causal ex-ante separate Factor VRA `(B_T^F)^2` and Specific VRA `(B_T^S)^2`;
  6. Bayesian structural prior shrinkage on specific variance (heavier for `<60`-bar IPOs).
- Exposes low-rank `StructuralRisk(X, F, D)` so `allocation.py` solves $O(NK)$ quadratic forms.
"""

from __future__ import annotations

import math
import warnings
from dataclasses import dataclass
from typing import Any

import numpy as np
import pandas as pd

from raqs.contracts import Refusal

TIER_A_STYLES = ("size", "nonlinear_size", "beta", "momentum", "residual_volatility", "liquidity")
TIER_B_STYLE_FIELDS: dict[str, tuple[str, ...]] = {
    "value": ("bp_pit", "ep_pit", "cfp_pit", "value", "bp", "ep", "cfp", "book_to_price", "earnings_to_price"),
    "growth": ("growth", "sales_growth", "earnings_growth", "revenue_growth"),
    "profitability": ("profitability", "roe", "roa", "gross_margin", "accruals"),
    "leverage": ("leverage", "mlev", "dtoa", "blev", "debt_to_assets"),
}
TIER_B_STYLES = tuple(TIER_B_STYLE_FIELDS.keys())


@dataclass(frozen=True)
class StructuralRisk:
    """Low-rank structural factor covariance `Sigma = X @ F @ X.T + diag(D)`."""

    X: np.ndarray
    F: np.ndarray
    D: np.ndarray
    factor_names: tuple[str, ...]
    codes: tuple[str, ...]
    summary: dict[str, Any]
    factor_returns: np.ndarray | None = None
    factor_return_dates: tuple[str, ...] = ()

    def dense(self) -> np.ndarray:
        """Materialize symmetric PSD dense covariance matrix `X F X^T + diag(D)`."""
        mat = self.X @ self.F @ self.X.T + np.diag(self.D)
        return 0.5 * (mat + mat.T)

    def quad_form_numpy(self, w: np.ndarray) -> float:
        """Exact $O(NK + K^2)$ portfolio variance `w^T Sigma w`."""
        wv = np.asarray(w, dtype=float)
        y = self.X.T @ wv
        return float(y @ self.F @ y + np.sum(self.D * (wv**2)))

    def matvec(self, w: np.ndarray) -> np.ndarray:
        """Exact $O(NK + K^2)$ matrix-vector product `Sigma @ w`."""
        wv = np.asarray(w, dtype=float)
        return self.X @ (self.F @ (self.X.T @ wv)) + self.D * wv

    def variance_cvxpy(self, w):
        """Low-rank $O(NK)$ CVXPY quadratic variance expression `y^T F y + sum(D_i w_i^2)`."""
        import cvxpy as cp

        y = self.X.T @ w
        return cp.quad_form(y, cp.psd_wrap(self.F)) + cp.sum(cp.multiply(self.D, cp.square(w)))

    def subset(self, target_codes: tuple[str, ...] | list[str], *, estimation_universe_size: int | None = None) -> StructuralRisk:
        """Project a full-universe structural risk model onto an ordered asset subset without distorting WLS estimation."""
        code_to_idx = {code: idx for idx, code in enumerate(self.codes)}
        indices = [code_to_idx[c] for c in target_codes]
        sub_summary = {
            **self.summary,
            "dimensions": int(len(indices)),
            "estimation_universe_size": int(estimation_universe_size if estimation_universe_size is not None else len(self.codes)),
        }
        return StructuralRisk(
            X=self.X[indices].copy(),
            F=self.F,
            D=self.D[indices].copy(),
            factor_names=self.factor_names,
            codes=tuple(target_codes),
            summary=sub_summary,
            factor_returns=self.factor_returns,
            factor_return_dates=self.factor_return_dates,
        )

    def project_series(
        self,
        series_by_date: pd.Series,
        *,
        min_observations: int = 20,
        regularization: float = 1e-6,
        corr_hl: float = 126.0,
        min_dof: int = 5,
        return_info: bool = False,
    ):
        """Project an external benchmark return series onto this model's realized factor returns.

        Enforces an effective degrees-of-freedom gate (`Tb >= k_eff + min_dof`): when `Tb` is too small
        for full `(market + styles + industries)` regression, transparently reduces to `[market, styles]`
        (leaving benchmark industry tilts at zero-sum prior) or `market_only` rather than overfitting a
        rank-deficient system; if still under-determined, fails closed with `Refusal("allocation_history")`.
        Applies DOF-corrected EWMA residual variance so `resid_var_b` never collapses.
        """
        if self.factor_returns is None or not self.factor_return_dates:
            raise Refusal(
                "structural_benchmark_projection",
                "Structural risk model lacks dated factor returns to project index benchmark series",
            )
        aligned_idx: list[int] = []
        aligned_y: list[float] = []
        for idx, d in enumerate(self.factor_return_dates):
            if d in series_by_date.index:
                val = float(series_by_date.loc[d])
                if math.isfinite(val):
                    aligned_idx.append(idx)
                    aligned_y.append(val)
        tb = len(aligned_idx)
        if tb < min_observations:
            raise Refusal(
                "allocation_history",
                f"Only {tb} mature aligned sessions for structural index benchmark covariance",
            )
        F_full = self.factor_returns[aligned_idx]  # (Tb, K)
        y_vec = np.asarray(aligned_y, dtype=float)
        # Filter out degenerate sessions where the market intercept itself is non-finite (DF-05).
        mkt_ok = np.isfinite(F_full[:, 0])
        if not np.all(mkt_ok):
            F_full = F_full[mkt_ok]
            y_vec = y_vec[mkt_ok]
        tb = int(F_full.shape[0])
        if tb < min_observations:
            raise Refusal(
                "allocation_history",
                f"Only {tb} mature aligned sessions for structural index benchmark covariance",
            )
        k_full = F_full.shape[1]

        # Keep only non-market factor columns with enough finite non-degenerate observations (FD-R2-P1-05).
        min_col_obs = max(int(min_dof), 5)

        def _usable_cols(indices: list[int]) -> list[int]:
            out_cols: list[int] = []
            for j in indices:
                if j == 0:
                    out_cols.append(0)
                    continue
                col = F_full[:, j]
                ok_j = np.isfinite(col)
                if int(ok_j.sum()) >= min_col_obs and float(np.std(col[ok_j])) > 1e-12:
                    out_cols.append(j)
            return out_cols

        all_usable = _usable_cols(list(range(k_full)))
        style_idx = _usable_cols([i for i, name in enumerate(self.factor_names) if not name.startswith("industry:")])
        if tb >= len(all_usable) + min_dof:
            proj_idx = all_usable
            mode = "structural_factor_projection"
        elif style_idx and tb >= len(style_idx) + min_dof:
            proj_idx = style_idx
            mode = "reduced_market_and_styles"
        elif tb >= 1 + min_dof:
            proj_idx = [0]
            mode = "market_only"
        else:
            raise Refusal(
                "allocation_history",
                f"Insufficient degrees of freedom ({tb} sessions for {k_full} factors) to project benchmark series",
            )

        F_mat_raw = F_full[:, proj_idx]
        # Pre-disclosure inactive warm-up days have zero factor return contribution rather than poisoning Gram with NaN.
        F_mat = np.where(np.isfinite(F_mat_raw), F_mat_raw, 0.0)
        k_eff = len(proj_idx)
        w = _ewma_weights(tb, corr_hl)
        F_w = F_mat * np.sqrt(w)[:, None]
        y_w = y_vec * np.sqrt(w)
        gram = F_w.T @ F_w
        # Tiny ridge penalty on non-market factors stabilizes collinear factor returns without biasing market beta.
        reg_scale = max(float(np.trace(gram)) / max(k_eff, 1) * max(regularization, 1e-6), 1e-10)
        pen = np.full(k_eff, reg_scale, dtype=float)
        if proj_idx[0] == 0:
            pen[0] = 0.0
        rhs = F_w.T @ y_w
        try:
            x_sub = np.linalg.solve(gram + np.diag(pen), rhs)
        except np.linalg.LinAlgError:
            x_sub = np.linalg.lstsq(gram + np.diag(pen), rhs, rcond=None)[0]
        x_b = np.zeros(k_full, dtype=float)
        x_b[proj_idx] = x_sub

        resid = y_vec - F_mat @ x_sub
        resid_centered = resid - float(w @ resid)
        w_sq = float(w @ w)
        t_eff = 1.0 / max(w_sq, 1e-12)
        dof_factor = max(1.0 - float(k_eff) / max(t_eff, float(k_eff) + 1.0), 0.2)
        denom = max((1.0 - w_sq) * dof_factor, 1e-12)
        resid_var = float((w @ (resid_centered**2)) / denom)
        # Apply the same specific VRA calibration factor used for assets when available.
        vra_s = float(self.summary.get("vra_specific", 1.0))
        resid_var_cal = max(resid_var * (vra_s**2), 1e-8)
        if return_info:
            info = {
                "mode": mode,
                "projected_factors": [self.factor_names[i] for i in proj_idx],
                "observations": int(tb),
                "dof_factor": float(dof_factor),
            }
            return x_b, float(resid_var_cal), info
        return x_b, float(resid_var_cal)


def _is_field_pit_eligible(
    field: str,
    *,
    metadata: dict | None = None,
    pit_flags: dict[str, bool] | None = None,
    default_if_unannotated: bool = False,
) -> tuple[bool, str]:
    """Resolve field-level PIT eligibility via `universe.field_pit_status` when metadata is present."""
    if metadata is not None:
        from raqs.universe import field_pit_status

        st = field_pit_status(metadata, field)
        return bool(st["pit_eligible"]), str(st.get("pit_grade") or "unverified")
    if pit_flags is not None and field in pit_flags:
        ok = bool(pit_flags[field])
        return ok, ("pit_verified" if ok else "current_only")
    return default_if_unannotated, ("pit_verified" if default_if_unannotated else "unverified")


def _wls_orthogonalize(y: np.ndarray, regressors: np.ndarray, weights: np.ndarray, mask: np.ndarray | None = None) -> np.ndarray:
    """Weighted least squares residual of `y` on `[1, regressors]` over `mask` (strictly cross-sectional)."""
    n = len(y)
    valid = np.isfinite(y) & np.all(np.isfinite(regressors), axis=1) & np.isfinite(weights) & (weights > 0)
    if mask is not None:
        valid &= mask
    out = np.zeros(n, dtype=float)
    if int(valid.sum()) <= regressors.shape[1] + 1:
        out[valid] = y[valid] - float(np.mean(y[valid])) if np.any(valid) else 0.0
        return out
    design = np.column_stack([np.ones(int(valid.sum())), regressors[valid]])
    sw = np.sqrt(np.maximum(weights[valid], 1e-12))
    beta, *_ = np.linalg.lstsq(design * sw[:, None], y[valid] * sw, rcond=None)
    out[valid] = y[valid] - design @ beta
    return out


def _standardize_cap_weighted(
    values: np.ndarray,
    weights: np.ndarray,
    *,
    valid: np.ndarray | None = None,
    clip: float = 3.0,
) -> np.ndarray:
    """Cap-weighted zero mean, equal-weighted unit std, clipped to `[-clip, +clip]` over valid rows."""
    n = len(values)
    mask = np.isfinite(values)
    if valid is not None:
        mask &= valid
    out = np.zeros(n, dtype=float)
    if int(mask.sum()) < 2:
        return out
    vals = values[mask]
    w = np.where(np.isfinite(weights[mask]) & (weights[mask] > 0), weights[mask], 0.0)
    w_sum = float(np.sum(w))
    w_norm = (w / w_sum) if w_sum > 1e-12 else np.full(len(vals), 1.0 / len(vals))
    mean = float(w_norm @ vals)
    std = float(np.std(vals, ddof=0))
    if not (math.isfinite(std) and std > 1e-12):
        return out
    out[mask] = np.clip((vals - mean) / std, -clip, clip)
    return out


def _ewma_weights(length: int, half_life: float) -> np.ndarray:
    w = 0.5 ** (np.arange(length, dtype=float)[::-1] / float(half_life))
    return w / float(w.sum())


def compute_exposures(
    returns: np.ndarray,
    *,
    as_of_idx: int,
    market_caps: np.ndarray | None = None,
    volumes: np.ndarray | None = None,
    closes: np.ndarray | None = None,
    eligible: np.ndarray | None = None,
    tier_b_panels: dict[str, np.ndarray] | None = None,
    active_tier_b: tuple[str, ...] = (),
    use_size: bool = True,
    industries_row: np.ndarray | None = None,
    industry_labels: tuple[str, ...] = (),
) -> tuple[np.ndarray, tuple[str, ...], str, np.ndarray]:
    """Build strictly causal exposure matrix `X_{as_of_idx + 1}` using ONLY bars `<= as_of_idx` (0-bar lag).

    Returns `(X, factor_names, liquidity_basis, valid_history_counts)`:
      - Column 0 is ALWAYS the country/market intercept `1`.
      - Style columns follow in canonical order (Tier-A active + Tier-B active).
      - Optional PIT industry indicator columns follow (`ind:<label>`).
    """
    n_assets = returns.shape[1]
    elig = (
        np.asarray(eligible[as_of_idx], dtype=bool)
        if eligible is not None
        else np.ones(n_assets, dtype=bool)
    )

    # Cap weights at as_of_idx (strictly causal)
    has_caps = False
    caps_cur = np.ones(n_assets, dtype=float)
    if use_size and market_caps is not None:
        raw_caps = np.asarray(market_caps[as_of_idx], dtype=float)
        pos_caps = elig & np.isfinite(raw_caps) & (raw_caps > 0)
        if int(pos_caps.sum()) >= 2:
            has_caps = True
            med_cap = float(np.median(raw_caps[pos_caps]))
            caps_cur = np.where(np.isfinite(raw_caps) & (raw_caps > 0), raw_caps, med_cap)
    w_cap = np.where(elig, caps_cur, 0.0)
    w_cap = (w_cap / float(w_cap.sum())) if float(w_cap.sum()) > 1e-12 else np.full(n_assets, 1.0 / max(1, n_assets))

    cols: list[np.ndarray] = [np.ones(n_assets, dtype=float)]
    names: list[str] = ["market"]

    # 1 & 2: Size and Nonlinear Size (Barra NLSIZE)
    size = np.zeros(n_assets, dtype=float)
    if has_caps:
        log_cap = np.log(np.maximum(caps_cur, 1e-12))
        size = _standardize_cap_weighted(log_cap, w_cap, valid=elig)
        nlsize_orth = _wls_orthogonalize(size**3, size[:, None], w_cap, mask=elig)
        nlsize = _standardize_cap_weighted(nlsize_orth, w_cap, valid=elig)
        cols.extend([size, nlsize])
        names.extend(["size", "nonlinear_size"])

    # Trailing return window up through as_of_idx (up to 252 bars)
    win_lo = max(0, as_of_idx - 251)
    ret_win = np.asarray(returns[win_lo : as_of_idx + 1], dtype=float)
    win_len = len(ret_win)
    finite_mask = np.isfinite(ret_win)
    obs_counts = finite_mask.sum(axis=0).astype(int)

    # Causal market return series on the trailing window (cap-weighted if available, else equal-weighted)
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        if has_caps and market_caps is not None:
            mc_win = np.asarray(market_caps[win_lo : as_of_idx + 1], dtype=float)
            mc_valid = np.where(finite_mask & np.isfinite(mc_win) & (mc_win > 0), mc_win, 0.0)
            mc_sum = mc_valid.sum(axis=1)
            mkt_ret = np.where(
                mc_sum > 1e-12,
                np.sum(np.where(finite_mask, ret_win, 0.0) * mc_valid, axis=1) / np.maximum(mc_sum, 1e-12),
                np.nanmean(np.where(finite_mask, ret_win, np.nan), axis=1),
            )
        else:
            mkt_ret = np.nanmean(np.where(finite_mask, ret_win, np.nan), axis=1)
    mkt_ret = np.nan_to_num(mkt_ret, nan=0.0)

    # 3: Beta (252d / min 60d EWMA hl=63 + Vasicek shrinkage + smooth <60 IPO degradation; <20 -> 1.0)
    ew_beta_full = _ewma_weights(win_len, 63.0)
    beta_raw = np.ones(n_assets, dtype=float)
    beta_var = np.full(n_assets, np.nan, dtype=float)
    for i in range(n_assets):
        n_i = int(obs_counts[i])
        if n_i < 20:
            beta_raw[i] = 1.0
            continue
        ok_i = finite_mask[:, i]
        r_i = ret_win[ok_i, i]
        m_i = mkt_ret[ok_i]
        w_i = ew_beta_full[ok_i]
        w_i = w_i / float(w_i.sum())
        m_mu = float(w_i @ m_i)
        r_mu = float(w_i @ r_i)
        dm = m_i - m_mu
        dr = r_i - r_mu
        m_var = float(w_i @ (dm**2))
        if m_var <= 1e-12:
            beta_raw[i] = 1.0
            continue
        b_i = float((w_i @ (dm * dr)) / m_var)
        resid_i = dr - b_i * dm
        s2_i = float(w_i @ (resid_i**2))
        t_eff_i = 1.0 / max(float(w_i @ w_i), 1e-12)
        beta_raw[i] = b_i
        beta_var[i] = s2_i / max(t_eff_i * m_var, 1e-12)

    valid_cs_beta = elig & (obs_counts >= 20) & np.isfinite(beta_raw)
    cs_beta_var = float(np.var(beta_raw[valid_cs_beta], ddof=0)) if int(valid_cs_beta.sum()) >= 2 else 0.25
    cs_beta_var = max(cs_beta_var, 1e-4)
    beta_shrunk = np.ones(n_assets, dtype=float)
    for i in range(n_assets):
        n_i = int(obs_counts[i])
        if n_i < 20:
            beta_shrunk[i] = 1.0
            continue
        vasicek = (
            float(beta_var[i] / (beta_var[i] + cs_beta_var))
            if np.isfinite(beta_var[i]) and beta_var[i] >= 0
            else 0.25
        )
        vasicek = min(0.85, max(0.10, vasicek))
        if n_i < 60:
            ipo_lambda = min(1.0, max(0.25, (60.0 - n_i) / 60.0))
            lam = max(vasicek, ipo_lambda)
        else:
            lam = vasicek
        beta_shrunk[i] = (1.0 - lam) * beta_raw[i] + lam * 1.0
    beta_z = _standardize_cap_weighted(beta_shrunk, w_cap, valid=elig)
    cols.append(beta_z)
    names.append("beta")

    # 4: Momentum (RSTR: 252d skipping recent 21d, EWMA hl=126; <60 bars -> neutral 0.0)
    skip = 21 if win_len >= 60 else min(5, max(1, win_len // 5))
    mom_end = max(1, win_len - skip)
    mom_slice = ret_win[:mom_end]
    mom_mask = finite_mask[:mom_end]
    ew_mom = _ewma_weights(len(mom_slice), 126.0)
    mom_raw = np.full(n_assets, np.nan, dtype=float)
    # Require >= 60 valid total bars in trailing window for non-neutral momentum (IPO smooth degradation)
    mature_mom = elig & (obs_counts >= 60) if win_len >= 60 else (elig & (obs_counts >= max(10, win_len // 2)))
    for i in range(n_assets):
        if not mature_mom[i]:
            continue
        ok_i = mom_mask[:, i]
        if int(ok_i.sum()) < 5:
            continue
        log_r = np.log1p(np.clip(mom_slice[ok_i, i], -0.95, 10.0))
        w_i = ew_mom[ok_i]
        w_i = w_i / float(w_i.sum())
        mom_raw[i] = float(w_i @ log_r) * len(log_r)
    mom_z = _standardize_cap_weighted(mom_raw, w_cap, valid=mature_mom)
    cols.append(mom_z)
    names.append("momentum")

    # 5: Residual Volatility (0.74*DASTD + 0.16*CMRA + 0.10*HSIGMA, orthogonalized to beta & size; <60 -> 0.0)
    ew_dastd = _ewma_weights(win_len, 42.0)
    dastd = np.full(n_assets, np.nan, dtype=float)
    cmra = np.full(n_assets, np.nan, dtype=float)
    hsigma = np.full(n_assets, np.nan, dtype=float)
    mature_rv = elig & (obs_counts >= 60) if win_len >= 60 else (elig & (obs_counts >= max(10, win_len // 2)))
    for i in range(n_assets):
        if not mature_rv[i]:
            continue
        ok_i = finite_mask[:, i]
        r_i = ret_win[ok_i, i]
        m_i = mkt_ret[ok_i]
        # DASTD: EWMA hl=42 std of excess returns
        wd = ew_dastd[ok_i]
        wd = wd / float(wd.sum())
        ex_i = r_i - m_i
        ex_mu = float(wd @ ex_i)
        dastd[i] = math.sqrt(max(float(wd @ ((ex_i - ex_mu) ** 2)), 0.0))
        # CMRA: cumulative monthly range over up to 12 blocks of 21 bars
        n_blocks = min(12, max(1, len(r_i) // 21))
        if n_blocks >= 2:
            tail = r_i[-(n_blocks * 21) :]
            blocks = tail.reshape(n_blocks, 21)
            cum_m = np.cumsum(np.log1p(np.clip(blocks, -0.95, 10.0)).sum(axis=1))
            cmra[i] = float(np.max(cum_m) - np.min(cum_m))
        else:
            cum_d = np.cumsum(np.log1p(np.clip(r_i, -0.95, 10.0)))
            cmra[i] = float(np.max(cum_d) - np.min(cum_d))
        # HSIGMA: EWMA hl=63 CAPM residual volatility
        wh = ew_beta_full[ok_i]
        wh = wh / float(wh.sum())
        res_i = r_i - beta_raw[i] * m_i
        res_mu = float(wh @ res_i)
        hsigma[i] = math.sqrt(max(float(wh @ ((res_i - res_mu) ** 2)), 0.0))

    dastd_z = _standardize_cap_weighted(dastd, w_cap, valid=mature_rv)
    cmra_z = _standardize_cap_weighted(cmra, w_cap, valid=mature_rv)
    hsigma_z = _standardize_cap_weighted(hsigma, w_cap, valid=mature_rv)
    resvol_raw = 0.74 * dastd_z + 0.16 * cmra_z + 0.10 * hsigma_z
    orth_cols = np.column_stack([beta_z, size]) if has_caps else beta_z[:, None]
    resvol_orth = _wls_orthogonalize(resvol_raw, orth_cols, w_cap, mask=mature_rv)
    resvol_z = _standardize_cap_weighted(resvol_orth, w_cap, valid=mature_rv)
    cols.append(resvol_z)
    names.append("residual_volatility")

    # 6: Liquidity (0.35*STOM_21 + 0.35*STOQ_63 + 0.30*STOA_252, orthogonalized to size)
    liquidity_basis = "share_turnover" if has_caps else "dollar_volume"
    liq_z = np.zeros(n_assets, dtype=float)
    if volumes is not None:
        vol_win = np.asarray(volumes[win_lo : as_of_idx + 1], dtype=float)
        if has_caps and market_caps is not None:
            mc_win = np.asarray(market_caps[win_lo : as_of_idx + 1], dtype=float)
            if closes is not None:
                px_win = np.asarray(closes[win_lo : as_of_idx + 1], dtype=float)
                # Dollar turnover ratio (close * volume / market_cap) when close is given
                raw_liq = np.where(
                    np.isfinite(vol_win) & np.isfinite(px_win) & np.isfinite(mc_win) & (mc_win > 0),
                    np.maximum(vol_win * px_win, 0.0) / np.maximum(mc_win, 1e-12),
                    np.nan,
                )
            else:
                raw_liq = np.where(
                    np.isfinite(vol_win) & np.isfinite(mc_win) & (mc_win > 0),
                    np.maximum(vol_win, 0.0) / np.maximum(mc_win, 1e-12),
                    np.nan,
                )
        else:
            if closes is not None:
                px_win = np.asarray(closes[win_lo : as_of_idx + 1], dtype=float)
                raw_liq = np.where(np.isfinite(vol_win) & np.isfinite(px_win), np.maximum(vol_win * px_win, 0.0), np.nan)
            else:
                raw_liq = np.where(np.isfinite(vol_win), np.maximum(vol_win, 0.0), np.nan)

        def _log_mean_tail(arr: np.ndarray, tail_n: int) -> np.ndarray:
            sub = arr[-min(tail_n, len(arr)) :]
            out_v = np.full(n_assets, np.nan, dtype=float)
            for j in range(n_assets):
                vals_j = sub[:, j]
                vals_j = vals_j[np.isfinite(vals_j)]
                if len(vals_j) >= 3:
                    out_v[j] = math.log(float(np.mean(vals_j)) + 1e-12)
            return out_v

        mature_liq = elig & (obs_counts >= 20)
        stom = _log_mean_tail(raw_liq, 21)
        stoq = _log_mean_tail(raw_liq, 63)
        stoa = _log_mean_tail(raw_liq, 252)
        liq_comb = 0.35 * stom + 0.35 * stoq + 0.30 * stoa
        if has_caps:
            liq_orth = _wls_orthogonalize(liq_comb, size[:, None], w_cap, mask=mature_liq & np.isfinite(liq_comb))
            liq_z = _standardize_cap_weighted(liq_orth, w_cap, valid=mature_liq & np.isfinite(liq_comb))
        else:
            liq_z = _standardize_cap_weighted(liq_comb, w_cap, valid=mature_liq & np.isfinite(liq_comb))
        cols.append(liq_z)
        names.append("liquidity")

    # Tier-B PIT fundamental styles (strictly pre-gated by caller)
    if tier_b_panels and active_tier_b:
        for style_name in active_tier_b:
            arr = tier_b_panels[style_name]
            row = np.asarray(arr[as_of_idx], dtype=float)
            z_b = _standardize_cap_weighted(row, w_cap, valid=elig & np.isfinite(row))
            cols.append(z_b)
            names.append(style_name)

    # PIT industry indicator columns (strictly pre-gated by caller)
    if industries_row is not None and len(industry_labels) >= 2:
        for label in industry_labels:
            ind_col = np.array(
                [1.0 if (v is not None and not pd.isna(v) and str(v) == label) else 0.0 for v in industries_row],
                dtype=float,
            )
            cols.append(ind_col)
            names.append(f"industry:{label}")

    return np.column_stack(cols), tuple(names), liquidity_basis, obs_counts


def _nw_hac_covariance(
    centered: np.ndarray,
    weights: np.ndarray,
    base_cov: np.ndarray,
    nw_lags: int,
    regularization: float = 1e-6,
) -> np.ndarray:
    """Newey-West Bartlett HAC lag correction + symmetric PSD eigenvalue floor projection."""
    k = base_cov.shape[0]
    out = base_cov.copy()
    denom = max(1.0 - float(weights @ weights), 1e-12)
    max_lag = min(nw_lags, len(centered) - 1)
    for lag in range(1, max_lag + 1):
        bartlett = 1.0 - lag / (nw_lags + 1.0)
        wl = weights[lag:]
        gamma_l = (centered[lag:] * wl[:, None]).T @ centered[:-lag] / denom
        out += bartlett * (gamma_l + gamma_l.T)
    sym = 0.5 * (out + out.T)
    eigvals, eigvecs = np.linalg.eigh(sym)
    floor = max(float(np.trace(sym)) / max(k, 1) * regularization, 1e-12)
    return (eigvecs * np.maximum(eigvals, floor)) @ eigvecs.T


def _nw_hac_specific_variance(
    residuals: np.ndarray,
    weights: np.ndarray,
    nw_lags: int,
) -> tuple[np.ndarray, np.ndarray]:
    """Per-asset EWMA + Newey-West HAC specific variance over finite residuals, returning `(d_raw, counts)`."""
    tf, n = residuals.shape
    d_raw = np.full(n, np.nan, dtype=float)
    counts = np.zeros(n, dtype=int)
    for i in range(n):
        ok = np.isfinite(residuals[:, i])
        m_i = int(ok.sum())
        counts[i] = m_i
        if m_i < 2:
            continue
        u = residuals[ok, i]
        w = weights[ok]
        w = w / float(w.sum())
        denom = max(1.0 - float(w @ w), 1e-12)
        uc = u - float(w @ u)
        var0 = float(w @ (uc**2)) / denom
        max_lag = min(nw_lags, m_i - 1)
        for lag in range(1, max_lag + 1):
            bartlett = 1.0 - lag / (nw_lags + 1.0)
            wl = w[lag:]
            gamma_l = float(np.sum(wl * uc[lag:] * uc[:-lag])) / denom
            var0 += 2.0 * bartlett * gamma_l
        d_raw[i] = max(var0, 1e-10)
    return d_raw, counts


def _fit_wls_cross_section(
    X_style: np.ndarray,
    r_t: np.ndarray,
    w_cap: np.ndarray,
    valid: np.ndarray,
    *,
    industries_row: np.ndarray | None = None,
    industry_labels: tuple[str, ...] = (),
) -> tuple[np.ndarray, np.ndarray]:
    """Daily WLS regression `r_t = X_t f_t + u_t` with mandatory market intercept and cap-weighted zero-sum industries.

    DF-05: Dynamically filters to active non-degenerate style columns (`std > 1e-12` on `valid_idx`) so unobserved
    pre-disclosure Tier-B fundamental columns neither collapse the degrees-of-freedom gate nor inject artificial `0.0`
    factor returns into EWMA covariance and VRA; inactive style returns are returned as `NaN` for masked estimation."""
    n = len(r_t)
    k_style = X_style.shape[1]
    m_ind = len(industry_labels)
    k_all = k_style + m_ind

    valid_idx = np.flatnonzero(valid & np.isfinite(r_t) & np.isfinite(w_cap) & (w_cap > 0))
    if len(valid_idx) < 3:
        return np.full(k_all, np.nan, dtype=float), np.full(n, np.nan, dtype=float)

    Xs_v_all = X_style[valid_idx]
    active_cols = [0] + [j for j in range(1, k_style) if float(np.std(Xs_v_all[:, j])) > 1e-12]
    if len(valid_idx) < max(3, len(active_cols) + 1):
        return np.full(k_all, np.nan, dtype=float), np.full(n, np.nan, dtype=float)

    w_sqrt = np.sqrt(np.maximum(w_cap[valid_idx], 1e-12))
    sw = np.sqrt(w_sqrt)
    Xs_v = Xs_v_all[:, active_cols]
    rv = r_t[valid_idx]

    def _scatter_style(coef_act: np.ndarray) -> np.ndarray:
        out_s = np.full(k_style, np.nan, dtype=float)
        for pos_a, col_j in enumerate(active_cols):
            out_s[col_j] = float(coef_act[pos_a])
        return out_s

    if m_ind < 2 or industries_row is None:
        coef_act, *_ = np.linalg.lstsq(Xs_v * sw[:, None], rv * sw, rcond=None)
        u_t = np.full(n, np.nan, dtype=float)
        u_t[valid_idx] = rv - Xs_v @ coef_act
        if m_ind > 0:
            return np.concatenate([_scatter_style(coef_act), np.full(m_ind, np.nan, dtype=float)]), u_t
        return _scatter_style(coef_act), u_t

    # Build industry dummies on valid_idx and enforce cap-weighted sum-to-zero constraint sum_m W_m f_m = 0
    ind_vals = np.array(
        ["" if (v is None or pd.isna(v)) else str(v) for v in industries_row[valid_idx]],
        dtype=object,
    )
    dummies = np.zeros((len(valid_idx), m_ind), dtype=float)
    ind_caps = np.zeros(m_ind, dtype=float)
    for m, label in enumerate(industry_labels):
        hit = ind_vals == label
        dummies[hit, m] = 1.0
        ind_caps[m] = float(np.sum(w_cap[valid_idx[hit]]))
    present = [m for m in range(m_ind) if ind_caps[m] > 1e-12]
    f_ind = np.zeros(m_ind, dtype=float)
    if len(present) < 2 or len(valid_idx) < max(3, len(active_cols) + (len(present) - 1) + 1):
        coef_act, *_ = np.linalg.lstsq(Xs_v * sw[:, None], rv * sw, rcond=None)
        u_t = np.full(n, np.nan, dtype=float)
        u_t[valid_idx] = rv - Xs_v @ coef_act
        return np.concatenate([_scatter_style(coef_act), np.full(m_ind, np.nan, dtype=float)]), u_t

    # Pick largest-cap present industry as reference to maximize numerical conditioning
    ref_m = max(present, key=lambda m: ind_caps[m])
    free_ms = [m for m in present if m != ref_m]
    z_ind = np.column_stack(
        [dummies[:, m] - (ind_caps[m] / ind_caps[ref_m]) * dummies[:, ref_m] for m in free_ms]
    )
    design = np.column_stack([Xs_v, z_ind])
    coef_all, *_ = np.linalg.lstsq(design * sw[:, None], rv * sw, rcond=None)
    n_act = len(active_cols)
    coef_act = coef_all[:n_act]
    theta = coef_all[n_act:]
    for idx_m, m in enumerate(free_ms):
        f_ind[m] = float(theta[idx_m])
    f_ind[ref_m] = -float(sum(ind_caps[m] * f_ind[m] for m in free_ms) / ind_caps[ref_m])
    # Mark absent industries as NaN (not 0.0) in returned factor returns so EWMA covariance/VRA mask them cleanly (FD-R2-P1-05).
    f_ind_out = np.full(m_ind, np.nan, dtype=float)
    for m in present:
        f_ind_out[m] = f_ind[m]
    f_full = np.concatenate([_scatter_style(coef_act), f_ind_out])
    u_t = np.full(n, np.nan, dtype=float)
    u_t[valid_idx] = rv - (Xs_v @ coef_act + dummies @ f_ind)
    return f_full, u_t


def _standardize_panel_cross_section(
    arr: np.ndarray,
    eligible: np.ndarray | None = None,
) -> np.ndarray:
    """Cross-sectionally z-score each row of a `(T, N)` sub-descriptor panel before equal-weight blending (FD-R2-P2-04)."""
    mat = np.asarray(arr, dtype=float)
    out = np.full_like(mat, np.nan, dtype=float)
    for t in range(mat.shape[0]):
        row = mat[t]
        fin = np.isfinite(row)
        mask = fin if eligible is None else (np.asarray(eligible[t], dtype=bool) & fin)
        if int(mask.sum()) < 2:
            continue
        vals = row[mask]
        std = float(np.std(vals))
        if std <= 1e-12:
            continue
        mu = float(np.mean(vals))
        out[t, fin] = (row[fin] - mu) / std
    return out


def _masked_ewma_nw_covariance(
    F_hist: np.ndarray,
    weights: np.ndarray,
    nw_lags: int,
    regularization: float = 1e-6,
) -> np.ndarray:
    """Pairwise-masked EWMA + Newey-West Bartlett HAC covariance for factor return histories that contain
    unobserved pre-disclosure `NaN` entries (DF-05 / FD-R2-P1-05), followed by symmetric PSD eigenvalue floor projection.

    Scales lag weights by the lag-0 pair weight sum `w_pair_sum` (never re-normalizing lag sums to 1.0)
    and caps `max_lag = min(nw_lags, n_ij - 1)` so Bartlett PSD holds for short overlaps (including `n_ij=2`)
    and matches `_nw_hac_covariance` bit-for-bit when all entries are finite."""
    tf, k = F_hist.shape
    ok = np.isfinite(F_hist)
    centered = np.full_like(F_hist, np.nan, dtype=float)
    for j in range(k):
        mask_j = ok[:, j]
        if np.any(mask_j):
            wj = weights[mask_j]
            wj_sum = float(wj.sum())
            if wj_sum > 1e-12:
                mu_j = float((wj / wj_sum) @ F_hist[mask_j, j])
                centered[mask_j, j] = F_hist[mask_j, j] - mu_j

    out = np.zeros((k, k), dtype=float)
    for i in range(k):
        for j in range(i, k):
            m_ij = ok[:, i] & ok[:, j]
            n_ij = int(m_ij.sum())
            if n_ij < 2:
                if i == j:
                    out[i, i] = 1e-6
                continue
            w_pair_sum = float(weights[m_ij].sum())
            if w_pair_sum <= 1e-12:
                if i == j:
                    out[i, i] = 1e-6
                continue
            wij = weights[m_ij] / w_pair_sum
            denom = max(1.0 - float(wij @ wij), 1e-12)
            ci = centered[m_ij, i]
            cj = centered[m_ij, j]
            val = float(np.sum(wij * ci * cj)) / denom
            max_lag = min(nw_lags, n_ij - 1)
            for lag in range(1, max_lag + 1):
                bartlett = 1.0 - lag / (nw_lags + 1.0)
                m_l = ok[lag:, i] & ok[:-lag, j]
                m_r = ok[lag:, j] & ok[:-lag, i]
                if np.any(m_l):
                    wl = weights[lag:][m_l] / w_pair_sum
                    val += bartlett * float(np.sum(wl * centered[lag:, i][m_l] * centered[:-lag, j][m_l])) / denom
                if np.any(m_r):
                    wr = weights[lag:][m_r] / w_pair_sum
                    val += bartlett * float(np.sum(wr * centered[lag:, j][m_r] * centered[:-lag, i][m_r])) / denom
            out[i, j] = val
            out[j, i] = val
        if out[i, i] <= 1e-12:
            out[i, i] = 1e-6
    sym = 0.5 * (out + out.T)
    eigvals, eigvecs = np.linalg.eigh(sym)
    floor = max(float(np.trace(sym)) / max(k, 1) * regularization, 1e-12)
    return (eigvecs * np.maximum(eigvals, floor)) @ eigvecs.T


def build_structural_risk_model(
    returns: np.ndarray,
    *,
    codes: tuple[str, ...] | list[str] | None = None,
    market_caps: np.ndarray | None = None,
    volumes: np.ndarray | None = None,
    closes: np.ndarray | None = None,
    eligible: np.ndarray | None = None,
    industries: np.ndarray | None = None,
    tier_b_raw: dict[str, np.ndarray] | None = None,
    metadata: dict | None = None,
    pit_flags: dict[str, bool] | None = None,
    as_of_index: int | None = None,
    min_history: int = 60,
    vol_hl: float = 42.0,
    corr_hl: float = 126.0,
    nw_lags: int = 3,
    era_draws: int = 200,
    era_scale: float = 1.4,
    vra_hl: float = 10.0,
    regularization: float = 1e-6,
    seed: int = 0,
    dates: tuple[str, ...] | list[str] | None = None,
    wls_start_idx: int | None = None,
    exposure_cache: dict[Any, Any] | None = None,
    cache_tag: str = "",
) -> StructuralRisk:
    """Build causal Barra-style structural factor risk model up through `as_of_index` (predicting `as_of_index + 1`).

    Strict prefix-truncation invariance: calling with full arrays and `as_of_index=t0` produces
    bit-identical results (diff <= 1e-12) to calling with sliced arrays `[:t0 + 1]`.
    """
    ret = np.asarray(returns, dtype=float)
    if ret.ndim != 2 or ret.shape[1] < 2:
        raise Refusal("structural_risk_shape", "Structural factor risk model needs at least two assets")
    if as_of_index is not None:
        end = int(as_of_index) + 1
        ret = ret[:end]
        if market_caps is not None:
            market_caps = np.asarray(market_caps, dtype=float)[:end]
        if volumes is not None:
            volumes = np.asarray(volumes, dtype=float)[:end]
        if closes is not None:
            closes = np.asarray(closes, dtype=float)[:end]
        if eligible is not None:
            eligible = np.asarray(eligible, dtype=bool)[:end]
        if industries is not None:
            industries = np.asarray(industries, dtype=object)[:end]
        if tier_b_raw is not None:
            tier_b_raw = {k: np.asarray(v, dtype=float)[:end] for k, v in tier_b_raw.items()}
    else:
        if market_caps is not None:
            market_caps = np.asarray(market_caps, dtype=float)
        if volumes is not None:
            volumes = np.asarray(volumes, dtype=float)
        if closes is not None:
            closes = np.asarray(closes, dtype=float)
        if eligible is not None:
            eligible = np.asarray(eligible, dtype=bool)
        if industries is not None:
            industries = np.asarray(industries, dtype=object)
        if tier_b_raw is not None:
            tier_b_raw = {k: np.asarray(v, dtype=float) for k, v in tier_b_raw.items()}

    n_bars, n_assets = ret.shape
    if n_bars <= min_history + 5:
        raise Refusal(
            "structural_risk_history",
            f"Structural factor risk model needs more than {min_history + 5} bars (received {n_bars})",
        )
    asset_codes = tuple(codes) if codes is not None else tuple(f"A{i}" for i in range(n_assets))

    # PIT eligibility checks (fail-closed)
    cap_ok, _ = _is_field_pit_eligible(
        "market_cap",
        metadata=metadata,
        pit_flags=pit_flags,
        default_if_unannotated=(market_caps is not None),
    )
    use_size = bool(cap_ok and market_caps is not None)

    omitted_styles: list[str] = []
    if not use_size:
        omitted_styles.extend(["size", "nonlinear_size"])
    if volumes is None:
        omitted_styles.append("liquidity")

    # Tier-B fundamental styles: activate ONLY when present AND PIT-eligible
    tier_b_panels: dict[str, np.ndarray] = {}
    active_tier_b: list[str] = []
    for style_name, candidate_fields in TIER_B_STYLE_FIELDS.items():
        if tier_b_raw is None:
            omitted_styles.append(style_name)
            continue
        style_ok = False
        chosen_cols: list[np.ndarray] = []
        for fld in candidate_fields:
            if fld not in tier_b_raw:
                continue
            fld_ok, _ = _is_field_pit_eligible(
                fld,
                metadata=metadata,
                pit_flags=pit_flags,
                default_if_unannotated=False,
            )
            if fld_ok:
                chosen_cols.append(tier_b_raw[fld])
                style_ok = True
        if not style_ok:
            # Also check if pit_flags explicitly keyed by style_name and raw panel keyed by style_name
            if style_name in tier_b_raw:
                st_ok, _ = _is_field_pit_eligible(
                    style_name,
                    metadata=metadata,
                    pit_flags=pit_flags,
                    default_if_unannotated=False,
                )
                if st_ok:
                    chosen_cols.append(tier_b_raw[style_name])
                    style_ok = True
        if style_ok and chosen_cols:
            if len(chosen_cols) == 1:
                tier_b_panels[style_name] = chosen_cols[0]
            else:
                # Causal cross-sectional z-score per sub-descriptor BEFORE equal-weighted blend (FD-R2-P2-04).
                std_cols = [_standardize_panel_cross_section(col, eligible) for col in chosen_cols]
                stacked = np.stack(std_cols, axis=0)
                with np.errstate(all="ignore"), warnings.catch_warnings():
                    warnings.simplefilter("ignore", RuntimeWarning)
                    tier_b_panels[style_name] = np.nanmean(stacked, axis=0)
            active_tier_b.append(style_name)
        else:
            omitted_styles.append(style_name)

    # Industry block: strictly PIT-gated via field_pit_status(metadata, "industry")
    ind_ok, ind_grade = _is_field_pit_eligible(
        "industry",
        metadata=metadata,
        pit_flags=pit_flags,
        default_if_unannotated=False,
    )
    industry_labels: tuple[str, ...] = ()
    if industries is not None and ind_ok:
        seen = sorted(
            {
                str(v)
                for row in industries
                for v in row
                if v is not None and not pd.isna(v) and str(v).strip()
            }
        )
        if len(seen) >= 2:
            industry_labels = tuple(seen)
            industry_status = "pit_verified"
        else:
            industry_status = "unavailable"
    elif not ind_ok and (ind_grade == "current_only" or industries is not None or (pit_flags is not None and "industry" in pit_flags)):
        industry_status = "blocked_non_pit_industry"
        omitted_styles.append("industry")
    else:
        industry_status = "unavailable"
        omitted_styles.append("industry")

    active_tier_b_tuple = tuple(active_tier_b)
    m_ind = len(industry_labels)

    # Step 1: Daily WLS cross-sectional factor returns & residuals
    factor_returns: list[np.ndarray] = []
    factor_return_dates: list[str] = []
    residuals: list[np.ndarray] = []
    cap_weights_hist: list[np.ndarray] = []

    def _cached_style_exposures(idx_as_of: int):
        if exposure_cache is not None and dates is not None and idx_as_of < len(dates):
            # Include causal lookback window length (capped at 253) so sliding frames stay bit-exact with uncached calls.
            key = (cache_tag, str(dates[idx_as_of]), min(idx_as_of + 1, 253), asset_codes, use_size, active_tier_b_tuple)
            hit = exposure_cache.get(key)
            if hit is not None:
                exposure_cache["_hits"] = int(exposure_cache.get("_hits", 0)) + 1
                return hit
            computed = compute_exposures(
                ret,
                as_of_idx=idx_as_of,
                market_caps=market_caps if use_size else None,
                volumes=volumes,
                closes=closes,
                eligible=eligible,
                tier_b_panels=tier_b_panels,
                active_tier_b=active_tier_b_tuple,
                use_size=use_size,
            )
            exposure_cache[key] = computed
            exposure_cache["_misses"] = int(exposure_cache.get("_misses", 0)) + 1
            return computed
        return compute_exposures(
            ret,
            as_of_idx=idx_as_of,
            market_caps=market_caps if use_size else None,
            volumes=volumes,
            closes=closes,
            eligible=eligible,
            tier_b_panels=tier_b_panels,
            active_tier_b=active_tier_b_tuple,
            use_size=use_size,
        )

    start_t = max(min_history, int(wls_start_idx)) if wls_start_idx is not None else min_history
    start_t = min(start_t, max(min_history, n_bars - 6))
    for t in range(start_t, n_bars):
        X_style_t, _, _, _ = _cached_style_exposures(t - 1)
        elig_t = eligible[t - 1] if eligible is not None else np.ones(n_assets, dtype=bool)
        if use_size and market_caps is not None:
            mc_prev = market_caps[t - 1]
            pos = elig_t & np.isfinite(mc_prev) & (mc_prev > 0)
            med = float(np.median(mc_prev[pos])) if np.any(pos) else 1.0
            caps_prev = np.where(np.isfinite(mc_prev) & (mc_prev > 0), mc_prev, med)
        else:
            caps_prev = np.ones(n_assets, dtype=float)
        w_cap_t = np.where(elig_t, caps_prev, 0.0)
        w_sum = float(np.sum(w_cap_t))
        w_cap_t = (w_cap_t / w_sum) if w_sum > 1e-12 else np.full(n_assets, 1.0 / n_assets)

        ind_row_t = industries[t - 1] if (m_ind >= 2 and industries is not None) else None
        f_t, u_t = _fit_wls_cross_section(
            X_style_t,
            ret[t],
            w_cap_t,
            elig_t,
            industries_row=ind_row_t,
            industry_labels=industry_labels,
        )
        factor_returns.append(f_t)
        if dates is not None and t < len(dates):
            factor_return_dates.append(str(dates[t]))
        residuals.append(u_t)
        cap_weights_hist.append(w_cap_t)

    # Forward-looking exposure matrix X_T at close of bar T-1 (0-bar lag!)
    ind_row_T = industries[n_bars - 1] if (m_ind >= 2 and industries is not None) else None
    X_style_T, style_names_T, liquidity_basis, obs_counts_T = _cached_style_exposures(n_bars - 1)
    if m_ind >= 2 and ind_row_T is not None:
        ind_cols = np.zeros((n_assets, m_ind), dtype=float)
        ind_to_col = {lbl: idx for idx, lbl in enumerate(industry_labels)}
        for i in range(n_assets):
            raw_lbl = ind_row_T[i]
            if raw_lbl is not None and not pd.isna(raw_lbl):
                j = ind_to_col.get(str(raw_lbl))
                if j is not None:
                    ind_cols[i, j] = 1.0
        X_T = np.hstack([X_style_T, ind_cols])
        factor_names = tuple(style_names_T) + tuple(f"industry:{lbl}" for lbl in industry_labels)
    else:
        X_T = X_style_T
        factor_names = tuple(style_names_T)

    F_hist = np.asarray(factor_returns, dtype=float)  # (Tf, K_all)
    U_hist = np.asarray(residuals, dtype=float)       # (Tf, N)
    W_hist = np.asarray(cap_weights_hist, dtype=float)
    tf, k_all = F_hist.shape

    # Step 2 & 3: Dual half-life EWMA (vol_hl=42, corr_hl=126) + Newey-West HAC autocorrelation adjustment (L=3)
    w_vol = _ewma_weights(tf, vol_hl)
    w_cor = _ewma_weights(tf, corr_hl)
    if np.all(np.isfinite(F_hist)):
        f_centered_v = F_hist - w_vol @ F_hist
        f_centered_c = F_hist - w_cor @ F_hist
        denom_v = max(1.0 - float(w_vol @ w_vol), 1e-12)
        denom_c = max(1.0 - float(w_cor @ w_cor), 1e-12)
        cov_v = (f_centered_v * w_vol[:, None]).T @ f_centered_v / denom_v
        cov_c = (f_centered_c * w_cor[:, None]).T @ f_centered_c / denom_c
        cov_v_nw = _nw_hac_covariance(f_centered_v, w_vol, cov_v, nw_lags, regularization=regularization)
        cov_c_nw = _nw_hac_covariance(f_centered_c, w_cor, cov_c, nw_lags, regularization=regularization)
    else:
        # DF-05: Mask unobserved pre-disclosure Tier-B factor days instead of treating them as artificial 0.0 returns.
        cov_v_nw = _masked_ewma_nw_covariance(F_hist, w_vol, nw_lags, regularization=regularization)
        cov_c_nw = _masked_ewma_nw_covariance(F_hist, w_cor, nw_lags, regularization=regularization)
    vols_f = np.sqrt(np.maximum(np.diag(cov_v_nw), 1e-12))
    d_c = np.sqrt(np.maximum(np.diag(cov_c_nw), 1e-12))
    corr_nw = np.clip(cov_c_nw / np.outer(d_c, d_c), -1.0, 1.0)
    np.fill_diagonal(corr_nw, 1.0)
    F_nw = np.outer(vols_f, vols_f) * corr_nw
    F_nw = 0.5 * (F_nw + F_nw.T)
    ev_nw, evec_nw = np.linalg.eigh(F_nw)
    f_floor = max(float(np.trace(F_nw)) / max(k_all, 1) * regularization, 1e-12)
    ev_nw = np.maximum(ev_nw, f_floor)
    F_nw = (evec_nw * ev_nw) @ evec_nw.T
    F_nw = 0.5 * (F_nw + F_nw.T)

    # Step 4: Deterministic Menchero-Wang-Orr (2011) Eigenfactor Risk Adjustment (ERA, seed=0)
    t_eff = max(k_all + 5, int(round(1.0 / max(float(w_cor @ w_cor), 1e-12))))
    rng = np.random.default_rng(seed)
    bias_sq_accum = np.zeros(k_all, dtype=float)
    draws = max(1, int(era_draws))
    for _ in range(draws):
        z = rng.standard_normal((t_eff, k_all)) * np.sqrt(ev_nw)[None, :]
        f_sim = z @ evec_nw.T
        F_sim = np.atleast_2d(np.cov(f_sim, rowvar=False, ddof=1))
        sim_vals, sim_vecs = np.linalg.eigh(0.5 * (F_sim + F_sim.T))
        sim_vals = np.maximum(sim_vals, 1e-12)
        true_vars = np.einsum("ij,jk,ik->i", sim_vecs.T, F_nw, sim_vecs.T)
        bias_sq_accum += true_vars / sim_vals
    bias = np.sqrt(bias_sq_accum / draws)
    v_scale = np.maximum(era_scale * (bias - 1.0) + 1.0, 0.5)
    F_era = (evec_nw * (ev_nw * (v_scale**2))) @ evec_nw.T
    F_era = 0.5 * (F_era + F_era.T)

    # Step 5: Strictly Causal Ex-Ante Separate Factor VRA (B_T^F) & Specific VRA (B_T^S)
    # Fixed warmup constant (20 when tf >= 21) guarantees exact prefix-truncation invariance.
    warm = 20 if tf >= 21 else max(3, tf - 1)
    lam_prior = 0.5 ** (1.0 / float(vol_hl))
    with np.errstate(all="ignore"), warnings.catch_warnings():
        warnings.simplefilter("ignore", RuntimeWarning)
        f_init = np.nanvar(F_hist[:warm], axis=0, ddof=1)
        u_init = np.nanvar(U_hist[:warm], axis=0, ddof=1)
    f_med = float(np.nanmedian(f_init)) if np.any(np.isfinite(f_init)) else 1e-4
    f_var_prior = np.where(np.isfinite(f_init) & (f_init > 1e-10), f_init, max(f_med, 1e-8))
    u_med = float(np.nanmedian(u_init)) if np.any(np.isfinite(u_init)) else 1e-4
    u_var_prior = np.where(np.isfinite(u_init) & (u_init > 1e-10), u_init, max(u_med, 1e-8))

    b_f_sq_series: list[float] = []
    b_s_sq_series: list[float] = []
    for s in range(warm, tf):
        # Score bar s strictly using prior variance from <= s-1 over active (finite) factor columns (DF-05)
        f_s = F_hist[s]
        ok_f = np.isfinite(f_s)
        if np.any(ok_f):
            b_f_sq_series.append(float(np.mean((f_s[ok_f] ** 2) / np.maximum(f_var_prior[ok_f], 1e-12))))
        else:
            b_f_sq_series.append(1.0)
        u_s = U_hist[s]
        ok_u = np.isfinite(u_s)
        if np.any(ok_u):
            ws = W_hist[s, ok_u]
            ws_sum = float(np.sum(ws))
            ws_norm = (ws / ws_sum) if ws_sum > 1e-12 else np.full(int(ok_u.sum()), 1.0 / int(ok_u.sum()))
            b_s_sq_series.append(float(ws_norm @ ((u_s[ok_u] ** 2) / np.maximum(u_var_prior[ok_u], 1e-12))))
        else:
            b_s_sq_series.append(1.0)
        # Causal update for bar s+1 (only for observed active factors/residuals)
        f_var_prior = np.where(
            ok_f,
            lam_prior * f_var_prior + (1.0 - lam_prior) * np.where(ok_f, f_s**2, 0.0),
            f_var_prior,
        )
        u_var_prior = np.where(
            ok_u,
            lam_prior * u_var_prior + (1.0 - lam_prior) * np.where(ok_u, u_s**2, 0.0),
            u_var_prior,
        )

    if b_f_sq_series:
        recent_bf = np.asarray(b_f_sq_series[-21:], dtype=float)
        recent_bs = np.asarray(b_s_sq_series[-21:], dtype=float)
        w_vra = _ewma_weights(len(recent_bf), vra_hl)
        vra_factor = float(np.clip(math.sqrt(max(float(w_vra @ recent_bf), 0.0)), 0.5, 2.5))
        vra_specific = float(np.clip(math.sqrt(max(float(w_vra @ recent_bs), 0.0)), 0.5, 2.5))
    else:
        vra_factor = 1.0
        vra_specific = 1.0

    F_final = (vra_factor**2) * F_era
    F_final = 0.5 * (F_final + F_final.T)

    # Step 6: Specific risk D_T with EWMA + NW + Bayesian structural shrinkage (heavier for <60-bar IPOs)
    d_raw, res_counts = _nw_hac_specific_variance(U_hist, w_vol, nw_lags)
    finite_d = d_raw[np.isfinite(d_raw) & (d_raw > 0)]
    global_prior = float(np.median(finite_d)) if len(finite_d) else 1e-4

    if use_size and market_caps is not None:
        caps_last = np.asarray(market_caps[-1], dtype=float)
        pos_last = np.isfinite(caps_last) & (caps_last > 0)
        med_last = float(np.median(caps_last[pos_last])) if np.any(pos_last) else 1.0
        caps_clean = np.where(pos_last, caps_last, med_last)
        n_bins = min(5, max(2, n_assets // 10))
        try:
            cap_bins = pd.qcut(caps_clean, q=n_bins, labels=False, duplicates="drop")
            cap_bins = np.asarray(cap_bins, dtype=int)
        except ValueError:
            cap_bins = np.zeros(n_assets, dtype=int)
    else:
        caps_clean = np.ones(n_assets, dtype=float)
        cap_bins = np.zeros(n_assets, dtype=int)

    # Combine industry x cap quantile group when PIT industry is active and groups are populated
    if m_ind >= 2 and ind_row_T is not None:
        groups = np.array(
            [f"{'' if (ind_row_T[i] is None or pd.isna(ind_row_T[i])) else str(ind_row_T[i])}:{int(cap_bins[i])}" for i in range(n_assets)],
            dtype=object,
        )
        # Fall back to cap bin alone for tiny groups (<3 finite members)
        for i in range(n_assets):
            g_mask = (groups == groups[i]) & np.isfinite(d_raw)
            if int(g_mask.sum()) < 3:
                groups[i] = f"cap:{int(cap_bins[i])}"
    else:
        groups = np.array([f"cap:{int(b)}" for b in cap_bins], dtype=object)

    d_shrunk = np.full(n_assets, global_prior, dtype=float)
    a_shrink = 0.5
    for g in np.unique(groups):
        g_idx = np.flatnonzero(groups == g)
        valid_g = g_idx[np.isfinite(d_raw[g_idx])]
        if len(valid_g) == 0:
            prior_v = global_prior
            group_sd = 0.0
        else:
            w_g = np.maximum(caps_clean[valid_g], 1e-12)
            prior_v = float(np.average(d_raw[valid_g], weights=w_g))
            group_sd = float(np.std(d_raw[valid_g], ddof=1)) if len(valid_g) > 1 else 0.0
        for i in g_idx:
            n_i = int(min(obs_counts_T[i], res_counts[i]))
            if not np.isfinite(d_raw[i]) or res_counts[i] < 5:
                d_shrunk[i] = prior_v
                continue
            dist = abs(float(d_raw[i]) - prior_v)
            q_i = (a_shrink * dist) / (group_sd + a_shrink * dist) if group_sd > 1e-12 else 0.0
            if n_i < 60:
                ipo_q = min(0.95, max(0.25, (60.0 - n_i) / 60.0))
                q_i = max(q_i, ipo_q)
            d_shrunk[i] = (1.0 - q_i) * float(d_raw[i]) + q_i * prior_v

    d_final = np.maximum(d_shrunk * (vra_specific**2), 1e-10)

    # Weyl lower bound in O(N): since F_final is strictly PSD floored, lambda_min(X F X^T + diag(D)) >= min(D) > 0,
    # avoiding O(N^3) dense eigvalsh inside the low-rank O(NK) structural model.
    min_eig = float(np.min(d_final))

    active_styles = [name for name in factor_names if name != "market" and not name.startswith("industry:")]
    summary = {
        "kind": "structural_multifactor",
        "active_factors": list(factor_names),
        "active_styles": active_styles,
        "omitted_styles": list(dict.fromkeys(omitted_styles)),
        "pit_degraded": bool(omitted_styles) or industry_status != "pit_verified",
        "industry_status": industry_status,
        "liquidity_basis": liquidity_basis,
        "era_applied": True,
        "era_bias_ratios": [float(v) for v in bias],
        "vra_factor": float(vra_factor),
        "vra_specific": float(vra_specific),
        "observations": int(tf),
        "dimensions": int(n_assets),
        "min_eigenvalue": float(min_eig),
        "low_rank_factors": int(k_all),
    }
    return StructuralRisk(
        X=X_T,
        F=F_final,
        D=d_final,
        factor_names=factor_names,
        codes=asset_codes,
        summary=summary,
        factor_returns=F_hist,
        factor_return_dates=tuple(factor_return_dates),
    )


def build_structural_risk_from_frames(
    frame: pd.DataFrame,
    pool: pd.DataFrame,
    codes: list[str] | tuple[str, ...],
    *,
    through_date: str,
    metadata: dict | None = None,
    risk_window: int = 252,
    min_observations: int = 20,
    regularization: float = 1e-6,
    price_field: str = "open",
    exposure_cache: dict[Any, Any] | None = None,
) -> StructuralRisk:
    """Adapter building `StructuralRisk` from RAQS `frame` and PIT `pool` strictly up through `through_date`."""
    hist = frame[frame["date"] <= through_date]
    prices = hist.pivot(index="date", columns="instrument", values=price_field).sort_index()
    # Keep a trailing window covering `risk_window` WLS bars PLUS up to 252 bars of causal exposure lookback
    # so historical daily exposures stay bit-exact across rebalances and maximize daily exposure cache reuse.
    wls_window = max(int(risk_window), int(min_observations) + 30)
    needed_rows = wls_window + 252 + 1
    prices = prices.tail(needed_rows)
    rets_df = prices.pct_change(fill_method=None).iloc[1:]
    dates = [str(d) for d in rets_df.index]
    codes_list = list(codes)
    if len(dates) < min_observations + 6:
        raise Refusal(
            "allocation_history",
            f"Only {len(dates)} mature sessions for structural_multifactor risk model (need at least {min_observations + 6})",
        )

    def _wide(src: pd.DataFrame, col: str) -> np.ndarray | None:
        if col not in src.columns:
            return None
        src_dates = src["date"].astype(str)
        sub = src.loc[src_dates <= str(through_date)].copy()
        sub["date"] = src_dates.loc[sub.index]
        sub["instrument"] = sub["instrument"].astype(str)
        piv = (
            sub.drop_duplicates(["date", "instrument"], keep="last")
            .pivot(index="date", columns="instrument", values=col)
            .reindex(index=dates, columns=codes_list)
        )
        return piv.to_numpy()

    ret_arr = rets_df.reindex(columns=codes_list).to_numpy(dtype=float)
    closes_arr = _wide(hist, "close")
    vols_arr = _wide(hist, "volume")
    caps_arr = _wide(pool, "market_cap")
    if caps_arr is None:
        for cap_col in ("float_market_cap", "total_market_cap"):
            if cap_col in hist.columns and _is_field_pit_eligible(cap_col, metadata=metadata, default_if_unannotated=False)[0]:
                caps_arr = _wide(hist, cap_col)
                if caps_arr is not None:
                    break
    elig_arr = _wide(pool, "eligible")
    if elig_arr is not None:
        elig_arr = pd.DataFrame(elig_arr).fillna(False).astype(bool).to_numpy()
    ind_arr = _wide(pool, "industry")
    if ind_arr is not None:
        ind_arr = pd.DataFrame(ind_arr).ffill().to_numpy(dtype=object)

    tier_b_raw: dict[str, np.ndarray] = {}
    for candidate_fields in TIER_B_STYLE_FIELDS.values():
        for fld in candidate_fields:
            if fld in pool.columns:
                arr = _wide(pool, fld)
            elif fld in hist.columns and _is_field_pit_eligible(fld, metadata=metadata, default_if_unannotated=False)[0]:
                # FD-R2-P1-01: Daily PIT valuation columns live on panel.csv (`frame`), read with strict PIT gate.
                arr = _wide(hist, fld)
            else:
                arr = None
            if arr is not None:
                tier_b_raw[fld] = pd.DataFrame(arr).apply(pd.to_numeric, errors="coerce").to_numpy(dtype=float)

    # Fixed min_history derived solely from spec parameter (never dependent on total window length)
    min_hist = min(60, max(15, int(min_observations)))
    wls_start = max(min_hist, len(dates) - wls_window)
    return build_structural_risk_model(
        ret_arr,
        codes=codes_list,
        market_caps=None if caps_arr is None else caps_arr.astype(float),
        volumes=None if vols_arr is None else vols_arr.astype(float),
        closes=None if closes_arr is None else closes_arr.astype(float),
        eligible=elig_arr,
        industries=ind_arr,
        tier_b_raw=tier_b_raw or None,
        metadata=metadata,
        min_history=min_hist,
        regularization=regularization,
        dates=dates,
        wls_start_idx=wls_start,
        exposure_cache=exposure_cache,
        cache_tag=price_field,
    )

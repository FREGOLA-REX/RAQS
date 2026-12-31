"""Request-only temporal factor projections. No markets, labels, workers, records or scores are produced."""

from collections import Counter, defaultdict

import numpy as np
from pydantic import Field, ValidationError

from raqs.contracts import Refusal, Value
from raqs.evidence import page_rows
from raqs.statistics import hac_mean, ic_summary


class TemporalQuery(Value):
    horizon: int | None = Field(default=None, strict=True, ge=1)
    offset: int = Field(default=0, strict=True, ge=0)
    limit: int = Field(default=12, strict=True, ge=1, le=100)


def _integer(value, field):
    if type(value) is not int or value < 0:
        raise Refusal("factor_temporal_unavailable", f"Receipt did not keep a valid frozen {field}")
    return value


def project(receipt, source_ref, input_sha256, query=None, *, store=None, task_id=None, acceptance=False):
    """All added fields are Host-written, workspace-read, pure results of this request; never stored."""
    try:
        spec = TemporalQuery.model_validate(query or {})
    except ValidationError as error:
        raise Refusal("factor_temporal_query", str(error)) from error
    protocol = receipt.get("protocol") or {}
    primary = _integer(protocol.get("horizon"), "horizon")
    width = _integer((protocol.get("performance") or {}).get("rolling_window"), "rolling_window")
    lag = _integer((protocol.get("factor_diagnostics") or {}).get("hac_lags"), "hac_lags")
    if not primary or not width:
        raise Refusal("factor_temporal_unavailable", "Receipt window and horizon must be positive")
    horizon = spec.horizon if spec.horizon is not None else primary
    factors = receipt.get("factors") or {}
    daily = factors.get("horizon_daily")
    if not isinstance(daily, list) or not daily:
        raise Refusal("factor_temporal_unavailable", "Receipt did not keep horizon_daily; no current defaults or labels were substituted")
    selected = [(index, row) for index, row in enumerate(daily) if isinstance(row, dict) and row.get("horizon") == horizon]
    if not selected:
        raise Refusal("factor_temporal_horizon", "Choose a horizon already present in this receipt")
    if any(not isinstance(row.get("date"), str) or not row["date"] or not {"ic", "rank_ic", "label_pairs"} <= row.keys() for _, row in selected):
        raise Refusal("factor_temporal_unavailable", "Saved horizon rows are incomplete")
    selected.sort(key=lambda item: item[1]["date"])
    if len({row["date"] for _, row in selected}) != len(selected):
        raise Refusal("factor_temporal_unavailable", "Saved horizon has duplicate observed dates")
    for _, row in selected:
        if type(row["label_pairs"]) is not int or row["label_pairs"] < 0 or any(value is not None and type(value) not in (int, float) for value in (row["ic"], row["rank_ic"])):
            raise Refusal("factor_temporal_unavailable", "Saved statistics have unsupported types")
    span = max(lag, horizon - 1)
    maturity = defaultdict(Counter)
    saved_panel = False
    if horizon == primary:
        panel_daily = factors.get("panel_maturity_daily")
        panel = factors.get("panel")
        if isinstance(panel_daily, list) and panel_daily:
            saved_panel = True
            for item in panel_daily:
                if isinstance(item, dict) and isinstance(item.get("date"), str):
                    day_key = item["date"]
                    for k in ("mature", "immature", "unknown"):
                        cnt = int(item.get(k) or 0)
                        if cnt:
                            maturity[day_key][k] += cnt
        elif isinstance(panel, list):
            saved_panel = bool(panel)
            for row in panel:
                if isinstance(row, dict) and isinstance(row.get("date"), str):
                    flag = row.get("label_mature")
                    maturity[row["date"]]["mature" if flag is True else "immature" if flag is False else "unknown"] += 1
        elif "panel_ref" in factors or "panel_sha256" in factors:
            from raqs.panel_sidecar import load_panel_frame

            df_mat, _ = load_panel_frame(
                factors,
                store=store,
                artifact_id=source_ref if store is not None else None,
                task_id=task_id,
                acceptance=acceptance,
                columns=["date", "label_mature"],
            )
            if not df_mat.empty:
                saved_panel = True
                for day_key, flag in zip(df_mat["date"].tolist(), df_mat["label_mature"].tolist()):
                    if isinstance(day_key, str):
                        maturity[day_key]["mature" if flag is True else "immature" if flag is False else "unknown"] += 1
    rows = []
    for endpoint in range(spec.offset, min(len(selected), spec.offset + spec.limit)):
        window = selected[max(0, endpoint - width + 1) : endpoint + 1]
        values = [row for _, row in window]
        dates = [row["date"] for row in values]
        complete = len(values) == width
        known = sum((maturity[day] for day in dates), Counter())
        label_maturity = ({"status": "saved_primary_panel", "unit": "saved instrument-date panel rows, not IC-pair counts", "rows": sum(known.values()), **{key: known[key] for key in ("mature", "immature", "unknown")}, "unrecorded_dates": sum(day not in maturity or not maturity[day] for day in dates)} if saved_panel else {"status": "not_recorded_for_selected_horizon"})
        row = {"start": dates[0], "end": dates[-1], "observed_dates": len(values), "window_status": "complete" if complete else "insufficient_window", "source_indices": [index for index, _ in window], "status_counts": dict(Counter(str(item.get("status", "not_recorded")) for item in values)), "label_maturity": label_maturity, "summary": ic_summary(values) if complete else None}
        if complete:
            for measure in ("ic", "rank_ic"):
                finite = [item[measure] for item in values if item[measure] is not None and np.isfinite(item[measure])]
                row[f"{measure}_hac"] = hac_mean(finite, span)
        rows.append(row)
    page = page_rows(rows, 0, len(rows))
    next_offset = spec.offset + len(page)
    return {
        "derived": True, "projection": "factor_temporal", "source_ref": source_ref, "input_sha256": input_sha256, "source_table": "/factors/horizon_daily",
        "definition": {"horizon": horizon, "primary_horizon": primary, "rolling_window": width, "hac_lags": span, "window_unit": "consecutive observed date keys saved for this horizon; bars for intraday data", "retrospective": True, "availability": "Window end is a signal date, not an information-availability time; forward labels come only from the saved receipt's maturity range", "ic": "daily cross-sectional Pearson", "rank_ic": "daily cross-sectional Spearman", "icir": "mean / sample standard deviation of finite daily values, not annualized", "sample": "Window selection includes all saved observed dates; summary and HAC filter finite values in their saved order, never fill missing labels", "sample_counts": "summary.ic_days counts finite Pearson values; each HAC observations counts its own finite measure; label_pairs sums saved pair counts, not trades", "maturity": "Only original primary-horizon panel flags; null IC alone does not imply an immature label", "inference": "Existing intercept-only pointwise 95% HAC; overlapping windows are not independent or simultaneous tests, selection evidence or future guarantees"},
        "lifecycle": "No derived persistent state or score; original result access and acceptance consumption rules still apply", "total": len(selected), "first_complete_offset": width - 1 if len(selected) >= width else None, "offset": spec.offset, "limit": spec.limit, "rows": page, "next_offset": next_offset if next_offset < len(selected) else None,
    }

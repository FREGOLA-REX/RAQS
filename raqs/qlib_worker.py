"""Numerical worker. No model calls, no user code execution, no credential handling."""

from __future__ import annotations

import hashlib
import json
import logging
import os
import resource
import sys
import time
from importlib.metadata import version
from pathlib import Path

for _blas_var in (
    "VECLIB_MAXIMUM_THREADS",
    "OPENBLAS_NUM_THREADS",
    "OMP_NUM_THREADS",
    "MKL_NUM_THREADS",
    "NUMEXPR_NUM_THREADS",
):
    os.environ.setdefault(_blas_var, "1")

import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402

from raqs.clock import key, schedule  # noqa: E402
from raqs.composition import summary as composition_summary  # noqa: E402
from raqs.contracts import (  # noqa: E402
    Candidate,
    MarketClock,
    Protocol,
    RebalanceSpec,
    Refusal,
    canonical,
    describe_sell_tax,
    finite,
)
from raqs.data import PRICE_FIELDS, Datasets  # noqa: E402
from raqs.expressions import FIELDS, compile_expression, referenced_fields  # noqa: E402
from raqs.factors import diagnose, horizon_diagnostics, prepare  # noqa: E402
from raqs.universe import (  # noqa: E402
    UNIVERSE_BENCHMARK,
    decision_time,
    select,
    validate_price_availability,
)


def _peak_rss_mb() -> float:
    """Process peak RSS in MiB (normalized: macOS ru_maxrss is bytes, Linux is KiB)."""
    rss = float(resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
    return round(rss / (1024 * 1024) if sys.platform == "darwin" else rss / 1024, 3)


def provider(
    frame: pd.DataFrame,
    root: Path,
    extra_fields=(),
    freq="day",
    *,
    return_hashes: bool = False,
    readonly: bool = False,
):
    import os
    import stat

    clock = MarketClock.model_validate(frame.attrs.get("clock", {}))
    dates = sorted(frame.date.unique())
    sentinel = key(
        pd.Timestamp(dates[-1])
        + (pd.offsets.BDay() if freq == "day" else pd.Timedelta(minutes=clock.compression))
    )
    calendar = [*dates, sentinel]
    cal_len = len(calendar)
    date_to_pos = {d: i for i, d in enumerate(dates)}
    (root / "calendars").mkdir(parents=True)
    (root / "instruments").mkdir()
    cal_bytes = ("\n".join(calendar) + "\n").encode("utf-8")
    cal_rel = f"calendars/{freq}.txt"
    cal_path = root / cal_rel
    cal_path.write_bytes(cal_bytes)
    if readonly:
        os.chmod(cal_path, stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH)
    files_written = 1
    file_hashes: dict[str, str] = {cal_rel: hashlib.sha256(cal_bytes).hexdigest()} if return_hashes else {}

    # Single O(N) grouping by instrument + NumPy scatter (replaces 1,181 DataFrame.set_index().reindex() calls!)
    all_fields = (*PRICE_FIELDS, "factor", *extra_fields)
    has_factor = "factor" in frame.columns
    frame_dates = frame["date"].tolist()
    date_pos_all = np.fromiter((date_to_pos[d] for d in frame_dates), dtype=np.intp, count=len(frame_dates))
    col_arrays: dict[str, np.ndarray] = {}
    for field in all_fields:
        if field == "factor" and not has_factor:
            continue
        col_arrays[field] = frame[field].to_numpy(dtype=np.float64, copy=False)

    inst_indices = frame.groupby("instrument", sort=True).indices
    inst_items = list(inst_indices.items())
    ones_factor_buf = np.ones(cal_len + 1, dtype="<f4")
    ones_factor_buf[0] = 0.0
    ones_factor_bytes = ones_factor_buf.tobytes()
    ones_factor_sha = hashlib.sha256(ones_factor_bytes).hexdigest() if return_hashes else ""
    ro_mode = stat.S_IRUSR | stat.S_IRGRP | stat.S_IROTH

    def _write_inst_chunk(chunk: list[tuple[str, np.ndarray]]) -> tuple[list[str], int, list[tuple[str, str]]]:
        chunk_rows: list[str] = []
        chunk_files = 0
        chunk_hashes: list[tuple[str, str]] = []
        out_buf = np.empty(cal_len + 1, dtype="<f4")
        out_buf[0] = 0.0
        for instrument, idx_arr in chunk:
            pos_arr = date_pos_all[idx_arr]
            chunk_rows.append(f"{instrument}\t{dates[int(pos_arr.min())]}\t{dates[int(pos_arr.max())]}")
            inst_low = instrument.lower()
            folder = root / "features" / inst_low
            folder.mkdir(parents=True)
            for field in all_fields:
                fname = f"{field}.{freq}.bin"
                fpath = folder / fname
                rel_p = f"features/{inst_low}/{fname}"
                if field == "factor" and not has_factor:
                    fpath.write_bytes(ones_factor_bytes)
                    if readonly:
                        os.chmod(fpath, ro_mode)
                    if return_hashes:
                        chunk_hashes.append((rel_p, ones_factor_sha))
                    chunk_files += 1
                    continue
                if field == "volume":
                    vals = np.zeros(cal_len, dtype=np.float64)
                    src = col_arrays[field][idx_arr]
                    vals[pos_arr] = np.nan_to_num(src, nan=0.0)
                else:
                    vals = np.full(cal_len, np.nan, dtype=np.float64)
                    vals[pos_arr] = col_arrays[field][idx_arr]
                    vals[-1] = vals[-2]
                out_buf[1:] = vals
                raw_b = out_buf.tobytes()
                fpath.write_bytes(raw_b)
                if readonly:
                    os.chmod(fpath, ro_mode)
                if return_hashes:
                    chunk_hashes.append((rel_p, hashlib.sha256(raw_b).hexdigest()))
                chunk_files += 1
        return chunk_rows, chunk_files, chunk_hashes

    rows = []
    if len(inst_items) >= 200:
        from concurrent.futures import ThreadPoolExecutor

        n_w = 8
        step = (len(inst_items) + n_w - 1) // n_w
        chunks = [inst_items[i : i + step] for i in range(0, len(inst_items), step)]
        with ThreadPoolExecutor(max_workers=n_w) as ex:
            for chunk_rows, chunk_files, chunk_hashes in ex.map(_write_inst_chunk, chunks):
                rows.extend(chunk_rows)
                files_written += chunk_files
                if return_hashes:
                    for rel_p, h_hex in chunk_hashes:
                        file_hashes[rel_p] = h_hex
    else:
        chunk_rows, chunk_files, chunk_hashes = _write_inst_chunk(inst_items)
        rows.extend(chunk_rows)
        files_written += chunk_files
        if return_hashes:
            for rel_p, h_hex in chunk_hashes:
                file_hashes[rel_p] = h_hex
    inst_bytes = ("\n".join(rows) + "\n").encode("utf-8")
    inst_rel = "instruments/all.txt"
    inst_path = root / inst_rel
    inst_path.write_bytes(inst_bytes)
    if readonly:
        os.chmod(inst_path, ro_mode)
    if return_hashes:
        file_hashes[inst_rel] = hashlib.sha256(inst_bytes).hexdigest()
    files_written += 1
    if return_hashes:
        return files_written, file_hashes
    return files_written


def run(request: dict, job_dir: Path) -> dict:
    """One run. The custom methods its layers name answer from the exact code that came with the request (platform
    design §53), each through one pair of executions kept open for the run."""
    from raqs.custom_methods import MethodRun

    with MethodRun(request.get("custom_methods", {}), job_dir) as methods:
        return _run(request, job_dir, methods)


def _run(request: dict, job_dir: Path, methods) -> dict:
    run_t0 = time.perf_counter()
    from raqs.data import _ensure_arrow_system_pool

    _ensure_arrow_system_pool()
    np.random.seed(0)
    import qlib
    from qlib.data import D

    from raqs.provenance import source_version

    protocol = Protocol.model_validate(request["protocol"])
    candidate = Candidate.model_validate(request["candidate"])
    split = request["split"]
    start, end = (
        (protocol.search_start, protocol.search_end)
        if split == "search"
        else tuple(request["window"])
        if split == "track"
        else (protocol.accept_start, protocol.accept_end)
    )
    datasets = Datasets(Path(request["data_root"]))
    meta = datasets.metadata(request["dataset"])
    # Strategy-driven Parquet column projection for `panel.csv` (RAQS-PERF-ARCH-01):
    # load only OHLCV + amount + referenced expression/processing/risk columns instead of all 27+ panel cols,
    # while loading all columns whenever custom Python hooks might inspect arbitrary panel columns.
    effective_schedule_early = protocol.rebalance_schedule or candidate.rebalance
    referenced_extra: set[str] = set()
    for _expr_text in (candidate.expression, *candidate.extra_features):
        referenced_extra |= referenced_fields(_expr_text)
    if effective_schedule_early and effective_schedule_early.condition:
        referenced_extra |= referenced_fields(effective_schedule_early.condition)
    has_custom_hooks = bool(
        (candidate.universe is not None and getattr(candidate.universe, "method", None))
        or any(getattr(step, "kind", None) == "custom" for step in (candidate.processing or ()))
        or candidate.portfolio.kind == "custom"
        or protocol.custom_costs is not None
    )
    panel_columns: set[str] | None = None
    if not has_custom_hooks:
        panel_columns = {
            "date",
            "instrument",
            "available_at",
            "open",
            "high",
            "low",
            "close",
            "volume",
            "amount",
            *(referenced_extra - FIELDS),
        }
        if protocol.slippage_tiers:
            panel_columns |= {"float_market_cap", "total_market_cap", "market_cap"}
        for step in (candidate.processing or ()):
            for fld in getattr(step, "fields", ()) or ():
                if isinstance(fld, str):
                    panel_columns.add(fld)
                    if fld == "log_market_cap":
                        panel_columns |= {"float_market_cap", "total_market_cap", "market_cap"}
        if (
            candidate.portfolio.kind in {"min_variance", "mean_variance", "erc", "hrp", "dynamic_mpo", "black_litterman"}
            or getattr(candidate.portfolio, "covariance", None) == "structural_multifactor"
        ):
            from raqs.factor_risk import TIER_B_STYLE_FIELDS

            panel_columns |= {"float_market_cap", "total_market_cap", "market_cap"}
            for flds in TIER_B_STYLE_FIELDS.values():
                panel_columns.update(flds)

    frame = datasets.frame(request["dataset"], through=end, _readonly=True, columns=panel_columns)
    with datasets._cache_lock:
        datasets._frame_cache.clear()
        datasets._frame_through_cache.clear()
    dates = sorted(frame.date.unique())
    if start not in dates or end not in dates:
        raise Refusal("run_calendar", "Run boundaries must exist in the snapshot trading calendar")
    clock = MarketClock.model_validate(meta["source"].get("clock", {}))
    frequency = "day" if clock.timeframe == "day" else f"{clock.compression}min"
    codes = sorted(frame.instrument.unique())
    purpose = request.get("purpose", "backtest")
    availability = validate_price_availability(frame, protocol.region)
    from raqs.backtest import check_holdings

    check_holdings(candidate, len(codes), purpose)
    root = job_dir / "provider"
    if root.exists():
        import shutil

        shutil.rmtree(root)
    from raqs.universe import check_pit_requirements

    check_pit_requirements(meta, protocol=protocol, candidate=candidate)
    t_provider0 = time.perf_counter()
    from raqs.compute_cache import (
        cache_fail_on_corrupt,
        feature_cache_enabled,
        feature_cache_key,
        pool_cache_key,
        provider_cache_enabled,
        provider_cache_key,
        resolve_feature_cache,
        resolve_pool_cache,
        resolve_provider_cache,
    )
    from raqs.data import derived_source_id
    from raqs.limits import limit_flags

    lineage_dataset_ids: list[str] = [request["dataset"]]
    source_dataset_meta = None
    src_key = derived_source_id(meta.get("source"))
    if src_key:
        seen_src = {request["dataset"]}
        while src_key and src_key not in seen_src:
            seen_src.add(src_key)
            lineage_dataset_ids.append(src_key)
            if not (datasets.root / src_key / "manifest.json").exists():
                break
            anc_meta = datasets.metadata(src_key)
            source_dataset_meta = anc_meta
            src_key = derived_source_id(anc_meta.get("source"))

    use_provider_cache = provider_cache_enabled(request)
    use_feature_cache = feature_cache_enabled(request)
    fail_on_corrupt = cache_fail_on_corrupt(request)

    # Always verify `attributes.json` SHA-256 fail-closed BEFORE reading any cached pool!
    datasets.verify_attributes_integrity(request["dataset"])

    from raqs.clock import cutoff_utc_iso
    from raqs.panel_sidecar import panel_sidecar_threshold
    from raqs.universe import dataset_clock_context

    _wk_region, _wk_clock = dataset_clock_context(meta, frame, region=protocol.region)
    _end_cutoff_ts = cutoff_utc_iso(str(end), region=_wk_region, clock=_wk_clock)
    _visible_code_set = set(codes)
    _sanitized_search_meta_box: list[dict | None] = [None]

    def _get_projected_records(fields_set: set[str] | None):
        """Push down field, instrument, and cutoff predicates directly to verified Parquet cache
        and pass the PyArrow Table directly into `universe.select()` (RAQS-PERF-ARCH-01: zero 944K-dict spike)."""
        return datasets.pit_attributes_table(
            request["dataset"],
            fields=fields_set,
            through_ts=_end_cutoff_ts,
            instruments=_visible_code_set,
        )

    def _get_sanitized_search_meta() -> dict:
        if _sanitized_search_meta_box[0] is None:
            from raqs.evidence import sanitize_dataset_metadata_for_cutoff

            same_cutoff = str(protocol.search_end) == str(end)
            filtered_meta, _, _ = sanitize_dataset_metadata_for_cutoff(
                datasets,
                request["dataset"],
                str(protocol.search_end),
                region=_wk_region,
                clock=_wk_clock,
                require_nonempty=False,
                visible_instruments_hint=codes if same_cutoff else None,
                visible_rows_hint=len(frame) if same_cutoff else None,
                records_hint=None,
            )
            _sanitized_search_meta_box[0] = filtered_meta
        return _sanitized_search_meta_box[0]

    def _cutoff_numerical_fields() -> list[str]:
        return sorted(
            datasets.pit_numerical_fields_cutoff(
                request["dataset"],
                through_ts=_end_cutoff_ts,
                instruments=_visible_code_set,
            )
        )

    # Strategy/expression-driven attribute projection (pit-engine-guard / SIDECAR-BLOAT-01):
    # Only materialize fields referenced by universe, expressions, processing, slippage, or structural risk
    # instead of blindly materializing all 80+ bitemporal attributes on wide datasets.
    def _compute_projected_pool_fields(*, for_open: bool = False) -> set[str] | None:
        # Custom Python hooks may inspect arbitrary attribute columns; keep full unprojected set (still protected by dictionary encoding).
        if (
            (candidate.universe is not None and getattr(candidate.universe, "method", None))
            or any(getattr(step, "kind", None) == "custom" for step in (candidate.processing or ()))
            or candidate.portfolio.kind == "custom"
            or protocol.custom_costs is not None
        ):
            return None
        from raqs.universe import required_fields as _uni_required

        needed: set[str] = set(_uni_required(protocol.universe)) | {
            "member",
            "st",
            "tradable",
            "delisted",
            "liquidation_price",
            "market_cap",
            "industry",
            "benchmark_weight",
        }
        if candidate.universe is not None:
            needed |= set(_uni_required(candidate.universe))
        if protocol.slippage_tiers:
            from raqs.slippage import member_field as _slippage_member_field

            own_index = (meta.get("source") or {}).get("index")
            needed |= {"market_cap", "float_market_cap", "total_market_cap", "industry"}
            for tier in protocol.slippage_tiers:
                if tier.member_of is not None:
                    needed.add(_slippage_member_field(tier.member_of, own_index))
        if not for_open:
            needed |= (referenced_extra - FIELDS)
            for step in (candidate.processing or ()):
                for fld in getattr(step, "fields", ()) or ():
                    if isinstance(fld, str):
                        needed.add(fld)
                        if fld == "log_market_cap":
                            needed |= {"market_cap", "float_market_cap", "total_market_cap"}
        if (
            candidate.portfolio.kind in {"min_variance", "mean_variance", "erc", "hrp", "dynamic_mpo", "black_litterman"}
            or getattr(candidate.portfolio, "covariance", None) == "structural_multifactor"
        ):
            from raqs.factor_risk import TIER_B_STYLE_FIELDS

            needed |= {"market_cap", "float_market_cap", "total_market_cap"}
            for flds in TIER_B_STYLE_FIELDS.values():
                needed.update(flds)
        return needed

    use_raw_av = len(frame) > panel_sidecar_threshold()
    close_projected = _compute_projected_pool_fields(for_open=False) if use_raw_av else None
    if use_provider_cache:
        close_pool_key, close_pool_inputs = pool_cache_key(
            data_root=Path(request["data_root"]),
            dataset_id=request["dataset"],
            meta=meta,
            protocol=protocol,
            through_date=end,
            boundary="close",
            clock=clock,
            code_version=request["code_version"],
            source_bundle_sha256=request["source_bundle_sha256"],
            source_dataset_meta=source_dataset_meta,
            lineage_dataset_ids=lineage_dataset_ids,
            projected_fields=close_projected,
        )
        research_pool, close_extra, _ = resolve_pool_cache(
            data_root=Path(request["data_root"]),
            cache_key=close_pool_key,
            key_inputs=close_pool_inputs,
            compute_fn=lambda: (
                select(
                    frame,
                    _get_projected_records(close_projected),
                    protocol.universe,
                    protocol.region,
                    boundary="close",
                    metadata=meta,
                    raw_av_only=use_raw_av,
                    fields=close_projected,
                ),
                {"numerical_fields": _cutoff_numerical_fields()},
            ),
            fail_on_corrupt=fail_on_corrupt,
            include_attribute_versions=True,
            raw_av_only=use_raw_av,
        )
        all_num_fields = set(close_extra.get("numerical_fields") or ())
    else:
        research_pool = select(
            frame,
            _get_projected_records(close_projected),
            protocol.universe,
            protocol.region,
            boundary="close",
            metadata=meta,
            raw_av_only=use_raw_av,
            fields=close_projected,
        )
        all_num_fields = set(_cutoff_numerical_fields())

    # Preserve the frozen protocol measurement universe before any candidate.universe narrowing (§53).
    measurement_pool = research_pool
    # Single-exit PIT expression fields: combine panel_extra + attribute_extra, but LAZILY materialize
    # ONLY the referenced extra columns into Qlib .bin files so 50+ fundamental/panel columns cause 0ms OHLCV regression!
    panel_extra = datasets.panel_extra_fields(request["dataset"]) if hasattr(datasets, "panel_extra_fields") else set()
    all_extra_fields = (panel_extra | all_num_fields) - FIELDS
    all_valid_fields = FIELDS | all_extra_fields
    extra_fields = sorted((referenced_extra - FIELDS) & all_extra_fields)
    present_extra_attr = [field for field in extra_fields if field not in frame.columns and field in research_pool.columns]

    # Qlib's float limit reads a $change field the snapshot does not carry, so it never applied: give it flags.
    limits = limit_flags(frame, protocol, research_pool)

    def _build_provider(target_root: Path):
        same_pool = (
            len(research_pool) == len(frame)
            and research_pool["date"].to_numpy().tolist() == frame["date"].to_numpy().tolist()
            and research_pool["instrument"].to_numpy().tolist() == frame["instrument"].to_numpy().tolist()
        )
        same_lim = (
            len(limits) == len(frame)
            and limits["date"].to_numpy().tolist() == frame["date"].to_numpy().tolist()
            and limits["instrument"].to_numpy().tolist() == frame["instrument"].to_numpy().tolist()
        )
        if same_pool and same_lim:
            provider_frame = frame.copy(deep=False)
            for field in present_extra_attr:
                provider_frame[field] = research_pool[field].to_numpy(copy=False)
            for missing_field in extra_fields:
                if missing_field not in provider_frame.columns:
                    provider_frame[missing_field] = np.nan
            provider_frame["limit_buy"] = limits["limit_buy"].to_numpy(dtype=np.float64, copy=False)
            provider_frame["limit_sell"] = limits["limit_sell"].to_numpy(dtype=np.float64, copy=False)
        else:
            provider_frame = (
                frame.merge(
                    research_pool[["date", "instrument", *present_extra_attr]], on=["date", "instrument"], how="left"
                )
                if present_extra_attr
                else frame.copy()
            )
            for missing_field in extra_fields:
                if missing_field not in provider_frame.columns:
                    provider_frame[missing_field] = np.nan
            flags = limits[["date", "instrument", "limit_buy", "limit_sell"]].astype({"limit_buy": float, "limit_sell": float})
            provider_frame = provider_frame.merge(flags, on=["date", "instrument"], how="left")
        return provider(
            provider_frame,
            target_root,
            (*extra_fields, "limit_buy", "limit_sell"),
            frequency,
            return_hashes=use_provider_cache,
            readonly=use_provider_cache,
        )

    prov_key, prov_inputs = provider_cache_key(
        data_root=Path(request["data_root"]),
        dataset_id=request["dataset"],
        meta=meta,
        protocol=protocol,
        codes=codes,
        extra_fields=extra_fields,
        through_date=end,
        clock=clock,
        code_version=request["code_version"],
        source_bundle_sha256=request["source_bundle_sha256"],
        availability=availability,
        source_dataset_meta=source_dataset_meta,
        lineage_dataset_ids=lineage_dataset_ids,
    )
    if use_provider_cache:
        prov_cache = resolve_provider_cache(
            data_root=Path(request["data_root"]),
            cache_key=prov_key,
            key_inputs=prov_inputs,
            build_fn=_build_provider,
            fail_on_corrupt=fail_on_corrupt,
        )
        provider_uri = prov_cache["provider_uri"]
        files_written = prov_cache["files_written"]
    else:
        provider_uri = root
        files_written = _build_provider(root)
        prov_cache = {
            "provider_uri": root,
            "cache_hit": False,
            "cache_key": prov_key,
            "files_written": files_written,
            "corrupt_detected": False,
            "corrupt_reason": None,
        }
    provider_build_ms = round((time.perf_counter() - t_provider0) * 1000.0, 3)
    t_qlib0 = time.perf_counter()
    qlib.init(
        provider_uri=str(provider_uri),
        region=protocol.region,
        expression_cache=None,
        dataset_cache=None,
        joblib_backend="threading",
        logging_level=logging.ERROR,
    )
    qlib.config.C.trade_unit = protocol.trade_unit
    qlib_init_ms = round((time.perf_counter() - t_qlib0) * 1000.0, 3)
    t_feat0 = time.perf_counter()
    expressions = list(
        dict.fromkeys(
            compile_expression(e, all_valid_fields)
            for e in [candidate.expression, *candidate.extra_features]
        )
    )
    from raqs.contracts import digest as _c3_digest

    nonlinear_steps = [
        step.model_dump(mode="json")
        for step in candidate.processing
        if step.kind == "neutralize" and getattr(step, "nonlinear_basis", "linear") != "linear"
    ]
    c3_feat_digest = _c3_digest({"nonlinear_neutralize": nonlinear_steps}) if nonlinear_steps else None
    feat_key, feat_inputs = feature_cache_key(
        dataset_id=request["dataset"],
        provider_key=prov_key,
        codes=codes,
        extra_fields=extra_fields,
        compiled_expressions=expressions,
        custom_methods=request.get("custom_methods"),
        start_date=dates[0],
        end_date=end,
        frequency=frequency,
        qlib_version=qlib.__version__,
        code_version=request["code_version"],
        source_bundle_sha256=request["source_bundle_sha256"],
        source_dataset_id=source_dataset_meta.get("id") if source_dataset_meta else None,
        lineage_dataset_ids=lineage_dataset_ids,
        c3_config_digest=c3_feat_digest,
    )
    if use_feature_cache:
        features, feat_cache = resolve_feature_cache(
            data_root=Path(request["data_root"]),
            cache_key=feat_key,
            key_inputs=feat_inputs,
            compute_fn=lambda: D.features(codes, expressions, start_time=dates[0], end_time=end, freq=frequency),
            fail_on_corrupt=fail_on_corrupt,
        )
    else:
        features = D.features(codes, expressions, start_time=dates[0], end_time=end, freq=frequency)
        feat_cache = {
            "cache_hit": False,
            "cache_key": feat_key,
            "corrupt_detected": False,
            "corrupt_reason": None,
        }
    raw_features = features.copy()
    if candidate.universe is not None:
        from raqs.universe import narrowed

        # The stocks this strategy considers each day, within the measurement's universe.
        research_pool = narrowed(research_pool, frame, candidate.universe, lambda call: methods.ask(candidate.universe.method, call))
    features, pool, processing = prepare(
        features,
        frame,
        [],
        protocol,
        candidate,
        research_pool,
        custom=methods.ask,
        numerical_extra=all_extra_fields,
    )
    feature_eval_ms = round((time.perf_counter() - t_feat0) * 1000.0, 3)
    t_model0 = time.perf_counter()
    from raqs.models import signal as research_signal
    from raqs.slippage import slippage_rates

    comp_slippage = (
        slippage_rates(protocol, frame, research_pool, meta["source"].get("index"))
        if (candidate.composition.kind == "icir_net_cost" and protocol.slippage_tiers)
        else None
    )
    features, signal, training, method_details = research_signal(
        features,
        frame,
        pool,
        protocol,
        candidate,
        job_dir / "models",
        custom=methods.ask,
        slippage=comp_slippage,
    )
    price_field = "close" if protocol.execution.price == "next_close" else "open"
    panels_dir = Path(request["data_root"]) / "artifacts" / "panels"
    frame_through = frame[frame.date <= end]
    shared_price_pivot = frame_through.pivot(index="date", columns="instrument", values=price_field).sort_index()
    factors = diagnose(
        features,
        signal,
        frame,
        pool,
        processing,
        start,
        end,
        protocol.horizon,
        raw_features,
        protocol.factor_diagnostics.groups,
        price_field=price_field,
        panel_dir=panels_dir,
        price_pivot=shared_price_pivot,
    )
    del raw_features, features
    if use_raw_av:
        # Once diagnose() has persisted all `__av__*` columns into the verified panel sidecar, release them
        # from in-memory pools before execution simulation (compact_holding_attrs=True on large datasets).
        av_drop = [c for c in measurement_pool.columns if c.startswith("__av__")]
        if av_drop:
            measurement_pool = measurement_pool.drop(columns=av_drop)
            if research_pool is pool:
                research_pool = measurement_pool
            else:
                r_av = [c for c in research_pool.columns if c.startswith("__av__")]
                if r_av:
                    research_pool = research_pool.drop(columns=r_av)
            p_av = [c for c in pool.columns if c.startswith("__av__")]
            if p_av:
                pool = pool.drop(columns=p_av)
    factors.update(method_details, training=training)
    composition = composition_summary(method_details["composition_weights"], candidate.composition)
    factors.update(
        horizon_diagnostics(
            signal,
            frame,
            start,
            end,
            (*protocol.factor_diagnostics.horizons, protocol.horizon),
            protocol.factor_diagnostics.hac_lags,
            price_field=price_field,
            price_pivot=shared_price_pivot,
        )
    )
    from raqs.models import prediction_metrics

    factors["prediction_metrics"] = prediction_metrics(
        method_details["predictions"], start, end, candidate.regression
    )
    if candidate.model != "factor" or candidate.signal_units == "return":
        from sklearn.metrics import r2_score

        from raqs.panel_sidecar import load_panel_frame

        panel_sl, _ = load_panel_frame(
            factors,
            data_root=Path(request["data_root"]),
            columns=["signal", "label"],
        )
        if not panel_sl.empty:
            s_arr = panel_sl["signal"].to_numpy(dtype=np.float64, copy=False)
            l_arr = panel_sl["label"].to_numpy(dtype=np.float64, copy=False)
            sl_ok = np.isfinite(s_arr) & np.isfinite(l_arr)
            predicted = s_arr[sl_ok]
            observed = l_arr[sl_ok]
        else:
            predicted, observed = np.array([]), np.array([])
        factors["summary"].update(
            mse=float(np.mean((predicted - observed) ** 2)) if len(predicted) else None,
            mae=float(np.mean(np.abs(predicted - observed))) if len(predicted) else None,
            r2=finite(r2_score(observed, predicted)) if len(predicted) > 1 and np.std(observed) else None,
        )
    model_fit_ms = round((time.perf_counter() - t_model0) * 1000.0, 3)
    factor_metrics = factors["summary"]
    versions = {
        "qlib": qlib.__version__,
        "numpy": np.__version__,
        "pandas": pd.__version__,
        "source": source_version(),
        "source_bundle_sha256": request["source_bundle_sha256"],
        "numpy_seed": 0,
        "python_hash_seed": "0",
    }
    versions.update(
        {
            name: version(name)
            for name in ("scikit-learn", "scipy", "cvxpy", "statsmodels", "empyrical-reloaded")
        }
    )
    evaluation = {
        "universe": "Finite signals in the frozen point-in-time eligible universe, before portfolio filtering",
        "signal_start": start,
        "signal_end": end,
        "label": "next close to horizon+1 close" if protocol.execution.price == "next_close" else "next open to horizon+1 open",
        "horizon": protocol.horizon,
        "portfolio_filter_applied": False,
        "universe_spec": protocol.universe.model_dump(),
        "availability": availability,
    }
    if purpose == "factor":
        ds_meta = datasets.metadata(request["dataset"])
        factor_source = ds_meta["source"]
        factor_attributes = ds_meta.get("attributes")
        if split == "search" and getattr(protocol, "search_end", None):
            filtered_f_meta = _get_sanitized_search_meta()
            factor_source = filtered_f_meta["source"]
            factor_attributes = filtered_f_meta.get("attributes")
        return {
            "purpose": purpose,
            "metrics": factor_metrics,
            "factors": factors,
            "candidate": candidate.model_dump(),
            "compiled_expressions": expressions,
            "protocol": protocol.model_dump(),
            "dataset": request["dataset"],
            "source": factor_source,
            "attributes": factor_attributes,
            "split": split,
            "training": training,
            **({"composition": composition} if composition else {}),
            "factor_evaluation": evaluation,
            "versions": versions,
            "execution": {"kind": "factor_analysis", "trading_performed": False},
            "limitations": factors["limitations"],
            "telemetry": {
                "provider_build_ms": provider_build_ms,
                "qlib_init_ms": qlib_init_ms,
                "feature_eval_ms": feature_eval_ms,
                "model_fit_ms": model_fit_ms,
                "exec_sim_ms": 0.0,
                "audit_ms": 0.0,
                "chart_ms": 0.0,
                "total_ms": round((time.perf_counter() - run_t0) * 1000.0, 3),
                "peak_rss_mb": _peak_rss_mb(),
                "files_written": files_written,
                "provider_cache_enabled": use_provider_cache,
                "provider_cache_hit": bool(prov_cache["cache_hit"]),
                "provider_cache_key": prov_cache["cache_key"],
                "provider_cache_corrupt_detected": bool(prov_cache["corrupt_detected"]),
                **({"provider_cache_corrupt_reason": prov_cache["corrupt_reason"]} if prov_cache.get("corrupt_reason") else {}),
                "feature_cache_enabled": use_feature_cache,
                "feature_cache_hit": bool(feat_cache["cache_hit"]),
                "feature_cache_key": feat_cache["cache_key"],
                "feature_cache_corrupt_detected": bool(feat_cache["corrupt_detected"]),
                **({"feature_cache_corrupt_reason": feat_cache["corrupt_reason"]} if feat_cache.get("corrupt_reason") else {}),
            },
        }
    t_exec0 = time.perf_counter()
    if candidate.min_signal is not None:
        signal = signal.where(signal >= candidate.min_signal)
    if protocol.execution.execution_delay_bars > 0:
        signal = _delay_signal(signal, dates, protocol.execution.execution_delay_bars, clock)

    open_boundary = "close" if protocol.execution.price == "next_close" else "open"
    open_needs_all_fields = bool(
        protocol.universe.min_market_cap is not None
        or protocol.slippage_tiers
        or candidate.portfolio.kind != "top_k"
        or protocol.portfolio_constraints is not None
    )

    open_projected = (
        {"member", "st", "tradable", "delisted", "liquidation_price", "industry"}
        if not open_needs_all_fields
        else _compute_projected_pool_fields(for_open=True)
    )

    def _compute_opening_pool():
        return (
            select(
                frame,
                _get_projected_records(open_projected),
                protocol.universe,
                protocol.region,
                boundary="open",
                metadata=meta,
                include_attribute_versions=False,
                fields=open_projected,
            ),
            {},
        )

    if open_boundary == "close":
        opening_pool = measurement_pool
    elif use_provider_cache:
        open_pool_key, open_pool_inputs = pool_cache_key(
            data_root=Path(request["data_root"]),
            dataset_id=request["dataset"],
            meta=meta,
            protocol=protocol,
            through_date=end,
            boundary="open" if open_needs_all_fields else "open_slim",
            clock=clock,
            code_version=request["code_version"],
            source_bundle_sha256=request["source_bundle_sha256"],
            source_dataset_meta=source_dataset_meta,
            lineage_dataset_ids=lineage_dataset_ids,
            projected_fields=open_projected,
        )
        opening_pool, _, _ = resolve_pool_cache(
            data_root=Path(request["data_root"]),
            cache_key=open_pool_key,
            key_inputs=open_pool_inputs,
            compute_fn=_compute_opening_pool,
            fail_on_corrupt=fail_on_corrupt,
            include_attribute_versions=False,
        )
    else:
        opening_pool, _ = _compute_opening_pool()
    lifecycle_records = (
        measurement_pool.attrs.get("lifecycle_attributes")
        or opening_pool.attrs.get("lifecycle_attributes")
        or datasets.pit_attributes_subset(request["dataset"], ("delisted", "liquidation_price", "tradable"))
    )
    eligible_at_open: dict[str, set[str]] = {}
    opening_exclusions: dict[str, dict[str, list[str]]] = {}
    if len(opening_pool):
        op_dates = opening_pool["date"].tolist()
        op_insts = opening_pool["instrument"].tolist()
        op_eligs = opening_pool["eligible"].to_numpy(dtype=bool, copy=False)
        op_reasons = opening_pool["reasons"].tolist()
        # Initialize buckets per unique day once, then populate via tight masked slices
        for d_u in dict.fromkeys(op_dates):
            eligible_at_open[d_u] = set()
            opening_exclusions[d_u] = {}
        for idx_e in np.flatnonzero(op_eligs).tolist():
            eligible_at_open[op_dates[idx_e]].add(op_insts[idx_e])
        for idx_i in np.flatnonzero(~op_eligs).tolist():
            opening_exclusions[op_dates[idx_i]][op_insts[idx_i]] = op_reasons[idx_i]
    from raqs.executions import ExecutionRecorder

    recorder = ExecutionRecorder()
    from raqs.contracts import QuantilePortfolioSpec

    group_selection = (
        QuantilePortfolioSpec.model_validate(request["group_selection"])
        if request.get("group_selection")
        else None
    )
    effective_schedule = protocol.rebalance_schedule or candidate.rebalance
    from raqs.universe import observation_exceeds_cutoff

    # Strictly slice scheduling_calendar to <= end so rebalance anchors (e.g. month/last on mid-month search_end)
    # preserve exact prefix-invariance and never peek at future post-cutoff sessions (W3-RQ9-P0-04).
    scheduling_calendar = (
        [
            day
            for day in datasets.metadata(request["dataset"])["dates"]
            if not observation_exceeds_cutoff(str(day), str(end), region=_wk_region, clock=_wk_clock)
        ]
        if effective_schedule and effective_schedule.unit in {"week", "month", "quarter", "year", "dates"}
        else dates
    )
    rebalance_dates = schedule(
        scheduling_calendar
        if effective_schedule and effective_schedule.unit in {"week", "month", "quarter", "year", "dates"}
        else [day for day in scheduling_calendar if day >= start],
        effective_schedule,
        candidate.rebalance_every,
        clock,
    )
    rebalance_dates = frozenset(day for day in rebalance_dates if start <= day <= end)
    allowed = None  # the sessions on which the schedule's condition, read on the previous bar, holds
    if effective_schedule and effective_schedule.condition:
        condition = D.features(
            codes,
            [compile_expression(effective_schedule.condition, all_valid_fields)],
            start_time=dates[0],
            end_time=end,
            freq=frequency,
        ).iloc[:, 0]
        positive = (condition > 0).groupby(level="datetime").any()
        allowed = {
            day for index, day in enumerate(dates) if index and start <= day <= end and positive.get(pd.Timestamp(dates[index - 1]), False)
        }
        rebalance_dates = frozenset(day for day in rebalance_dates if day in allowed)
    # Formation: the account is invested from the first session its rule can act, whatever the schedule's cycle, so a
    # window that opens between scheduled sessions, or before the signal's lookback is complete, does not leave it in
    # cash until the next one. It forms at the first decision point of the window whose decision (on the previous bar's
    # signal) has a signal for a stock eligible then, and at which the schedule's condition holds if it has one; the
    # schedule, with its offset, sets every rebalance after it. A decision point is each session's decision bar under
    # the schedule's own clock (its time of day and anchor), or each bar for a bar schedule; intraday intervals and
    # listed dates keep their own events.
    if effective_schedule is None or effective_schedule.unit == "bar":
        points = [day for day in dates if start <= day <= end]
    elif effective_schedule.unit in {"session", "week", "month", "quarter", "year"}:
        daily = RebalanceSpec.model_validate({**effective_schedule.model_dump(), "unit": "session", "every": 1, "session_offset": 0, "condition": None})
        points = sorted(day for day in schedule([day for day in dates if day >= start], daily, 1, clock) if day <= end)
    else:
        points = sorted(rebalance_dates)
    position = {day: index for index, day in enumerate(dates)}
    # The measurement may fix the first session a portfolio can form on, so rules with different lookbacks start together.
    earliest = (protocol.first_formation or "")[:10]
    sig_valid = signal.dropna()
    formation = None
    if len(sig_valid):
        dt_lvl_pos = sig_valid.index.names.index("datetime")
        inst_lvl_pos = 1 - dt_lvl_pos
        dt_levels = sig_valid.index.levels[dt_lvl_pos]
        inst_levels = sig_valid.index.levels[inst_lvl_pos]
        dt_codes = sig_valid.index.codes[dt_lvl_pos]
        inst_codes = sig_valid.index.codes[inst_lvl_pos]
        if clock.timeframe == "day":
            day_to_code = {st.strftime("%Y-%m-%d"): ci for ci, st in enumerate(dt_levels)}
        else:
            day_to_code = {key(st, clock=clock): ci for ci, st in enumerate(dt_levels)}
        for day in points:
            p_idx = position.get(day)
            if not p_idx or str(day)[:10] < earliest or (allowed is not None and day not in allowed):
                continue
            prev_day = dates[p_idx - 1]
            dt_c = day_to_code.get(prev_day)
            if dt_c is None:
                continue
            elig_day = eligible_at_open.get(day, set())
            if not elig_day:
                continue
            row_mask = dt_codes == dt_c
            if row_mask.any():
                ready_codes = {str(inst_levels[ic]) for ic in inst_codes[row_mask].tolist()}
                if ready_codes & elig_day:
                    formation = day
                    break
    if formation is not None:
        rebalance_dates = frozenset(day for day in rebalance_dates if day > formation) | {formation}
    from raqs.data import DelistingSettlementTracker
    from raqs.universe import dataset_clock_context

    exec_region, exec_clock = dataset_clock_context(meta, frame, region=protocol.region)
    delisting_tracker = DelistingSettlementTracker(lifecycle_records, dates, region=exec_region, clock=exec_clock)
    open_boundary = "close" if protocol.execution.price == "next_close" else "open"
    for day in dates:
        for d_code in delisting_tracker.delisted_codes(day, open_boundary):
            ex_map = opening_exclusions.setdefault(day, {})
            if d_code in ex_map:
                if "delisted" not in ex_map[d_code]:
                    ex_map[d_code] = [*ex_map[d_code], "delisted"]
            elif d_code not in eligible_at_open.get(day, set()):
                ex_map[d_code] = ["missing_open_quote", "delisted"]
    from raqs.backtest import uses_cerebro

    use_cerebro = uses_cerebro(protocol, clock)
    # A custom portfolio is asked at each rebalance as the account trades; custom costs at each order it deals.
    portfolio_method = (lambda call: methods.ask(candidate.portfolio.method, call)) if candidate.portfolio.kind == "custom" else None
    costs = (lambda call: methods.ask(protocol.custom_costs.method, {**call, "parameters": protocol.custom_costs.parameters})) if protocol.custom_costs else None
    # Cash slippage by tier (platform design §68): one rule for both backends and the audit.
    from raqs.slippage import slippage_rates

    slippage = slippage_rates(protocol, frame, opening_pool, datasets.metadata(request["dataset"])["source"].get("index")) if protocol.slippage_tiers else None
    if use_cerebro:
        from raqs.cerebro_engine import execute

        native = execute(
            frame,
            signal,
            candidate,
            protocol,
            clock,
            start,
            end,
            opening_pool,
            rebalance_dates,
            group_selection,
            limits,
            portfolio_method,
            costs,
            slippage,
            research_pool=measurement_pool,
            attributes=lifecycle_records,
            region=exec_region,
            effective_clock=exec_clock,
            delisting_tracker=delisting_tracker,
            metadata=meta,
        )
        report, positions, recorder = native["report"], native["positions"], native["recorder"]
    else:
        report, positions, recorder = execute_qlib(
            signal,
            candidate,
            protocol,
            frame,
            start,
            end,
            codes,
            opening_pool,
            eligible_at_open,
            recorder,
            group_selection,
            rebalance_dates,
            portfolio_method,
            costs,
            slippage,
            research_pool=measurement_pool,
            attributes=lifecycle_records,
            region=exec_region,
            effective_clock=exec_clock,
            delisting_tracker=delisting_tracker,
            metadata=meta,
            limits_frame=limits,
        )
    exec_sim_ms = round((time.perf_counter() - t_exec0) * 1000.0, 3)
    stage_timings = {
        "run_t0": run_t0,
        "provider_build_ms": provider_build_ms,
        "qlib_init_ms": qlib_init_ms,
        "feature_eval_ms": feature_eval_ms,
        "model_fit_ms": model_fit_ms,
        "exec_sim_ms": exec_sim_ms,
        "files_written": files_written,
        "provider_cache_enabled": use_provider_cache,
        "provider_cache_hit": bool(prov_cache["cache_hit"]),
        "provider_cache_key": prov_cache["cache_key"],
        "provider_cache_corrupt_detected": bool(prov_cache["corrupt_detected"]),
        "provider_cache_corrupt_reason": prov_cache.get("corrupt_reason"),
        "dataset_sha256": meta.get("sha256"),
        "lineage_revocation_epochs": prov_inputs["lineage_revocation_epochs"],
        "feature_cache_enabled": use_feature_cache,
        "feature_cache_hit": bool(feat_cache["cache_hit"]),
        "feature_cache_key": feat_cache["cache_key"],
        "feature_cache_corrupt_detected": bool(feat_cache["corrupt_detected"]),
        "feature_cache_corrupt_reason": feat_cache.get("corrupt_reason"),
    }
    result = trading_result(
        request,
        job_dir,
        datasets,
        frame,
        pool,
        factors,
        factor_metrics,
        candidate,
        protocol,
        split,
        purpose,
        start,
        end,
        codes,
        expressions,
        training,
        evaluation,
        versions,
        report,
        positions,
        recorder,
        opening_pool,
        eligible_at_open,
        opening_exclusions,
        group_selection,
        rebalance_dates,
        clock,
        use_cerebro,
        limits,
        attributes=lifecycle_records,
        stage_timings=stage_timings,
        price_pivot=shared_price_pivot,
        sanitized_search_meta=(
            _get_sanitized_search_meta() if split == "search" and getattr(protocol, "search_end", None) else None
        ),
    )
    # The study's custom objective terms, scored on the finished run (platform design §53).
    for term in request.get("objective_methods", []):
        daily = [{"date": row["date"], "net_return": finite((row.get("return") or 0) - (row.get("cost") or 0)), "benchmark_return": row.get("bench"), "turnover": row.get("turnover"), "account": row.get("account")} for row in result.get("daily", [])]
        result["metrics"][f"custom:{term['method']}"] = methods.ask(term["method"], {"daily": daily, "metrics": result["metrics"], "parameters": term["parameters"]})
    return result


def execute_qlib(
    signal,
    candidate,
    protocol,
    frame,
    start,
    end,
    codes,
    opening_pool,
    eligible_at_open,
    recorder,
    group_selection,
    rebalance_dates,
    custom=None,
    costs=None,
    slippage=None,
    research_pool=None,
    *,
    attributes=None,
    region: str = "cn",
    effective_clock=None,
    delisting_tracker=None,
    metadata=None,
    limits_frame=None,
):
    from qlib.backtest import backtest

    from raqs.portfolio import build_strategy, build_volume_lookup

    volume_lookup = build_volume_lookup(frame)
    strategy = build_strategy(
        signal,
        candidate,
        protocol,
        eligible_at_open,
        recorder,
        frame,
        opening_pool,
        group_selection,
        rebalance_dates,
        custom,
        delisting_tracker=delisting_tracker,
        metadata=metadata,
        slippage=slippage,
        costs=costs,
        volume_lookup=volume_lookup,
    )
    # Flat slippage is an explicit proportional execution charge. Qlib's impact_cost
    # is participation-squared and must not be mislabeled as flat basis points.
    rate = (protocol.fee_bps + protocol.slippage_bps) / 10000
    from raqs.exchange import build_exchange, build_executor

    exchange = build_exchange(
        candidate,
        protocol,
        opening_pool,
        recorder,
        costs=costs,
        slippage=slippage,
        delisting_tracker=delisting_tracker,
        volume_lookup=volume_lookup,
        frame=frame,
        limits_frame=limits_frame,
        freq="day",
        start_time=start,
        end_time=end,
        codes=codes,
        open_cost=rate,
        close_cost=rate + protocol.sell_tax_bps / 10000,
        min_cost=protocol.min_fee,
        # Route both quadratic and sqrt_adv market impact through PositionBoundedExchange's single
        # authoritative market_impact_rate on actual dealt notional (CX-RA-IMPACT-QLIB).
        impact_cost=0.0,
        limit_threshold=("$limit_buy", "$limit_sell"),
        volume_threshold=("cum", f"$volume * {protocol.execution.volume_participation}"),
        deal_price="open",
    )
    import warnings

    executor = build_executor(delisting_tracker=delisting_tracker, recorder=recorder)
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="Mean of empty slice", category=RuntimeWarning, module=r"qlib\.utils\.index_data")
        portfolio, _ = backtest(
            start_time=start,
            end_time=end,
            strategy=strategy,
            executor=executor,
            benchmark=protocol.benchmark
            or universe_benchmark(
                frame,
                research_pool if research_pool is not None else opening_pool,
                attributes=attributes,
                region=region,
                clock=effective_clock,
            ),
            account=protocol.initial_cash,
            exchange_kwargs={"exchange": exchange},
        )
    report, positions = portfolio["1day"]
    return report, positions, recorder


def _delay_signal(signal: pd.Series, dates: list[str], delay_bars: int, clock) -> pd.Series:
    """Shift a `(instrument, datetime)` signal forward by `delay_bars` trading bars along `dates`
    so execution fills at `t + 1 + delay_bars` rather than `t + 1` (zero look-ahead)."""
    if delay_bars <= 0 or signal.empty:
        return signal
    pos = {day: i for i, day in enumerate(dates)}
    dt_level = signal.index.names.index("datetime")
    new_tuples, new_vals = [], []
    for idx, val in signal.items():
        i = pos.get(key(idx[dt_level], clock=clock))
        if i is None or i + delay_bars >= len(dates):
            continue
        shifted = list(idx)
        shifted[dt_level] = pd.Timestamp(dates[i + delay_bars])
        new_tuples.append(tuple(shifted))
        new_vals.append(val)
    if not new_tuples:
        return signal.iloc[0:0]
    return pd.Series(
        new_vals,
        index=pd.MultiIndex.from_tuples(new_tuples, names=signal.index.names),
        name=signal.name,
    ).sort_index()


def universe_benchmark(frame, pool, *, attributes=None, region=None, clock=None):
    from raqs.universe import equal_weight_returns

    series = equal_weight_returns(frame, pool, attributes=attributes, region=region, clock=clock)
    series.index = pd.to_datetime(series.index)
    return series


def trading_result(
    request,
    job_dir,
    datasets,
    frame,
    pool,
    factors,
    factor_metrics,
    candidate,
    protocol,
    split,
    purpose,
    start,
    end,
    codes,
    expressions,
    training,
    evaluation,
    versions,
    report,
    positions,
    recorder,
    opening_pool,
    eligible_at_open,
    opening_exclusions,
    group_selection,
    rebalance_dates,
    clock,
    use_cerebro,
    limits,
    *,
    attributes=None,
    stage_timings: dict | None = None,
    price_pivot: pd.DataFrame | None = None,
    sanitized_search_meta: dict | None = None,
):
    from raqs.portfolio import audit_risk, unsellable

    orders = recorder.finalize()
    daily = []
    held = []
    for stamp, row in report.iterrows():
        values = {str(k): finite(v) for k, v in row.items()}
        daily.append({"date": key(stamp, clock=clock), **values})
    for stamp, position in positions.items():
        stocks = {
            k: {kk: finite(vv) for kk, vv in v.items() if isinstance(vv, (int, float, np.number))}
            for k, v in position.position.items()
            if isinstance(v, dict)
        }
        held.append({"date": key(stamp, clock=clock), "stocks": stocks})
    net_daily = (report["return"] - report["cost"]).to_numpy()
    nav = report["account"].to_numpy(dtype=float)
    drawdown = nav / np.maximum.accumulate(np.r_[protocol.initial_cash, nav])[1:] - 1
    from raqs.performance import risk_metrics, session_returns

    measured_returns, _ = session_returns(net_daily, [row["date"] for row in daily])
    risk_metrics_result = risk_metrics(measured_returns, protocol.performance)
    metrics = {
        **factor_metrics,
        **risk_metrics_result,
        "net_return": float(nav[-1] / protocol.initial_cash - 1),
        "gross_return": float(np.prod(1 + report["return"].to_numpy()) - 1),
        "max_drawdown": float(drawdown.min()),
        "sharpe": risk_metrics_result["sharpe"],
        "turnover": float(report["turnover"].sum()),
        "total_execution_cost": float(report["total_cost"].iloc[-1]),
        "order_count": len(orders),
        "trading_days": len({row["date"][:10] for row in daily}),
        "account_bars": len(report),
    }
    measured_benchmark, _ = session_returns(report["bench"].to_numpy(), [row["date"] for row in daily])
    active_returns = measured_returns - measured_benchmark
    active_deviation = float(np.std(active_returns, ddof=1)) if len(active_returns) > 1 else 0
    metrics["information_ratio"] = (
        finite(np.mean(active_returns) / active_deviation * np.sqrt(protocol.performance.annualization))
        if active_deviation
        else None
    )
    t_chart0 = time.perf_counter()
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    fig, axes = plt.subplots(2, 1, figsize=(9, 5), sharex=True)
    axes[0].plot(report.index, nav / protocol.initial_cash)
    axes[0].set_ylabel("Net equity / initial cash")
    axes[1].fill_between(report.index, drawdown, 0, alpha=0.5)
    axes[1].set_ylabel("Drawdown")
    fig.subplots_adjust(left=0.11, right=0.97, top=0.95, bottom=0.14, hspace=0.14)
    fig.savefig(job_dir / "equity.png", dpi=110)
    plt.close(fig)
    chart_ms = round((time.perf_counter() - t_chart0) * 1000.0, 3)
    dataset_meta = datasets.metadata(request["dataset"])
    from raqs.allocation import standard_target_weight
    from raqs.universe import dataset_clock_context

    exec_region, exec_clock = dataset_clock_context(dataset_meta, frame, region=protocol.region)
    source = dataset_meta["source"]
    receipt_attributes = dataset_meta.get("attributes")
    if split == "search" and getattr(protocol, "search_end", None):
        if sanitized_search_meta is not None:
            filtered_b_meta = sanitized_search_meta
        else:
            from raqs.evidence import sanitize_dataset_metadata_for_cutoff

            same_cut = str(protocol.search_end) == str(end)
            filtered_b_meta, _, _ = sanitize_dataset_metadata_for_cutoff(
                datasets,
                request["dataset"],
                str(protocol.search_end),
                region=exec_region,
                clock=exec_clock,
                require_nonempty=False,
                visible_instruments_hint=codes if same_cut else None,
                visible_rows_hint=len(frame) if same_cut else None,
            )
        source = filtered_b_meta["source"]
        receipt_attributes = filtered_b_meta.get("attributes")

    from bisect import bisect_right

    holding_attributes = []
    compact_holding_attrs = "panel_ref" in factors and sum(len(row["stocks"]) for row in held) > 5_000
    if compact_holding_attrs and "industry" not in pool.columns:
        holding_attributes = [
            {"date": row["date"], "instrument": code, "industry": None}
            for row in held
            for code in row["stocks"]
        ]
    else:
        held_codes = {code for row in held for code in row["stocks"]}
        exact_pool_attrs: dict[tuple[str, pd.Timestamp], tuple] = {}
        by_code_pool: dict[str, tuple[list[pd.Timestamp], list[tuple]]] = {}
        if len(pool) and held_codes:
            inst_lvl = pool.index.get_level_values(0)
            sub_mask = inst_lvl.isin(held_codes)
            if bool(sub_mask.any()):
                sub_pool = pool.loc[sub_mask]
                s_insts = sub_pool.index.get_level_values(0).tolist()
                s_dts = sub_pool.index.get_level_values(1).tolist()
                s_inds = (
                    sub_pool["industry"].tolist()
                    if "industry" in sub_pool.columns
                    else [None] * len(s_insts)
                )
                if not compact_holding_attrs and "attribute_versions" in sub_pool.columns:
                    raw_av_sub = sorted(c for c in sub_pool.columns if c.startswith("__av__"))
                    if raw_av_sub:
                        av_decode_cache: dict[str, dict] = {}
                        col_lists = [(c[6:], sub_pool[c].tolist()) for c in raw_av_sub]
                        s_vers = []
                        for idx_r in range(len(s_insts)):
                            av_d: dict = {}
                            for fname_av, clist in col_lists:
                                raw_s = clist[idx_r]
                                if isinstance(raw_s, str):
                                    parsed_s = av_decode_cache.get(raw_s)
                                    if parsed_s is None:
                                        parsed_s = json.loads(raw_s)
                                        av_decode_cache[raw_s] = parsed_s
                                    av_d[fname_av] = parsed_s
                            s_vers.append(av_d)
                    else:
                        s_vers = sub_pool["attribute_versions"].tolist()
                else:
                    s_vers = [None] * len(s_insts)
                grouped_rows: dict[str, list[tuple[pd.Timestamp, tuple]]] = {}
                for code_i, dt_i, ind_i, ver_i in zip(s_insts, s_dts, s_inds, s_vers):
                    av = ver_i if isinstance(ver_i, dict) else None
                    val_pair = (ind_i, av)
                    exact_pool_attrs[(code_i, dt_i)] = val_pair
                    grouped_rows.setdefault(code_i, []).append((dt_i, val_pair))
                for code_i, items in grouped_rows.items():
                    items.sort(key=lambda item: item[0])
                    by_code_pool[code_i] = ([it[0] for it in items], [it[1] for it in items])

        for row in held:
            stamp = pd.Timestamp(row["date"])
            for code in row["stocks"]:
                industry, attr_ver = None, None
                found = exact_pool_attrs.get((code, stamp))
                if found is not None:
                    industry, attr_ver = found
                elif code in by_code_pool:
                    dts_list, vals_list = by_code_pool[code]
                    pos = bisect_right(dts_list, stamp) - 1
                    if pos >= 0:
                        industry, attr_ver = vals_list[pos]
                entry = {
                    "date": row["date"],
                    "instrument": code,
                    "industry": None if industry is None or pd.isna(industry) else str(industry),
                }
                if not compact_holding_attrs:
                    entry["attribute_versions"] = attr_ver
                holding_attributes.append(entry)
    composition = composition_summary(factors.get("composition_weights", []), candidate.composition)
    t_audit0 = time.perf_counter()
    risk_audit = audit_risk(
        positions,
        frame,
        protocol,
        candidate,
        eligible_at_open,
        opening_exclusions,
        rebalance_dates,
        unsellable(frame, limits, recorder.orders, "close" if protocol.execution.price == "next_close" else "open"),
        attributes=attributes,
        region=exec_region,
        clock=exec_clock,
        price_pivot=price_pivot,
    )
    from raqs.panel_sidecar import panel_sidecar_threshold, write_execution_universe_sidecar

    exec_universe_snapshots = [
        {
            "date": row["date"],
            "information_boundary": decision_time(
                row["date"],
                exec_region,
                "close" if protocol.execution.price == "next_close" else "open",
                exec_clock,
            ).isoformat(),
            "eligible": sorted(eligible_at_open.get(row["date"], set())),
            "excluded": opening_exclusions.get(row["date"], {}),
        }
        for row in daily
    ]
    eu_total_rows = sum(len(s["eligible"]) + len(s["excluded"]) for s in exec_universe_snapshots)
    if eu_total_rows > panel_sidecar_threshold():
        eu_payload = write_execution_universe_sidecar(
            exec_universe_snapshots,
            Path(request["data_root"]) / "artifacts" / "panels",
        )
    else:
        eu_payload = {"execution_universe": exec_universe_snapshots}

    result = {
        "engine": {
            "name": "cerebro" if use_cerebro else "qlib",
            "version": version("backtrader") if use_cerebro else versions["qlib"],
        },
        "purpose": purpose,
        **({"group_selection": group_selection.model_dump()} if group_selection else {}),
        "factors": factors,
        **({"composition": composition} if composition else {}),
        "metrics": metrics,
        "units": {
            "turnover": "sum over account bars of (buy notional + sell notional) / previous bar account equity; first denominator is initial cash; not divided by two and not annualized",
            "gross_return": "compounded gross bar returns of the costed account, not a separately run zero-cost strategy",
            "total_execution_cost": "account currency; accumulated fees, slippage charges and sell tax under the declared execution model",
        },
        "daily": daily,
        "orders": orders,
        "execution_orders": recorder.orders,
        "delisting_settlements": list(getattr(recorder, "delisting_settlements", [])),
        "allocation_decisions": recorder.decisions,
        "positions": held,
        "holding_attributes": holding_attributes,
        "candidate": candidate.model_dump(),
        "compiled_expressions": expressions,
        "protocol": protocol.model_dump(),
        "dataset": request["dataset"],
        "source": source,
        "attributes": receipt_attributes,
        "split": split,
        "training": training,
        "factor_evaluation": evaluation,
        "risk_audit": risk_audit,
        **eu_payload,
        "versions": versions,
        "execution": {
            "signal": "prior close",
            "fill": protocol.execution.price,
            "long_only": True,
            "volume_cap": protocol.execution.volume_participation,
            "price_slippage_bps": protocol.execution.price_slippage_bps,
            "clock": clock.model_dump(),
            "schedule": protocol.rebalance_schedule.model_dump()
            if protocol.rebalance_schedule
            else candidate.rebalance.model_dump()
            if candidate.rebalance
            else {"unit": "bar", "every": candidate.rebalance_every},
            "rebalance_dates": sorted(rebalance_dates),
            "fee_bps": protocol.fee_bps,
            "slippage_bps": protocol.slippage_bps,
            "min_fee": protocol.min_fee,
            "flat_execution_charge_bps": protocol.fee_bps + protocol.slippage_bps,
            "minimum_fee_basis": "commission",
            # The flat charge is for names no tier covers; a tier's names pay the fee plus its rate (§68).
            **({"slippage_tiers": [tier.model_dump(mode="json") for tier in protocol.slippage_tiers]} if protocol.slippage_tiers else {}),
            "impact_cost": protocol.execution.impact_cost,
            "impact_model": protocol.execution.impact_model,
            "impact_calibration": protocol.execution.impact_calibration,
            "execution_delay_bars": protocol.execution.execution_delay_bars,
            "sell_tax": protocol.sell_tax,
            "sell_tax_bps": protocol.sell_tax_bps,
            "sell_tax_description": describe_sell_tax(protocol.sell_tax, protocol.sell_tax_bps),
            "price_limits": {"rule": protocol.price_limits, "threshold": protocol.limit_threshold if protocol.price_limits == "flat" else None, "judged_at": "the fill price against the previous session's close"},
            "settlement": "T+1" if protocol.region == "cn" else "T+0",
            "trade_unit": protocol.trade_unit,
            "per_name_target_weight": standard_target_weight(candidate, protocol)
            if purpose == "backtest" and candidate.portfolio.kind == "top_k"
            else None,
            "allocation": "Independent equal-weight quantile account; daily group size and target quantities are recorded"
            if purpose == "group"
            else "Absolute capped Top-K weights; sparse signals leave cash; Qlib orders and fills"
            if candidate.portfolio.kind == "top_k"
            else "CVXPY optimized long-only targets; declared constraints, native Qlib sizing and fills; failures retain inventory and are not valid search winners",
            "routing_limits": "Read actual Position after preceding native fills; cap upper weights, sector exposure, investment and turnover using native cost/liquidity/lot previews. Final lower bounds and forecast conditions remain audited. Never synthesize blocked exits.",
            "order_priority": "Sells before buys; buys follow the strategy target order, with stable symbol tie resolution",
            "eligibility": "Close-time research universe, rechecked at the regional open on scheduled rebalances; boundary is not an observed intraday fill timestamp",
        },
        "benchmark": {
            "requested": protocol.benchmark,
            "effective": protocol.benchmark or UNIVERSE_BENCHMARK,
            "basis": "explicit" if protocol.benchmark else "equal_weight_eligible_universe",
        },
        "limitations": [
            "No order-book queue or spread replay",
            "No independently supplied short-borrow model",
            "max_weight is enforced at rebalancing opens; between-rebalance price drift and blocked exits are reported separately, not a continuous intraday guarantee",
            *(
                []
                if protocol.benchmark
                else ["No benchmark instrument named; the benchmark is the equal-weight return of the names eligible each bar, close to close"]
            ),
            *source.get("limitations", []),
        ],
        "chart": str((job_dir / "equity.png").relative_to(Path(request["data_root"]))),
        "chart_sha256": hashlib.sha256((job_dir / "equity.png").read_bytes()).hexdigest(),
    }
    if candidate.portfolio.kind != "top_k" or protocol.portfolio_constraints is not None:
        from raqs.allocation import audit_allocations

        allocation_audit = audit_allocations(
            result,
            frame,
            opening_pool,
            attributes=attributes,
            region=exec_region,
            clock=exec_clock,
        )
        result["allocation_audit"] = allocation_audit
        result["risk_audit"].update(portfolio_compliant=allocation_audit["compliant"])
        result["risk_audit"]["compliant"] &= allocation_audit["compliant"]
        # An allocation rule the optimizer could not meet is the strategy's own, never forced by the market.
        result["risk_audit"]["breaches"].extend({**breach, "forced": False} for breach in allocation_audit["breaches"])
        held_note = held_against_target(result, allocation_audit)
        if held_note:
            result["limitations"].append(held_note)
    from raqs.allocation import C3_PORTFOLIO_KINDS

    uses_c3_risk_or_port = (
        candidate.portfolio.covariance == "structural_multifactor"
        or candidate.portfolio.kind in C3_PORTFOLIO_KINDS
    )
    if uses_c3_risk_or_port:
        opt_decisions = [
            d.get("optimization")
            for d in recorder.decisions
            if isinstance(d.get("optimization"), dict)
            and d["optimization"].get("status") in ("optimal", "answered")
        ]
        last_opt = opt_decisions[-1] if opt_decisions else {}
        risk_meta = last_opt.get("risk") if isinstance(last_opt.get("risk"), dict) else {}
        any_pit_degraded = any(
            bool((d.get("risk") or {}).get("pit_degraded", False))
            for d in opt_decisions
            if isinstance(d.get("risk"), dict)
        )
        all_omitted_styles = sorted(
            {
                str(style)
                for d in opt_decisions
                if isinstance(d.get("risk"), dict)
                for style in (d["risk"].get("omitted_styles") or ())
            }
        )
        result["risk_model_summary"] = {
            "kind": risk_meta.get("kind") or candidate.portfolio.covariance,
            "active_factors": list(risk_meta.get("active_factors") or ()),
            "omitted_styles": all_omitted_styles or list(risk_meta.get("omitted_styles") or ()),
            "pit_degraded": any_pit_degraded or bool(risk_meta.get("pit_degraded", False)),
            "era_applied": bool(risk_meta.get("era_applied", False)),
            "vra_factor": risk_meta.get("vra_factor"),
            "vra_specific": risk_meta.get("vra_specific"),
            **(
                {"era_bias_ratios": list(risk_meta["era_bias_ratios"])}
                if risk_meta.get("era_bias_ratios") is not None
                else {}
            ),
            **({"industry_status": risk_meta["industry_status"]} if risk_meta.get("industry_status") else {}),
            **({"liquidity_basis": risk_meta["liquidity_basis"]} if risk_meta.get("liquidity_basis") else {}),
        }
        result["portfolio_method_summary"] = {
            "kind": candidate.portfolio.kind,
            **({"enb": float(last_opt["effective_bets"])} if last_opt.get("effective_bets") is not None else {}),
            **({"max_rc_gap": float(last_opt["max_rc_gap"])} if last_opt.get("max_rc_gap") is not None else {}),
            **({"mpo_horizon": int(last_opt["mpo_horizon"])} if last_opt.get("mpo_horizon") is not None else {}),
            **({"impact_cone_mode": str(last_opt["impact_cone_mode"])} if last_opt.get("impact_cone_mode") else {}),
            **(
                {"projection_l1_shift": float(last_opt["projection_l1_shift"])}
                if last_opt.get("projection_l1_shift") is not None
                else {}
            ),
            **({"bl_confidence": float(last_opt["bl_confidence"])} if last_opt.get("bl_confidence") is not None else {}),
            **({"robust_kappa": float(candidate.portfolio.robust_kappa)} if candidate.portfolio.kind == "robust_mvo" else {}),
        }
    audit_ms = round((time.perf_counter() - t_audit0) * 1000.0, 3)
    if stage_timings is not None:
        solver_times = list(getattr(recorder, "solver_timings", ()))
        solver_telemetry = (
            {
                "solver_calls": len(solver_times),
                "solver_ms_total": round(float(sum(solver_times)), 3),
                "solver_ms_max": round(float(max(solver_times)), 3),
                "solver_ms_mean": round(float(sum(solver_times) / len(solver_times)), 3),
            }
            if solver_times
            else {}
        )
        result["telemetry"] = {
            "provider_build_ms": stage_timings["provider_build_ms"],
            "qlib_init_ms": stage_timings["qlib_init_ms"],
            "feature_eval_ms": stage_timings["feature_eval_ms"],
            "model_fit_ms": stage_timings["model_fit_ms"],
            "exec_sim_ms": stage_timings["exec_sim_ms"],
            "audit_ms": audit_ms,
            "chart_ms": chart_ms,
            **solver_telemetry,
            "total_ms": round((time.perf_counter() - stage_timings["run_t0"]) * 1000.0, 3),
            "peak_rss_mb": _peak_rss_mb(),
            "files_written": int(stage_timings["files_written"]) + 1,
            "provider_cache_enabled": bool(stage_timings.get("provider_cache_enabled", False)),
            "provider_cache_hit": bool(stage_timings.get("provider_cache_hit", False)),
            "provider_cache_key": stage_timings.get("provider_cache_key"),
            "provider_cache_corrupt_detected": bool(stage_timings.get("provider_cache_corrupt_detected", False)),
            **({"provider_cache_corrupt_reason": stage_timings["provider_cache_corrupt_reason"]} if stage_timings.get("provider_cache_corrupt_reason") else {}),
            **({"dataset_sha256": stage_timings["dataset_sha256"]} if stage_timings.get("dataset_sha256") is not None else {}),
            **({"lineage_revocation_epochs": stage_timings["lineage_revocation_epochs"]} if stage_timings.get("lineage_revocation_epochs") is not None else {}),
            "feature_cache_enabled": bool(stage_timings.get("feature_cache_enabled", False)),
            "feature_cache_hit": bool(stage_timings.get("feature_cache_hit", False)),
            "feature_cache_key": stage_timings.get("feature_cache_key"),
            "feature_cache_corrupt_detected": bool(stage_timings.get("feature_cache_corrupt_detected", False)),
            **({"feature_cache_corrupt_reason": stage_timings["feature_cache_corrupt_reason"]} if stage_timings.get("feature_cache_corrupt_reason") else {}),
        }
    return result


def held_against_target(result, allocation_audit):
    """With limits relative to the benchmark (§64), what the book held after fills against what the optimizer targeted:
    on the SSE 50 with 1,000,000 of cash and 50 names, whole lots and the cost reserve left it 84% invested against 92%
    targeted, and its realized tracking error ran 1.6 times the ex-ante limit (1.3 times with 50,000,000)."""
    from raqs.allocation import relative_to_benchmark

    candidate, protocol = Candidate.model_validate(result["candidate"]), Protocol.model_validate(result["protocol"])
    # Read from each side, not their merge: bounds that conflict are the audit's to report, never this note's to fail on.
    if not any(bounds is not None and relative_to_benchmark(bounds) for bounds in (candidate.portfolio, protocol.portfolio_constraints)):
        return None
    targets = [row["optimization"]["investment"] for row in result.get("allocation_decisions", []) if (row.get("optimization") or {}).get("status") in ("optimal", "answered") and "investment" in row["optimization"]]
    held = [row["investment"] for row in allocation_audit["observations"] if row.get("optimizer_status") in ("optimal", "answered")]
    if not targets or not held:
        return None
    target, actual = sum(targets) / len(targets), sum(held) / len(held)
    if target - actual < 0.02:
        return None
    return (
        f"Benchmark limits hold the optimizer's targets ex ante. After whole lots and the cost reserve the book held {actual:.0%} of equity on average "
        f"against {target:.0%} targeted, so its realized tracking error and beta are not those limits; a larger account or fewer names brings it closer."
    )


def main():
    path = Path(sys.argv[1]).resolve()
    request = json.loads(path.read_text())
    try:
        result = run(request, path.parent)
        # Emit exact canonical JSON plus a tiny top-level byte-offset index so backtest.py can
        # splice small post-run keys (e.g. internal_reconciliation, source_run) in O(N) memcpy
        # without re-serializing multi-megabyte unchanged fields (orders, positions, daily, factors).
        parts: list[bytes] = [b"{"]
        layout: dict[str, list[int]] = {}
        offset = 1
        for idx, (key, val) in enumerate(sorted(result.items())):
            if idx:
                parts.append(b",")
                offset += 1
            entry_bytes = f"{canonical(key)}:{canonical(val)}".encode("utf-8")
            start = offset
            offset += len(entry_bytes)
            layout[key] = [start, offset]
            parts.append(entry_bytes)
        parts.append(b"}")
        (path.parent / "result.json").write_bytes(b"".join(parts))
        (path.parent / "result.layout.json").write_text(canonical(layout), encoding="utf-8")
    except Exception as error:
        (path.parent / "error.json").write_text(
            canonical({"code": getattr(error, "code", type(error).__name__), "detail": str(error)[:1500]})
        )
        raise
    finally:
        # The Qlib provider written for this run (about a thousand files per run) is read only while it runs; left in
        # place it filled workspaces, and every copy of one, with millions of files.
        import shutil

        shutil.rmtree(path.parent / "provider", ignore_errors=True)


if __name__ == "__main__":
    main()

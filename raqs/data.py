"""Versioned market snapshots and page-addressed reports; no implicit live reads."""

from __future__ import annotations

import copy
import functools
import hashlib
import json
from pathlib import Path

import numpy as np
import pandas as pd

from raqs.contracts import MarketClock, Refusal, canonical, digest

PRICE_FIELDS = ("open", "high", "low", "close", "volume")
_ARROW_POOL_CONFIGURED = False


def _ensure_arrow_system_pool() -> None:
    """Use the OS system allocator for PyArrow on macOS when unset, preventing mimalloc multi-GB arena retention."""
    global _ARROW_POOL_CONFIGURED
    if _ARROW_POOL_CONFIGURED:
        return
    _ARROW_POOL_CONFIGURED = True
    import os
    import sys

    if sys.platform == "darwin" and not os.environ.get("ARROW_DEFAULT_MEMORY_POOL"):
        try:
            import pyarrow as pa

            pa.set_memory_pool(pa.system_memory_pool())
        except Exception:
            pass


def _sha256_file(path: Path, chunk_size: int = 4 * 1024 * 1024) -> str:
    """Streaming SHA-256 hex digest of a file without reading multi-hundred-MB payloads into RAM."""
    hasher = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(chunk_size)
            if not chunk:
                break
            hasher.update(chunk)
    return hasher.hexdigest()


def _iter_json_array_batches(
    path: Path,
    *,
    batch_size: int = 65_536,
    read_chars: int = 4 * 1024 * 1024,
):
    """Stream top-level JSON array items from `path` in bounded batches using stdlib `JSONDecoder.raw_decode`.

    Eliminates multi-GB Python `list[dict]` peak RSS spikes when materializing Parquet caches from
    large `attributes.json` snapshots (RAQS-PERF-ARCH-01).
    """
    decoder = json.JSONDecoder()
    with path.open("r", encoding="utf-8") as fh:
        buf = ""
        pos = 0
        eof = False

        def _fill() -> bool:
            nonlocal buf, pos, eof
            if eof:
                return False
            if pos > 0:
                buf = buf[pos:]
                pos = 0
            chunk = fh.read(read_chars)
            if not chunk:
                eof = True
                return False
            buf += chunk
            return True

        def _skip_ws() -> None:
            nonlocal pos
            while True:
                n = len(buf)
                while pos < n and buf[pos] in " \t\r\n":
                    pos += 1
                if pos < n:
                    return
                if not _fill():
                    return

        _skip_ws()
        if pos >= len(buf) or buf[pos] != "[":
            raise ValueError(f"{path} must contain a JSON array")
        pos += 1
        _skip_ws()
        if pos < len(buf) and buf[pos] == "]":
            return

        batch: list[dict] = []
        while True:
            _skip_ws()
            while True:
                try:
                    obj, next_pos = decoder.raw_decode(buf, pos)
                    pos = next_pos
                    break
                except json.JSONDecodeError:
                    if not _fill():
                        raise
            batch.append(obj)
            if len(batch) >= batch_size:
                yield batch
                batch = []
            _skip_ws()
            if pos >= len(buf):
                if not _fill():
                    raise ValueError(f"Unterminated JSON array in {path}")
                _skip_ws()
            ch = buf[pos]
            if ch == ",":
                pos += 1
                continue
            if ch == "]":
                pos += 1
                break
            raise ValueError(f"Unexpected token {ch!r} while streaming {path}")
        if batch:
            yield batch


def pit_records_from_table(tbl) -> list[dict]:
    """Decode a columnar `pit_attributes_table()` PyArrow Table into exact `pit_attributes()` dict rows."""
    n = int(tbl.num_rows)
    if n == 0:
        return []
    cols = tbl.to_pydict()
    insts = cols["instrument"]
    fields = cols["field"]
    effs = cols["effective_at"]
    avails = cols["available_at"]
    val_jsons = cols["value_json"]
    core_set = {"instrument", "field", "effective_at", "available_at", "value_json"}
    opt_cols = [c for c in tbl.schema.names if c not in core_set]
    opt_lists = [(oc, cols[oc]) for oc in opt_cols]

    val_cache: dict[str, object] = {
        "null": None,
        "true": True,
        "false": False,
    }
    loads = json.loads

    def _decode_val(vj: str):
        cached = val_cache.get(vj)
        if cached is not None or vj == "null":
            return cached
        parsed = loads(vj)
        if isinstance(parsed, str) and len(val_cache) < 4096:
            val_cache[vj] = parsed
        return parsed

    out: list[dict] = []
    if not opt_lists:
        for i in range(n):
            out.append(
                {
                    "instrument": insts[i],
                    "field": fields[i],
                    "effective_at": effs[i],
                    "available_at": avails[i],
                    "value": _decode_val(val_jsons[i]),
                }
            )
    else:
        for i in range(n):
            rec = {
                "instrument": insts[i],
                "field": fields[i],
                "effective_at": effs[i],
                "available_at": avails[i],
                "value": _decode_val(val_jsons[i]),
            }
            for oc, ol in opt_lists:
                ov = ol[i]
                if ov is not None:
                    rec[oc] = ov
            out.append(rec)
    return out


def derived_source_id(source: dict | None) -> str | None:
    """Single source of truth for a dataset's derivation parent across custom fields and resampled bars."""
    if not isinstance(source, dict):
        return None
    derived = source.get("derived")
    if isinstance(derived, dict) and derived.get("from"):
        return str(derived["from"])
    if source.get("derived_from"):
        return str(source["derived_from"])
    return None


TRADABILITY_BASIS = "Stored tradable state as known at each session close; explicit False carries forward until a newer known version. It does not establish a suspension or lifecycle cause, or replace the source's explicit suspension observations."


def untradable_sessions(attributes, calendar, clock=None, *, region: str = "cn") -> dict[str, set[str]]:
    """Explicit known nontradable states, using the same bitemporal version rule as universe selection."""
    from raqs.universe import _order_bitemporal_events, apply_version, decision_time, timestamp

    events = _order_bitemporal_events(row for row in attributes if row["field"] == "tradable")
    found, known, cursor = {}, {}, 0
    for day in sorted(calendar):
        moment = timestamp(decision_time(day, region, "close", clock).isoformat())
        while cursor < len(events) and max(events[cursor]["effective_at"], events[cursor]["available_at"]) <= moment:
            apply_version(known, events[cursor])
            cursor += 1
        for code, fields in known.items():
            if fields["tradable"]["value"] is False:
                found.setdefault(code, set()).add(day)
    return found


def delisted_sessions(attributes, calendar, *, region: str = "cn", boundary: str = "close", clock=None) -> dict[str, dict]:
    """Causal, prefix-invariant point-in-time delisting and settlement timeline by instrument (CX-RA-19).

    Strictly separates:
      - `first_delisted_date`: first calendar session where `delisted=True` is visible at `(day, boundary)`;
      - `delist_day_liquidation_price`: liquidation price ONLY if already visible on `first_delisted_date`
        (never retroactively backfilled from a later announcement date);
      - `settlement_events`: chronological list of `{date, price, effective_at, available_at}` recorded on
        the exact session each liquidation price or later revision first becomes visible.
    Truncating `calendar` at any earlier date produces an identical prefix for every date `<= cutoff`.
    """
    from raqs.universe import _order_bitemporal_events, apply_version, decision_time, timestamp

    events = _order_bitemporal_events(row for row in attributes if row["field"] in {"delisted", "liquidation_price"})
    if not events:
        return {}
    found: dict[str, dict] = {}
    last_liq_version: dict[str, tuple[str, str, float]] = {}
    known, cursor = {}, 0
    for day in sorted(calendar):
        moment = timestamp(decision_time(day, region, boundary, clock).isoformat())
        while cursor < len(events) and max(events[cursor]["effective_at"], events[cursor]["available_at"]) <= moment:
            apply_version(known, events[cursor])
            cursor += 1
        for code, fields in known.items():
            if fields.get("delisted", {}).get("value") is not True:
                continue
            liq_row = fields.get("liquidation_price")
            liq_val = None if (liq_row is None or liq_row.get("value") is None) else float(liq_row["value"])
            is_first = code not in found
            if is_first:
                found[code] = {
                    "first_delisted_date": day,
                    "delist_day_liquidation_price": liq_val,
                    "settlement_events": [],
                    "dates": [],
                }
            entry = found[code]
            entry["dates"].append(day)
            if liq_row is not None and liq_val is not None:
                ver_key = (liq_row["effective_at"], liq_row["available_at"], liq_val)
                if last_liq_version.get(code) != ver_key:
                    last_liq_version[code] = ver_key
                    entry["settlement_events"].append(
                        {
                            "date": day,
                            "price": liq_val,
                            "effective_at": liq_row["effective_at"],
                            "available_at": liq_row["available_at"],
                        }
                    )
    return found


class DelistingSettlementTracker:
    """Single authoritative causal tracker for point-in-time delisting settlements and late revisions across
    Qlib, Cerebro, equal_weight_returns, and audit.py (CX-RA-19 P0-2 / R2-B).

    Precomputes open-boundary and close-boundary causal timelines via `delisted_sessions(...)` so every
    liquidation price (including explicit 0.0) and subsequent revision settles ONLY on the exact session and
    boundary where it first becomes visible, never double-settling between open and close on the same day.
    """

    def __init__(self, attributes, calendar, *, region: str = "cn", clock=None):
        from raqs.universe import dataset_clock_context

        clock_dict = clock.model_dump(mode="json") if hasattr(clock, "model_dump") else clock
        clock_meta = {"source": {"clock": clock_dict}} if isinstance(clock_dict, dict) and clock_dict else None
        resolved_region, resolved_clock = dataset_clock_context(clock_meta, region=region)
        effective_clock = (
            clock
            if (clock is not None and not isinstance(clock, dict) and not hasattr(clock, "model_dump"))
            else resolved_clock
        )
        self.region = resolved_region
        self.clock = effective_clock
        self.calendar = sorted(calendar)
        self._by_boundary: dict[str, dict[str, dict]] = {}
        self._events_by_day: dict[str, dict[str, list[tuple[str, dict]]]] = {"open": {}, "close": {}}
        self._delisted_on_day: dict[str, dict[str, set[str]]] = {"open": {}, "close": {}}
        if attributes:
            for boundary in ("open", "close"):
                info_map = delisted_sessions(
                    attributes,
                    self.calendar,
                    region=resolved_region,
                    boundary=boundary,
                    clock=effective_clock,
                )
                self._by_boundary[boundary] = info_map
                for code, info in info_map.items():
                    for day in info["dates"]:
                        self._delisted_on_day[boundary].setdefault(day, set()).add(code)
                    for ev in info["settlement_events"]:
                        self._events_by_day[boundary].setdefault(ev["date"], []).append((code, ev))
        self._applied_versions: dict[str, tuple[str, str, float]] = {}
        self._settled_holdings: dict[str, dict] = {}

    def is_delisted(self, day: str, code: str, boundary: str = "close") -> bool:
        return code in self._delisted_on_day.get(boundary, {}).get(day, ())

    def delisted_codes(self, day: str, boundary: str = "close") -> set[str]:
        return set(self._delisted_on_day.get(boundary, {}).get(day, ()))

    def due_settlements(
        self,
        day: str,
        boundary: str,
        held_shares: dict[str, float],
        *,
        last_marks: dict[str, float] | None = None,
    ) -> list[dict]:
        """Return causal settlement actions due at `(day, boundary)` for currently held or previously settled positions."""
        actions: list[dict] = []
        for code, ev in self._events_by_day.get(boundary, {}).get(day, ()):
            price = float(ev["price"])
            ver_key = (ev["effective_at"], ev["available_at"], price)
            if self._applied_versions.get(code) == ver_key:
                continue
            shares = float(held_shares.get(code, 0.0))
            if shares > 1e-12:
                proceeds = shares * price
                prior_mark = (last_marks or {}).get(code)
                self._applied_versions[code] = ver_key
                self._settled_holdings[code] = {
                    "shares": shares,
                    "last_price": price,
                    "settled_date": day,
                }
                actions.append(
                    {
                        "event_type": "delisting_settlement",
                        "date": day,
                        "boundary": boundary,
                        "instrument": code,
                        "shares": shares,
                        "liquidation_price": price,
                        "previous_price": None,
                        "prior_mark": float(prior_mark)
                        if prior_mark is not None and np.isfinite(prior_mark)
                        else None,
                        "proceeds": proceeds,
                        "cash_delta": proceeds,
                        "effective_at": ev["effective_at"],
                        "available_at": ev["available_at"],
                    }
                )
            elif code in self._settled_holdings:
                prev = self._settled_holdings[code]
                settled_shares = float(prev["shares"])
                prev_price = float(prev["last_price"])
                delta = settled_shares * (price - prev_price)
                self._applied_versions[code] = ver_key
                prev["last_price"] = price
                actions.append(
                    {
                        "event_type": "delisting_settlement_revision",
                        "date": day,
                        "boundary": boundary,
                        "instrument": code,
                        "shares": settled_shares,
                        "liquidation_price": price,
                        "previous_price": prev_price,
                        "prior_mark": prev_price,
                        "proceeds": settled_shares * price,
                        "cash_delta": delta,
                        "effective_at": ev["effective_at"],
                        "available_at": ev["available_at"],
                    }
                )
            else:
                self._applied_versions[code] = ver_key
        return actions


def apply_qlib_delisting_settlements(
    tracker: DelistingSettlementTracker | None,
    day: str,
    boundary: str,
    position,
    recorder=None,
) -> list[dict]:
    """Apply causal delisting settlements/revisions atomically to a Qlib Position."""
    if tracker is None or position is None:
        return []
    held_shares = {
        code: float(amount)
        for code, amount in position.get_stock_amount_dict().items()
        if float(amount) > 1e-12
    }
    last_marks = {
        code: float(position.get_stock_price(code))
        for code in held_shares
        if position.get_stock_price(code) is not None
    }
    actions = tracker.due_settlements(day, boundary, held_shares, last_marks=last_marks)
    for action in actions:
        code = action["instrument"]
        if action["event_type"] == "delisting_settlement":
            position.position["cash"] = float(position.position["cash"]) + float(action["cash_delta"])
            if code in position.position:
                position._del_stock(code)
        elif action["event_type"] == "delisting_settlement_revision":
            position.position["cash"] = float(position.position["cash"]) + float(action["cash_delta"])
        if recorder is not None:
            recorder.delisting_settlements.append(action)
    return actions


# What each attribute a snapshot keeps says, for the record learning reads (platform design §71.1).
ATTRIBUTE_MEANINGS = {
    "tradable": "stored trading eligibility as known then, not an independently verified suspension cause",
    "st": "whether each stock was under special treatment (ST) each session",
    "member": "point-in-time membership of the snapshot's index",
    "industry": "each stock's industry (the current classification)",
    "market_cap": "float market cap each session",
    "delisted": "point-in-time delisting lifecycle status terminating forward price carry after the delisting session",
    "liquidation_price": "point-in-time terminal settlement or liquidation price recorded for a delisted instrument",
}

class Datasets:
    def __init__(self, root: Path):
        import threading

        self.root = Path(root) / "datasets"
        self.root.mkdir(parents=True, exist_ok=True)
        # Bounded fail-closed SHA-256 + revocation-epoch-keyed in-process caches (always verify disk SHA-256 first).
        self._cache_lock = threading.Lock()
        self._frame_cache: dict[tuple[str, str, str, str, int], pd.DataFrame] = {}
        self._frame_through_cache: dict[tuple[str, str, str, str, int, str], pd.DataFrame] = {}
        self._attr_subset_cache: dict[tuple[str, str, str, str, str, int], list[dict]] = {}
        self._pit_attr_cache: dict[tuple[str, str, str, str, int], list[dict]] = {}

    @staticmethod
    def _freeze_frame_readonly(frame: pd.DataFrame) -> pd.DataFrame:
        """Mark writable NumPy backing buffers read-only so `_readonly=True` callers cannot mutate cached frames."""
        for col in frame.columns:
            try:
                arr = frame[col].to_numpy(copy=False)
                if isinstance(arr, np.ndarray) and arr.flags.writeable:
                    arr.setflags(write=False)
            except (ValueError, TypeError, AttributeError):
                pass
        return frame

    @staticmethod
    def _clone_attr_records(records: list[dict]) -> list[dict]:
        """Return deep mutation-safe copies of cached attribute records (including nested lists/dicts: W3-RQ9-P2-03)."""
        import copy

        _PRIMITIVE_TYPES = (str, int, float, bool, type(None))
        return [
            {
                k: (v if type(v) in _PRIMITIVE_TYPES else copy.deepcopy(v))
                for k, v in r.items()
            }
            for r in records
        ]

    @staticmethod
    def _readonly_frame_view(frame: pd.DataFrame) -> pd.DataFrame:
        """Zero-copy view over frozen read-only column buffers with an isolated deep-copied attrs dict (W3-RQ9-P2-03)."""
        import copy

        view = frame.copy(deep=False)
        view.attrs = copy.deepcopy(frame.attrs)
        return view

    def register(
        self, frame: pd.DataFrame, source: dict, *, attributes=None, attributes_source=None, clock=None
    ) -> dict:
        frame = frame.copy()
        needed = {"date", "instrument", *PRICE_FIELDS}
        if not needed <= set(frame):
            raise Refusal("data_columns", f"Missing {sorted(needed - set(frame))}")
        declared = clock is not None or "clock" in source
        clock = MarketClock.model_validate(clock or source.get("clock", {}))
        stamps = pd.to_datetime(frame["date"], errors="raise")
        if stamps.dt.tz is not None:
            stamps = stamps.dt.tz_convert(clock.timezone).dt.tz_localize(None)
        if clock.timeframe == "day" and (stamps != stamps.dt.normalize()).any():
            raise Refusal(
                "data_frequency",
                "Intraday timestamps require an explicit minute clock; dates cannot be truncated",
            )
        frame["date"] = stamps.dt.strftime("%Y-%m-%d" if clock.timeframe == "day" else "%Y-%m-%dT%H:%M:%S")
        if clock.timeframe == "minute":
            from datetime import time

            for stamp in stamps.drop_duplicates():
                if not any(
                    time.fromisoformat(a) <= stamp.time()
                    and (stamp - pd.Timestamp(f"{stamp.date()}T{a}")).total_seconds()
                    % (clock.compression * 60)
                    == 0
                    and (stamp + pd.Timedelta(minutes=clock.compression)).time() <= time.fromisoformat(b)
                    for a, b in (v.split("-") for v in clock.sessions)
                ):
                    raise Refusal(
                        "data_session", "Bar is outside declared sessions or crosses a session boundary"
                    )
            if "available_at" not in frame:
                raise Refusal("data_availability", "Intraday bars must declare timezone-aware available_at")
        if declared:
            source = {**source, "clock": clock.model_dump(mode="json")}
        if frame.duplicated(["date", "instrument"]).any():
            raise Refusal("data_duplicate", "Duplicate date/instrument observations")
        for field in PRICE_FIELDS:
            frame[field] = pd.to_numeric(frame[field], errors="raise")
        if not np.isfinite(frame[list(PRICE_FIELDS)].to_numpy()).all():
            bad = frame[~np.isfinite(frame[list(PRICE_FIELDS)].to_numpy()).all(axis=1)].head(3)
            raise Refusal("data_nonfinite", "OHLCV contains missing or non-finite values, e.g. " + "; ".join(f"{row.instrument} on {row.date}" for row in bad.itertuples()))
        if (frame[list(PRICE_FIELDS[:4])] <= 0).any().any() or (frame.volume < 0).any():
            raise Refusal("data_price", "Prices must be positive and volume non-negative")
        if (
            (frame.high < frame[["open", "close", "low"]].max(axis=1))
            | (frame.low > frame[["open", "close", "high"]].min(axis=1))
        ).any():
            raise Refusal("data_ohlc", "OHLC bounds are inconsistent")
        raw_col_pit = source.get("column_pit")
        if raw_col_pit is not None and not isinstance(raw_col_pit, dict):
            raise Refusal("data_source", "source.column_pit must be a mapping when supplied")
        core_panel_cols = {"date", "instrument", "available_at", *PRICE_FIELDS}
        extra_panel_cols = [c for c in frame.columns if c not in core_panel_cols]
        numeric_extra_cols: list[str] = []
        for col in extra_panel_cols:
            is_declared = isinstance(raw_col_pit, dict) and col in raw_col_pit
            if is_declared or pd.api.types.is_numeric_dtype(frame[col]):
                try:
                    coerced = pd.to_numeric(frame[col], errors="raise")
                except (ValueError, TypeError) as error:
                    raise Refusal("data_nonfinite", f"Extended numeric panel column '{col}' contains non-numeric values") from error
                arr = coerced.to_numpy(dtype=np.float64, copy=False)
                if np.isinf(arr).any():
                    raise Refusal("data_nonfinite", f"Extended panel column '{col}' contains +/-inf values (only finite numbers or NaN are permitted)")
                frame[col] = coerced
                numeric_extra_cols.append(col)
        if "available_at" in frame:
            if any(pd.Timestamp(value).tzinfo is None for value in frame.available_at):
                raise Refusal("data_availability", "available_at must include a timezone")
            available = pd.to_datetime(frame.available_at, utc=True)
            observation = pd.to_datetime(frame.date).dt.tz_localize(clock.timezone).dt.tz_convert("UTC") + (
                pd.Timedelta(days=1) if clock.timeframe == "day" else pd.Timedelta(minutes=clock.compression)
            )
            if (available > observation).any():
                raise Refusal("data_availability", "Daily features arrived after the next decision boundary")
        if not source.get("name") or source.get("kind") not in {"public", "private", "simulated"}:
            raise Refusal("data_source", "Source identity and real/simulated kind are required")
        frame = frame.sort_values(["date", "instrument"]).reset_index(drop=True)
        raw = frame.to_csv(index=False, float_format="%.10g").encode()
        sha = hashlib.sha256(raw).hexdigest()
        identity = {"csv": sha, "source": source}
        attribute_meta, attribute_raw = None, None
        if attributes is not None:
            from raqs.universe import normalize_attributes

            if (
                not attributes_source
                or not attributes_source.get("name")
                or attributes_source.get("kind") not in {"public", "private", "simulated"}
            ):
                raise Refusal("attribute_source", "Historical attributes need their own source declaration")
            records = normalize_attributes(attributes)
            if not {r["instrument"] for r in records} <= set(frame.instrument):
                raise Refusal("attribute_instruments", "Attribute symbols are outside this price snapshot")
            attribute_raw = canonical(records).encode()
            attribute_meta = {
                "sha256": hashlib.sha256(attribute_raw).hexdigest(),
                "source": attributes_source,
                "rows": len(records),
                "fields": sorted({r["field"] for r in records}),
                **({"field_provenance": attributes_source["field_provenance"]} if isinstance(attributes_source.get("field_provenance"), dict) else {}),
            }
            # Single-source invariant: a field cannot exist simultaneously as a panel column and a bitemporal attribute.
            collision = sorted(set(extra_panel_cols) & set(attribute_meta["fields"]))
            if collision:
                raise Refusal(
                    "data_field_collision",
                    f"Fields cannot exist in both panel columns and attributes: {collision}",
                )
            identity.update(attributes=attribute_meta["sha256"], attributes_source=attributes_source)
        from raqs.universe import field_pit_map, validate_point_in_time_universe

        pit_universe = validate_point_in_time_universe(source)
        key = "data-" + digest(identity)[:20]
        directory = self.root / key
        directory.mkdir(exist_ok=True)
        delisting_count = sum(
            1 for r in (records if attributes is not None else ()) if r["field"] == "delisted" and r["value"] is True
        )
        survivorship_status = (
            "pit_membership_with_delistings"
            if pit_universe and delisting_count > 0
            else "pit_membership_no_delisting_events"
            if pit_universe
            else "static_symbol_list_with_delistings"
            if delisting_count > 0
            else "static_symbol_list"
        )
        metadata = {
            "id": key,
            "sha256": sha,
            "source": source,
            "rows": len(frame),
            "instruments": sorted(frame.instrument.unique().tolist()),
            "start": frame.date.min(),
            "end": frame.date.max(),
            "dates": sorted(frame.date.unique().tolist()),
            "columns": list(frame),
            "quality": {
                "duplicate_keys": 0,
                "nonfinite_ohlcv": 0,
                "point_in_time_universe": pit_universe,
                "corporate_actions": source.get("corporate_actions", "not supplied"),
                "delisting_records": delisting_count,
                "survivorship_status": survivorship_status,
                **({"numeric_panel_columns": sorted(numeric_extra_cols)} if numeric_extra_cols else {}),
                **({"column_pit": raw_col_pit} if isinstance(raw_col_pit, dict) and raw_col_pit else {}),
            },
        }
        if attribute_meta is not None:
            metadata["attributes"] = attribute_meta
        field_pit = field_pit_map(metadata)
        if field_pit:
            metadata["quality"]["field_pit"] = field_pit
        if attribute_meta is not None:
            target_attributes = directory / "attributes.json"
            if target_attributes.exists() and target_attributes.read_bytes() != attribute_raw:
                raise Refusal("dataset_changed", key)
            target_attributes.write_bytes(attribute_raw)
        target = directory / "panel.csv"
        if target.exists() and hashlib.sha256(target.read_bytes()).hexdigest() != sha:
            raise Refusal("dataset_changed", key)
        target.write_bytes(raw)
        (directory / "manifest.json").write_text(canonical(metadata))
        return metadata

    def metadata(self, key: str) -> dict:
        if not key.startswith("data-") or not key.replace("-", "").isalnum():
            raise Refusal("dataset_id", "Invalid dataset identity")
        try:
            raw = (self.root / key / "manifest.json").read_text()
        except PermissionError as error:
            raise Refusal("dataset_unreadable", key) from error
        except OSError as error:
            raise Refusal("dataset_missing", key) from error
        try:
            metadata = json.loads(raw)
            if not isinstance(metadata, dict):
                raise TypeError("Dataset manifest must be a JSON object")
            identity = {"csv": metadata["sha256"], "source": metadata["source"]}
            if "attributes" in metadata:
                attrs = metadata["attributes"]
                if not isinstance(attrs, dict):
                    raise TypeError("Dataset manifest attributes must be a JSON object")
                identity.update(
                    attributes=attrs["sha256"],
                    attributes_source=attrs["source"],
                )
            expected = "data-" + digest(identity)[:20]
            if expected != key:
                raise Refusal("dataset_manifest_changed", key)
            from raqs.universe import field_pit_map, point_in_time_universe_enabled

            if isinstance(metadata.get("quality"), dict):
                metadata["quality"]["point_in_time_universe"] = point_in_time_universe_enabled(metadata)
                resolved_pit = field_pit_map(metadata)
                if resolved_pit:
                    metadata["quality"]["field_pit"] = resolved_pit
            return metadata
        except Refusal:
            raise
        except (ValueError, KeyError, TypeError, AttributeError) as error:
            raise Refusal("dataset_manifest_corrupt", key) from error

    def ids(self) -> list[str]:
        return [path.name for path in sorted(self.root.glob("data-*")) if path.is_dir()]

    def facts(
        self,
        key: str,
        *,
        through: str | None = None,
        region: str | None = None,
        clock: dict | None = None,
    ) -> dict:
        """What a snapshot holds, as the platform knows it: its span, its point-in-time attributes, the sessions on which
        stocks did not trade and the limitations its fetch recorded. When `through` is given, strictly projects all
        dates, attributes, delisting events, and limitations to `<= through` (W3-RQ9-P0-04)."""
        from raqs.universe import dataset_clock_context

        raw_meta = self.metadata(key)
        resolved_region, effective_clock = dataset_clock_context(raw_meta, region=region)
        if clock is not None:
            effective_clock = clock
        if through is not None:
            from raqs.clock import cutoff_utc_iso
            from raqs.evidence import sanitize_dataset_metadata_for_cutoff

            meta, capped_dates, visible_instruments = sanitize_dataset_metadata_for_cutoff(
                self, key, str(through), region=resolved_region, clock=effective_clock, require_nonempty=False
            )
            source = meta["source"]
            fields = list((meta.get("attributes") or {}).get("fields", []))
            cutoff_ts = cutoff_utc_iso(str(through), region=resolved_region, clock=effective_clock)
            vis_set = set(visible_instruments)
            raw_attrs = (
                pit_records_from_table(
                    self.pit_attributes_table(
                        key,
                        adjusted=False,
                        fields=("tradable", "delisted", "liquidation_price"),
                        through_ts=cutoff_ts,
                        instruments=vis_set,
                    )
                )
                if ("tradable" in fields or "delisted" in fields)
                else []
            )
            dates_for_facts = capped_dates
            missing_count = 0
        else:
            meta = raw_meta
            source = meta["source"]
            fields = list(meta.get("attributes", {}).get("fields", []))
            raw_attrs = (
                pit_records_from_table(
                    self.pit_attributes_table(
                        key,
                        adjusted=False,
                        fields=("tradable", "delisted", "liquidation_price"),
                    )
                )
                if ("tradable" in fields or "delisted" in fields)
                else []
            )
            dates_for_facts = meta["dates"]
            missing_count = len(source.get("missing_instruments") or [])
        halted = untradable_sessions(raw_attrs, dates_for_facts, effective_clock, region=resolved_region) if "tradable" in fields else {}
        delisted = delisted_sessions(raw_attrs, dates_for_facts, region=resolved_region, clock=effective_clock) if "delisted" in fields else {}
        return {
            "dataset": key,
            "index": source.get("index"),
            "start": meta["start"],
            "end": meta["end"],
            "sessions": len(dates_for_facts),
            "instruments": len(meta["instruments"]) if isinstance(meta["instruments"], list) else meta["instruments"],
            "attributes": {field: ATTRIBUTE_MEANINGS.get(field.split("_")[0] if field.startswith("member_") else field, "a point-in-time attribute") for field in fields},
            **({"untradable": {"sessions": sum(len(days) for days in halted.values()), "stocks": len(halted), "where": "the tradable attribute, and coverage's untradable_dates", "basis": TRADABILITY_BASIS}} if halted else {}),
            **({"delisted": {"stocks": len(delisted), "events": {code: {"first_delisted_date": info["first_delisted_date"], "delist_day_liquidation_price": info["delist_day_liquidation_price"], "settlement_events": [{"date": ev["date"], "price": ev["price"]} for ev in info["settlement_events"]]} for code, info in sorted(delisted.items())}}} if delisted else {}),
            "missing_instruments": missing_count,
            "limitations": list(source.get("limitations") or []),
        }

    def family(self, key: str) -> list[str]:
        """Every snapshot of the same specification as `key`, oldest first: each refresh names its previous one. A custom
        factor is computed on a snapshot and is no snapshot of it; computed again on a newer snapshot, it names the one
        it follows (platform design §47.3), so its computations form a family of their own. What a look at one exposes
        is `exposure`."""
        derived = self.metadata(key)["source"].get("derived")
        previous = {}
        for other in self.ids():
            try:
                source = self.metadata(other)["source"]
            except Refusal:
                continue
            if derived:
                if (source.get("derived") or {}).get("previous"):
                    previous[other] = source["derived"]["previous"]
            # Factors derived before 2026-10-22 copied their source's `previous`; they are still no snapshots.
            elif source.get("previous") and not source.get("derived"):
                previous[other] = source["previous"]
        root, seen = key, {key}
        while previous.get(root) and previous[root] not in seen:
            root = previous[root]
            seen.add(root)
        order, frontier = [], [root]
        while frontier:
            current = frontier.pop(0)
            order.append(current)
            frontier += sorted(other for other, prior in previous.items() if prior == current and other not in order)
        return order

    def exposure(self, key: str) -> list[str]:
        """Every dataset that holds the same market data as `key`, so a look at one is a look at all: the snapshots of
        its root specification, and each custom factor or resampled bar series computed on them, however often derived
        (a derived series reads its source's bars and labels). The root snapshots first, oldest first."""
        def root(item: str) -> str:
            seen = {item}
            while (parent := derived_source_id(self.metadata(item).get("source"))) and parent not in seen:
                item = parent
                seen.add(item)
            return item

        snapshots = self.family(root(key))
        members = set(snapshots)
        factors = []
        for other in self.ids():
            if other in members:
                continue
            try:
                if root(other) in members:
                    factors.append(other)
            except Refusal:
                continue
        return [*snapshots, *sorted(factors)]

    def revoke_cache(self, dataset_id: str | None = None, *, purge_entries: bool = True) -> dict:
        """Invalidate and optionally purge Layer 1/2 compute caches + in-process dataset caches for `dataset_id`
        and all transitive derived descendants."""
        from raqs.compute_cache import revoke_cache as _revoke_compute_cache

        res = _revoke_compute_cache(self.root.parent, dataset_id=dataset_id, purge_entries=purge_entries)
        revoked_ids = set(res.get("revoked_dataset_ids") or ())
        if dataset_id is not None:
            revoked_ids.add(dataset_id)
        with self._cache_lock:
            if dataset_id is None:
                self._frame_cache.clear()
                self._frame_through_cache.clear()
                self._attr_subset_cache.clear()
                self._pit_attr_cache.clear()
            else:
                for k in [k for k in self._frame_cache if k[0] in revoked_ids]:
                    self._frame_cache.pop(k, None)
                for k in [k for k in self._frame_through_cache if k[0] in revoked_ids]:
                    self._frame_through_cache.pop(k, None)
                for k in [k for k in self._attr_subset_cache if k[0] in revoked_ids]:
                    self._attr_subset_cache.pop(k, None)
                for k in [k for k in self._pit_attr_cache if k[0] in revoked_ids]:
                    self._pit_attr_cache.pop(k, None)
        return res

    def exposure_family_id(self, key: str) -> str:
        """Canonical root data-exposure family identifier shared by all snapshots and derived factors of `key`."""
        try:
            exposed = self.exposure(key)
            return exposed[0] if exposed else key
        except Refusal:
            return key

    def latest(self, key: str) -> str:
        """The snapshot of `key`'s family whose data runs furthest."""
        return max(self.family(key), key=lambda other: self.metadata(other)["end"])

    _DATASET_PARQUET_SCHEMA_VERSION = "v2"
    _DATASET_PARQUET_CACHE_MIN_ROWS = 50_000

    def frame(
        self,
        key: str,
        *,
        through: str | None = None,
        adjusted: bool = True,
        _readonly: bool = False,
        columns: list[str] | tuple[str, ...] | set[str] | None = None,
    ) -> pd.DataFrame:
        import gc
        import os
        import uuid

        meta = self.metadata(key)
        derived = meta["source"].get("derived")
        source = derived.get("from") if isinstance(derived, dict) and derived.get("kind") != "resample" else None
        if source and (self.root / source / "panel.csv").exists():
            # A dataset derived for a custom field carries its source's bars, so it reads them from the source and
            # always prices as the source does. Those derived before 2026-10-22 stored already-adjusted prices, which
            # reading adjusted a second time (platform design §36.12).
            return self.frame(source, through=through, adjusted=adjusted, _readonly=_readonly, columns=columns)
        path = self.root / key / "panel.csv"
        raw_sha = _sha256_file(path)
        if raw_sha != meta["sha256"]:
            raise Refusal("dataset_changed", key)
        from raqs.compute_cache import revocation_epoch

        col_list = sorted({str(c) for c in columns}) if columns is not None else None
        if col_list is not None:
            # Always keep date & instrument for cutoff filtering and adjustment indexing.
            for req_c in ("date", "instrument"):
                if req_c not in col_list:
                    col_list.append(req_c)
            if adjusted and meta["source"].get("adjustment_factors"):
                for req_c in PRICE_FIELDS:
                    if req_c not in col_list:
                        col_list.append(req_c)
            col_list = sorted(col_list)
        col_sig = digest(col_list)[:12] if col_list is not None else "all"

        adj_factors = meta["source"].get("adjustment_factors") if adjusted else None
        adj_tag = "adj1" if adj_factors else "adj0"
        adj_sha = digest(adj_factors)[:12] if adj_factors else "none"
        rev_epoch = revocation_epoch(self.root.parent, key)
        mem_key = (key, raw_sha, adj_tag, adj_sha, rev_epoch, col_sig)
        if _readonly and through:
            with self._cache_lock:
                cached_through = self._frame_through_cache.get((*mem_key, through))
            if cached_through is not None:
                return self._readonly_frame_view(cached_through)
        if not through:
            with self._cache_lock:
                cached_full = self._frame_cache.get(mem_key)
            if cached_full is not None:
                return self._readonly_frame_view(cached_full) if _readonly else cached_full.copy()

        cache_dir = self.root.parent / "cache" / "datasets"
        # Single canonical raw Parquet cache per (dataset, raw_sha, rev_epoch): avoids duplicate adj0/adj1
        # builds and pushes down `columns` + `date <= through` before applying back_adjusted in-place (RAQS-PERF-ARCH-01).
        cache_stem = f"{key}_{raw_sha[:16]}_raw_e{rev_epoch}_{self._DATASET_PARQUET_SCHEMA_VERSION}"
        cache_pq = cache_dir / f"{cache_stem}.parquet"
        cache_meta_p = cache_dir / f"{cache_stem}.sha256"

        expected_start = meta.get("start")
        expected_end = meta.get("end")
        is_intraday = (isinstance(expected_start, str) and "T" in expected_start) or (
            isinstance(expected_end, str) and "T" in expected_end
        )
        pq_filters = None
        if through:
            t_str = str(through)
            if not is_intraday and len(t_str) == 10:
                pq_filters = [("date", "<=", t_str)]
            elif is_intraday and len(t_str) >= 10:
                pq_filters = [("date", "<=", f"{t_str[:10]}T23:59:59")]

        def _read_verified_panel_parquet():
            if not (cache_pq.is_file() and not cache_pq.is_symlink() and cache_meta_p.is_file() and not cache_meta_p.is_symlink()):
                return None
            try:
                expected_pq_sha = cache_meta_p.read_text(encoding="utf-8").strip()
                if len(expected_pq_sha) != 64 or _sha256_file(cache_pq) != expected_pq_sha:
                    return None
                import pyarrow as pa
                import pyarrow.parquet as pq

                _ensure_arrow_system_pool()
                schema = pq.read_schema(cache_pq)
                schema_names = set(schema.names)
                required_str_cols = ("date", "instrument")
                schema_ok = all(
                    col in schema_names
                    and (pa.types.is_string(schema.field(col).type) or pa.types.is_large_string(schema.field(col).type))
                    for col in required_str_cols
                )
                if schema_ok and "available_at" in schema_names:
                    avail_t = schema.field("available_at").type
                    schema_ok = pa.types.is_string(avail_t) or pa.types.is_large_string(avail_t) or pa.types.is_null(avail_t)
                if not schema_ok:
                    return None
                read_cols = [c for c in schema.names if c in set(col_list)] if col_list is not None else None
                tbl = pq.read_table(cache_pq, columns=read_cols, filters=pq_filters, use_threads=False)
                candidate_frame = tbl.to_pandas(self_destruct=True)
                del tbl
                pa.default_memory_pool().release_unused()
                if not through and is_intraday:
                    uniq_dates = set(candidate_frame["date"].unique())
                    if (isinstance(expected_start, str) and "T" in expected_start and expected_start not in uniq_dates) or (
                        isinstance(expected_end, str) and "T" in expected_end and expected_end not in uniq_dates
                    ):
                        return None
                return candidate_frame
            except Exception:
                return None

        frame: pd.DataFrame | None = None
        with self._cache_lock:
            cached_full_for_slice = self._frame_cache.get(mem_key) if through else None
        if cached_full_for_slice is not None:
            frame = cached_full_for_slice
            adj_applied = True
        else:
            adj_applied = False
            frame = _read_verified_panel_parquet()
            if frame is None:
                meta_rows = int(meta.get("rows") or 0)
                if meta_rows >= self._DATASET_PARQUET_CACHE_MIN_ROWS:
                    # Streaming CSV -> Parquet build in 4 MiB single-threaded blocks keeps peak RSS ~275 MB
                    # instead of 2.4 GB+ when materializing 1.35M-row snapshots (RAQS-PERF-ARCH-01).
                    tmp_pq = cache_pq.with_suffix(f".{uuid.uuid4().hex}.tmp")
                    tmp_sha = cache_meta_p.with_suffix(f".{uuid.uuid4().hex}.tmp")
                    try:
                        import pyarrow as pa
                        import pyarrow.csv as pacsv
                        import pyarrow.parquet as pq

                        _ensure_arrow_system_pool()
                        col_types: dict[str, pa.DataType] = {
                            "instrument": pa.string(),
                            "date": pa.string(),
                            "available_at": pa.string(),
                        }
                        for num_c in ("open", "high", "low", "close"):
                            col_types[num_c] = pa.float64()
                        for extra_c in (meta.get("quality") or {}).get("numeric_panel_columns") or ():
                            if extra_c not in col_types:
                                col_types[str(extra_c)] = pa.float64()
                        cache_dir.mkdir(parents=True, exist_ok=True)
                        reader = pacsv.open_csv(
                            path,
                            read_options=pacsv.ReadOptions(use_threads=False, block_size=4 * 1024 * 1024),
                            convert_options=pacsv.ConvertOptions(column_types=col_types, strings_can_be_null=True),
                        )
                        writer = None
                        try:
                            for batch in reader:
                                if writer is None:
                                    writer = pq.ParquetWriter(
                                        tmp_pq,
                                        batch.schema,
                                        compression="zstd",
                                        compression_level=1,
                                        use_dictionary=True,
                                        write_statistics=True,
                                    )
                                writer.write_batch(batch, row_group_size=65_536)
                        finally:
                            if writer is not None:
                                writer.close()
                        del reader, writer
                        pa.default_memory_pool().release_unused()
                        if tmp_pq.is_file():
                            with tmp_pq.open("rb") as fh:
                                os.fsync(fh.fileno())
                            pq_sha = _sha256_file(tmp_pq)
                            os.replace(tmp_pq, cache_pq)
                            with tmp_sha.open("x", encoding="utf-8") as fh:
                                fh.write(pq_sha)
                                fh.flush()
                                os.fsync(fh.fileno())
                            os.replace(tmp_sha, cache_meta_p)
                            frame = _read_verified_panel_parquet()
                    except Exception:
                        for leftover in (tmp_pq, tmp_sha):
                            try:
                                leftover.unlink(missing_ok=True)
                            except OSError:
                                pass
                if frame is None:
                    try:
                        import pyarrow as pa
                        import pyarrow.csv as pacsv

                        tbl = pacsv.read_csv(
                            path,
                            read_options=pacsv.ReadOptions(use_threads=False),
                            convert_options=pacsv.ConvertOptions(
                                column_types={
                                    "instrument": pa.string(),
                                    "date": pa.string(),
                                    "available_at": pa.string(),
                                },
                                strings_can_be_null=True,
                            ),
                        )
                        frame = tbl.to_pandas(self_destruct=True)
                        del tbl
                        pa.default_memory_pool().release_unused()
                    except Exception:
                        frame = pd.read_csv(path, dtype={"instrument": str, "date": str})
                    if col_list is not None:
                        keep = [c for c in frame.columns if c in set(col_list)]
                        frame = frame[keep]

        if through:
            from raqs.universe import dataset_clock_context, observation_exceeds_cutoff

            reg, clk = dataset_clock_context(meta, frame)
            uniq_d = frame["date"].unique()
            allowed_dates = [
                d for d in uniq_d
                if not observation_exceeds_cutoff(str(d), str(through), region=reg, clock=clk)
            ]
            if len(allowed_dates) < len(uniq_d):
                out = frame.loc[frame["date"].isin(allowed_dates)].copy()
                if cached_full_for_slice is None:
                    del frame
                    gc.collect()
            else:
                out = frame if cached_full_for_slice is None else frame.copy()
            if adj_factors and not adj_applied:
                out = back_adjusted(out, adj_factors, inplace=True)
            out.attrs["clock"] = meta["source"].get("clock", {})
            self._freeze_frame_readonly(out)
            t_key = (*mem_key, through)
            with self._cache_lock:
                if len(out) >= 200_000:
                    # Never hold multiple 200K+ DataFrames simultaneously across adj0/adj1 or full+through caches.
                    self._frame_cache.clear()
                    self._frame_through_cache.clear()
                else:
                    while len(self._frame_through_cache) >= 2:
                        self._frame_through_cache.pop(next(iter(self._frame_through_cache)))
                self._frame_through_cache[t_key] = out
            return self._readonly_frame_view(out) if _readonly else out.copy()

        if adj_factors and not adj_applied:
            frame = back_adjusted(frame, adj_factors, inplace=True)
        frame.attrs["clock"] = meta["source"].get("clock", {})
        self._freeze_frame_readonly(frame)
        with self._cache_lock:
            if mem_key not in self._frame_cache:
                if len(frame) >= 200_000:
                    self._frame_cache.clear()
                    self._frame_through_cache.clear()
                else:
                    while len(self._frame_cache) >= 2:
                        self._frame_cache.pop(next(iter(self._frame_cache)))
                self._frame_cache[mem_key] = frame
        return self._readonly_frame_view(frame) if _readonly else frame.copy()

    def verify_attributes_integrity(self, key: str) -> str | None:
        """Fail-closed streaming SHA-256 verification of `attributes.json` without loading 500MB+ bytes or 2.35M JSON dicts."""
        meta = self.metadata(key)
        if "attributes" not in meta:
            return None
        sha = _sha256_file(self.root / key / "attributes.json")
        if sha != meta["attributes"]["sha256"]:
            raise Refusal("dataset_changed", key)
        return sha

    _ATTR_PARQUET_CACHE_MIN_ROWS = 5_000
    _ATTR_PARQUET_SCHEMA_VERSION = "attrs_v1"

    def panel_extra_fields(self, key: str) -> set[str]:
        """PIT-eligible extended numeric columns on `panel.csv` (follows derived price source chain)."""
        from raqs.expressions import FIELDS
        from raqs.universe import field_pit_status

        meta = self.metadata(key)
        derived = meta["source"].get("derived")
        parent = derived.get("from") if isinstance(derived, dict) and derived.get("kind") != "resample" else None
        if parent and (self.root / parent / "panel.csv").exists():
            return self.panel_extra_fields(parent)
        quality = meta.get("quality") or {}
        declared_numeric = quality.get("numeric_panel_columns")
        if isinstance(declared_numeric, list):
            candidates = [str(c) for c in declared_numeric]
        else:
            candidates = [
                str(c)
                for c in (meta.get("columns") or ())
                if str(c) not in {"date", "instrument", "available_at", *FIELDS}
            ]
        return {
            col
            for col in candidates
            if col not in FIELDS and field_pit_status(meta, col).get("pit_eligible") is True
        }

    def expression_fields(
        self,
        key: str,
        *,
        through: str | None = None,
        region: str | None = None,
        clock: dict | None = None,
    ) -> dict[str, set[str]]:
        """Single authoritative expression-field resolver:
        returns {'core', 'panel_extra', 'attribute_extra', 'all'} strictly gated by `field_pit_status` and `<= through`."""
        from raqs.expressions import FIELDS

        core = set(FIELDS)
        panel_extra = self.panel_extra_fields(key)
        attr_extra = self.numerical_attribute_fields(
            key, through=through, region=region, clock=clock
        ) - core
        return {
            "core": core,
            "panel_extra": panel_extra,
            "attribute_extra": attr_extra,
            "all": core | panel_extra | attr_extra,
        }

    def visible_instrument_count(self, key: str, *, through: str | None = None) -> int:
        """Count of distinct instruments observed on or before `through` (eliminates zero-budget full-snapshot oracles: W3-RQ9-P0-04)."""
        if through is None:
            return len(self.metadata(key)["instruments"])
        sub = self.frame(key, through=str(through), adjusted=False, _readonly=True, columns=("date", "instrument"))
        return int(sub["instrument"].nunique()) if len(sub) else 0

    def numerical_attribute_fields(
        self,
        key: str,
        *,
        through: str | None = None,
        region: str | None = None,
        clock: dict | None = None,
    ) -> set[str]:
        """Fail-closed SHA-256-cached PIT numerical attribute field names; bounded strictly to `<= through` when provided (W3-RQ9-P0-04)."""
        from raqs.compute_cache import revocation_epoch
        from raqs.universe import dataset_clock_context, field_pit_map

        meta = self.metadata(key)
        if "attributes" not in meta:
            return set()
        attr_sha = self.verify_attributes_integrity(key)
        if attr_sha is None:
            return set()
        if through is not None:
            from raqs.clock import cutoff_utc_iso

            cut_region, cut_clock = dataset_clock_context(meta, region=region)
            if clock is not None:
                cut_clock = clock
            cutoff_ts = cutoff_utc_iso(str(through), region=cut_region, clock=cut_clock)
            sub_frame = self.frame(
                key, through=str(through), adjusted=False, _readonly=True, columns=("date", "instrument")
            )
            vis_set = set(sub_frame["instrument"].unique().tolist()) if len(sub_frame) else set()
            pit_sig = digest({"pit": field_pit_map(meta), "through": cutoff_ts, "n": len(vis_set)})[:12]
        else:
            cutoff_ts = None
            vis_set = None
            pit_sig = digest(field_pit_map(meta))[:12]
        rev_epoch = revocation_epoch(self.root.parent, key)
        cache_dir = self.root.parent / "cache" / "datasets"
        cache_file = cache_dir / f"{key}_{attr_sha[:16]}_{pit_sig}_e{rev_epoch}_numfields.json"
        if cache_file.is_file() and not cache_file.is_symlink():
            try:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                if (
                    isinstance(cached, dict)
                    and cached.get("attr_sha") == attr_sha
                    and cached.get("pit_sig") == pit_sig
                    and isinstance(cached.get("fields"), list)
                ):
                    return {str(f) for f in cached["fields"]}
            except Exception:
                pass
        fields = sorted(
            self.pit_numerical_fields_cutoff(
                key,
                through_ts=cutoff_ts,
                instruments=vis_set,
            )
        )
        try:
            import os
            import uuid

            cache_dir.mkdir(parents=True, exist_ok=True)
            tmp = cache_file.with_suffix(f".{uuid.uuid4().hex}.tmp")
            payload = canonical({"attr_sha": attr_sha, "pit_sig": pit_sig, "fields": fields})
            with tmp.open("x", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, cache_file)
        except OSError:
            pass
        return set(fields)

    def pit_attributes_subset(
        self,
        key: str,
        fields: set[str] | tuple[str, ...] | list[str],
        *,
        adjusted: bool = True,
        records: list[dict] | None = None,
    ) -> list[dict]:
        """Fail-closed SHA-256-cached PIT attribute subset for narrow field sets (e.g. lifecycle/ST in audit.py).

        Always verifies `attributes.json` SHA-256 fail-closed before reading any cached subset.
        """
        meta = self.metadata(key)
        if "attributes" not in meta:
            return []
        attr_sha = self.verify_attributes_integrity(key)
        if attr_sha is None:
            return []
        field_list = sorted({str(f) for f in fields})
        field_set = set(field_list)
        if not field_set:
            return []
        from raqs.compute_cache import revocation_epoch
        from raqs.universe import field_pit_map

        pit_sig = digest(field_pit_map(meta))[:12]
        adj_factors = self._adjustment_factors(key) if adjusted else {}
        adj_sig = digest(adj_factors)[:12] if adj_factors else "raw"
        fields_sig = digest(field_list)[:12]
        rev_epoch = revocation_epoch(self.root.parent, key)
        mem_key = (key, attr_sha, pit_sig, adj_sig, fields_sig, rev_epoch)
        if records is None:
            with self._cache_lock:
                cached_mem = self._attr_subset_cache.get(mem_key)
            if cached_mem is not None:
                return self._clone_attr_records(cached_mem)
        cache_dir = self.root.parent / "cache" / "datasets"
        cache_file = cache_dir / f"{key}_{attr_sha[:16]}_{pit_sig}_{adj_sig}_{fields_sig}_e{rev_epoch}_subset.json"
        if records is None and cache_file.is_file() and not cache_file.is_symlink():
            try:
                raw_cache = cache_file.read_text(encoding="utf-8")
                cached = json.loads(raw_cache)
                if (
                    isinstance(cached, dict)
                    and cached.get("attr_sha") == attr_sha
                    and cached.get("pit_sig") == pit_sig
                    and cached.get("adj_sig") == adj_sig
                    and cached.get("fields") == field_list
                    and isinstance(cached.get("records"), list)
                ):
                    expected_rec_sha = cached.get("records_sha256")
                    if expected_rec_sha == digest(cached["records"]):
                        with self._cache_lock:
                            while len(self._attr_subset_cache) >= 4:
                                self._attr_subset_cache.pop(next(iter(self._attr_subset_cache)))
                            self._attr_subset_cache[mem_key] = cached["records"]
                        return self._clone_attr_records(cached["records"])
            except Exception:
                pass
        if records is not None:
            subset = [r for r in records if r.get("field") in field_set]
            return self._clone_attr_records(subset)
        tbl = self.pit_attributes_table(key, adjusted=adjusted, fields=field_list)
        subset = pit_records_from_table(tbl)
        with self._cache_lock:
            while len(self._attr_subset_cache) >= 4:
                self._attr_subset_cache.pop(next(iter(self._attr_subset_cache)))
            self._attr_subset_cache[mem_key] = subset
        if int(meta.get("attributes", {}).get("rows") or 0) >= 5_000:
            try:
                import os
                import uuid

                cache_dir.mkdir(parents=True, exist_ok=True)
                tmp = cache_file.with_suffix(f".{uuid.uuid4().hex}.tmp")
                payload = canonical(
                    {
                        "attr_sha": attr_sha,
                        "pit_sig": pit_sig,
                        "adj_sig": adj_sig,
                        "fields": field_list,
                        "records_sha256": digest(subset),
                        "records": subset,
                    }
                )
                with tmp.open("x", encoding="utf-8") as fh:
                    fh.write(payload)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, cache_file)
            except OSError:
                pass
        return self._clone_attr_records(subset)

    def custom_fields(self, key: str) -> dict[str, str | None]:
        """The custom fields a dataset carries, each with the description its method was registered with, found along
        its derivation chain."""
        found, seen = {}, set()
        while key and key not in seen:
            seen.add(key)
            source = self.metadata(key)["source"]
            derived = source.get("derived")
            if isinstance(derived, dict) and derived.get("field"):
                found.setdefault(derived["field"], derived.get("description"))
            key = derived_source_id(source)
        return found

    def attributes(self, key):
        meta = self.metadata(key)
        if "attributes" not in meta:
            return []
        raw = (self.root / key / "attributes.json").read_bytes()
        if hashlib.sha256(raw).hexdigest() != meta["attributes"]["sha256"]:
            raise Refusal("dataset_changed", key)
        return json.loads(raw)

    def _adjustment_factors(self, key: str) -> dict:
        """Walk the derivation chain to locate the dataset's listing-anchored back-adjustment factors."""
        seen: set[str] = set()
        cur: str | None = key
        while cur and cur not in seen:
            seen.add(cur)
            source = self.metadata(cur).get("source") or {}
            factors = source.get("adjustment_factors")
            if isinstance(factors, dict) and factors:
                return factors
            cur = derived_source_id(source)
        return {}

    def pit_attributes_cutoff_summary(
        self,
        key: str,
        cutoff_ts: str,
        visible_instruments: list[str] | tuple[str, ...] | set[str],
        *,
        records: list[dict] | None = None,
    ) -> tuple[int, list[str], int]:
        """Fail-closed SHA-256-cached PIT attribute summary `(rows, sorted_fields, delist_count)` strictly `<= cutoff_ts`.

        Avoids re-parsing/cloning multi-million-row `attributes.json` on warm runs while verifying disk SHA-256 fail-closed.
        """
        meta = self.metadata(key)
        if "attributes" not in meta:
            return 0, [], 0
        attr_sha = self.verify_attributes_integrity(key)
        if attr_sha is None:
            return 0, [], 0
        from raqs.compute_cache import revocation_epoch
        from raqs.universe import field_pit_map

        vis_sorted = sorted(visible_instruments)
        vis_set = set(vis_sorted)
        pit_sig = digest({"pit": field_pit_map(meta), "through": cutoff_ts, "vis": vis_sorted})[:16]
        rev_epoch = revocation_epoch(self.root.parent, key)
        cache_dir = self.root.parent / "cache" / "datasets"
        cache_file = cache_dir / f"{key}_{attr_sha[:16]}_{pit_sig}_e{rev_epoch}_pitsum.json"
        if records is None and cache_file.is_file() and not cache_file.is_symlink():
            try:
                cached = json.loads(cache_file.read_text(encoding="utf-8"))
                if (
                    isinstance(cached, dict)
                    and cached.get("attr_sha") == attr_sha
                    and cached.get("pit_sig") == pit_sig
                    and isinstance(cached.get("rows"), int)
                    and isinstance(cached.get("fields"), list)
                    and isinstance(cached.get("delist_count"), int)
                ):
                    return cached["rows"], [str(f) for f in cached["fields"]], cached["delist_count"]
            except Exception:
                pass
        rows = 0
        fields_set: set[str] = set()
        delist_count = 0
        if records is not None:
            for rec in records:
                if rec.get("instrument") not in vis_set:
                    continue
                if max(str(rec.get("available_at") or ""), str(rec.get("effective_at") or "")) > cutoff_ts:
                    continue
                rows += 1
                fld = rec.get("field")
                if fld:
                    fields_set.add(str(fld))
                    if fld == "delisted" and rec.get("value") is True:
                        delist_count += 1
            total_hint = len(records)
        else:
            tbl = self.pit_attributes_table(
                key,
                adjusted=False,
                through_ts=cutoff_ts,
                instruments=vis_sorted,
                columns=("field", "value_json"),
            )
            rows = int(tbl.num_rows)
            if rows > 0:
                f_col = tbl.column("field").to_pylist()
                v_col = tbl.column("value_json").to_pylist()
                for fld, vj in zip(f_col, v_col):
                    if fld:
                        fields_set.add(str(fld))
                        if fld == "delisted" and vj == "true":
                            delist_count += 1
            total_hint = int(meta.get("attributes", {}).get("rows") or rows)
        fields_sorted = sorted(fields_set)
        if total_hint >= 5_000:
            try:
                import os
                import uuid

                cache_dir.mkdir(parents=True, exist_ok=True)
                tmp = cache_file.with_suffix(f".{uuid.uuid4().hex}.tmp")
                payload = canonical(
                    {
                        "attr_sha": attr_sha,
                        "pit_sig": pit_sig,
                        "rows": rows,
                        "fields": fields_sorted,
                        "delist_count": delist_count,
                    }
                )
                with tmp.open("x", encoding="utf-8") as fh:
                    fh.write(payload)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp, cache_file)
            except OSError:
                pass
        return rows, fields_sorted, delist_count

    def pit_attributes(self, key, *, adjusted: bool = True, _readonly: bool = False):
        """Single historical read choke-point: strip all fields whose field-level PIT status is ineligible,
        and align `liquidation_price` to the requested price basis (`adjusted=True` scales raw liquidation
        prices by `factor_on()` in the dataset's local market calendar timezone matching `Datasets.frame(...,
        adjusted=True)` so `adjusted_shares * adjusted_liquidation_price == raw_shares * raw_liquidation_price`).

        Reads `attributes.json` directly via C `json.loads` with in-process caching (no synchronous Parquet
        round-trip on the `list[dict]` hot path; columnar consumers should call `pit_attributes_table()`)."""
        from raqs.compute_cache import revocation_epoch
        from raqs.universe import dataset_clock_context, field_pit_map, filter_pit_records

        meta = self.metadata(key)
        if "attributes" not in meta:
            return []
        attr_sha = self.verify_attributes_integrity(key)
        if attr_sha is None:
            return []
        pit_sig = digest(field_pit_map(meta))[:12]
        factors = self._adjustment_factors(key) if adjusted else {}
        adj_sig = digest(factors)[:12] if factors else "raw"
        rev_epoch = revocation_epoch(self.root.parent, key)
        mem_key = (key, attr_sha, pit_sig, adj_sig, rev_epoch)
        with self._cache_lock:
            cached = self._pit_attr_cache.get(mem_key)
        if cached is not None:
            return cached if _readonly else self._clone_attr_records(cached)

        records = filter_pit_records(self.attributes(key), meta)
        if not adjusted or not records or not factors:
            out = records
        else:
            resolved_region, effective_clock = dataset_clock_context(meta)
            clock_tz = (
                effective_clock.get("timezone")
                if isinstance(effective_clock, dict)
                else getattr(effective_clock, "timezone", None)
            )
            src_clock = (meta.get("source") or {}).get("clock")
            src_tz = src_clock.get("timezone") if isinstance(src_clock, dict) else None
            market_tz = clock_tz or src_tz or ("Asia/Shanghai" if resolved_region == "cn" else "America/New_York")
            out = []
            for rec in records:
                if rec.get("field") == "liquidation_price":
                    history = factors.get(rec.get("instrument"))
                    raw_val = rec.get("value")
                    if history and raw_val is not None and not isinstance(raw_val, bool):
                        val = float(raw_val)
                        if np.isfinite(val) and val >= 0.0:
                            raw_ts = str(rec.get("effective_at") or rec.get("available_at") or "").strip()
                            eff_day = ""
                            if raw_ts:
                                try:
                                    ts = pd.Timestamp(raw_ts)
                                    if ts.tzinfo is not None:
                                        ts = ts.tz_convert(market_tz)
                                    eff_day = ts.strftime("%Y-%m-%d")
                                except (ValueError, TypeError):
                                    eff_day = raw_ts[:10]
                            factor = factor_on(history, eff_day) if eff_day else 1.0
                            if np.isfinite(factor) and factor > 0.0 and factor != 1.0:
                                rec = {**rec, "value": val * factor}
                out.append(rec)
        with self._cache_lock:
            self._pit_attr_cache.clear()
            self._pit_attr_cache[mem_key] = out
        return out if _readonly else self._clone_attr_records(out)

    def pit_numerical_fields_cutoff(
        self,
        key: str,
        *,
        through_ts: str | None = None,
        instruments: list[str] | tuple[str, ...] | set[str] | None = None,
    ) -> set[str]:
        """Compute PIT numerical attribute fields strictly `<= through_ts` via columnar Parquet pushdown
        (matches `universe.numerical_fields()` bit-for-bit without allocating 2.35M Python dicts)."""
        tbl = self.pit_attributes_table(
            key,
            adjusted=False,
            through_ts=through_ts,
            instruments=instruments,
            columns=("field", "value_json"),
        )
        if tbl.num_rows == 0:
            return set()
        numerical: set[str] = set()
        categorical: set[str] = set()
        for batch in tbl.to_batches(max_chunksize=65_536):
            f_col = batch.column("field").to_pylist()
            v_col = batch.column("value_json").to_pylist()
            for fld, vj in zip(f_col, v_col):
                if vj is None or vj == "null":
                    continue
                c0 = vj[0] if vj else ""
                if c0 in ('"', "[", "{"):
                    categorical.add(fld)
                else:
                    numerical.add(fld)
        if "factor" in numerical:
            raise Refusal("attribute_field", "factor is reserved for native price-adjustment semantics")
        return numerical - categorical

    def pit_attributes_table(
        self,
        key: str,
        *,
        adjusted: bool = True,
        fields: list[str] | tuple[str, ...] | set[str] | None = None,
        through_ts: str | None = None,
        instruments: list[str] | tuple[str, ...] | set[str] | None = None,
        columns: list[str] | tuple[str, ...] | None = None,
    ):
        """Explicit columnar PyArrow Table view of PIT-eligible attributes backed by a fail-closed
        SHA-256-verified `.parquet` + `.sha256` accelerator cache (`attrs_v1`) with PyArrow column
        projection and predicate pushdown (`fields`, `instruments`, `through_ts`, `columns`).

        Caches ONE canonical raw Parquet file per `(dataset, attr_sha, pit_sig, rev_epoch)` and streams
        64K-row batches directly into `ParquetWriter` (`compression_level=1`) without retaining all
        2.35M rows in RAM; `liquidation_price` adjustment is applied post-filter in O(#liquidation rows)."""
        import os
        import sys
        import uuid

        import pyarrow as pa
        import pyarrow.compute as pc
        import pyarrow.parquet as pq

        _ensure_arrow_system_pool()
        from raqs.compute_cache import revocation_epoch
        from raqs.universe import dataset_clock_context, field_pit_map, field_pit_status, timestamp

        core_cols = ("instrument", "field", "effective_at", "available_at", "value_json")
        opt_keys = (
            "announced_at",
            "fiscal_period",
            "report_type",
            "revision_id",
            "supersedes",
            "disclosure_source",
            "ingested_at",
        )
        all_schema_cols = (*core_cols, *opt_keys)
        fixed_schema = pa.schema([(c, pa.string()) for c in all_schema_cols])

        def _empty_table():
            col_names = tuple(columns) if columns is not None else core_cols
            return pa.table({c: pa.array([], type=pa.string()) for c in col_names})

        meta = self.metadata(key)
        if "attributes" not in meta:
            return _empty_table()
        attr_sha = self.verify_attributes_integrity(key)
        if attr_sha is None:
            return _empty_table()

        field_list = sorted({str(f) for f in fields}) if fields is not None else None
        inst_list = sorted({str(i) for i in instruments}) if instruments is not None else None
        norm_ts = timestamp(through_ts) if through_ts is not None else None
        if field_list is not None and not field_list:
            return _empty_table()
        if inst_list is not None and not inst_list:
            return _empty_table()

        pq_filters: list[tuple] = []
        if field_list is not None:
            pq_filters.append(("field", "in", field_list))
        if inst_list is not None:
            pq_filters.append(("instrument", "in", inst_list))
        if norm_ts is not None:
            pq_filters.append(("available_at", "<=", norm_ts))
            pq_filters.append(("effective_at", "<=", norm_ts))

        pit_sig = digest(field_pit_map(meta))[:12]
        factors = self._adjustment_factors(key) if adjusted else {}
        rev_epoch = revocation_epoch(self.root.parent, key)

        cache_dir = self.root.parent / "cache" / "datasets"
        # Single canonical raw Parquet cache shared across adjusted=False and adjusted=True!
        pq_stem = f"{key}_{attr_sha[:16]}_{pit_sig}_e{rev_epoch}_{self._ATTR_PARQUET_SCHEMA_VERSION}"
        cache_pq = cache_dir / f"{pq_stem}.parquet"
        cache_sha_p = cache_dir / f"{pq_stem}.sha256"

        def _apply_liquidation_adjustment(tbl: pa.Table) -> pa.Table:
            if not (adjusted and factors) or tbl.num_rows == 0:
                return tbl
            if field_list is not None and "liquidation_price" not in field_list:
                return tbl
            if "field" not in tbl.schema.names or "value_json" not in tbl.schema.names:
                return tbl
            liq_mask = pc.equal(tbl.column("field"), "liquidation_price")
            if not pc.any(liq_mask).as_py():
                return tbl
            resolved_region, effective_clock = dataset_clock_context(meta)
            clock_tz = (
                effective_clock.get("timezone")
                if isinstance(effective_clock, dict)
                else getattr(effective_clock, "timezone", None)
            )
            src_clock = (meta.get("source") or {}).get("clock")
            src_tz = src_clock.get("timezone") if isinstance(src_clock, dict) else None
            market_tz = clock_tz or src_tz or ("Asia/Shanghai" if resolved_region == "cn" else "America/New_York")

            f_vals = tbl.column("field").to_pylist()
            i_vals = tbl.column("instrument").to_pylist() if "instrument" in tbl.schema.names else [None] * tbl.num_rows
            e_vals = tbl.column("effective_at").to_pylist() if "effective_at" in tbl.schema.names else [""] * tbl.num_rows
            a_vals = tbl.column("available_at").to_pylist() if "available_at" in tbl.schema.names else [""] * tbl.num_rows
            v_vals = tbl.column("value_json").to_pylist()
            changed = False
            for idx, fld in enumerate(f_vals):
                if fld != "liquidation_price":
                    continue
                history = factors.get(i_vals[idx])
                if not history:
                    continue
                val = json.loads(v_vals[idx])
                if val is None or isinstance(val, bool):
                    continue
                fval = float(val)
                if not (np.isfinite(fval) and fval >= 0.0):
                    continue
                raw_ts = str(e_vals[idx] or a_vals[idx] or "").strip()
                eff_day = ""
                if raw_ts:
                    try:
                        ts_v = pd.Timestamp(raw_ts)
                        if ts_v.tzinfo is not None and market_tz is not None:
                            ts_v = ts_v.tz_convert(market_tz)
                        eff_day = ts_v.strftime("%Y-%m-%d")
                    except (ValueError, TypeError):
                        eff_day = raw_ts[:10]
                factor = factor_on(history, eff_day) if eff_day else 1.0
                if np.isfinite(factor) and factor > 0.0 and factor != 1.0:
                    v_vals[idx] = json.dumps(fval * factor, separators=(",", ":"), ensure_ascii=False)
                    changed = True
            if not changed:
                return tbl
            v_idx = tbl.schema.get_field_index("value_json")
            return tbl.set_column(v_idx, "value_json", pa.array(v_vals, type=pa.string()))

        def _strip_empty_opt_cols(tbl: pa.Table) -> pa.Table:
            if columns is not None or tbl.num_rows == 0:
                return tbl
            drop_cols = [c for c in opt_keys if c in tbl.schema.names and tbl.column(c).null_count == tbl.num_rows]
            return tbl.drop(drop_cols) if drop_cols else tbl

        def _read_verified_parquet():
            if not (cache_pq.is_file() and not cache_pq.is_symlink() and cache_sha_p.is_file() and not cache_sha_p.is_symlink()):
                return None
            try:
                expected_pq_sha = cache_sha_p.read_text(encoding="utf-8").strip()
                if len(expected_pq_sha) != 64 or _sha256_file(cache_pq) != expected_pq_sha:
                    return None
                schema = pq.read_schema(cache_pq)
                schema_names = set(schema.names)
                if not set(core_cols) <= schema_names:
                    return None
                raw_opt_meta = (schema.metadata or {}).get(b"raqs_attr_present_opts")
                present_opts_disk = json.loads(raw_opt_meta.decode("utf-8")) if raw_opt_meta else None
                if columns is not None:
                    req_list = list(columns)
                    present = [c for c in req_list if c in schema_names]
                    tbl = pq.read_table(cache_pq, columns=present, filters=pq_filters or None, use_threads=False)
                    if len(present) < len(req_list):
                        n_r = tbl.num_rows
                        cols_map = {c: tbl.column(c) for c in present}
                        for c in req_list:
                            if c not in cols_map:
                                cols_map[c] = pa.array([None] * n_r, type=pa.string())
                        tbl = pa.table({c: cols_map[c] for c in req_list})
                    return _apply_liquidation_adjustment(tbl)
                read_cols = [*core_cols, *[c for c in (present_opts_disk or opt_keys) if c in schema_names]]
                tbl = pq.read_table(cache_pq, columns=read_cols, filters=pq_filters or None, use_threads=False)
                tbl = _strip_empty_opt_cols(tbl)
                return _apply_liquidation_adjustment(tbl)
            except Exception:
                return None

        cached_tbl = _read_verified_parquet()
        if cached_tbl is not None:
            return cached_tbl

        # Cold streaming build from SHA-256-verified `attributes.json`: for datasets >= cache threshold,
        # stream 64K-row batches directly into ParquetWriter (`compression_level=1`) so peak RSS stays < 80 MB!
        eligible_cache: dict[str, bool] = {}
        val_json_cache: dict[object, str] = {
            None: "null",
            True: "true",
            False: "false",
        }
        intern = sys.intern
        dumps = json.dumps

        def _encode_value(val: object) -> str:
            if val is None or type(val) is bool:
                return val_json_cache[val]
            if isinstance(val, str):
                cached_s = val_json_cache.get(val)
                if cached_s is not None:
                    return cached_s
                enc = dumps(val, separators=(",", ":"), ensure_ascii=False)
                if len(val_json_cache) < 4096:
                    val_json_cache[val] = enc
                return enc
            return dumps(val, separators=(",", ":"), ensure_ascii=False)

        attr_path = self.root / key / "attributes.json"
        meta_attr_rows = int((meta.get("attributes") or {}).get("rows") or 0)
        stream_to_disk = meta_attr_rows >= self._ATTR_PARQUET_CACHE_MIN_ROWS

        if stream_to_disk:
            tmp_pq = cache_pq.with_suffix(f".{uuid.uuid4().hex}.tmp")
            tmp_sha = cache_sha_p.with_suffix(f".{uuid.uuid4().hex}.tmp")
            writer = None
            total_rows = 0
            try:
                cache_dir.mkdir(parents=True, exist_ok=True)
                writer = pq.ParquetWriter(
                    tmp_pq,
                    fixed_schema,
                    compression="zstd",
                    compression_level=1,
                    use_dictionary=True,
                    write_statistics=True,
                )
                for batch in _iter_json_array_batches(attr_path, batch_size=65_536):
                    b_inst: list[str] = []
                    b_field: list[str] = []
                    b_eff: list[str] = []
                    b_avail: list[str] = []
                    b_val: list[str] = []
                    b_opts: dict[str, list[str | None]] = {ok: [] for ok in opt_keys}
                    for rec in batch:
                        fld = rec["field"]
                        ok = eligible_cache.get(fld)
                        if ok is None:
                            ok = bool(field_pit_status(meta, fld)["pit_eligible"])
                            eligible_cache[fld] = ok
                        if not ok:
                            continue
                        b_inst.append(intern(rec["instrument"]))
                        b_field.append(intern(fld))
                        b_eff.append(intern(rec["effective_at"]))
                        b_avail.append(intern(rec["available_at"]))
                        b_val.append(_encode_value(rec.get("value")))
                        if len(rec) > 5:
                            for opt_k in opt_keys:
                                ov = rec.get(opt_k)
                                b_opts[opt_k].append(None if ov is None else str(ov))
                        else:
                            for opt_k in opt_keys:
                                b_opts[opt_k].append(None)
                    if b_inst:
                        arrs = [
                            pa.array(b_inst, type=pa.string()),
                            pa.array(b_field, type=pa.string()),
                            pa.array(b_eff, type=pa.string()),
                            pa.array(b_avail, type=pa.string()),
                            pa.array(b_val, type=pa.string()),
                            *(pa.array(b_opts[ok], type=pa.string()) for ok in opt_keys),
                        ]
                        writer.write_batch(pa.RecordBatch.from_arrays(arrs, schema=fixed_schema), row_group_size=65_536)
                        total_rows += len(b_inst)
                writer.close()
                writer = None
                pa.default_memory_pool().release_unused()
                if total_rows == 0:
                    tmp_pq.unlink(missing_ok=True)
                    return _empty_table()
                with tmp_pq.open("rb") as fh:
                    os.fsync(fh.fileno())
                pq_sha = _sha256_file(tmp_pq)
                os.replace(tmp_pq, cache_pq)
                with tmp_sha.open("x", encoding="utf-8") as fh:
                    fh.write(pq_sha)
                    fh.flush()
                    os.fsync(fh.fileno())
                os.replace(tmp_sha, cache_sha_p)
                pushed = _read_verified_parquet()
                if pushed is not None:
                    return pushed
            except OSError:
                if writer is not None:
                    try:
                        writer.close()
                    except Exception:
                        pass
                for leftover in (tmp_pq, tmp_sha):
                    try:
                        leftover.unlink(missing_ok=True)
                    except OSError:
                        pass

        # Small-dataset or read-only cache dir fallback (< 5,000 rows).
        chunk_cols: dict[str, list[pa.Array]] = {c: [] for c in core_cols}
        opt_chunk_cols: dict[str, list[pa.Array]] = {}
        seen_opts: set[str] = set()
        chunk_lengths: list[int] = []
        total_rows = 0
        for batch in _iter_json_array_batches(attr_path, batch_size=65_536):
            b_inst = []
            b_field = []
            b_eff = []
            b_avail = []
            b_val = []
            b_opts = {ok: [] for ok in seen_opts}
            b_n = 0
            for rec in batch:
                fld = rec["field"]
                ok = eligible_cache.get(fld)
                if ok is None:
                    ok = bool(field_pit_status(meta, fld)["pit_eligible"])
                    eligible_cache[fld] = ok
                if not ok:
                    continue
                b_inst.append(intern(rec["instrument"]))
                b_field.append(intern(fld))
                b_eff.append(intern(rec["effective_at"]))
                b_avail.append(intern(rec["available_at"]))
                b_val.append(_encode_value(rec.get("value")))
                if len(rec) > 5:
                    for opt_k in opt_keys:
                        if opt_k in rec and opt_k not in seen_opts:
                            seen_opts.add(opt_k)
                            opt_chunk_cols[opt_k] = [pa.nulls(cl, type=pa.string()) for cl in chunk_lengths]
                            b_opts[opt_k] = [None] * b_n
                for opt_k, opt_buf in b_opts.items():
                    ov = rec.get(opt_k)
                    opt_buf.append(None if ov is None else str(ov))
                b_n += 1
            if b_n > 0:
                chunk_cols["instrument"].append(pa.array(b_inst, type=pa.string()))
                chunk_cols["field"].append(pa.array(b_field, type=pa.string()))
                chunk_cols["effective_at"].append(pa.array(b_eff, type=pa.string()))
                chunk_cols["available_at"].append(pa.array(b_avail, type=pa.string()))
                chunk_cols["value_json"].append(pa.array(b_val, type=pa.string()))
                for opt_k, opt_buf in b_opts.items():
                    opt_chunk_cols[opt_k].append(pa.array(opt_buf, type=pa.string()))
                chunk_lengths.append(b_n)
                total_rows += b_n

        if total_rows == 0:
            return _empty_table()

        present_opts = [ok for ok in opt_keys if ok in seen_opts]
        table_cols: dict[str, pa.ChunkedArray] = {
            c: pa.chunked_array(chunk_cols[c], type=pa.string()) for c in core_cols
        }
        for ok in present_opts:
            table_cols[ok] = pa.chunked_array(opt_chunk_cols[ok], type=pa.string())
        full_tbl = pa.table(table_cols)

        mask: pa.ChunkedArray | None = None

        def _and_mask(cur, cond):
            return cond if cur is None else pc.and_(cur, cond)

        if field_list is not None:
            mask = _and_mask(mask, pc.is_in(full_tbl.column("field"), value_set=pa.array(field_list, type=pa.string())))
        if inst_list is not None:
            mask = _and_mask(
                mask, pc.is_in(full_tbl.column("instrument"), value_set=pa.array(inst_list, type=pa.string()))
            )
        if norm_ts is not None:
            mask = _and_mask(mask, pc.less_equal(full_tbl.column("available_at"), norm_ts))
            mask = _and_mask(mask, pc.less_equal(full_tbl.column("effective_at"), norm_ts))
        filtered = full_tbl.filter(mask) if mask is not None else full_tbl
        if columns is not None:
            req_list = list(columns)
            s_names = set(filtered.schema.names)
            n_r = filtered.num_rows
            out_cols = {
                c: (filtered.column(c) if c in s_names else pa.array([None] * n_r, type=pa.string()))
                for c in req_list
            }
            return _apply_liquidation_adjustment(pa.table(out_cols))
        return _apply_liquidation_adjustment(filtered)


def carried_prices(
    frame: pd.DataFrame,
    field: str,
    *,
    attributes: list[dict] | None = None,
    region: str = "cn",
    boundary: str | None = None,
    clock=None,
    calendar: list[str] | tuple[str, ...] | None = None,
) -> pd.DataFrame:
    """One price field by date and instrument, a missing bar carrying the last known price across temporary
    suspensions. A missing open uses the latest prior close, never that bar's later close.
    Before a stock's first bar there is no price.

    When point-in-time `attributes` with `delisted=True` events are supplied, valuation is strictly causal and
    prefix-invariant (CX-RA-19 / MCA-RB1-01):
      - `boundary` defaults to `"open"` for `field == "open"` and `"close"` otherwise so intraday liquidation
        announcements after the open never leak backwards into the day's opening valuation.
      - Market region and clock resolve through `universe.dataset_clock_context` (ignoring stale default CN sessions
        when evaluating non-CN regions).
      - Before `first_delisted_date`: normal bar or suspended carried price (zero look-ahead from future delisting).
      - On `first_delisted_date`: observed bar if present; otherwise `delist_day_liquidation_price` ONLY if already
        visible at `(first_delisted_date, effective_boundary)` (including explicit `0.0`); otherwise the prior carried
        price (never retroactively overwritten by a later liquidation announcement).
      - Strictly after `first_delisted_date`: observed residual bar if present; otherwise a newly visible
        `liquidation_price` or revision ONLY on the session it first becomes visible; otherwise `NaN`
        (terminating infinite `.ffill()` without fabricating post-delisting marks).
    """
    prices = frame.pivot(index="date", columns="instrument", values=field).sort_index()
    full_index = sorted(set(prices.index) | set(calendar)) if calendar else None
    if full_index is not None:
        prices = prices.reindex(full_index)
    if field == "open":
        close_piv = frame.pivot(index="date", columns="instrument", values="close").sort_index()
        if full_index is not None:
            close_piv = close_piv.reindex(full_index)
        previous_close = close_piv.ffill().shift(1)
        carried = prices.combine_first(previous_close)
    else:
        carried = prices.ffill()

    if attributes:
        from raqs.universe import dataset_clock_context

        effective_boundary = ("open" if field == "open" else "close") if boundary is None else boundary
        clock_dict = clock.model_dump(mode="json") if hasattr(clock, "model_dump") else clock
        clock_meta = {"source": {"clock": clock_dict}} if isinstance(clock_dict, dict) and clock_dict else None
        resolved_region, resolved_clock = dataset_clock_context(clock_meta, frame, region=region)
        effective_clock = (
            clock
            if (clock is not None and not isinstance(clock, dict) and not hasattr(clock, "model_dump"))
            else resolved_clock
        )
        delisted = delisted_sessions(
            attributes,
            list(carried.index),
            region=resolved_region,
            boundary=effective_boundary,
            clock=effective_clock,
        )
        for code, info in delisted.items():
            if code not in carried.columns:
                continue
            cutoff = info["first_delisted_date"]
            delist_liq = info["delist_day_liquidation_price"]
            settlement_by_day = {ev["date"]: float(ev["price"]) for ev in info["settlement_events"]}
            if delist_liq is not None and cutoff in carried.index and pd.isna(prices.at[cutoff, code]):
                carried.at[cutoff, code] = float(delist_liq)
            for day in carried.index:
                if day <= cutoff:
                    continue
                if pd.notna(prices.at[day, code]):
                    carried.at[day, code] = float(prices.at[day, code])
                elif day in settlement_by_day:
                    carried.at[day, code] = settlement_by_day[day]
                else:
                    carried.at[day, code] = np.nan
    return carried


@functools.lru_cache(maxsize=16)
def _simulated_market_cached(seed: int, assets: int, days: int) -> tuple[pd.DataFrame, dict]:
    rng = np.random.default_rng(seed)
    dates = pd.bdate_range("2022-01-03", periods=days)
    market = rng.normal(0.0001, 0.007, days)
    rows = []
    for asset in range(assets):
        price, latent, beta = float(rng.uniform(15, 120)), 0.0, rng.uniform(0.6, 1.4)
        for index, day in enumerate(dates):
            persistence = 0.4 * np.sin(index / 33 + asset)
            latent = persistence * latent + rng.normal(0, 0.009)
            overnight = rng.normal(0, 0.002)
            opening = price * np.exp(overnight)
            close = opening * np.exp(beta * market[index] + latent)
            spread = abs(rng.normal(0.004, 0.002))
            volume = int(rng.lognormal(13.5, 0.6))
            if rng.random() < 0.012:
                opening, close, volume = price, price, 0
            rows.append(
                {
                    "date": day.strftime("%Y-%m-%d"),
                    "instrument": f"SIM{asset:04d}",
                    "open": opening,
                    "high": max(opening, close) * (1 + spread),
                    "low": min(opening, close) / (1 + spread),
                    "close": close,
                    "volume": volume,
                }
            )
            price = close
    return pd.DataFrame(rows), {
        "name": "stochastic-daily-market",
        "kind": "simulated",
        "seed": seed,
        "generator": "regime-ar-ohlcv-v1",
        "point_in_time_universe": True,
        "corporate_actions": "none generated",
        "adjustment": "raw",
    }


def simulated_market(seed: int = 17, assets: int = 8, days: int = 160) -> tuple[pd.DataFrame, dict]:
    """Stochastic regimes and liquidity, with no encoded best candidate or expected answer."""
    frame, source = _simulated_market_cached(int(seed), int(assets), int(days))
    return frame.copy(deep=True), copy.deepcopy(source)


@functools.lru_cache(maxsize=16)
def _simulated_research_market_cached(seed: int, assets: int, days: int):
    frame, source = _simulated_market_cached(seed, assets, days)
    rng = np.random.default_rng(seed + 1)
    dates, symbols = sorted(frame.date.unique()), sorted(frame.instrument.unique())
    records = []
    for i, symbol in enumerate(symbols):
        for field, value in (
            ("industry", f"SECTOR{i % 4}"),
            ("member", True),
            ("st", False),
            ("tradable", True),
        ):
            records.append(
                {
                    "instrument": symbol,
                    "field": field,
                    "value": value,
                    "effective_at": dates[0] + "T00:00:00+08:00",
                    "available_at": dates[0] + "T00:00:00+08:00",
                }
            )
        shares = float(rng.uniform(1e8, 2e9))
        for row in frame[frame.instrument == symbol].itertuples():
            records.append(
                {
                    "instrument": symbol,
                    "field": "market_cap",
                    "value": shares * row.close,
                    "effective_at": row.date + "T15:00:00+08:00",
                    "available_at": row.date + "T15:00:00+08:00",
                }
            )
        if i % 9 == 0:
            for n, value in ((days // 2, False), (days * 3 // 4, True)):
                records.append(
                    {
                        "instrument": symbol,
                        "field": "member",
                        "value": value,
                        "effective_at": dates[n] + "T00:00:00+08:00",
                        "available_at": dates[n] + "T00:00:00+08:00",
                    }
                )
    source = {
        **source,
        "name": "synthetic-pit-research-market",
        "limitations": [
            "Synthetic price/attribute contracts, not empirical industry rotation or market evidence"
        ],
    }
    return (
        frame,
        source,
        pd.DataFrame(records),
        {
            "name": "synthetic-historical-attributes",
            "kind": "simulated",
            "generator": "pit-attributes-v1",
            "market_cap_unit": "CNY",
            "market_cap_basis": "synthetic shares times close",
            "industry_classification": "four synthetic sectors",
            "field_provenance": {
                "industry": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
                "member": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
                "st": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
                "tradable": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
                "market_cap": {"pit_grade": "pit_verified", "pit_eligible": True, "source": "simulated"},
            },
        },
    )


def simulated_research_market(seed=20261015, assets=40, days=180):
    """Explicit synthetic historical attributes; no encoded winning method or expected IC."""
    frame, source, attrs, attrs_source = _simulated_research_market_cached(int(seed), int(assets), int(days))
    return frame.copy(deep=True), copy.deepcopy(source), attrs.copy(deep=True), copy.deepcopy(attrs_source)


def back_adjusted(frame: pd.DataFrame, events: dict, *, inplace: bool = False) -> pd.DataFrame:
    """Prices back-adjusted for dividends and splits from each instrument's factor history, volume in adjusted shares,
    and the factor itself: price / factor is the traded price and amount * factor the traded shares.

    Back-adjustment is anchored at listing, so a day's adjusted price never depends on later events."""
    if not inplace:
        frame = frame.copy()
    factor = np.ones(len(frame), dtype=np.float64)
    if len(frame) and events:
        # Single O(N) grouping by instrument eliminates O(N * M) full-column scans (1,181 x 2.35M)
        inst_indices = frame.groupby("instrument", sort=False).indices
        sample_date = str(frame["date"].iloc[0])
        date_prefix = (
            frame["date"].to_numpy(copy=False)
            if len(sample_date) == 10 and "T" not in sample_date
            else frame["date"].str[:10].to_numpy()
        )
        for name, history in events.items():
            idx_arr = inst_indices.get(name)
            if idx_arr is None or not len(idx_arr) or not history:
                continue
            days, values = zip(*sorted((day[:10], float(value)) for day, value in history))
            pos = np.searchsorted(np.array(days), date_prefix[idx_arr], side="right") - 1
            factor[idx_arr] = np.where(pos >= 0, np.array(values, dtype=np.float64)[np.clip(pos, 0, None)], 1.0)
    # Back-adjustment scales ONLY OHLC prices (* factor) and volume (/ factor); turnover amount, turnover rate (turn),
    # daily pct_chg, valuations (pe_ttm/pb_mrq/ps_ttm/pcf_ncf_ttm), and intraday aggregates remain strictly unscaled
    # so ($amount / $volume) / $close === vwap_raw / close_raw holds identically under any adjustment factor.
    for field in ("open", "high", "low", "close"):
        arr = frame[field].to_numpy(dtype=np.float64, copy=True)
        arr *= factor
        frame[field] = arr
    vol_arr = frame["volume"].to_numpy(dtype=np.float64, copy=True)
    vol_arr /= factor
    frame["volume"] = vol_arr
    frame["factor"] = factor
    return frame


def factor_on(history: list, day: str) -> float:
    """The back-adjustment factor in force on `day`, by the same rule as back_adjusted."""
    found = 1.0
    for event_day, value in sorted((event[:10], float(value)) for event, value in history or []):
        if event_day <= day[:10]:
            found = value
    return found


def normalize_volume(frame: pd.DataFrame) -> tuple[pd.DataFrame, int]:
    """Resolve common share/lot units by independent amount/price arithmetic; record the scale."""
    if "amount" not in frame:
        raise Refusal("volume_unit", "A declared volume unit or turnover amount is needed")
    positive = frame[(frame.volume > 0) & (frame.amount > 0)]
    if positive.empty:
        raise Refusal("volume_unit", "No observations to check volume units")
    valid = []
    for scale in (1, 100):
        vwap = positive.amount / (positive.volume * scale)
        agreement = ((vwap >= positive.low * 0.99) & (vwap <= positive.high * 1.01)).mean()
        if agreement >= 0.98:
            valid.append(scale)
    if len(valid) != 1:
        raise Refusal("volume_unit", "Amount/volume does not consistently identify a price-compatible unit")
    result = frame.copy()
    result["volume"] = result.volume * valid[0]
    return result, valid[0]


def ingest_report(store, path: Path, *, simulated: bool = False, resource_id=None, metadata=None) -> str:
    raw = Path(path).read_bytes()
    from raqs.documents import read_pages

    # PDF pages by their text layer, scanned pages by OCR (labelled), Word and slides by their structure (§75).
    pages = read_pages(Path(path))
    if not pages or not any(p["text"].strip() for p in pages):
        reasons = sorted({p["ocr"]["reason"] for p in pages if p.get("ocr", {}).get("reason")})
        raise Refusal("report_empty", "No readable text" + (f": {'; '.join(reasons)}" if reasons else ", not even by OCR"))
    ref = store.put(
        {
            "name": Path(path).name,
            "sha256": hashlib.sha256(raw).hexdigest(),
            "source_kind": "simulated" if simulated else "uploaded",
            "pages": pages,
        },
        kind="report",
        scope="shared",
    )
    from raqs.resources import Resources

    # The file it came from names its original's format (§161), whatever the title becomes.
    Resources(store).register_report(ref, raw, resource_id=resource_id, metadata={"file_name": Path(path).name, **(metadata or {})})
    return ref


@functools.lru_cache(maxsize=16)
def _simulated_intraday_cached(seed: int, assets: int, days: int, minutes: int):
    from zoneinfo import ZoneInfo

    rng = np.random.default_rng(seed)
    clock = MarketClock(timeframe="minute", compression=minutes)
    rows = []
    values = rng.uniform(20, 80, assets)
    for day in pd.bdate_range("2022-01-03", periods=days):
        for interval in clock.sessions:
            left, right = interval.split("-")
            stamps = pd.date_range(
                f"{day.date()}T{left}", f"{day.date()}T{right}", freq=f"{minutes}min", inclusive="left"
            )
            for stamp in stamps:
                common = rng.normal(0, 0.001)
                for index in range(assets):
                    opening = values[index] * np.exp(rng.normal(0, 0.0002))
                    closing = opening * np.exp(common + rng.normal(0, 0.002))
                    values[index] = closing
                    spread = abs(rng.normal(0, 0.001))
                    rows.append(
                        {
                            "date": stamp.isoformat(),
                            "instrument": f"SIM{index:04d}",
                            "open": opening,
                            "high": max(opening, closing) * (1 + spread),
                            "low": min(opening, closing) / (1 + spread),
                            "close": closing,
                            "volume": int(rng.lognormal(12, 0.7)),
                            "available_at": (stamp + pd.Timedelta(minutes=minutes))
                            .to_pydatetime()
                            .replace(tzinfo=ZoneInfo(clock.timezone))
                            .isoformat(),
                        }
                    )
    return pd.DataFrame(rows), {
        "name": f"Seeded {minutes}-minute market {seed}",
        "kind": "simulated",
        "clock": clock.model_dump(mode="json"),
        "limitations": ["Synthetic bars validate contracts and execution, not economic performance"],
    }


def simulated_intraday(seed=20261016, assets=8, days=15, minutes=5):
    """Explicit stochastic bars with session gaps and bar-completion availability."""
    frame, source = _simulated_intraday_cached(int(seed), int(assets), int(days), int(minutes))
    return frame.copy(deep=True), copy.deepcopy(source)


def resample_dataset(datasets, dataset_id, minutes):
    """Aggregate real finer bars within actual sessions; never invent finer prices."""
    metadata = datasets.metadata(dataset_id)
    original = MarketClock.model_validate(metadata["source"].get("clock", {}))
    if original.timeframe != "minute" or minutes < original.compression or minutes % original.compression:
        raise Refusal(
            "data_resample", "Target interval must be an integer multiple of real intraday input bars"
        )
    clock = original.model_copy(update={"compression": minutes})
    # The source's own bars: the resampled dataset carries its adjustment factors, which reading applies once.
    frame = datasets.frame(dataset_id, adjusted=False)
    frame["stamp"] = pd.to_datetime(frame.date)
    output = []
    for (instrument, day), group in frame.groupby(["instrument", frame.stamp.dt.date]):
        for interval in original.sessions:
            left, right = interval.split("-")
            beginning = pd.Timestamp(f"{day}T{left}")
            ending = pd.Timestamp(f"{day}T{right}")
            rows = group[(group.stamp >= beginning) & (group.stamp < ending)]
            if rows.empty:
                continue
            for stamp, bucket in rows.set_index("stamp").resample(
                f"{minutes}min", origin=beginning, closed="left", label="left"
            ):
                if not len(bucket):
                    continue
                if (
                    len(bucket) != minutes // original.compression
                    or stamp + pd.Timedelta(minutes=minutes) > ending
                ):
                    raise Refusal(
                        "data_resample_incomplete",
                        "An aggregation window lacks required source bars or crosses a session boundary",
                    )
                output.append(
                    {
                        "date": stamp.isoformat(),
                        "instrument": instrument,
                        "open": float(bucket.open.iloc[0]),
                        "high": float(bucket.high.max()),
                        "low": float(bucket.low.min()),
                        "close": float(bucket.close.iloc[-1]),
                        "volume": float(bucket.volume.sum()),
                        "available_at": pd.to_datetime(bucket.available_at, utc=True).max().isoformat(),
                    }
                )
    if not output:
        raise Refusal("data_resample_empty", "No complete aggregation windows")
    return datasets.register(
        pd.DataFrame(output),
        {
            **metadata["source"],
            "name": f"{metadata['source']['name']} · {minutes}-minute",
            "clock": clock.model_dump(mode="json"),
            "derived": {
                "from": dataset_id,
                "kind": "resample",
                "minutes": minutes,
                "source_sha256": metadata["sha256"],
            },
            "derived_from": dataset_id,
            "derived_source_sha256": metadata["sha256"],
        },
        attributes=pd.DataFrame(datasets.attributes(dataset_id)) if "attributes" in metadata else None,
        attributes_source=metadata.get("attributes", {}).get("source"),
    )

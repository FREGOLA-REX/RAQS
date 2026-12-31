"""Daily decision clocks, bitemporal attributes and explainable universe selection."""

from __future__ import annotations

import json
from datetime import datetime, time, timezone
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd

from raqs.contracts import Refusal, canonical


class _ImmutableAttrsList(list):
    """Read-only list subclass that skips pandas `DataFrame.__finalize__` deepcopy storms on large `pool.attrs`."""

    def __deepcopy__(self, memo):
        return self

RESERVED = {
    "date",
    "instrument",
    "open",
    "high",
    "low",
    "close",
    "volume",
    "factor",
    "eligible",
    "reasons",
    "attribute_versions",
}


def timestamp(value):
    from raqs.clock import normalize_iso_z

    try:
        raw = normalize_iso_z(str(value).strip())
        stamp = datetime.fromisoformat(raw)
        if stamp.utcoffset() is None:
            raise ValueError("timezone missing")
        return stamp.astimezone(timezone.utc).isoformat(timespec="microseconds")
    except (ValueError, TypeError) as error:
        raise Refusal(
            "attribute_time", "Use explicit timezone-aware effective_at and available_at"
        ) from error


def decision_time(day, region, boundary="close", clock=None):
    raw_day = str(day).strip()
    if clock is not None or "t" in raw_day.lower() or " " in raw_day:
        from raqs.clock import instant
        from raqs.contracts import MarketClock

        return instant(
            raw_day,
            MarketClock.model_validate(
                clock
                or {
                    "timeframe": "minute",
                    "timezone": "Asia/Shanghai" if region == "cn" else "America/New_York",
                }
            ),
            boundary,
        )
    zone = "Asia/Shanghai" if region == "cn" else "America/New_York"
    if boundary == "open":
        clock = time(9, 30)
    elif boundary == "close":
        clock = time(15 if region == "cn" else 16)
    else:
        raise Refusal("universe_clock", "Use the declared daily open or close information boundary")
    return datetime.combine(datetime.fromisoformat(day).date(), clock, ZoneInfo(zone)).astimezone(
        timezone.utc
    )


def close_time(day, region):
    return decision_time(day, region)


_DEFAULT_CN_SESSIONS = ("09:30-11:30", "13:00-15:00")


def dataset_clock_context(
    metadata: dict | None,
    frame=None,
    *,
    region: str | None = None,
) -> tuple[str, dict | None]:
    """Single authoritative resolver for `(region, effective_clock)` shared by `universe`, `analytical`, `data`, `evidence`, `market`, and `workspace` (CX-RA-21)."""
    source = (metadata.get("source") or {}) if isinstance(metadata, dict) else {}
    clock = source.get("clock")
    if not clock and isinstance(metadata, dict):
        clock = metadata.get("clock")
    if not clock and frame is not None:
        clock = getattr(frame, "attrs", {}).get("clock")
    tz = str((clock or {}).get("timezone", "")) if isinstance(clock, dict) else ""
    resolved_region = region or source.get("region") or ("us" if "New_York" in tz else "cn")
    effective_clock = None
    if isinstance(clock, dict) and clock:
        if clock.get("timeframe") != "day":
            effective_clock = clock
        else:
            sessions = tuple(clock.get("sessions") or ())
            if sessions and not (resolved_region != "cn" and sessions == _DEFAULT_CN_SESSIONS):
                effective_clock = clock
    return resolved_region, effective_clock


def observation_exceeds_cutoff(
    obs: str,
    cutoff: str,
    *,
    region: str = "cn",
    clock: dict | None = None,
) -> bool:
    """Single authoritative PIT observation cutoff check shared by workspace and evidence guards (CODEX §14.18 / W3-RQ9-P0-05).

    - Date-only cutoff (`YYYY-MM-DD`): compares against market session close in exchange ZoneInfo;
      both tz-aware and naive intraday timestamps are localized and checked against session close.
    - Intraday cutoff (`T`/`t`/space): converts cutoff and observation (date-only -> session close) to UTC.
    - Malformed or unparseable timestamps ALWAYS fail closed (`True`).
    """
    from datetime import date as _date

    from raqs.clock import has_time_component, is_date_only, parse_iso_utc

    o = str(obs).strip()
    c = str(cutoff).strip()
    if not o or not c:
        return True
    c_has_time = has_time_component(c)
    o_has_time = has_time_component(o)
    if not c_has_time and not o_has_time:
        if not is_date_only(o) or not is_date_only(c):
            return True
        try:
            return _date.fromisoformat(o) > _date.fromisoformat(c)
        except ValueError:
            return True
    try:
        c_dt = parse_iso_utc(c, region=region, clock=clock, date_only_boundary="close")
        o_dt = parse_iso_utc(o, region=region, clock=clock, date_only_boundary="close")
        return o_dt > c_dt
    except Exception:
        return True


_OPTIONAL_ATTR_STR_FIELDS = ("fiscal_period", "report_type", "revision_id", "supersedes", "disclosure_source")


def _has_timestamp_value(raw: object) -> bool:
    """True iff `raw` is a non-missing, non-empty timestamp sentinel (rejects None, empty/blank str, NaN, pd.NaT, pd.NA)."""
    if raw is None:
        return False
    if isinstance(raw, str):
        return bool(raw.strip())
    try:
        if bool(pd.isna(raw)):
            return False
    except (TypeError, ValueError):
        pass
    return True


def _clean_optional_str(item: dict, key: str) -> str | None:
    if key not in item:
        return None
    raw = item[key]
    if raw is None or (isinstance(raw, float) and np.isnan(raw)):
        return None
    try:
        if not isinstance(raw, str) and bool(pd.isna(raw)):
            return None
    except (TypeError, ValueError):
        pass
    if not isinstance(raw, str) or not raw.strip():
        raise Refusal("attribute_contract", f"{key} must be a non-empty string when provided")
    return raw.strip()


def normalize_attributes(frame):
    columns = set(frame)
    required = {"instrument", "field", "effective_at", "value"}
    if not required <= columns or ("available_at" not in columns and "announced_at" not in columns):
        missing = sorted((required | {"available_at"}) - columns)
        raise Refusal("attribute_columns", f"Missing {missing}")
    rows = []
    for item in frame.to_dict("records"):
        field, instrument = str(item["field"]), str(item["instrument"])
        if not field.isidentifier() or field.startswith("_") or field in RESERVED or not instrument.strip():
            raise Refusal("attribute_field", "Use named attributes separate from prices and identity")
        value = item["value"]
        if isinstance(value, np.generic):
            value = value.item()
        if value is None or (isinstance(value, float) and np.isnan(value)):
            value = None
        elif field in {"member", "st", "tradable", "delisted"}:
            if isinstance(value, str) and value.lower() in {"true", "false"}:
                value = value.lower() == "true"
            if type(value) is not bool:
                raise Refusal("attribute_type", f"{field} must be a boolean or missing")
        elif field == "market_cap":
            value = float(value)
            if not np.isfinite(value) or value <= 0:
                raise Refusal("attribute_type", "market_cap must be positive and finite")
        elif field == "liquidation_price":
            value = float(value)
            if not np.isfinite(value) or value < 0:
                raise Refusal("attribute_type", "liquidation_price must be non-negative and finite")
        elif field == "industry":
            if not isinstance(value, str) or not value.strip():
                raise Refusal("attribute_type", "industry must be a nonempty classification label")
        elif isinstance(value, str):
            try:
                parsed = json.loads(value)
                if parsed is None or isinstance(parsed, (str, int, float, bool)):
                    value = parsed
            except (json.JSONDecodeError, ValueError):
                pass
            if isinstance(value, float) and not np.isfinite(value):
                raise Refusal("attribute_type", "Custom numerical attributes must be finite")
        elif not isinstance(value, (str, int, float, bool)) or (
            isinstance(value, float) and not np.isfinite(value)
        ):
            raise Refusal("attribute_type", "Attribute values must be finite scalars or missing")

        raw_announced = item.get("announced_at")
        has_announced = _has_timestamp_value(raw_announced)
        announced_ts = timestamp(raw_announced) if has_announced else None

        raw_available = item.get("available_at")
        has_available = _has_timestamp_value(raw_available)
        is_disclosure_attr = any(
            _clean_optional_str(item, opt_k) is not None
            for opt_k in ("fiscal_period", "report_type", "disclosure_source")
        ) or bool(item.get("require_explicit_available_at"))
        if has_available:
            available_ts = timestamp(raw_available)
        elif is_disclosure_attr:
            # DF-03: Financial & disclosure attributes MUST supply explicit post_close_rollover available_at
            # and can never silently fall back to raw announced_at.
            raise Refusal(
                "attribute_time",
                "Financial and disclosure attributes require explicit post-close rolled-over available_at",
            )
        elif announced_ts is not None:
            available_ts = announced_ts
        else:
            raise Refusal("attribute_time", "Use explicit timezone-aware effective_at and available_at")
        if announced_ts is not None and available_ts < announced_ts:
            raise Refusal("attribute_time", "available_at cannot precede announced_at")

        extra: dict[str, object] = {}
        if announced_ts is not None:
            extra["announced_at"] = announced_ts
        for opt_key in _OPTIONAL_ATTR_STR_FIELDS:
            cleaned = _clean_optional_str(item, opt_key)
            if cleaned is not None:
                extra[opt_key] = cleaned
        raw_ingested = item.get("ingested_at")
        if _has_timestamp_value(raw_ingested):
            extra["ingested_at"] = timestamp(raw_ingested)

        if (extra.get("report_type") or extra.get("supersedes")) and not extra.get("fiscal_period"):
            raise Refusal("attribute_contract", "Dual-version revision metadata (report_type/supersedes) requires fiscal_period")
        if extra.get("supersedes") and extra.get("supersedes") == extra.get("revision_id"):
            raise Refusal("attribute_contract", "A revision cannot supersede itself")

        rows.append(
            {
                "instrument": instrument,
                "field": field,
                "effective_at": timestamp(item["effective_at"]),
                "available_at": available_ts,
                "value": value,
                **extra,
            }
        )

    rows.sort(
        key=lambda r: (
            r["instrument"],
            r["field"],
            r.get("fiscal_period") or "",
            r.get("report_type") or "",
            r["effective_at"],
            r["available_at"],
            r.get("revision_id") or "",
        )
    )
    keys = [
        (
            r["instrument"],
            r["field"],
            r.get("fiscal_period") or "",
            r.get("report_type") or "",
            r.get("revision_id") or "",
            r["effective_at"],
            r["available_at"],
        )
        for r in rows
    ]
    if len(keys) != len(set(keys)):
        raise Refusal("attribute_duplicate", "Duplicate attribute version")

    # Validate dual-version revision chains per (instrument, field, fiscal_period): unique revision_id,
    # non-future supersedes target, and acyclic chain.
    revisions_by_period: dict[tuple[str, str, str], dict[str, dict]] = {}
    for row in rows:
        fp = row.get("fiscal_period")
        rev = row.get("revision_id")
        if fp is not None and rev is not None:
            bucket = revisions_by_period.setdefault((row["instrument"], row["field"], fp), {})
            if rev in bucket:
                raise Refusal("attribute_duplicate", f"Duplicate revision_id '{rev}' for {row['instrument']} {row['field']} {fp}")
            bucket[rev] = row
    for row in rows:
        sup = row.get("supersedes")
        if sup is None:
            continue
        bucket = revisions_by_period.get((row["instrument"], row["field"], row["fiscal_period"]), {})
        if sup not in bucket:
            raise Refusal("attribute_contract", f"supersedes target '{sup}' not found for {row['instrument']} {row['field']} {row['fiscal_period']}")
        parent_row = bucket[sup]
        if parent_row["available_at"] > row["available_at"] or max(
            parent_row["effective_at"], parent_row["available_at"]
        ) > max(row["effective_at"], row["available_at"]):
            raise Refusal(
                "attribute_contract",
                f"Revision '{row.get('revision_id') or ''}' cannot supersede a later-disclosed or later-visible revision '{sup}'",
            )
        seen = {row.get("revision_id")} if row.get("revision_id") else set()
        cursor = sup
        while cursor:
            if cursor in seen:
                raise Refusal("attribute_contract", f"Cyclic supersedes chain on {row['instrument']} {row['field']} {row['fiscal_period']}")
            seen.add(cursor)
            cursor = bucket.get(cursor, {}).get("supersedes")

    # Fail closed on ambiguous same-timestamp versions within the same (instrument, field, fiscal_period)
    # that lack an explicit supersedes dominance relationship.
    by_moment: dict[tuple[str, str, str, str, str], list[dict]] = {}
    for row in rows:
        moment_key = (
            row["instrument"],
            row["field"],
            row.get("fiscal_period") or "",
            row["available_at"],
            row["effective_at"],
        )
        by_moment.setdefault(moment_key, []).append(row)
    for (inst, fld, fp, avail, eff), group in by_moment.items():
        if len(group) <= 1:
            continue
        if not fp:
            raise Refusal(
                "attribute_conflict",
                f"Ambiguous same-timestamp versions for {inst} {fld} at available_at={avail}, effective_at={eff}",
            )
        bucket = revisions_by_period.get((inst, fld, fp), {})
        for idx, left in enumerate(group):
            for right in group[idx + 1 :]:
                if not (_revision_precedes(left, right, bucket) or _revision_precedes(right, left, bucket)):
                    raise Refusal(
                        "attribute_conflict",
                        f"Ambiguous same-timestamp versions for {inst} {fld} {fp} at available_at={avail}, "
                        f"effective_at={eff}; declare an explicit supersedes chain or distinct available_at",
                    )
    return rows


def _revision_precedes(older: dict, newer: dict, by_revision: dict[str, dict] | None = None) -> bool:
    """True when `newer` explicitly supersedes `older` (directly or transitively) via revision_id/supersedes."""
    older_id = older.get("revision_id")
    target = newer.get("supersedes")
    if not older_id or not target:
        return False
    seen = set()
    while target and target not in seen:
        if target == older_id:
            return True
        seen.add(target)
        parent = (by_revision or {}).get(target)
        target = parent.get("supersedes") if parent else None
    return False


def _revision_depth(row: dict, bucket: dict[str, dict]) -> int:
    """Topological depth along the `supersedes` chain within one `(instrument, field, fiscal_period)`."""
    depth = 0
    seen = {row.get("revision_id")} if row.get("revision_id") else set()
    cursor = row.get("supersedes")
    while cursor and cursor not in seen:
        seen.add(cursor)
        depth += 1
        parent = bucket.get(cursor)
        cursor = parent.get("supersedes") if parent else None
    return depth


def _order_bitemporal_events(records) -> list[dict]:
    """Order bitemporal records by visibility moment, disclosure timestamp, per-period `supersedes` topological depth, then `effective_at`."""
    items = list(records)
    if not items:
        return items
    has_fiscal_revisions = any(row.get("fiscal_period") is not None for row in items)
    if not has_fiscal_revisions:
        # Fast exact path when no bitemporal fiscal_period/supersedes revisions exist (identical sort order)
        return sorted(
            items,
            key=lambda row: (
                row["effective_at"] if row["effective_at"] >= row["available_at"] else row["available_at"],
                row["available_at"],
                row["effective_at"],
                row.get("revision_id") or "",
            ),
        )
    revisions_by_period: dict[tuple[str, str, str], dict[str, dict]] = {}
    for row in items:
        fp = row.get("fiscal_period")
        rev = row.get("revision_id")
        if fp is not None and rev is not None:
            revisions_by_period.setdefault((row["instrument"], row["field"], fp), {})[rev] = row
    return sorted(
        items,
        key=lambda row: (
            max(row["effective_at"], row["available_at"]),
            row["available_at"],
            _revision_depth(
                row,
                revisions_by_period.get((row["instrument"], row["field"], row["fiscal_period"]), {})
                if row.get("fiscal_period") is not None
                else {},
            ),
            row["effective_at"],
            row.get("fiscal_period") or "",
            row.get("report_type") or "",
            row.get("revision_id") or "",
        ),
    )


def _apply_visible_batch(known, batch, periods):
    """Pre-index all visible revision_ids in `batch` per `(instrument, field, fiscal_period)` before applying
    so transitive multi-hop `supersedes` resolution is strictly invariant to processing order within a visibility step."""
    if not batch:
        return
    if periods is not None:
        for row in batch:
            fp = row.get("fiscal_period")
            rev = row.get("revision_id")
            if fp is not None and rev is not None:
                (
                    periods.setdefault(row["instrument"], {})
                    .setdefault(row["field"], {})
                    .setdefault("by_revision", {})
                    .setdefault(fp, {})[rev]
                ) = row
    for row in batch:
        apply_version(known, row, periods)


def _same_record_identity(a: dict, b: dict) -> bool:
    return (
        a.get("instrument") == b.get("instrument")
        and a.get("field") == b.get("field")
        and a.get("fiscal_period") == b.get("fiscal_period")
        and a.get("report_type") == b.get("report_type")
        and a.get("revision_id") == b.get("revision_id")
        and a.get("supersedes") == b.get("supersedes")
        and a.get("effective_at") == b.get("effective_at")
        and a.get("available_at") == b.get("available_at")
        and a.get("value") == b.get("value")
    )


def _compare_same_period_versions(
    current: dict,
    candidate: dict,
    by_revision: dict[str, dict] | None = None,
) -> int:
    """Single authoritative version dominance comparator within one `(instrument, field, fiscal_period)`.

    Returns +1 when `candidate` strictly dominates `current`, -1 when `current` strictly dominates `candidate`
    (ensuring an ancestor NEVER overwrites its descendant), and 0 on an unlinked same-timestamp tie.
    """
    if candidate is current:
        return 0
    if _revision_precedes(current, candidate, by_revision):
        return 1
    if _revision_precedes(candidate, current, by_revision):
        return -1
    cand_time = (candidate["available_at"], candidate["effective_at"])
    curr_time = (current["available_at"], current["effective_at"])
    if cand_time > curr_time:
        return 1
    if cand_time < curr_time:
        return -1
    return 0


def _select_same_period_version(
    current: dict | None,
    candidate: dict,
    period_revs: dict[str, dict] | None,
    scope: str,
) -> dict:
    """Select the authoritative version for `by_key`, `by_period`, or same-period scalar state."""
    if current is None:
        return candidate
    cmp = _compare_same_period_versions(current, candidate, period_revs)
    if cmp > 0:
        return candidate
    if cmp < 0:
        return current
    if _same_record_identity(current, candidate):
        return current
    raise Refusal(
        "attribute_conflict",
        f"Ambiguous same-timestamp versions in {scope} for {candidate['instrument']} {candidate['field']} "
        f"{candidate.get('fiscal_period') or ''}: declare an explicit supersedes chain or distinct available_at",
    )


def apply_version(known, row, periods=None):
    """Apply a visible bitemporal attribute record without silently dropping cross-period disclosures.

    Standard scalar fields retain the latest `(effective_at, available_at)` version (failing closed on
    unlinked same-timestamp conflicts). Dual-version financial/announcement fields carrying `fiscal_period`
    additionally preserve every `(fiscal_period, report_type)` revision in `periods` and share one
    authoritative version dominance rule (`_select_same_period_version`) across `by_key`, `by_period`,
    and same-period scalar state: explicit `supersedes` descendants strictly dominate their ancestors
    regardless of processing order or `revision_id` sort order, `(available_at, effective_at)` decides
    non-linked pairs strictly, and unlinked same-timestamp conflicts fail closed.
    """
    fields = known.setdefault(row["instrument"], {})
    previous = fields.get(row["field"])
    fiscal_period = row.get("fiscal_period")
    if fiscal_period is not None:
        period_revs = None
        if periods is not None:
            field_periods = periods.setdefault(row["instrument"], {}).setdefault(row["field"], {})
            by_key = field_periods.setdefault("by_key", {})
            by_period = field_periods.setdefault("by_period", {})
            by_revision = field_periods.setdefault("by_revision", {})
            period_revs = by_revision.setdefault(fiscal_period, {})
            if row.get("revision_id"):
                period_revs[row["revision_id"]] = row
            period_key = (fiscal_period, row.get("report_type") or "")
            by_key[period_key] = _select_same_period_version(
                by_key.get(period_key), row, period_revs, scope="by_key"
            )
            by_period[fiscal_period] = _select_same_period_version(
                by_period.get(fiscal_period), row, period_revs, scope="by_period"
            )
            # Single source of truth (CX-RA-PERIOD): derive scalar latest directly from the live per-period
            # winners (and any recorded non-period scalar) so a superseded ancestor's effective_at can never
            # shadow a genuinely later live fiscal period.
            candidates = list(by_period.values())
            non_period = field_periods.get("non_period")
            if non_period is not None:
                candidates.append(non_period)
            elif previous is not None and previous.get("fiscal_period") is None:
                field_periods["non_period"] = previous
                candidates.append(previous)
            fields[row["field"]] = max(
                candidates,
                key=lambda r: (r["effective_at"], r["available_at"], r.get("fiscal_period") or ""),
            )
            return
        if previous is None:
            fields[row["field"]] = row
            return
        if previous.get("fiscal_period") == fiscal_period:
            fields[row["field"]] = _select_same_period_version(
                previous, row, period_revs, scope="latest"
            )
            return
        cand_cross = (row["effective_at"], row["available_at"], fiscal_period)
        prev_cross = (previous["effective_at"], previous["available_at"], previous.get("fiscal_period") or "")
        if cand_cross > prev_cross:
            fields[row["field"]] = row
        return
    if periods is not None:
        inst_map = periods.get(row["instrument"])
        if inst_map is not None and row["field"] in inst_map:
            field_periods = inst_map[row["field"]]
            existing_np = field_periods.get("non_period")
            if existing_np is None or (row["effective_at"], row["available_at"]) > (
                existing_np["effective_at"],
                existing_np["available_at"],
            ):
                field_periods["non_period"] = row
    if previous is None:
        fields[row["field"]] = row
        return
    if previous.get("fiscal_period") is not None:
        cand_cross = (row["effective_at"], row["available_at"], "")
        prev_cross = (previous["effective_at"], previous["available_at"], previous.get("fiscal_period") or "")
        if cand_cross > prev_cross:
            fields[row["field"]] = row
        return
    cand_time = (row["effective_at"], row["available_at"])
    prev_time = (previous["effective_at"], previous["available_at"])
    if cand_time > prev_time:
        fields[row["field"]] = row
    elif cand_time == prev_time and not _same_record_identity(previous, row):
        raise Refusal(
            "attribute_conflict",
            f"Ambiguous same-timestamp versions for {row['instrument']} {row['field']}: "
            f"effective_at={row['effective_at']}, available_at={row['available_at']}",
        )


def resolve_bitemporal_versions(
    records,
    as_of: str,
    *,
    instrument: str | None = None,
    field: str | None = None,
    region: str = "cn",
    boundary: str = "close",
    clock=None,
) -> dict:
    """Resolve visible bitemporal attribute versions at `as_of`, preserving all `(fiscal_period, report_type)` revisions.

    Post-close announcements roll forward to the next trading decision boundary via `decision_time()`.
    Returns `{"latest": {inst: {field: row}}, "periods": {inst: {field: {"by_period": ..., "by_key": ...}}}}`.
    """
    from raqs.clock import has_explicit_tz

    if has_explicit_tz(str(as_of)):
        moment = timestamp(as_of)
    else:
        clock_dict = clock.model_dump(mode="json") if hasattr(clock, "model_dump") else clock
        clock_meta = {"source": {"clock": clock_dict}} if isinstance(clock_dict, dict) and clock_dict else None
        resolved_region, resolved_clock = dataset_clock_context(clock_meta, region=region)
        effective_clock = (
            clock
            if (clock is not None and not isinstance(clock, dict) and not hasattr(clock, "model_dump"))
            else resolved_clock
        )
        moment = timestamp(decision_time(as_of, resolved_region, boundary, effective_clock).isoformat())
    filtered = [
        row
        for row in records
        if (instrument is None or row["instrument"] == instrument)
        and (field is None or row["field"] == field)
    ]
    events = _order_bitemporal_events(filtered)
    known: dict = {}
    periods: dict = {}
    visible = [row for row in events if max(row["effective_at"], row["available_at"]) <= moment]
    _apply_visible_batch(known, visible, periods)
    return {"as_of_utc": moment, "latest": known, "periods": periods}


def numerical_fields(records):
    numerical = {
        r["field"] for r in records if r["value"] is not None and isinstance(r["value"], (int, float, bool))
    }
    categorical = {
        r["field"]
        for r in records
        if r["value"] is not None and not isinstance(r["value"], (int, float, bool))
    }
    if "factor" in numerical:
        raise Refusal("attribute_field", "factor is reserved for native price-adjustment semantics")
    return numerical - categorical


def required_fields(spec):
    return {
        *(["member"] if spec.require_member else []),
        *(["industry"] if spec.industries else []),
        *(["st"] if spec.exclude_st else []),
        *(["tradable"] if spec.require_tradable else []),
        *(["market_cap"] if spec.min_market_cap is not None else []),
    }


_PIT_ELIGIBLE_GRADES = frozenset({"pit_verified", "pit_proxy", "sampled_periodic"})


def validate_point_in_time_universe(source: dict | None) -> bool:
    """Strict boolean validation for `source.point_in_time_universe` at dataset registration (R2-M)."""
    if not isinstance(source, dict) or "point_in_time_universe" not in source:
        return False
    raw = source["point_in_time_universe"]
    if raw is None:
        return False
    if type(raw) is not bool:
        raise Refusal(
            "dataset_contract",
            "source.point_in_time_universe must be a strict boolean (true or false)",
        )
    return raw


def point_in_time_universe_enabled(metadata_or_source: dict | None) -> bool:
    """Single authoritative PIT-universe flag shared by registration, market_conventions, and research disclosure (R2-M).

    Accepts either dataset metadata (with `source`/`quality`) or a raw `source` dict.
    Never coerces non-boolean strings/integers (e.g. "false", 1) to True — fail-closed even on legacy dirty manifests.
    """
    if not isinstance(metadata_or_source, dict):
        return False
    if "source" in metadata_or_source and isinstance(metadata_or_source.get("source"), dict):
        source = metadata_or_source["source"]
        quality = metadata_or_source.get("quality") if isinstance(metadata_or_source.get("quality"), dict) else {}
        if "point_in_time_universe" in source:
            raw = source["point_in_time_universe"]
            if type(raw) is not bool or raw is False:
                return False
            return quality.get("point_in_time_universe") is not False
        q_val = quality.get("point_in_time_universe")
        return type(q_val) is bool and q_val is True
    raw = metadata_or_source.get("point_in_time_universe")
    return type(raw) is bool and raw is True


def _is_non_pit_industry_prose(classification: str, limitations: str) -> bool:
    return (
        "current" in classification
        or "not point-in-time" in classification
        or "not point in time" in classification
        or "not point-in-time" in limitations
        or "not point in time" in limitations
    )


def _evaluate_declared_pit(field: str, declared: dict, *, industry_prose_non_pit: bool) -> dict:
    """Strict, fail-closed validation of structured PIT field provenance declarations (RA-V3-02).

    Shared across registration (`Datasets.register` via `field_pit_map`) and every historical read (`field_pit_status`).
    Rejects non-boolean values (e.g. string "false"), contradictory fields (`pit_eligible=True` with `current_only`,
    `descriptive_only=True`, or non-PIT source prose), and unknown grades.
    """
    elig: bool | None = None
    if "pit_eligible" in declared:
        raw_elig = declared["pit_eligible"]
        if type(raw_elig) is not bool:
            return {
                "field": field,
                **declared,
                "pit_grade": "invalid_declaration",
                "pit_eligible": False,
                "invalid_declaration": "pit_eligible must be a strict boolean",
            }
        elig = raw_elig

    desc = False
    if "descriptive_only" in declared:
        raw_desc = declared["descriptive_only"]
        if type(raw_desc) is not bool:
            return {
                "field": field,
                **declared,
                "pit_grade": "invalid_declaration",
                "pit_eligible": False,
                "invalid_declaration": "descriptive_only must be a strict boolean",
            }
        desc = raw_desc

    grade: str | None = None
    if "pit_grade" in declared and declared["pit_grade"] is not None:
        raw_grade = declared["pit_grade"]
        if not isinstance(raw_grade, str) or not raw_grade.strip():
            return {
                "field": field,
                **declared,
                "pit_grade": "invalid_declaration",
                "pit_eligible": False,
                "invalid_declaration": "pit_grade must be a non-empty string",
            }
        grade = raw_grade.strip()

    # Fail-closed on any descriptive-only flag, ineligible/unknown grade, or conflicting non-PIT source prose.
    if desc:
        return {
            "field": field,
            **declared,
            "pit_grade": grade if (grade and grade not in _PIT_ELIGIBLE_GRADES) else "current_only",
            "pit_eligible": False,
            "descriptive_only": True,
            **({"conflict": True} if elig is True else {}),
        }
    if grade is not None and grade not in _PIT_ELIGIBLE_GRADES:
        return {
            "field": field,
            **declared,
            "pit_grade": grade,
            "pit_eligible": False,
            **({"conflict": True} if elig is True else {}),
        }
    if elig is False:
        return {"field": field, **declared, "pit_grade": grade or "unverified", "pit_eligible": False}
    if elig is True:
        return {"field": field, **declared, "pit_grade": grade or "pit_verified", "pit_eligible": True}
    if grade in _PIT_ELIGIBLE_GRADES:
        return {"field": field, **declared, "pit_grade": grade, "pit_eligible": True}
    if field == "industry" and industry_prose_non_pit:
        return {
            "field": field,
            **declared,
            "pit_grade": "current_only",
            "pit_eligible": False,
            "descriptive_only": True,
        }
    return {"field": field, **declared, "pit_grade": "unverified", "pit_eligible": False}


_EXACT_AS_ANNOUNCED = frozenset({"as announced", "as_announced", "event_driven", "event-driven", "continuous"})
_EXACT_DAILY = frozenset({"daily", "each trading day", "every trading day"})
_EXACT_MONTH_FIRST = frozenset(
    {
        "first trading day of each month",
        "first trading day of the month",
        "first trading day of month",
        "monthly_first_trading_day",
        "month_start",
        "month-start",
        "start of each month",
    }
)
_EXACT_MONTH_LAST = frozenset(
    {
        "last trading day of each month",
        "last trading day of the month",
        "last trading day of month",
        "monthly_last_trading_day",
        "month_end",
        "month-end",
        "end of each month",
    }
)
_PERIODIC_KEYWORDS = ("periodic", "month", "week", "quarter", "year", "annual", "every ", "first ", "last ")


def _parse_declared_membership_sampling(raw_sampling: str | None) -> tuple[str | None, str, str | None]:
    """Interpret an explicit membership_sampling declaration without guessing monthly_first_trading_day from substrings (CX-RA-16)."""
    if raw_sampling is None or not str(raw_sampling).strip():
        return None, "pit_verified", None
    text = str(raw_sampling).strip()
    norm = " ".join(text.lower().split())
    if norm in _EXACT_AS_ANNOUNCED:
        return "as_announced", "pit_verified", text
    if norm in _EXACT_DAILY:
        return "daily", "pit_verified", text
    if norm == "monthly_first_trading_day_with_initial_window_anchor" or (
        norm.startswith("first trading day of each month (") and "anchor" in norm
    ):
        return "monthly_first_trading_day_with_initial_window_anchor", "sampled_periodic", text
    if norm in _EXACT_MONTH_FIRST:
        return "monthly_first_trading_day", "sampled_periodic", text
    if norm in _EXACT_MONTH_LAST:
        return "monthly_last_trading_day", "sampled_periodic", text
    if any(token in norm for token in _PERIODIC_KEYWORDS):
        return "declared_custom", "sampled_periodic", text
    return "declared_custom", "pit_verified", text


def _membership_disclosure_text(fact: dict) -> str:
    """Single authoritative human-readable membership sampling disclosure consumed by brief, report, describe, Web & export."""
    cadence = fact.get("cadence")
    declared = fact.get("declared")
    anchor = fact.get("initial_anchor")
    sample_date = fact.get("initial_sample_date")
    window_start = fact.get("window_start")
    if cadence == "monthly_first_trading_day_with_initial_window_anchor" or anchor == "window_first_session_fallback":
        at = sample_date or "the window's first observed session"
        return (
            f"sampled on the first trading day of each month, except the initial period was anchored "
            f"at the window's first observed session ({at}) due to source coverage"
        )
    if cadence == "monthly_first_trading_day":
        if anchor == "month_first_trading_day" and sample_date and window_start and sample_date < window_start:
            return (
                f"sampled on the first trading day of each month; initial period anchored at the month's "
                f"first trading day ({sample_date}) for window starting {window_start}"
            )
        return "sampled on the first trading day of each month"
    if cadence == "monthly_last_trading_day":
        return "sampled on the last trading day of each month"
    if cadence == "as_announced":
        return "recorded as announced"
    if cadence == "daily":
        return "recorded daily"
    if fact.get("sampling_status") == "declared":
        if declared:
            return f"source sampling declared as {declared}"
        if cadence:
            return f"source sampling cadence: {cadence}"
    return "source membership sampling cadence not declared"


def _canonical_sampling_label(fact: dict) -> str | None:
    """Canonical short sampling label for data.describe when declared via source or explicit field_provenance."""
    if fact.get("declared"):
        return str(fact["declared"])
    cadence = fact.get("cadence")
    if not cadence:
        return None
    mapping = {
        "monthly_first_trading_day": "first trading day of each month",
        "monthly_last_trading_day": "last trading day of each month",
        "as_announced": "as announced",
        "daily": "daily",
    }
    if cadence == "monthly_first_trading_day_with_initial_window_anchor":
        sample_date = fact.get("initial_sample_date")
        return (
            f"first trading day of each month (initial period anchored at {sample_date} due to source coverage)"
            if sample_date
            else "first trading day of each month (initial period anchored at window start)"
        )
    return mapping.get(cadence, str(cadence))


def _derive_member_pit_status(metadata: dict, field: str, declared_entry: dict | None = None) -> dict:
    """Single authoritative PIT + sampling provenance interpreter for `member` / `member_*` fields (CX-RA-16)."""
    source = metadata.get("source") or {}
    raw_sampling = source.get("membership_sampling")
    anchor_info = source.get("membership_initial_anchor") if isinstance(source.get("membership_initial_anchor"), dict) else {}

    if declared_entry is not None:
        base = _evaluate_declared_pit(field, declared_entry, industry_prose_non_pit=False)
        cadence = base.get("cadence")
        declared_text = base.get("declared") or (str(raw_sampling).strip() if raw_sampling and str(raw_sampling).strip() else None)
        if not cadence and declared_text:
            parsed_cadence, _, _ = _parse_declared_membership_sampling(declared_text)
            if parsed_cadence:
                cadence = parsed_cadence
        sampling_status = base.get("sampling_status") or ("declared" if (cadence or declared_text) else "undeclared")
        initial_anchor = base.get("initial_anchor") or anchor_info.get("kind")
        initial_sample_date = base.get("initial_sample_date") or anchor_info.get("sample_date")
        window_start = base.get("window_start") or anchor_info.get("window_start")
        out = {
            **base,
            "sampling_status": sampling_status,
            **({"cadence": cadence} if cadence else {}),
            **({"declared": declared_text} if declared_text else {}),
            **({"initial_anchor": initial_anchor} if initial_anchor else {}),
            **({"initial_sample_date": initial_sample_date} if initial_sample_date else {}),
            **({"window_start": window_start} if window_start and initial_sample_date and window_start != initial_sample_date else {}),
        }
        return out

    cadence, grade, declared_text = _parse_declared_membership_sampling(raw_sampling)
    initial_anchor = anchor_info.get("kind")
    initial_sample_date = anchor_info.get("sample_date")
    window_start = anchor_info.get("window_start")
    if initial_anchor == "window_first_session_fallback" and cadence == "monthly_first_trading_day":
        cadence = "monthly_first_trading_day_with_initial_window_anchor"
    sampling_status = "declared" if (cadence is not None or declared_text is not None) else "undeclared"
    return {
        "field": field,
        "pit_grade": grade,
        "pit_eligible": True,
        "sampling_status": sampling_status,
        **({"cadence": cadence} if cadence else {}),
        **({"declared": declared_text} if declared_text else {}),
        **({"initial_anchor": initial_anchor} if initial_anchor else {}),
        **({"initial_sample_date": initial_sample_date} if initial_sample_date else {}),
        **({"window_start": window_start} if window_start and initial_sample_date and window_start != initial_sample_date else {}),
    }


def _legacy_ineligible_member_provenance(metadata: dict, field: str) -> dict | None:
    """For legacy snapshots lacking `attributes.field_provenance`, preserve fail-closed `quality.field_pit[field]`
    when it explicitly declares `member` ineligible (pit_eligible=False, descriptive_only=True, or non-PIT grade)."""
    quality = metadata.get("quality") or {}
    quality_fp = (quality.get("field_pit") or {}).get(field) if isinstance(quality.get("field_pit"), dict) else None
    if isinstance(quality_fp, dict) and any(k in quality_fp for k in ("pit_eligible", "pit_grade", "descriptive_only")):
        evaluated = _evaluate_declared_pit(field, quality_fp, industry_prose_non_pit=False)
        if not evaluated["pit_eligible"]:
            return quality_fp
    return None


def membership_sampling_fact(metadata_or_source: dict | None, field: str = "member") -> dict:
    """Authoritative membership sampling fact shared by field_pit_status, data.describe, research.measurement, studies, Web & export (CX-RA-16)."""
    if not isinstance(metadata_or_source, dict):
        meta: dict = {"source": {}}
    elif isinstance(metadata_or_source.get("source"), dict):
        meta = metadata_or_source
    else:
        meta = {"source": metadata_or_source}

    attr_meta = meta.get("attributes") or {}
    attr_src = attr_meta.get("source") or {}
    raw_attr_fp = attr_meta["field_provenance"] if "field_provenance" in attr_meta else attr_src.get("field_provenance")
    declared_entry = raw_attr_fp.get(field) if isinstance(raw_attr_fp, dict) and isinstance(raw_attr_fp.get(field), dict) else None

    if declared_entry is not None and any(
        k in declared_entry for k in ("pit_eligible", "pit_grade", "descriptive_only", "cadence", "declared", "sampling_status")
    ):
        fact = _derive_member_pit_status(meta, field, declared_entry)
    else:
        legacy_ineligible = _legacy_ineligible_member_provenance(meta, field)
        fact = _derive_member_pit_status(meta, field, legacy_ineligible)
    label = _canonical_sampling_label(fact)
    return {
        **fact,
        **({"declared": label} if label and "declared" not in fact else {}),
        "disclosure": _membership_disclosure_text(fact),
    }


def field_pit_status(metadata: dict, field: str) -> dict:
    """Single authoritative field-level PIT eligibility verdict (fail-closed for legacy and malformed snapshots)."""
    attr_meta = metadata.get("attributes") or {}
    quality = metadata.get("quality") or {}
    source = metadata.get("source") or {}
    attr_src = attr_meta.get("source") or {}
    fields = set(attr_meta.get("fields") or ())
    limitations = " ".join(str(item) for item in (source.get("limitations") or ())).lower()
    classification = str(attr_src.get("industry_classification") or "").lower()
    industry_prose_non_pit = _is_non_pit_industry_prose(classification, limitations)

    # Check raw field_provenance declarations first (including malformed non-dict structures -> fail-closed invalid_declaration, R2-S).
    raw_attr_fp = attr_meta["field_provenance"] if "field_provenance" in attr_meta else attr_src.get("field_provenance")
    if raw_attr_fp is not None and not isinstance(raw_attr_fp, dict):
        return {
            "field": field,
            "pit_grade": "invalid_declaration",
            "pit_eligible": False,
            "invalid_declaration": "field_provenance must be a mapping",
        }
    raw_col_pit = source.get("column_pit") if "column_pit" in source else quality.get("column_pit")
    if raw_col_pit is not None and not isinstance(raw_col_pit, dict):
        return {
            "field": field,
            "pit_grade": "invalid_declaration",
            "pit_eligible": False,
            "invalid_declaration": "column_pit must be a mapping",
        }

    _BAD_META_TOKENS = frozenset({"unknown", "unspecified", "n/a"})
    _BAD_UNIT_TOKENS = frozenset({"unknown", "unspecified", "none", "n/a"})

    def _is_monetary_unit(unit_str: str) -> bool:
        u = unit_str.strip().lower()
        return u in {"cny", "cny_yuan", "cny_per_share", "usd", "usd_per_share", "hkd", "eur", "rmb"} or u.startswith(
            ("cny_", "usd_", "hkd_", "eur_", "rmb_")
        )

    def _validate_unit_contract(evaluated: dict, *, require_unit: bool) -> dict:
        if not evaluated.get("pit_eligible"):
            return evaluated
        has_unit_key = "unit" in evaluated
        raw_unit = evaluated.get("unit")
        if require_unit or has_unit_key:
            if not isinstance(raw_unit, str) or not raw_unit.strip() or raw_unit.strip().lower() in _BAD_UNIT_TOKENS:
                return {
                    **evaluated,
                    "pit_grade": "unverified",
                    "pit_eligible": False,
                    "invalid_declaration": "missing_or_unknown_unit",
                }
        unit_str = raw_unit.strip() if isinstance(raw_unit, str) else ""
        # Validate Codex #1 currency / missing_policy / formula_version contracts when declared or implied by monetary unit.
        has_currency_key = "currency" in evaluated
        raw_currency = evaluated.get("currency")
        if _is_monetary_unit(unit_str):
            if (
                not isinstance(raw_currency, str)
                or not raw_currency.strip()
                or raw_currency.strip().lower() in _BAD_UNIT_TOKENS
            ):
                return {
                    **evaluated,
                    "pit_grade": "unverified",
                    "pit_eligible": False,
                    "invalid_declaration": "missing_or_unknown_currency",
                }
        elif has_currency_key:
            if (
                not isinstance(raw_currency, str)
                or not raw_currency.strip()
                or raw_currency.strip().lower() in _BAD_META_TOKENS
            ):
                return {
                    **evaluated,
                    "pit_grade": "unverified",
                    "pit_eligible": False,
                    "invalid_declaration": "invalid_currency",
                }
        for contract_key in ("missing_policy", "formula_version"):
            if contract_key in evaluated:
                raw_val = evaluated.get(contract_key)
                if (
                    not isinstance(raw_val, str)
                    or not raw_val.strip()
                    or raw_val.strip().lower() in _BAD_META_TOKENS
                ):
                    return {
                        **evaluated,
                        "pit_grade": "unverified",
                        "pit_eligible": False,
                        "invalid_declaration": f"invalid_{contract_key}",
                    }
        return evaluated

    if isinstance(raw_attr_fp, dict) and field in raw_attr_fp:
        raw_entry = raw_attr_fp[field]
        if not isinstance(raw_entry, dict):
            return {
                "field": field,
                "pit_grade": "invalid_declaration",
                "pit_eligible": False,
                "invalid_declaration": f"field_provenance.{field} must be a mapping",
            }
        if field == "member" or field.startswith("member_"):
            if any(k in raw_entry for k in ("pit_eligible", "pit_grade", "descriptive_only", "cadence", "declared", "sampling_status")):
                return _derive_member_pit_status(metadata, field, raw_entry)
        elif any(k in raw_entry for k in ("pit_eligible", "pit_grade", "descriptive_only")):
            return _validate_unit_contract(
                _evaluate_declared_pit(field, raw_entry, industry_prose_non_pit=industry_prose_non_pit),
                require_unit=False,
            )
        elif any(k in raw_entry for k in ("unit", "currency", "missing_policy", "formula_version")):
            # FD-R2-P1-06: Never fall through to unverified pit_verified when field_provenance declares an invalid unit/contract!
            checked = _validate_unit_contract(
                {"field": field, **raw_entry, "pit_eligible": True},
                require_unit=False,
            )
            if not checked.get("pit_eligible"):
                return checked
    elif isinstance(raw_col_pit, dict) and field in raw_col_pit:
        raw_entry = raw_col_pit[field]
        if not isinstance(raw_entry, dict):
            return {
                "field": field,
                "pit_grade": "invalid_declaration",
                "pit_eligible": False,
                "invalid_declaration": f"column_pit.{field} must be a mapping",
            }
        return _validate_unit_contract(
            _evaluate_declared_pit(field, raw_entry, industry_prose_non_pit=industry_prose_non_pit),
            require_unit=True,
        )
    elif field == "member" or field.startswith("member_"):
        legacy_ineligible = _legacy_ineligible_member_provenance(metadata, field)
        if legacy_ineligible is not None:
            return _derive_member_pit_status(metadata, field, legacy_ineligible)
    else:
        quality_fp = (quality.get("field_pit") or {}).get(field) if isinstance(quality.get("field_pit"), dict) else None
        if isinstance(quality_fp, dict) and any(k in quality_fp for k in ("pit_eligible", "pit_grade", "descriptive_only")):
            return _validate_unit_contract(
                _evaluate_declared_pit(field, quality_fp, industry_prose_non_pit=industry_prose_non_pit),
                require_unit=False,
            )

    panel_columns = set(metadata.get("columns") or ())
    if field in {"open", "high", "low", "close", "volume", "factor"}:
        return {"field": field, "pit_grade": "pit_verified", "pit_eligible": True}
    if field == "amount" and field in panel_columns and source.get("kind") in {"public", "private", "simulated"}:
        return {"field": field, "pit_grade": "pit_verified", "pit_eligible": True, "unit": "CNY_yuan", "currency": "CNY"}

    if field == "industry":
        if industry_prose_non_pit:
            return {"field": field, "pit_grade": "current_only", "pit_eligible": False, "descriptive_only": True}
        # Only the actual attribute source may vouch for simulated industry provenance — never the price source (R2-S).
        if field in fields and attr_src.get("kind") == "simulated":
            return {"field": field, "pit_grade": "pit_verified", "pit_eligible": True}
        # Never authenticate free-text industry_classification substrings as PIT; require structured field_provenance.
        return {"field": field, "pit_grade": "unverified", "pit_eligible": False}
    if field == "member" or field.startswith("member_"):
        if field not in fields:
            return {"field": field, "pit_grade": "unverified", "pit_eligible": False}
        return _derive_member_pit_status(metadata, field, None)
    if field in {"tradable", "st", "delisted", "liquidation_price"}:
        if field in fields:
            return {"field": field, "pit_grade": "pit_verified", "pit_eligible": True}
        return {"field": field, "pit_grade": "unverified", "pit_eligible": False}
    if field == "market_cap":
        if field not in fields:
            return {"field": field, "pit_grade": "unverified", "pit_eligible": False}
        basis = str(attr_src.get("market_cap_basis") or "").lower()
        grade = "pit_proxy" if "implied" in basis else "pit_verified"
        return {"field": field, "pit_grade": grade, "pit_eligible": True}
    if field in fields and (attr_src.get("kind") in {"simulated", "public", "private"} or source.get("derived")):
        return {"field": field, "pit_grade": "pit_verified", "pit_eligible": True}
    return {"field": field, "pit_grade": "unverified", "pit_eligible": False}


def field_pit_map(metadata: dict) -> dict[str, dict]:
    """Field-level PIT eligibility map for every attribute and descriptive classification on a snapshot."""
    attr_meta = metadata.get("attributes") if isinstance(metadata.get("attributes"), dict) else {}
    source = metadata.get("source") if isinstance(metadata.get("source"), dict) else {}
    quality = metadata.get("quality") if isinstance(metadata.get("quality"), dict) else {}
    keys = set(attr_meta.get("fields") or ())
    raw_fp = attr_meta.get("field_provenance")
    if isinstance(raw_fp, dict):
        keys |= set(raw_fp.keys())
    raw_src_fp = (attr_meta.get("source") or {}).get("field_provenance") if isinstance(attr_meta.get("source"), dict) else None
    if isinstance(raw_src_fp, dict):
        keys |= set(raw_src_fp.keys())
    curr_cls = source.get("current_classifications")
    if isinstance(curr_cls, dict):
        keys |= set(curr_cls.keys())
    q_fp = quality.get("field_pit")
    if isinstance(q_fp, dict):
        keys |= set(q_fp.keys())
    src_col_pit = source.get("column_pit")
    if isinstance(src_col_pit, dict):
        keys |= set(src_col_pit.keys())
    q_col_pit = quality.get("column_pit")
    if isinstance(q_col_pit, dict):
        keys |= set(q_col_pit.keys())
    panel_cols = metadata.get("columns")
    if isinstance(panel_cols, list):
        non_core_panel = {
            str(col)
            for col in panel_cols
            if str(col) not in {"date", "instrument", "available_at", "open", "high", "low", "close", "volume", "factor"}
        }
        keys |= non_core_panel
    return {field: field_pit_status(metadata, field) for field in sorted(keys)}


def require_pit_field(metadata: dict, field: str, usage: str) -> dict:
    """Hard-refuse any historical computation that depends on a non-PIT attribute field."""
    status = field_pit_status(metadata, field)
    if not status["pit_eligible"]:
        raise Refusal(
            "pit_field_ineligible",
            f"Field '{field}' is not point-in-time eligible ({status.get('pit_grade', 'unverified')}) and cannot be used for {usage}; supply a point-in-time historical {field} series or remove this requirement",
        )
    return status


def check_pit_requirements(metadata: dict, *, protocol=None, candidate=None) -> None:
    """Single admission check blocking non-PIT industry and missing PIT borrow usage across universe, processing, and portfolio bounds."""
    if protocol is not None:
        if getattr(protocol, "account_mode", "long_only") == "long_short_borrow":
            missing_borrow = [
                fld
                for fld in ("borrow_available", "borrow_fee_bps")
                if not field_pit_status(metadata, fld)["pit_eligible"]
            ]
            if missing_borrow:
                raise Refusal(
                    "pit_borrow_unavailable",
                    f"account_mode='long_short_borrow' requires point-in-time borrow fields ({', '.join(missing_borrow)}); shorting without verified PIT borrow availability and fee rates is refused",
                )
        if protocol.universe.industries:
            require_pit_field(metadata, "industry", "universe industry filtering")
        constraints = protocol.portfolio_constraints
        if constraints is not None and (
            constraints.industry_max or constraints.industry_min or constraints.active_industry_max is not None
        ):
            require_pit_field(metadata, "industry", "portfolio industry constraints")
    if candidate is not None:
        for processor in candidate.processing:
            if processor.kind == "industry_rank":
                require_pit_field(metadata, "industry", "factor industry_rank processing")
            elif processor.kind == "neutralize" and processor.strength:
                for raw_fld in processor.fields:
                    target_fld = "market_cap" if raw_fld == "log_market_cap" else raw_fld
                    require_pit_field(metadata, target_fld, f"factor {raw_fld} neutralization")
        portfolio = candidate.portfolio
        if portfolio.industry_max or portfolio.industry_min or portfolio.active_industry_max is not None:
            require_pit_field(metadata, "industry", "candidate portfolio industry constraints")


def filter_pit_records(records: list[dict], metadata: dict) -> list[dict]:
    """Strip all non-PIT attribute rows at the single historical read choke-point."""
    if not records:
        return []
    eligible_cache: dict[str, bool] = {}
    kept: list[dict] = []
    for row in records:
        field = row["field"]
        ok = eligible_cache.get(field)
        if ok is None:
            ok = field_pit_status(metadata, field)["pit_eligible"]
            eligible_cache[field] = ok
        if ok:
            kept.append(row)
    return kept


def _extract_non_pit_industry_usages(
    protocol_raw: str | None,
    candidate_raw: str | None,
) -> tuple[list[str] | None, str | None, str | None]:
    """Validate nested historical run spec structure and extract non-PIT industry usages.

    Returns ``(usages, None, None)`` on valid structure, or ``(None, reason, detail)`` when any
    inspected top-level or nested field is structurally malformed so one corrupt row is isolated
    as unverifiable rather than crashing the report or silently counting as clean.
    """
    try:
        protocol = json.loads(protocol_raw) if protocol_raw else {}
        cand = json.loads(candidate_raw) if candidate_raw else {}
    except (TypeError, ValueError) as exc:
        return None, "malformed_run_spec", str(exc)

    if not isinstance(protocol, dict):
        return None, "malformed_run_spec", "Run protocol must be a JSON object."
    if not isinstance(cand, dict):
        return None, "malformed_run_spec", "Run candidate must be a JSON object."

    universe_cfg = protocol.get("universe")
    if universe_cfg is not None and not isinstance(universe_cfg, dict):
        return None, "malformed_run_spec", "protocol.universe must be a JSON object."
    industries = (universe_cfg or {}).get("industries")
    if industries is not None and not isinstance(industries, list):
        return None, "malformed_run_spec", "protocol.universe.industries must be a list."

    p_bounds = protocol.get("portfolio_constraints")
    if p_bounds is not None and not isinstance(p_bounds, dict):
        return None, "malformed_run_spec", "protocol.portfolio_constraints must be a JSON object."

    processing = cand.get("processing")
    if processing is not None and not isinstance(processing, list):
        return None, "malformed_run_spec", "candidate.processing must be a list."
    for proc in processing or []:
        if not isinstance(proc, dict):
            return None, "malformed_run_spec", "candidate.processing entries must be JSON objects."
        if proc.get("kind") == "neutralize":
            fields = proc.get("fields")
            if fields is not None and not isinstance(fields, list):
                return None, "malformed_run_spec", "candidate.processing neutralize.fields must be a list."

    c_port = cand.get("portfolio")
    if c_port is not None and not isinstance(c_port, dict):
        return None, "malformed_run_spec", "candidate.portfolio must be a JSON object."

    usages: list[str] = []
    if industries:
        usages.append("universe.industries")
    if p_bounds and (
        p_bounds.get("industry_max")
        or p_bounds.get("industry_min")
        or p_bounds.get("active_industry_max") is not None
    ):
        usages.append("protocol.portfolio_constraints.industry")
    for proc in processing or []:
        if proc.get("kind") == "industry_rank":
            usages.append("candidate.processing.industry_rank")
        elif (
            proc.get("kind") == "neutralize"
            and proc.get("strength", 1)
            and "industry" in (proc.get("fields") or [])
        ):
            usages.append("candidate.processing.neutralize_industry")
    if c_port and (
        c_port.get("industry_max")
        or c_port.get("industry_min")
        or c_port.get("active_industry_max") is not None
    ):
        usages.append("candidate.portfolio.industry")
    return sorted(set(usages)), None, None


def audit_non_pit_industry_report(store, datasets) -> dict:
    """Single authoritative read-only inventory of historical runs for non-PIT industry usage (R2-I).

    Classifies every run row before aggregating denominators so unverifiable rows (missing/unreadable/denied
    dataset snapshots or malformed top-level/nested run specs) are isolated with reasons without crashing the
    report or silently counting as clean, and separates completed affected runs from incomplete configured hits.
    """
    clean_runs = 0
    completed_affected: list[dict] = []
    incomplete_configured: list[dict] = []
    unverifiable_runs: list[dict] = []

    for row in store.db.execute(
        "SELECT id, task_id, dataset, split, purpose, status, protocol, candidate FROM runs ORDER BY created, id"
    ):
        dataset_id = row["dataset"] or None
        identity = {
            "run_id": row["id"],
            "task_id": row["task_id"],
            "dataset": dataset_id,
            "split": row["split"],
            "purpose": row["purpose"],
            "status": row["status"],
        }
        if not dataset_id:
            unverifiable_runs.append(
                {**identity, "reason": "missing_dataset_id", "detail": "Run record does not reference a dataset snapshot."}
            )
            continue

        try:
            meta = datasets.metadata(dataset_id)
        except Refusal as exc:
            unverifiable_runs.append({**identity, "reason": exc.code, "detail": exc.detail})
            continue
        except PermissionError as exc:
            unverifiable_runs.append({**identity, "reason": "permission_denied", "detail": str(exc)})
            continue
        except OSError as exc:
            unverifiable_runs.append({**identity, "reason": "storage_unreadable", "detail": str(exc)})
            continue
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            unverifiable_runs.append({**identity, "reason": "malformed_dataset_manifest", "detail": str(exc)})
            continue

        usages, spec_err, spec_detail = _extract_non_pit_industry_usages(row["protocol"], row["candidate"])
        if spec_err is not None or usages is None:
            unverifiable_runs.append({**identity, "reason": spec_err or "malformed_run_spec", "detail": spec_detail or ""})
            continue

        try:
            status = field_pit_status(meta, "industry")
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            unverifiable_runs.append({**identity, "reason": "malformed_dataset_manifest", "detail": str(exc)})
            continue
        if status["pit_eligible"] or not usages:
            clean_runs += 1
            continue

        classification = "completed_affected" if row["status"] == "completed" else "incomplete_configured"
        entry = {
            **identity,
            "classification": classification,
            "industry_pit_grade": status.get("pit_grade"),
            "usages": usages,
        }
        if classification == "completed_affected":
            completed_affected.append(entry)
        else:
            incomplete_configured.append(entry)

    affected_runs = [*completed_affected, *incomplete_configured]
    verified_runs = clean_runs + len(affected_runs)
    total_runs = verified_runs + len(unverifiable_runs)
    return {
        "total_runs": total_runs,
        "verified_runs": verified_runs,
        "clean_runs": clean_runs,
        "completed_affected": completed_affected,
        "completed_affected_count": len(completed_affected),
        "incomplete_configured": incomplete_configured,
        "incomplete_configured_count": len(incomplete_configured),
        "unverifiable_runs": unverifiable_runs,
        "unverifiable_count": len(unverifiable_runs),
        "complete_coverage": len(unverifiable_runs) == 0,
        "affected_runs": affected_runs,
        "count": len(affected_runs),
    }


def audit_non_pit_industry_usage(store, datasets) -> list[dict]:
    """Read-only list of historical runs configured with a non-PIT industry field."""
    return audit_non_pit_industry_report(store, datasets)["affected_runs"]


def select(
    frame,
    records,
    spec,
    region,
    boundary="close",
    *,
    metadata=None,
    include_attribute_versions: bool = True,
    raw_av_only: bool = False,
    fields=None,
):
    if metadata is not None:
        for field in required_fields(spec):
            require_pit_field(metadata, field, f"universe.{field}")

    is_arrow_table = hasattr(records, "column_names") and hasattr(records, "to_pydict")
    elig_affecting_fields = {"delisted"} | required_fields(spec)
    projected_fields = (
        set(fields) | elig_affecting_fields | {"delisted", "liquidation_price", "tradable"}
        if fields is not None
        else None
    )

    plain_state: list = [None, None, None]  # [tbl_sorted, vis_col, order]
    plain_vis: list[str] = []
    plain_inst: list[str] = []
    plain_field: list[str] = []
    plain_eff: list[str] = []
    plain_avail: list[str] = []
    plain_vjson: list[str] = []
    n_plain = 0
    _PLAIN_CHUNK_SIZE = 65_536

    if is_arrow_table:
        import json as _json

        import pyarrow as pa
        import pyarrow.compute as pc

        from raqs.data import pit_records_from_table

        tbl = records
        records = None
        if tbl.num_rows > 0:
            raw_fields = [str(f) for f in pc.unique(tbl.column("field")).to_pylist() if f is not None]
            if metadata is not None:
                pit_ok_fields = sorted(f for f in raw_fields if field_pit_status(metadata, f)["pit_eligible"])
            else:
                pit_ok_fields = sorted(raw_fields)
            available_fields = set(pit_ok_fields)
        else:
            pit_ok_fields = []
            available_fields = set()
        if not required_fields(spec) <= available_fields:
            raise Refusal(
                "universe_fields",
                f"Missing historical attributes: {sorted(required_fields(spec) - available_fields)}",
            )
        if projected_fields is not None:
            keep_fields = sorted(available_fields & projected_fields)
            available_fields = set(keep_fields)
        else:
            keep_fields = pit_ok_fields
        if tbl.num_rows > 0 and keep_fields:
            if len(keep_fields) < len(raw_fields):
                tbl = tbl.filter(pc.is_in(tbl.column("field"), value_set=pa.array(keep_fields, type=pa.string())))
        elif tbl.num_rows > 0:
            tbl = tbl.slice(0, 0)

        # Split cleanly into disjoint `rev_fields` (any field carrying optional revision/period metadata)
        # vs `plain_fields` (pure 5-key scalar fields like daily `market_cap`, 96%+ of rows).
        # Plain fields stay columnar in C++ PyArrow and decode in bounded 64K-row windows -> ZERO 5.4M-string spike!
        _opt_rev_cols = ("announced_at", "fiscal_period", "report_type", "revision_id", "supersedes")
        rev_fields_set: set[str] = set()
        if tbl.num_rows > 0:
            for oc in _opt_rev_cols:
                if oc in tbl.schema.names and tbl.column(oc).null_count < tbl.num_rows:
                    non_null_mask = pc.is_valid(tbl.column(oc))
                    rev_f = tbl.column("field").filter(non_null_mask)
                    for rf in pc.unique(rev_f).to_pylist():
                        if rf is not None:
                            rev_fields_set.add(str(rf))
        if rev_fields_set and tbl.num_rows > 0:
            rev_mask = pc.is_in(tbl.column("field"), value_set=pa.array(sorted(rev_fields_set), type=pa.string()))
            rev_tbl = tbl.filter(rev_mask)
            plain_tbl = tbl.filter(pc.invert(rev_mask))
            events = _order_bitemporal_events(pit_records_from_table(rev_tbl))
            del rev_tbl, rev_mask
        else:
            plain_tbl = tbl
            events = []
        del tbl

        if plain_tbl.num_rows > 0:
            vis_col = pc.max_element_wise(plain_tbl.column("effective_at"), plain_tbl.column("available_at"))
            sort_tbl = pa.table(
                {
                    "vis": vis_col,
                    "avail": plain_tbl.column("available_at"),
                    "eff": plain_tbl.column("effective_at"),
                }
            )
            order = pc.sort_indices(
                sort_tbl,
                sort_keys=[("vis", "ascending"), ("avail", "ascending"), ("eff", "ascending")],
            )
            del sort_tbl
            plain_state[0] = plain_tbl.select(["instrument", "field", "effective_at", "available_at", "value_json"])
            plain_state[1] = vis_col
            plain_state[2] = order
            n_plain = int(plain_state[0].num_rows)
            del vis_col, order
        del plain_tbl
        pa.default_memory_pool().release_unused()
        _json_loads = _json.loads
        _plain_val_cache: dict[str, object] = {"null": None, "true": True, "false": False}
    else:
        if metadata is not None:
            records = filter_pit_records(records, metadata)
        available_fields = {r["field"] for r in records}
        if not required_fields(spec) <= available_fields:
            raise Refusal(
                "universe_fields",
                f"Missing historical attributes: {sorted(required_fields(spec) - available_fields)}",
            )
        if projected_fields is not None:
            records = [r for r in records if r["field"] in projected_fields]
            available_fields = available_fields & projected_fields
        events = _order_bitemporal_events(records)
        _json_loads = None
        _plain_val_cache = {}

    # Factorize date & instrument instead of allocating 1.82M fresh Python strings via `.tolist()`.
    date_codes, uniq_dates_idx = pd.factorize(frame["date"], sort=True)
    inst_codes, uniq_insts_idx = pd.factorize(frame["instrument"], sort=True)
    uniq_dates_list = [str(d) for d in uniq_dates_idx.tolist()]
    uniq_insts_list = [str(i) for i in uniq_insts_idx.tolist()]
    if spec.symbols and not set(spec.symbols) <= set(uniq_insts_list):
        raise Refusal("universe_symbols", "Declared symbols are absent from the price snapshot")

    # Group instruments by date using integer indices (reusing only the ~607 unique instrument strings).
    n_days_u = len(uniq_dates_list)
    day_buckets: list[list[int]] = [[] for _ in range(n_days_u)]
    for dc, ic in zip(date_codes.tolist(), inst_codes.tolist()):
        day_buckets[dc].append(ic)
    day_to_insts: dict[str, list[str]] = {}
    for d_idx, bucket in enumerate(day_buckets):
        bucket.sort()
        day_to_insts[uniq_dates_list[d_idx]] = [uniq_insts_list[ic] for ic in bucket]
    sorted_days = uniq_dates_list
    del date_codes, inst_codes, uniq_dates_idx, uniq_insts_idx, day_buckets

    has_fiscal_revisions = any(row.get("fiscal_period") is not None for row in events)
    event_vis = [ev["effective_at"] if ev["effective_at"] >= ev["available_at"] else ev["available_at"] for ev in events]
    n_events = len(events)
    resolved_region, effective_clock = dataset_clock_context(metadata, frame, region=region)

    ordered_fields = sorted(available_fields)
    spec_symbols = set(spec.symbols) if spec.symbols else None
    spec_exclude = set(spec.exclude_symbols) if spec.exclude_symbols else set()
    spec_industries = set(spec.industries) if spec.industries else None
    req_member = bool(spec.require_member)
    req_industry = bool(spec.industries)
    req_st = bool(spec.exclude_st)
    req_tradable = bool(spec.require_tradable)
    req_mcap = spec.min_market_cap is not None
    min_mcap = spec.min_market_cap or 0

    def _compute_reasons(instrument: str, attrs: dict) -> tuple[bool, list[str]]:
        reasons: list[str] = []
        if spec_symbols is not None and instrument not in spec_symbols:
            reasons.append("outside_symbols")
        if instrument in spec_exclude:
            reasons.append("explicitly_excluded_symbol")
        if attrs.get("delisted") is True:
            reasons.append("delisted")
        if req_member and attrs.get("member") is not True:
            reasons.append("missing_member" if attrs.get("member") is None else "excluded_member")
        if req_industry and attrs.get("industry") not in spec_industries:
            reasons.append("missing_industry" if attrs.get("industry") is None else "excluded_industry")
        if req_st and attrs.get("st") is not False:
            reasons.append("missing_st" if attrs.get("st") is None else "excluded_st")
        if req_tradable and attrs.get("tradable") is not True:
            reasons.append("missing_tradable" if attrs.get("tradable") is None else "excluded_tradable")
        if req_mcap:
            mc = attrs.get("market_cap")
            if mc is None:
                reasons.append("missing_market_cap")
            elif mc < min_mcap:
                reasons.append("excluded_market_cap")
        return (not reasons), reasons

    _META_OPT_KEYS = ("announced_at", "fiscal_period", "report_type", "revision_id", "supersedes")
    _PERIOD_KEYS = ("value", "effective_at", "available_at", "announced_at", "report_type", "revision_id", "supersedes")

    def _hashable_val(val):
        if isinstance(val, (str, int, float, bool)) or val is None:
            return val
        return canonical(val)

    def _build_meta_entry(row: dict, inst_periods: dict, field: str) -> dict:
        meta_entry = {"effective_at": row["effective_at"], "available_at": row["available_at"]}
        for opt_key in _META_OPT_KEYS:
            if opt_key in row:
                meta_entry[opt_key] = row[opt_key]
        if field in inst_periods:
            meta_entry["periods"] = {
                fp: {
                    k: p_row[k]
                    for k in _PERIOD_KEYS
                    if k in p_row
                }
                for fp, p_row in sorted(inst_periods[field].get("by_period", {}).items())
            }
        return meta_entry

    def _revision_cache_key(row: dict, inst_periods: dict, field: str) -> tuple:
        p_sig = None
        if field in inst_periods:
            p_sig = tuple(
                (
                    fp,
                    tuple((k, _hashable_val(p_row[k])) for k in _PERIOD_KEYS if k in p_row),
                )
                for fp, p_row in sorted(inst_periods[field].get("by_period", {}).items())
            )
        return (
            row["effective_at"],
            row["available_at"],
            row.get("announced_at"),
            row.get("fiscal_period"),
            row.get("report_type"),
            row.get("revision_id"),
            row.get("supersedes"),
            p_sig,
        )

    # Incremental per-instrument caches: only rebuild state for (instrument, field) pairs touched by arrived events!
    # Strict namespace isolation (W13 Rev 2): plain_av_cache (keyed by (effective_at, available_at)) NEVER shares
    # lookups with rev_av_cache (keyed by full optional-key + periods signature), for BOTH raw and dict modes.
    cursor, plain_cursor, known, periods = 0, 0, {}, {}
    plain_chunk_start = 0
    plain_chunk_end = 0
    plain_known: dict[str, dict[str, tuple[str, str, object]]] = {}
    plain_lifecycle_rows: list[dict] = []
    _LIFECYCLE_FIELDS = {"delisted", "liquidation_price", "tradable"}

    def _ensure_plain_chunk(pos: int) -> None:
        nonlocal plain_chunk_start, plain_chunk_end, plain_vis, plain_inst, plain_field, plain_eff, plain_avail, plain_vjson
        if plain_chunk_start <= pos < plain_chunk_end:
            return
        end_pos = min(n_plain, pos + _PLAIN_CHUNK_SIZE)
        tbl_s, vis_c, ord_c = plain_state
        idx_slice = ord_c.slice(pos, end_pos - pos)
        plain_vis = vis_c.take(idx_slice).to_pylist()
        plain_inst = tbl_s.column("instrument").take(idx_slice).to_pylist()
        plain_field = tbl_s.column("field").take(idx_slice).to_pylist()
        plain_eff = tbl_s.column("effective_at").take(idx_slice).to_pylist()
        plain_avail = tbl_s.column("available_at").take(idx_slice).to_pylist()
        plain_vjson = tbl_s.column("value_json").take(idx_slice).to_pylist()
        plain_chunk_start = pos
        plain_chunk_end = end_pos
    inst_attrs: dict[str, dict] = {}
    inst_attr_vers: dict[str, dict] = {}
    inst_av_code: dict[str, dict[str, int]] = {}
    plain_av_cache: dict[tuple[str, str], str] = {}
    rev_av_cache: dict[tuple, str] = {}
    plain_av_dict_cache: dict[tuple[str, str], dict] = {}
    rev_av_dict_cache: dict[tuple, dict] = {}
    inst_elig: dict[str, bool] = {}
    inst_reasons: dict[str, list[str]] = {}
    empty_attrs: dict = {}
    empty_vers: dict = {}

    use_raw_av = include_attribute_versions and raw_av_only
    use_dict_av = include_attribute_versions and not raw_av_only

    # Columnar output buffers (avoids pd.DataFrame(1.5M dicts) dtype-inference bottleneck).
    # In `use_raw_av`, store compact C `array('i')` buffers (4 bytes/elem, C-speed .append) + unique categories
    # per field -> zero-copy `pd.Categorical.from_codes(np.frombuffer(..., dtype=np.int32), validate=False)`.
    from array import array as _c_array

    n_total = sum(len(day_to_insts[d]) for d in sorted_days)
    col_date: list[str] = []
    col_inst: list[str] = []
    col_elig = _c_array("B")
    col_reasons: list[list[str]] = []
    col_attr_vers: list[dict] = []
    field_cols: dict[str, list] = {f: [] for f in ordered_fields}
    field_appends = [(f, field_cols[f].append) for f in ordered_fields]
    av_codes: dict[str, _c_array] = {f: _c_array("i") for f in ordered_fields} if use_raw_av else {}
    av_cats: dict[str, list[str]] = {f: [] for f in ordered_fields} if use_raw_av else {}
    av_str_to_code: dict[str, dict[str, int]] = {f: {} for f in ordered_fields} if use_raw_av else {}
    av_appends = [(f, av_codes[f].append) for f in ordered_fields] if use_raw_av else []
    elig_append = col_elig.append
    reasons_append = col_reasons.append
    attr_vers_append = col_attr_vers.append
    field_seen: set[str] = set()

    for day in sorted_days:
        moment = timestamp(decision_time(day, resolved_region, boundary, effective_clock).isoformat())
        arrived = []
        while cursor < n_events and event_vis[cursor] <= moment:
            arrived.append(events[cursor])
            cursor += 1
        dirty_fields_by_inst: dict[str, set[str]] = {}
        if arrived:
            if not has_fiscal_revisions:
                # Fast exact scalar path (identical dominance & conflict semantics, zero fiscal_period overhead)
                for row in arrived:
                    inst_r = row["instrument"]
                    f_r = row["field"]
                    fields_d = known.get(inst_r)
                    if fields_d is None:
                        fields_d = {}
                        known[inst_r] = fields_d
                    prev = fields_d.get(f_r)
                    if prev is None:
                        fields_d[f_r] = row
                    else:
                        ct = (row["effective_at"], row["available_at"])
                        pt = (prev["effective_at"], prev["available_at"])
                        if ct > pt:
                            fields_d[f_r] = row
                        elif ct == pt and not _same_record_identity(prev, row):
                            raise Refusal(
                                "attribute_conflict",
                                f"Ambiguous same-timestamp versions for {inst_r} {f_r}: "
                                f"effective_at={row['effective_at']}, available_at={row['available_at']}",
                            )
                    s = dirty_fields_by_inst.get(inst_r)
                    if s is None:
                        dirty_fields_by_inst[inst_r] = {f_r}
                    else:
                        s.add(f_r)
            else:
                _apply_visible_batch(known, arrived, periods)
                for ev in arrived:
                    dirty_fields_by_inst.setdefault(ev["instrument"], set()).add(ev["field"])

        # Advance zero-dict 64K-windowed columnar plain scalar cursor (exact same dominance & conflict rules).
        if n_plain > 0 and plain_cursor < n_plain:
            _ensure_plain_chunk(plain_cursor)
            while plain_cursor < n_plain:
                if plain_cursor >= plain_chunk_end:
                    _ensure_plain_chunk(plain_cursor)
                off = plain_cursor - plain_chunk_start
                if plain_vis[off] > moment:
                    break
                inst_r = plain_inst[off]
                f_r = plain_field[off]
                eff_r = plain_eff[off]
                avail_r = plain_avail[off]
                vj = plain_vjson[off]
                plain_cursor += 1
                val_r = _plain_val_cache.get(vj)
                if val_r is None and vj != "null":
                    val_r = _json_loads(vj)
                    if isinstance(val_r, str) and len(_plain_val_cache) < 4096:
                        _plain_val_cache[vj] = val_r
                if f_r in _LIFECYCLE_FIELDS:
                    plain_lifecycle_rows.append(
                        {
                            "instrument": inst_r,
                            "field": f_r,
                            "effective_at": eff_r,
                            "available_at": avail_r,
                            "value": val_r,
                        }
                    )
                pfields = plain_known.get(inst_r)
                if pfields is None:
                    pfields = {}
                    plain_known[inst_r] = pfields
                prev_t = pfields.get(f_r)
                if prev_t is None:
                    pfields[f_r] = (eff_r, avail_r, val_r)
                else:
                    if (eff_r, avail_r) > (prev_t[0], prev_t[1]):
                        pfields[f_r] = (eff_r, avail_r, val_r)
                    elif eff_r == prev_t[0] and avail_r == prev_t[1] and val_r != prev_t[2]:
                        raise Refusal(
                            "attribute_conflict",
                            f"Ambiguous same-timestamp versions for {inst_r} {f_r}: "
                            f"effective_at={eff_r}, available_at={avail_r}",
                        )
                s = dirty_fields_by_inst.get(inst_r)
                if s is None:
                    dirty_fields_by_inst[inst_r] = {f_r}
                else:
                    s.add(f_r)

        if dirty_fields_by_inst:
            for inst, changed_fields in dirty_fields_by_inst.items():
                versions = known.get(inst)
                pversions = plain_known.get(inst)
                inst_p = periods.get(inst, {}) if has_fiscal_revisions else {}
                attrs_d = inst_attrs.get(inst)
                if attrs_d is None:
                    attrs_d = {}
                    inst_attrs[inst] = attrs_d
                if use_raw_av:
                    av_c = inst_av_code.get(inst)
                    if av_c is None:
                        av_c = {}
                        inst_av_code[inst] = av_c
                    for f in changed_fields:
                        ptup = pversions.get(f) if pversions is not None else None
                        if ptup is not None:
                            attrs_d[f] = ptup[2]
                            field_seen.add(f)
                            pk = (ptup[0], ptup[1])
                            enc = plain_av_cache.get(pk)
                            if enc is None:
                                enc = canonical({"effective_at": pk[0], "available_at": pk[1]})
                                plain_av_cache[pk] = enc
                            f_map = av_str_to_code[f]
                            code_idx = f_map.get(enc)
                            if code_idx is None:
                                code_idx = len(av_cats[f])
                                av_cats[f].append(enc)
                                f_map[enc] = code_idx
                            av_c[f] = code_idx
                            continue
                        row = versions.get(f) if versions is not None else None
                        if row is not None:
                            attrs_d[f] = row["value"]
                            field_seen.add(f)
                            if (
                                f not in inst_p
                                and "announced_at" not in row
                                and "fiscal_period" not in row
                                and "report_type" not in row
                                and "revision_id" not in row
                                and "supersedes" not in row
                            ):
                                pk = (row["effective_at"], row["available_at"])
                                enc = plain_av_cache.get(pk)
                                if enc is None:
                                    enc = canonical({"effective_at": pk[0], "available_at": pk[1]})
                                    plain_av_cache[pk] = enc
                            else:
                                rk = _revision_cache_key(row, inst_p, f)
                                enc = rev_av_cache.get(rk)
                                if enc is None:
                                    enc = canonical(_build_meta_entry(row, inst_p, f))
                                    rev_av_cache[rk] = enc
                            f_map = av_str_to_code[f]
                            code_idx = f_map.get(enc)
                            if code_idx is None:
                                code_idx = len(av_cats[f])
                                av_cats[f].append(enc)
                                f_map[enc] = code_idx
                            av_c[f] = code_idx
                elif use_dict_av:
                    prev_vers = inst_attr_vers.get(inst)
                    new_vers = dict(prev_vers) if prev_vers is not None else {}
                    for f in changed_fields:
                        ptup = pversions.get(f) if pversions is not None else None
                        if ptup is not None:
                            attrs_d[f] = ptup[2]
                            pk = (ptup[0], ptup[1])
                            entry_d = plain_av_dict_cache.get(pk)
                            if entry_d is None:
                                entry_d = {"effective_at": pk[0], "available_at": pk[1]}
                                plain_av_dict_cache[pk] = entry_d
                            new_vers[f] = entry_d
                            field_seen.add(f)
                            continue
                        row = versions.get(f) if versions is not None else None
                        if row is not None:
                            attrs_d[f] = row["value"]
                            if (
                                f not in inst_p
                                and "announced_at" not in row
                                and "fiscal_period" not in row
                                and "report_type" not in row
                                and "revision_id" not in row
                                and "supersedes" not in row
                            ):
                                pk = (row["effective_at"], row["available_at"])
                                entry_d = plain_av_dict_cache.get(pk)
                                if entry_d is None:
                                    entry_d = {"effective_at": pk[0], "available_at": pk[1]}
                                    plain_av_dict_cache[pk] = entry_d
                            else:
                                rk = _revision_cache_key(row, inst_p, f)
                                entry_d = rev_av_dict_cache.get(rk)
                                if entry_d is None:
                                    entry_d = _build_meta_entry(row, inst_p, f)
                                    rev_av_dict_cache[rk] = entry_d
                            new_vers[f] = entry_d
                            field_seen.add(f)
                    inst_attr_vers[inst] = new_vers
                else:
                    for f in changed_fields:
                        ptup = pversions.get(f) if pversions is not None else None
                        if ptup is not None:
                            attrs_d[f] = ptup[2]
                            field_seen.add(f)
                            continue
                        row = versions.get(f) if versions is not None else None
                        if row is not None:
                            attrs_d[f] = row["value"]
                            field_seen.add(f)
                if inst not in inst_elig or (changed_fields & elig_affecting_fields):
                    el, rs = _compute_reasons(inst, attrs_d)
                    inst_elig[inst] = el
                    inst_reasons[inst] = rs

        day_insts = day_to_insts[day]
        n_day = len(day_insts)
        col_date.extend([day] * n_day)
        col_inst.extend(day_insts)
        if use_raw_av:
            for instrument in day_insts:
                attrs_d = inst_attrs.get(instrument)
                if attrs_d is not None:
                    elig_append(1 if inst_elig[instrument] else 0)
                    reasons_append(inst_reasons[instrument])
                    av_c = inst_av_code[instrument]
                    for f, app_fn in field_appends:
                        app_fn(attrs_d.get(f))
                    for f, av_fn in av_appends:
                        av_fn(av_c.get(f, -1))
                else:
                    el = inst_elig.get(instrument)
                    if el is None:
                        el, rs = _compute_reasons(instrument, empty_attrs)
                        inst_elig[instrument] = el
                        inst_reasons[instrument] = rs
                    else:
                        rs = inst_reasons[instrument]
                    elig_append(1 if el else 0)
                    reasons_append(rs)
                    for _, app_fn in field_appends:
                        app_fn(None)
                    for _, av_fn in av_appends:
                        av_fn(-1)
        elif use_dict_av:
            for instrument in day_insts:
                attrs_d = inst_attrs.get(instrument)
                if attrs_d is not None:
                    elig_append(1 if inst_elig[instrument] else 0)
                    reasons_append(inst_reasons[instrument])
                    attr_vers_append(inst_attr_vers[instrument])
                    for f, app_fn in field_appends:
                        app_fn(attrs_d.get(f))
                else:
                    el = inst_elig.get(instrument)
                    if el is None:
                        el, rs = _compute_reasons(instrument, empty_attrs)
                        inst_elig[instrument] = el
                        inst_reasons[instrument] = rs
                    else:
                        rs = inst_reasons[instrument]
                    elig_append(1 if el else 0)
                    reasons_append(rs)
                    attr_vers_append(empty_vers)
                    for _, app_fn in field_appends:
                        app_fn(None)
        else:
            for instrument in day_insts:
                attrs_d = inst_attrs.get(instrument)
                if attrs_d is not None:
                    elig_append(1 if inst_elig[instrument] else 0)
                    reasons_append(inst_reasons[instrument])
                    for f, app_fn in field_appends:
                        app_fn(attrs_d.get(f))
                else:
                    el = inst_elig.get(instrument)
                    if el is None:
                        el, rs = _compute_reasons(instrument, empty_attrs)
                        inst_elig[instrument] = el
                        inst_reasons[instrument] = rs
                    else:
                        rs = inst_reasons[instrument]
                    elig_append(1 if el else 0)
                    reasons_append(rs)
                    for _, app_fn in field_appends:
                        app_fn(None)

    # Extract lifecycle rows and release all temporary event/state structures BEFORE building the DataFrame
    # so 900K+ event arrays and temporary caches do not overlap with final pandas column buffers.
    lifecycle_list = [row for row in events[:cursor] if row["field"] in _LIFECYCLE_FIELDS]
    if plain_lifecycle_rows:
        lifecycle_list.extend(plain_lifecycle_rows)
    lifecycle_attrs = _ImmutableAttrsList(lifecycle_list)
    plain_state.clear()
    plain_vis = []
    plain_inst = []
    plain_field = []
    plain_eff = []
    plain_avail = []
    plain_vjson = []
    del (
        records,
        events,
        event_vis,
        plain_known,
        plain_lifecycle_rows,
        lifecycle_list,
        known,
        periods,
        inst_attrs,
        inst_attr_vers,
        inst_av_code,
        inst_elig,
        inst_reasons,
        day_to_insts,
        plain_av_cache,
        rev_av_cache,
        plain_av_dict_cache,
        rev_av_dict_cache,
        av_str_to_code,
        field_appends,
        av_appends,
    )
    if is_arrow_table:
        import pyarrow as _pa

        _pa.default_memory_pool().release_unused()
    if n_total >= 200_000:
        import gc

        gc.collect()

    data: dict[str, object] = {
        "date": col_date,
        "instrument": col_inst,
    }
    # Only include attribute columns that actually appeared in at least one visible row (matching pd.DataFrame(rows))
    for f in ordered_fields:
        col_vals = field_cols.pop(f)
        if f in field_seen:
            data[f] = col_vals
    data["eligible"] = np.frombuffer(col_elig, dtype=np.bool_).copy()
    del col_elig
    data["reasons"] = col_reasons
    data["attribute_versions"] = col_attr_vers if use_dict_av else [empty_vers] * len(col_date)
    if use_raw_av:
        for f in ordered_fields:
            codes_buf = av_codes.pop(f)
            cats_list = av_cats.pop(f)
            if f in field_seen:
                data[f"__av__{f}"] = pd.Categorical.from_codes(
                    np.frombuffer(codes_buf, dtype=np.int32).copy(),
                    categories=cats_list,
                    validate=False,
                )
            del codes_buf

    out = pd.DataFrame(data)
    del data
    out.attrs["lifecycle_attributes"] = lifecycle_attrs
    out.attrs["region"] = resolved_region
    out.attrs["clock"] = effective_clock
    out.attrs["boundary"] = boundary
    return out


# The research pool's own columns; the rest are the point-in-time attributes a day's stocks carry.
POOL_COLUMNS = {"date", "instrument", "eligible", "reasons", "attribute_versions"}


def _plain(value):
    """A value as JSON carries it: numpy scalars as numbers, missing and non-finite values as null."""
    if hasattr(value, "item") and not isinstance(value, (list, dict, str)):
        value = value.item()
    if value is None or (isinstance(value, float) and not np.isfinite(value)):
        return None
    return value if isinstance(value, (bool, int, float, str)) else str(value)


def narrowed(pool, frame, spec, ask):
    """The research pool with only the stocks a strategy's custom universe keeps eligible each day (platform design
    §53). The method reads what the day's signal can: the day's eligible stocks, their point-in-time attributes, and
    their bars through that day's close. A stock it leaves out is marked `strategy_universe` and has no signal that day;
    the measurement's universe, its benchmark and the opening pool are not changed."""
    pool = pool.copy()
    close = frame.pivot(index="date", columns="instrument", values="close").sort_index()
    volume = frame.pivot(index="date", columns="instrument", values="volume").reindex(index=close.index, columns=close.columns)
    position = {day: index for index, day in enumerate(close.index)}
    fields = [column for column in pool.columns if column not in POOL_COLUMNS]
    dropped = []
    for day, rows in pool[pool.eligible].groupby("date", sort=True):
        codes = sorted(rows.instrument)
        known = rows.set_index("instrument")[fields]
        end = position[day] + 1
        window = slice(max(0, end - spec.lookback), end)
        call = {
            "date": str(day),
            "codes": codes,
            "attributes": {code: {field: _plain(known.at[code, field]) for field in fields} for code in codes},
            "history": [
                {"date": str(date), "close": [_plain(value) for value in close.loc[date, codes]], "volume": [_plain(value) for value in volume.loc[date, codes]]}
                for date in close.index[window]
            ],
            "parameters": spec.parameters,
        }
        kept = set(ask(call))
        dropped.extend((day, code) for code in codes if code not in kept)
    if dropped:
        mask = pd.MultiIndex.from_frame(pool[["date", "instrument"]]).isin(dropped)
        pool.loc[mask, "eligible"] = False
        pool.loc[mask, "reasons"] = pool.loc[mask, "reasons"].map(lambda reasons: [*reasons, "strategy_universe"])
    return pool


UNIVERSE_BENCHMARK = "equal_weight_universe"


def equal_weight_returns(
    frame,
    pool,
    *,
    attributes: list[dict] | None = None,
    region: str | None = None,
    boundary: str = "close",
    clock=None,
):
    """Causal, tradable, cash-conserving equal-weight benchmark over the eligible universe (CX-RA-19 / R2-B).

    - On normal trading days with all names tradable, matches `mean(close[t]/close[t-1] - 1 over eligible[t-1])`.
    - Temporarily suspended or permanently missing (non-delisted) holdings stay locked at their held share count
      (carried at last known mark, 0% return during halt) and NEVER silently vanish from NAV or denominator;
      when trading resumes, the exact resumption gap is realized on the locked shares.
    - Delisted holdings without a visible liquidation price stay held (`pending_settlement`) at their last known
      mark until a liquidation price (including explicit `0.0`) first becomes visible at `(day, boundary)`.
    - When a liquidation price or later revision first becomes visible, settled cash (or revision delta) is
      realized on that exact session — strictly prefix-invariant with zero future backfill.
    """
    from raqs.data import DelistingSettlementTracker, untradable_sessions

    close_obs = frame.pivot(index="date", columns="instrument", values="close").sort_index()
    calendar = list(close_obs.index)
    if not calendar:
        return pd.Series(dtype=float)
    vol_obs = (
        frame.pivot(index="date", columns="instrument", values="volume").reindex(
            index=close_obs.index, columns=close_obs.columns
        )
        if "volume" in frame.columns
        else None
    )
    eligible_df = (
        pool.pivot(index="date", columns="instrument", values="eligible")
        .reindex(index=close_obs.index, columns=close_obs.columns)
        .fillna(False)
        .astype(bool)
    )
    attrs = attributes if attributes is not None else pool.attrs.get("lifecycle_attributes")
    pool_region = region if region is not None else pool.attrs.get("region")
    raw_clock = clock if clock is not None else pool.attrs.get("clock")
    clock_dict = raw_clock.model_dump(mode="json") if hasattr(raw_clock, "model_dump") else raw_clock
    clock_meta = {"source": {"clock": clock_dict}} if isinstance(clock_dict, dict) and clock_dict else None
    resolved_region, resolved_clock = dataset_clock_context(clock_meta, frame, region=pool_region)
    effective_clock = (
        raw_clock
        if (raw_clock is not None and not isinstance(raw_clock, dict) and not hasattr(raw_clock, "model_dump"))
        else resolved_clock
    )
    tracker = (
        DelistingSettlementTracker(attrs, calendar, region=resolved_region, clock=effective_clock)
        if attrs
        else None
    )
    untradable_map: dict[str, set[str]] = (
        untradable_sessions(attrs, calendar, effective_clock, region=resolved_region) if attrs else {}
    )
    codes = list(close_obs.columns)
    n_days = len(calendar)
    n_codes = len(codes)
    day_to_i = {d: i for i, d in enumerate(calendar)}
    code_to_j = {c: j for j, c in enumerate(codes)}

    close_arr = close_obs.to_numpy(dtype=np.float64, copy=False)
    valid_close = np.isfinite(close_arr) & (close_arr > 0.0)
    if vol_obs is not None:
        vol_arr = vol_obs.to_numpy(dtype=np.float64, copy=False)
        vol_ok = np.isfinite(vol_arr) & (vol_arr > 0.0)
    else:
        vol_ok = np.ones((n_days, n_codes), dtype=bool)
    elig_arr = eligible_df.to_numpy(dtype=bool, copy=False)

    untradable_arr = np.zeros((n_days, n_codes), dtype=bool)
    for code, days_set in untradable_map.items():
        j = code_to_j.get(code)
        if j is not None:
            for d in days_set:
                i = day_to_i.get(d)
                if i is not None:
                    untradable_arr[i, j] = True
    if "reasons" in pool.columns and len(pool):
        # Inspect only ineligible rows (avoids iterating all 1.5M rows via itertuples)
        inelig_pool = pool.loc[~pool["eligible"]] if "eligible" in pool.columns else pool
        for d, c, reasons in zip(
            inelig_pool["date"].tolist(),
            inelig_pool["instrument"].tolist(),
            inelig_pool["reasons"].tolist(),
        ):
            if isinstance(reasons, (list, tuple, set)) and "excluded_tradable" in reasons:
                i = day_to_i.get(str(d))
                j = code_to_j.get(str(c))
                if i is not None and j is not None:
                    untradable_arr[i, j] = True

    delisted_arr = np.zeros((n_days, n_codes), dtype=bool)
    events_by_day: dict[str, list] = {}
    if tracker is not None:
        for d, dcodes in tracker._delisted_on_day.get(boundary, {}).items():
            i = day_to_i.get(d)
            if i is not None:
                for code in dcodes:
                    j = code_to_j.get(code)
                    if j is not None:
                        delisted_arr[i, j] = True
        events_by_day = tracker._events_by_day.get(boundary, {})

    tradable_arr = valid_close & vol_ok & (~untradable_arr) & (~delisted_arr)
    target_mask = elig_arr & tradable_arr

    cash = 1.0
    holdings_vec = np.zeros(n_codes, dtype=np.float64)
    last_mark_vec = np.full(n_codes, np.nan, dtype=np.float64)
    prev_nav = 1.0
    out_arr = np.empty(n_days, dtype=np.float64)

    for ti, day in enumerate(calendar):
        # 1. Update observed close marks strictly from today's bars.
        obs_mask = valid_close[ti]
        day_close = close_arr[ti]
        if obs_mask.any():
            last_mark_vec[obs_mask] = day_close[obs_mask]

        # 2. Apply causal delisting settlements & revisions becoming visible on this session.
        if tracker is not None and day in events_by_day:
            due_codes = {code for code, _ in events_by_day[day]}
            held_dict: dict[str, float] = {}
            marks_dict: dict[str, float] = {}
            for code in due_codes:
                j = code_to_j.get(code)
                if j is not None:
                    if holdings_vec[j] != 0.0:
                        held_dict[code] = float(holdings_vec[j])
                    if np.isfinite(last_mark_vec[j]):
                        marks_dict[code] = float(last_mark_vec[j])
            actions = tracker.due_settlements(day, boundary, held_dict, last_marks=marks_dict)
            for action in actions:
                code = action["instrument"]
                if action["event_type"] == "delisting_settlement":
                    j = code_to_j.get(code)
                    if j is not None:
                        holdings_vec[j] = 0.0
                    cash += float(action["cash_delta"])
                elif action["event_type"] == "delisting_settlement_revision":
                    cash += float(action["cash_delta"])

        # 3. Mark-to-market EOD NAV using observed close or last known carried mark for locked holdings.
        held_mask = holdings_vec != 0.0
        if held_mask.any():
            marks = np.where(obs_mask, day_close, last_mark_vec)
            valid_m = held_mask & np.isfinite(marks)
            stock_value = float(np.dot(holdings_vec[valid_m], marks[valid_m])) if valid_m.any() else 0.0
        else:
            stock_value = 0.0
        nav = cash + stock_value
        out_arr[ti] = (nav / prev_nav - 1.0) if prev_nav > 0 else 0.0

        # 4. Rebalance free (tradable) capital equally across eligible tradable names; keep untradable/pending locked.
        trad_today = tradable_arr[ti]
        sell_mask = held_mask & trad_today
        if sell_mask.any():
            free_cash = cash + float(np.dot(holdings_vec[sell_mask], day_close[sell_mask]))
            holdings_vec[sell_mask] = 0.0
        else:
            free_cash = cash

        tgt = target_mask[ti]
        n_tgt = int(tgt.sum())
        if n_tgt > 0 and free_cash > 0.0:
            alloc = free_cash / n_tgt
            holdings_vec[tgt] += alloc / day_close[tgt]
            cash = 0.0
        else:
            cash = free_cash
        prev_nav = nav

    return pd.Series(out_arr, index=close_obs.index, dtype=float)


def validate_price_availability(frame, region):
    if "available_at" not in frame:
        return "Availability assumed at the daily close; not independently verified"
    resolved_region, effective_clock = dataset_clock_context(None, frame, region=region)
    for day, value in zip(frame.date, frame.available_at):
        if timestamp(value) > timestamp(
            decision_time(day, resolved_region, "close", effective_clock).isoformat()
        ):
            raise Refusal(
                "signal_availability",
                "A daily bar arrived after the supported close-time signal; use a later decision contract",
            )
    return "Explicit bar availability is no later than the regional close signal boundary"

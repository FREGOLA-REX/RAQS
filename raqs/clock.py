"""Snapshot clocks and observable rebalance schedules, independent of engines."""

from datetime import date, datetime, timedelta, timezone
from zoneinfo import ZoneInfo

import pandas as pd

_TS_DAILY_KEY_CACHE: dict[int, str] = {}
_NS_PER_DAY = 86_400_000_000_000


def is_date_only(value: object) -> bool:
    """True iff `value` is a strict bare `YYYY-MM-DD` calendar date string."""
    if not isinstance(value, str):
        return False
    s = value.strip()
    return (
        len(s) == 10
        and s[4] == "-"
        and s[7] == "-"
        and s[:4].isdigit()
        and s[5:7].isdigit()
        and s[8:10].isdigit()
    )


def has_time_component(value: object) -> bool:
    """Case-insensitive check for an explicit time-of-day separator (`T`, `t`, or space)."""
    if not isinstance(value, str):
        return False
    s = value.strip()
    if not s or is_date_only(s):
        return False
    return "t" in s.lower() or " " in s


def normalize_iso_z(value: str) -> str:
    """Normalize case-insensitive ISO-8601 (`t`/`T`, trailing `z`/`Z`) for uniform Python/pandas parsing (W3-RQ9-P0-05)."""
    s = str(value).strip()
    if len(s) > 10 and s[10] == "t":
        s = s[:10] + "T" + s[11:]
    if s.endswith(("Z", "z")):
        s = s[:-1] + "+00:00"
    return s


def has_explicit_tz(value: object) -> bool:
    """True iff `value` is a parseable ISO-8601 timestamp carrying an explicit timezone offset (`Z`/`z`/`+HH:MM`/`-HH:MM`)."""
    if not isinstance(value, str) or not has_time_component(value):
        return False
    try:
        parsed = datetime.fromisoformat(normalize_iso_z(value))
        return parsed.tzinfo is not None and parsed.utcoffset() is not None
    except ValueError:
        return False


def parse_iso_utc(
    value: object,
    *,
    region: str = "cn",
    clock: dict | None = None,
    date_only_boundary: str = "close",
) -> datetime:
    """Centralized fail-closed case-insensitive ISO-8601 to UTC `datetime` parser (W3-RQ9-P0-05).

    - Tz-aware timestamps convert accurately via `.astimezone(timezone.utc)`.
    - Naive intraday timestamps localize in the resolved market `ZoneInfo` before converting to UTC.
    - Date-only `YYYY-MM-DD` strings map via `date_only_boundary` (`'open'`, `'close'`, or `'midnight'`).
    - Malformed strings raise `ValueError`.
    """
    if isinstance(value, datetime):
        if value.tzinfo is not None and value.utcoffset() is not None:
            return value.astimezone(timezone.utc)
        zone = ZoneInfo(
            (clock or {}).get("timezone")
            or ("Asia/Shanghai" if region == "cn" else "America/New_York")
        )
        return value.replace(tzinfo=zone).astimezone(timezone.utc)
    if not isinstance(value, str):
        raise ValueError(f"Invalid timestamp: {value!r}")
    raw = value.strip()
    if not raw:
        raise ValueError("Empty timestamp")
    zone_name = (clock or {}).get("timezone") or ("Asia/Shanghai" if region == "cn" else "America/New_York")
    zone = ZoneInfo(zone_name)
    if is_date_only(raw):
        parsed_date = date.fromisoformat(raw)
        if date_only_boundary == "midnight":
            return datetime(parsed_date.year, parsed_date.month, parsed_date.day, 0, 0, tzinfo=zone).astimezone(timezone.utc)
        from raqs.universe import decision_time

        daily_clock = {**clock, "timeframe": "day"} if isinstance(clock, dict) and clock else None
        return decision_time(raw, region, date_only_boundary, daily_clock).astimezone(timezone.utc)
    if not has_time_component(raw):
        raise ValueError(f"Unparseable date/timestamp: {raw!r}")
    parsed = datetime.fromisoformat(normalize_iso_z(raw))
    if parsed.tzinfo is not None and parsed.utcoffset() is not None:
        return parsed.astimezone(timezone.utc)
    return parsed.replace(tzinfo=zone).astimezone(timezone.utc)


def cutoff_utc_iso(cutoff: object, *, region: str = "cn", clock: dict | None = None) -> str:
    """Canonical UTC ISO-8601 microsecond string for a date-only (session close) or intraday cutoff."""
    return parse_iso_utc(cutoff, region=region, clock=clock, date_only_boundary="close").isoformat(timespec="microseconds")


def key(value, clock=None, frame=None):
    if clock is None and frame is None and isinstance(value, pd.Timestamp) and value.tzinfo is None:
        ns = value.value
        if ns % _NS_PER_DAY == 0:
            cached = _TS_DAILY_KEY_CACHE.get(ns)
            if cached is not None:
                return cached
            out = f"{value.year:04d}-{value.month:02d}-{value.day:02d}"
            if len(_TS_DAILY_KEY_CACHE) < 16384:
                _TS_DAILY_KEY_CACHE[ns] = out
            return out
    stamp = pd.Timestamp(value)
    settings = (
        clock.model_dump()
        if hasattr(clock, "model_dump")
        else clock or (frame.attrs.get("clock", {}) if frame is not None else {})
    )
    intraday = settings.get("timeframe") == "minute" or isinstance(value, str) and ("t" in value.lower() or " " in value.strip())
    return (
        stamp.strftime("%Y-%m-%d")
        if not intraday and stamp == stamp.normalize()
        else stamp.isoformat(timespec="seconds")
    )


def instant(value, clock, boundary="open"):
    raw = str(value).strip() if isinstance(value, str) else None
    zone = ZoneInfo(clock.timezone)
    date_only = raw is not None and is_date_only(raw)
    if raw is not None and not date_only:
        stamp = pd.Timestamp(normalize_iso_z(raw))
    else:
        stamp = pd.Timestamp(value)
    # 1) Tz-aware timestamps MUST convert via astimezone(zone) — NEVER replace(tzinfo=...) (W3-RQ9-P0-05).
    if stamp.tzinfo is not None:
        return stamp.to_pydatetime().astimezone(zone)
    # 2) Preserve explicit intraday wall-clock timestamps even when clock.timeframe == 'day';
    #    only snap bare date-only strings (or midnight timestamps without explicit time on a daily clock) to session open/close.
    has_explicit_time = (raw is not None and has_time_component(raw)) or (
        raw is None and bool(stamp.hour or stamp.minute or stamp.second or stamp.microsecond)
    )
    if date_only or (clock.timeframe == "day" and not has_explicit_time):
        session = clock.sessions[0] if boundary == "open" else clock.sessions[-1]
        stamp = pd.Timestamp(f"{stamp.date()}T{session.split('-')[0 if boundary == 'open' else 1]}")
    elif boundary == "close" and clock.timeframe == "minute":
        stamp += pd.Timedelta(minutes=clock.compression)
    return stamp.to_pydatetime().replace(tzinfo=zone)


def schedule(calendar, spec, legacy_every, clock):
    """Return exact execution bars. No exchange holidays are fabricated."""
    from raqs.contracts import RebalanceSpec, Refusal

    spec = spec or RebalanceSpec(every=legacy_every)
    if clock.timeframe == "day" and (spec.time or spec.relative_to):
        raise Refusal("schedule_resolution", "Intraday clock schedules need actual intraday bars")
    stamps = [pd.Timestamp(value) for value in calendar]
    if spec.unit in {"minute", "hour"}:
        if clock.timeframe != "minute":
            raise Refusal("schedule_resolution", "Minute/hour schedules require actual intraday bars")
        interval = spec.every * (60 if spec.unit == "hour" else 1)
        if interval < clock.compression or interval % clock.compression:
            raise Refusal("schedule_resolution", "Schedule interval must align with the real bar resolution")
        result = []
        for value in stamps:
            for session in clock.sessions:
                left, right = session.split("-")
                beginning = pd.Timestamp(f"{value.date()}T{left}")
                ending = pd.Timestamp(f"{value.date()}T{right}")
                if beginning <= value < ending and (value - beginning).total_seconds() % (interval * 60) == 0:
                    result.append(key(value, clock=clock))
        return frozenset(result)
    groups = {}
    for value in stamps:
        day = value.strftime("%Y-%m-%d")
        if spec.unit == "bar":
            identity = key(value)
        elif spec.unit in {"session", "dates"}:
            identity = day
        else:
            identity = str(
                value.to_period({"week": "W-SUN", "month": "M", "quarter": "Q", "year": "Y"}[spec.unit])
            )
        groups.setdefault(identity, []).append(value)
    selected = []
    # For bar and session schedules the offset is where the cycle starts (a rebalance on group i when i - offset is a
    # multiple of `every`), so a rule can be started on another day of its cycle; for calendar periods it is the k-th
    # session inside the period.
    phase = spec.session_offset if spec.unit in {"bar", "session"} else 0
    within = 0 if spec.unit in {"bar", "session"} else spec.session_offset
    for index, values in enumerate(groups.values()):
        if (index - phase) % spec.every:
            continue
        if spec.unit == "dates" and values[0].strftime("%Y-%m-%d") not in spec.dates:
            continue
        session_days = sorted({value.date() for value in values})
        day_index = (0 if spec.anchor == "first" else len(session_days) - 1) + within
        if not 0 <= day_index < len(session_days):
            continue
        chosen_day = session_days[day_index]
        same_day = [value for value in values if value.date() == chosen_day]
        if spec.time or spec.relative_to:
            time = spec.time
            if spec.relative_to:
                session = clock.sessions[0] if spec.relative_to == "open" else clock.sessions[-1]
                base = session.split("-")[0 if spec.relative_to == "open" else 1]
                target = datetime.fromisoformat(f"{chosen_day}T{base}") + timedelta(
                    minutes=spec.offset_minutes
                )
            else:
                target = datetime.fromisoformat(f"{chosen_day}T{time}")
            matches = [value for value in same_day if value == target]
            if not matches:
                raise Refusal(
                    "schedule_resolution",
                    f"No actual bar starts at requested decision time {target}; use compatible data",
                )
            selected.append(key(matches[0], clock=clock))
        else:
            selected.append(key(same_day[0] if spec.anchor == "first" else same_day[-1], clock=clock))
    return frozenset(selected)

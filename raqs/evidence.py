"""Canonical granted evidence reader, including report pages and artifact sections."""

from __future__ import annotations

import re

import jsonpointer

from raqs.contracts import Refusal, TaskRequest, canonical


def json_units(value):
    """Serialized JSON size in the UTF-16 units used by the model-facing JavaScript fitter."""
    return len(canonical(value).encode("utf-16-le", errors="surrogatepass")) // 2


def page_text(text, metadata, offset=0, max_chars=12000, budget=14000):
    """Exact original characters, with a cursor that cannot skip text hidden by a second projection."""
    if type(offset) is not int or offset < 0 or type(max_chars) is not int or not 1 <= max_chars <= 12000:
        raise Refusal("artifact_page", "Text offset must be nonnegative and max_chars must be between 1 and 12000")
    start = min(offset, len(text))

    def page(count):
        return {**metadata, "content": text[start : start + count], "offset": start,
                "offset_unit": "characters", "max_chars": max_chars, "total": len(text),
                "returned_chars": count, "next_offset": start + count if start + count < len(text) else None}

    def fits(count):
        shown = page(count)
        return json_units(shown) <= budget and json_units(shown["content"]) <= 12000

    upper = min(max_chars, len(text) - start)
    if fits(upper):
        return page(upper)
    lower = 0
    while lower < upper:
        middle = (lower + upper + 1) // 2
        if fits(middle):
            lower = middle
        else:
            upper = middle - 1
    if not fits(lower) or lower == 0 and start < len(text):
        raise Refusal("artifact_page", "Reader metadata exceeds its page budget; use representation json_text on a shorter selector or all")
    return page(lower)


def substantive_material(material, selector, selected):
    """Identity, paging offsets and selection summaries are not source content."""
    if selected is None or isinstance(selected, (dict, list, str)) and not selected:
        return False
    parts = jsonpointer.JsonPointer(selector).parts if selector.startswith("/") else [selector]
    if parts[0].startswith("_") or parts[:2] == ["candidate", "name"]:
        return False
    if "instruction_parts" in material:
        if selector == "all":
            selected = selected.get("instruction_parts", [])
        elif parts[0] != "instruction_parts":
            return False
        elif isinstance(selected, str):
            return parts[-1] == "text" and bool(selected)
        values = selected if isinstance(selected, list) else [selected]
        return any(isinstance(value, dict) and bool(value.get("text")) for value in values)
    return selector != "all" or any(not key.startswith("_") for key in selected)


def missing_field(content, selector):
    """Where a pointer stops and what is there, so a reader corrects it at once. Told only that a selection does not
    exist, a learning study retried the same field four times and gave up, though another record held it."""
    node, reached = content, ""
    for part in jsonpointer.JsonPointer(selector).parts:
        try:
            node = node[int(part) if isinstance(node, list) else part]
        except (IndexError, KeyError, TypeError, ValueError):
            break
        reached += f"/{part}"
    if isinstance(node, dict):
        held = ", ".join(sorted(node)[:40])
    else:
        held = f"items 0 to {len(node) - 1}" if isinstance(node, list) and node else "no fields"
    return f"{selector} does not exist: {reached or 'the record'} holds {held}"


def section_value(content, selector, owner=None):
    try:
        if selector.startswith("/"):
            return jsonpointer.resolve_pointer(content, selector)
        if isinstance(content, dict) and selector in content:
            return content[selector]
    except jsonpointer.JsonPointerException:
        pass
    named = f"{owner}: " if owner else ""
    hint = f"{missing_field(content, selector)}. " if selector.startswith("/") else ""
    raise Refusal("evidence_reference", f"{named}{hint}Select an existing named field or RFC6901 JSON pointer")


def bound_asset(assets, ref):
    """The same exact identity/version resolution for evidence, reads and edits."""
    return next(
        (asset for asset in assets if ref in {asset["id"], f"{asset['id']}@{asset['version']}"}), None
    )


def overview(content, section_limit=2000, total_limit=12000):
    """One bounded projection for readers and expert inputs; large sections remain referencable."""
    if not isinstance(content, dict):
        if len(canonical(content)) > total_limit:
            raise Refusal("evidence_size", "Select a smaller section before delegating")
        return content
    from raqs.capture_views import capture_view
    content = capture_view(content)
    result, size = {}, 0
    for key, value in content.items():
        length = len(canonical(value))
        if length <= section_limit and size + length <= total_limit:
            result[key], size = value, size + length
    projection = {
        "available_sections": sorted(content),
        "content": result,
        "nested_sections": {
            key: list(value)[:40] for key, value in content.items() if isinstance(value, dict)
        },
    }
    # The browser keeps its raw labels. Agents can copy the existing parts.section format instead of inventing
    # nested syntax or escaping literal keys. These are navigation metadata, not source material consumption.
    total = sum(len(value) for value in content.values() if isinstance(value, dict))
    shown = []
    full = False
    for key, value in content.items():
        if not isinstance(value, dict):
            continue
        at = jsonpointer.JsonPointer.from_parts([key]).path
        for item in outline(at, value, limit=40)["parts"]:
            if json_units([*shown, item]) > section_limit:
                full = True
                break
            shown.append(item)
        if full:
            break
    if shown:
        projection["parts"] = shown
    if total > len(shown):
        projection["more_parts"] = total - len(shown)
    return projection


def page_rows(value, offset, limit, budget=12000):
    """A byte-bounded page with an exact original-row cursor, not a data summary."""
    lower, upper = 0, min(limit, max(0, len(value) - offset))
    while lower < upper:
        middle = (lower + upper + 1) // 2
        if json_units(value[offset : offset + middle]) <= budget:
            lower = middle
        else:
            upper = middle - 1
    if lower == 0 and offset < len(value):
        raise Refusal(
            "artifact_row_size",
            "One source row exceeds the page budget; select its nested fields with an RFC6901 JSON pointer",
        )
    return value[offset : offset + lower]


def pointer_parts(section):
    return jsonpointer.JsonPointer(section).parts if section.startswith("/") else [section]


def outline(section, value, limit=60):
    """The parts of a dictionary or of one row too large to show whole, each by its exact pointer with its size: the
    map a reader chooses its next read from, in place of a refusal it would have to answer (finding 159)."""
    parts = pointer_parts(section)
    items = list(value.items() if isinstance(value, dict) else enumerate(value))
    shown = []
    for key, child in items[:limit]:
        entry = {"section": jsonpointer.JsonPointer.from_parts([*parts, str(key)]).path, "kind": type(child).__name__, "chars": len(canonical(child))}
        if isinstance(child, (dict, list)):
            entry["items"] = len(child)
        shown.append(entry)
    return {"parts": shown, **({"more_parts": len(items) - limit} if len(items) > limit else {})}


def named_fields(content, name, depth=4):
    """Every pointer, through nested dictionaries, of a field called `name`: a bare name below the roots."""
    found = []

    def walk(value, parts, level):
        if not isinstance(value, dict) or level > depth:
            return
        for key, child in value.items():
            if key == name:
                found.append(jsonpointer.JsonPointer.from_parts([*parts, key]).path)
            walk(child, [*parts, key], level + 1)

    walk(content, [], 0)
    return found


def _is_date_exceeding(value: object, cutoff: str, *, region: str, clock: dict | None) -> bool:
    from raqs.universe import observation_exceeds_cutoff

    if not isinstance(value, str) or not value.strip():
        return True
    return observation_exceeds_cutoff(value.strip(), cutoff, region=region, clock=clock)


_DELIST_DATE_KEYS = (
    "out_date",
    "delist_date",
    "first_delisted_date",
    "last_trade_date",
    "date",
    "effective_date",
    "effective_at",
    "available_at",
    "announced_at",
    "settlement_date",
)

_SOURCE_STATIC_ALLOWLIST = (
    "name",
    "kind",
    "region",
    "clock",
    "library_versions",
    "adjustment",
    "corporate_actions",
    "volume_unit",
    "point_in_time_universe",
    "index",
    "index_name",
    "membership_sampling",
    "memberships",
    "derived",
    "derived_from",
    "previous",
    "note",
    "seed",
    "mechanism",
)

_DYNAMIC_LIMITATION_MARKERS = (
    "delisted",
    "incomplete",
    "did not trade",
    "suspended",
    "no bars for",
    "no rows for",
    "no source gave",
    "window starts mid-month",
    "initial month membership was anchored",
    "earlier months",
    "rights issue",
)


def _is_static_structural_limitation(text: object) -> bool:
    """Under a truncated PIT cutoff, only retain static structural disclosures containing zero dates,
    zero instrument codes, and zero full-snapshot aggregate counts (W3-RQ9-P0-04)."""
    import re

    if not isinstance(text, str):
        return False
    low = text.lower()
    if any(marker in low for marker in _DYNAMIC_LIMITATION_MARKERS):
        return False
    if re.search(r"\b(?:sh|sz|bj)\d{6}\b", low):
        return False
    if re.search(r"\b\d{4}-\d{2}-\d{2}\b", text):
        return False
    if re.search(r"\b\d+\s+(?:stock|stocks|bar|bars|session|sessions|name|names|instrument|instruments|delisted|missing|suspended)\b", low):
        return False
    return True


def _sanitize_nested_delist_info(info: dict, cutoff: str, *, region: str, clock: dict | None) -> dict | None:
    """Validate all date fields and recursively prune nested event lists/dicts in a delisted_instruments record."""
    date_vals = [info[k] for k in _DELIST_DATE_KEYS if info.get(k) is not None]
    if not date_vals or any(_is_date_exceeding(d, cutoff, region=region, clock=clock) for d in date_vals):
        return None
    cleaned = {}
    for k, v in info.items():
        if isinstance(v, list):
            kept_items = []
            for elem in v:
                if isinstance(elem, dict):
                    elem_dates = [elem[dk] for dk in _DELIST_DATE_KEYS if elem.get(dk) is not None]
                    if elem_dates and not any(_is_date_exceeding(d, cutoff, region=region, clock=clock) for d in elem_dates):
                        kept_items.append(dict(elem))
                elif isinstance(elem, str):
                    if not _is_date_exceeding(elem, cutoff, region=region, clock=clock):
                        kept_items.append(elem)
            cleaned[k] = kept_items
        elif isinstance(v, dict):
            sub_dates = [v[dk] for dk in _DELIST_DATE_KEYS if v.get(dk) is not None]
            if sub_dates:
                if not any(_is_date_exceeding(d, cutoff, region=region, clock=clock) for d in sub_dates):
                    cleaned[k] = dict(v)
            else:
                cleaned[k] = dict(v)
        else:
            cleaned[k] = v
    return cleaned


def _sanitize_provenance_dict(
    prov: dict,
    visible_fields: set[str],
    cutoff: str,
    *,
    region: str,
    clock: dict | None,
) -> dict:
    """Filter field_provenance maps strictly to cutoff-visible fields and scrub future timestamps (W3-RQ9-P0-04)."""
    ts_keys = ("as_of", "retrieved_at", "updated_at", "effective_at", "available_at", "date", "initial_sample_date", "window_start", "window_end")
    cleaned = {}
    for fld, entry in prov.items():
        if fld not in visible_fields:
            continue
        if isinstance(entry, dict):
            item = {}
            for k, v in entry.items():
                if k in ts_keys and _is_date_exceeding(v, cutoff, region=region, clock=clock):
                    continue
                item[k] = v
            cleaned[fld] = item
        else:
            cleaned[fld] = entry
    return cleaned


def sanitize_dataset_source(
    source: dict,
    cutoff: str,
    visible_instruments,
    *,
    region: str = "cn",
    clock: dict | None = None,
    snapshot_end: str | None = None,
) -> dict:
    """Strict allowlist cutoff-aware PIT sanitizer for dataset `source` metadata across all read surfaces (W3-RQ9-P0-04)."""
    import copy

    from raqs.universe import observation_exceeds_cutoff

    visible_set = set(visible_instruments)
    raw = source if isinstance(source, dict) else {}
    is_truncated = snapshot_end is None or _is_date_exceeding(snapshot_end, cutoff, region=region, clock=clock)

    # 1) Strict static allowlist — any unlisted key (e.g. arbitrary future sector_map, continuity, cross_check,
    #    missing_instruments, membership_carried) is dropped fail-closed!
    out: dict = {}
    for key in _SOURCE_STATIC_ALLOWLIST:
        if key in raw:
            out[key] = copy.deepcopy(raw[key])

    # membership_initial_anchor: retain only when its dates do not exceed cutoff.
    anchor = raw.get("membership_initial_anchor")
    if isinstance(anchor, dict):
        anchor_dates = [anchor[k] for k in ("sample_date", "window_start", "month_start") if anchor.get(k) is not None]
        if not anchor_dates or not any(_is_date_exceeding(d, cutoff, region=region, clock=clock) for d in anchor_dates):
            out["membership_initial_anchor"] = copy.deepcopy(anchor)

    # 2) sources: strip full-snapshot per-provider instrument counts (`sources.prices` dict) whenever truncated.
    raw_sources = raw.get("sources")
    if isinstance(raw_sources, dict):
        kept_sources = {}
        for sk, sv in raw_sources.items():
            if sk == "prices":
                if not is_truncated or isinstance(sv, str):
                    kept_sources[sk] = copy.deepcopy(sv)
            elif sk in ("attributes", "cross_check", "corporate_actions") and isinstance(sv, str):
                kept_sources[sk] = sv
        if kept_sources:
            out["sources"] = kept_sources

    # 3) limitations: when truncated, retain ONLY static structural disclosures (zero counts/tickers/dates).
    raw_lims = raw.get("limitations")
    if isinstance(raw_lims, list):
        if is_truncated:
            static_lims = [item for item in raw_lims if _is_static_structural_limitation(item)]
            if static_lims:
                out["limitations"] = static_lims
        else:
            out["limitations"] = list(raw_lims)

    # 4) adjustment_factors: cutoff & visible_set filtered.
    af = raw.get("adjustment_factors")
    if isinstance(af, dict):
        out["adjustment_factors"] = {
            code: [
                event
                for event in events
                if not observation_exceeds_cutoff(event[0], cutoff, region=region, clock=clock)
            ]
            for code, events in af.items()
            if code in visible_set
        }

    # 5) delisted_instruments: check all date fields + nested settlement_events lists/dicts.
    delisted = raw.get("delisted_instruments")
    if isinstance(delisted, dict):
        kept_delisted = {}
        for code, info in delisted.items():
            if code not in visible_set:
                continue
            if isinstance(info, dict):
                sanitized_info = _sanitize_nested_delist_info(info, cutoff, region=region, clock=clock)
                if sanitized_info is not None:
                    kept_delisted[code] = sanitized_info
            elif isinstance(info, str):
                if not _is_date_exceeding(info, cutoff, region=region, clock=clock):
                    kept_delisted[code] = info
        out["delisted_instruments"] = kept_delisted
    elif isinstance(delisted, list):
        kept_list = []
        for item in delisted:
            if isinstance(item, dict):
                code = item.get("instrument") or item.get("code")
                if code not in visible_set:
                    continue
                sanitized_info = _sanitize_nested_delist_info(item, cutoff, region=region, clock=clock)
                if sanitized_info is not None:
                    kept_list.append(sanitized_info)
        out["delisted_instruments"] = kept_list

    # 6) Classifications: fail-closed unless carrying explicit PIT timestamps <= cutoff.
    for cls_key in ("current_classifications", "classifications", "industry_map"):
        cls_val = raw.get(cls_key)
        if not isinstance(cls_val, dict):
            continue
        filtered_cls = {}
        for top_key, val in cls_val.items():
            if not isinstance(val, dict):
                continue
            if top_key in visible_set:
                date_vals = [val[k] for k in ("effective_at", "available_at", "date") if val.get(k) is not None]
                if date_vals and not any(_is_date_exceeding(d, cutoff, region=region, clock=clock) for d in date_vals):
                    filtered_cls[top_key] = copy.deepcopy(val)
                continue
            kept_map = {}
            for code, label in val.items():
                if code not in visible_set or not isinstance(label, dict):
                    continue
                date_vals = [label[k] for k in ("effective_at", "available_at", "date") if label.get(k) is not None]
                if date_vals and not any(_is_date_exceeding(d, cutoff, region=region, clock=clock) for d in date_vals):
                    kept_map[code] = copy.deepcopy(label)
            if kept_map:
                filtered_cls[top_key] = kept_map
        if filtered_cls:
            out[cls_key] = filtered_cls

    # 7) Per-instrument aggregate counts: strip when truncated; filter strictly to visible_set when cutoff >= snapshot_end.
    if not is_truncated:
        for count_key in ("incomplete_bars", "suspended_sessions"):
            if isinstance(raw.get(count_key), dict):
                out[count_key] = {c: v for c, v in raw[count_key].items() if c in visible_set}

    # 8) request: strict sub-key allowlist with clamped end & visible symbols.
    if isinstance(raw.get("request"), dict):
        req_copy = {}
        for rk in ("start", "end", "index", "symbols", "frequency", "memberships", "source"):
            if rk in raw["request"]:
                req_copy[rk] = copy.deepcopy(raw["request"][rk])
        if req_copy.get("end") is not None and _is_date_exceeding(req_copy["end"], cutoff, region=region, clock=clock):
            req_copy["end"] = cutoff
        if isinstance(req_copy.get("symbols"), list):
            req_copy["symbols"] = [c for c in req_copy["symbols"] if c in visible_set]
        out["request"] = req_copy

    if raw.get("retrieved_at") is not None and not _is_date_exceeding(raw["retrieved_at"], cutoff, region=region, clock=clock):
        out["retrieved_at"] = raw["retrieved_at"]

    if isinstance(raw.get("unadjusted_instruments"), list):
        kept_unadj = [c for c in raw["unadjusted_instruments"] if c in visible_set]
        if kept_unadj:
            out["unadjusted_instruments"] = kept_unadj

    return out


def sanitize_dataset_metadata_for_cutoff(
    datasets,
    key: str,
    cutoff: str,
    *,
    region: str | None = None,
    clock: dict | None = None,
    require_nonempty: bool = True,
    visible_instruments_hint: list[str] | tuple[str, ...] | None = None,
    visible_rows_hint: int | None = None,
    records_hint: list[dict] | None = None,
) -> tuple[dict, list[str], list[str]]:
    """Single cutoff-aware PIT metadata projector for datasets across brief, overview, describe, worker & artifact reads (W3-RQ9-P0-04)."""
    from raqs.clock import cutoff_utc_iso
    from raqs.universe import (
        dataset_clock_context,
        field_pit_map,
        observation_exceeds_cutoff,
    )

    meta = datasets.metadata(key)
    cut_region, cut_clock = dataset_clock_context(meta, region=region)
    if clock is not None:
        cut_clock = clock
    capped_dates = [
        day
        for day in meta["dates"]
        if not observation_exceeds_cutoff(day, str(cutoff), region=cut_region, clock=cut_clock)
    ]
    if require_nonempty and not capped_dates:
        raise Refusal("sealed_evidence", f"No dataset observations fall on or before search_end ({cutoff})")
    if visible_instruments_hint is not None and visible_rows_hint is not None:
        visible_instruments = sorted(set(visible_instruments_hint))
        visible_rows = int(visible_rows_hint)
    else:
        capped_frame = datasets.frame(
            key, through=str(cutoff), adjusted=False, _readonly=True, columns=("date", "instrument")
        )
        visible_instruments = sorted(capped_frame["instrument"].unique().tolist()) if len(capped_frame) else []
        visible_rows = int(len(capped_frame))
    visible_set = set(visible_instruments)
    filtered_source = sanitize_dataset_source(
        meta["source"],
        str(cutoff),
        visible_instruments,
        region=cut_region,
        clock=cut_clock,
        snapshot_end=meta.get("end"),
    )
    filtered_meta = {
        **meta,
        "end": capped_dates[-1] if capped_dates else None,
        "dates": capped_dates,
        "instruments": visible_instruments,
        "rows": visible_rows,
        "source": filtered_source,
    }
    cutoff_ts = cutoff_utc_iso(str(cutoff).strip(), region=cut_region, clock=cut_clock)
    if hasattr(datasets, "pit_attributes_cutoff_summary"):
        attr_rows, visible_attr_fields, delist_attr_count = datasets.pit_attributes_cutoff_summary(
            key, cutoff_ts, visible_instruments, records=records_hint
        )
    else:
        raw_recs = records_hint if records_hint is not None else datasets.pit_attributes(key)
        pit_attrs = [
            rec
            for rec in raw_recs
            if rec.get("instrument") in visible_set
            and max(str(rec.get("available_at") or ""), str(rec.get("effective_at") or "")) <= cutoff_ts
        ]
        attr_rows = len(pit_attrs)
        visible_attr_fields = sorted({str(r["field"]) for r in pit_attrs if r.get("field")})
        delist_attr_count = sum(1 for r in pit_attrs if r.get("field") == "delisted" and r.get("value") is True)
    visible_field_set = set(visible_attr_fields)
    if isinstance(meta.get("attributes"), dict):
        raw_attr_meta = meta["attributes"]
        sanitized_attrs = {
            k: v
            for k, v in raw_attr_meta.items()
            if k not in ("field_provenance", "source", "rows", "fields")
        }
        sanitized_attrs["rows"] = attr_rows
        sanitized_attrs["fields"] = visible_attr_fields
        # Filter BOTH attributes.field_provenance AND attributes.source.field_provenance strictly to cutoff-visible
        # fields and scrub future timestamps BEFORE calling field_pit_map() so post-cutoff fields never resurrect (W3-RQ9-P0-04).
        if isinstance(raw_attr_meta.get("field_provenance"), dict):
            fp_clean = _sanitize_provenance_dict(
                raw_attr_meta["field_provenance"], visible_field_set, str(cutoff), region=cut_region, clock=cut_clock
            )
            if fp_clean:
                sanitized_attrs["field_provenance"] = fp_clean
        if isinstance(raw_attr_meta.get("source"), dict):
            raw_attr_src = raw_attr_meta["source"]
            cleaned_attr_src = {}
            for sk, sv in raw_attr_src.items():
                if sk == "field_provenance" and isinstance(sv, dict):
                    src_fp_clean = _sanitize_provenance_dict(
                        sv, visible_field_set, str(cutoff), region=cut_region, clock=cut_clock
                    )
                    if src_fp_clean:
                        cleaned_attr_src["field_provenance"] = src_fp_clean
                elif sk in ("as_of", "retrieved_at", "updated_at", "effective_at", "available_at"):
                    if not _is_date_exceeding(sv, str(cutoff), region=cut_region, clock=cut_clock):
                        cleaned_attr_src[sk] = sv
                elif sk in ("name", "kind", "market_cap_unit", "market_cap_basis", "industry_classification"):
                    cleaned_attr_src[sk] = sv
            sanitized_attrs["source"] = cleaned_attr_src
        filtered_meta["attributes"] = sanitized_attrs
    if isinstance(meta.get("quality"), dict):
        q = dict(meta["quality"])
        delist_src = filtered_source.get("delisted_instruments")
        delist_src_count = len(delist_src) if isinstance(delist_src, (dict, list)) else 0
        delist_total = max(delist_attr_count, delist_src_count)
        pit_u = bool(q.get("point_in_time_universe"))
        q["delisting_records"] = delist_total
        if pit_u and delist_total > 0:
            q["survivorship_status"] = "pit_membership_with_delistings"
        elif pit_u:
            q["survivorship_status"] = "pit_membership_no_delisting_events"
        elif delist_total > 0:
            q["survivorship_status"] = "delistings_recorded_no_pit_membership"
        else:
            q["survivorship_status"] = "unverified_survivorship_bias_risk"
        q.pop("field_pit", None)
        filtered_meta["quality"] = q
        resolved_pit = field_pit_map(filtered_meta)
        if resolved_pit:
            filtered_meta["quality"]["field_pit"] = resolved_pit
    return filtered_meta, capped_dates, visible_instruments


def read_dataset(datasets, key, cutoff, *, start=None, symbols=()):
    metadata = datasets.metadata(key)
    frame = datasets.frame(key, through=cutoff, adjusted=False)
    start = start or metadata["start"]
    calendar = sorted(frame.loc[frame.date >= start, "date"].unique().tolist())
    observed = set(calendar)
    grouped = {code: group for code, group in frame.groupby("instrument", sort=False)}
    from raqs.data import TRADABILITY_BASIS, pit_records_from_table, untradable_sessions
    from raqs.universe import dataset_clock_context

    resolved_region, effective_clock = dataset_clock_context(metadata, frame)
    tradable_attrs = pit_records_from_table(datasets.pit_attributes_table(key, adjusted=False, fields=("tradable",)))
    halted = untradable_sessions(tradable_attrs, calendar, effective_clock, region=resolved_region)
    # Strictly bound visible instruments to those observed on or before cutoff (W3-RQ7-P1-01: no post-cutoff IPO leak).
    visible_instruments = sorted(grouped.keys())
    visible_set = set(visible_instruments)
    coverage = []
    for code in ([s for s in symbols if s in visible_set] if symbols else visible_instruments):
        group = grouped.get(code)
        dates = set(group.loc[group.date >= start, "date"]) if group is not None else set()
        absent = observed - dates
        # A known nontradable state explains an absent bar without establishing its external cause.
        untradable = sorted(absent & halted.get(code, set()))
        missing = sorted(absent - set(untradable))
        coverage.append({"instrument": code, "observations": len(dates), "first": min(dates) if dates else None, "last": max(dates) if dates else None, "pre_window_observations": int((group.date < start).sum()) if group is not None else 0, "missing_dates": missing, **({"untradable_dates": untradable} if untradable else {})})
    # Compact deterministic distributions survive a bounded row preview. Bounds are the snapshot's observed
    # calendar, not an independent exchange calendar or a professional verdict about expected listing coverage.
    observed_start, observed_end = (calendar[0], calendar[-1]) if calendar else (None, None)
    boundary_exceptions = [
        {key: item[key] for key in ("instrument", "first", "last", "observations")}
        for item in coverage if calendar and (item["first"] != observed_start or item["last"] != observed_end)
    ]
    observation_summary = {
        "instruments": len(coverage),
        "observed_start": observed_start,
        "observed_end": observed_end,
        "spans_observed_bounds": len(coverage) - len(boundary_exceptions) if calendar else None,
        "boundary_exceptions": boundary_exceptions,
        "unclassified_absences": sum(len(item["missing_dates"]) for item in coverage),
        "untradable_absences": sum(len(item.get("untradable_dates", [])) for item in coverage),
        "basis": "Relative to observed snapshot dates; boundary span does not establish internal completeness or classify listing, delisting or membership causes",
    }
    filtered_meta, _, _ = sanitize_dataset_metadata_for_cutoff(
        datasets,
        key,
        str(cutoff),
        region=resolved_region,
        clock=effective_clock,
        require_nonempty=False,
    )
    return {
        "evidence_ref": key,
        "dataset": key,
        "sha256": metadata["sha256"],
        "source": filtered_meta["source"],
        "quality": filtered_meta["quality"],
        **({"attributes": filtered_meta["attributes"]} if "attributes" in filtered_meta else {}),
        "accessible_start": frame.date.min() if len(frame) else None,
        "accessible_end": frame.date.max() if len(frame) else None,
        "accessible_rows": len(frame),
        "instruments": visible_instruments,
        "coverage": {"start": start, "end": cutoff, "calendar_basis": "Dates observed in this frozen snapshot, not an independent exchange calendar", "tradability_basis": TRADABILITY_BASIS, "calendar": calendar, "calendar_observations": len(calendar), "instruments": coverage, "observation_summary": observation_summary, "same_observed_dates": all(not item["missing_dates"] for item in coverage) if calendar else None},
    }


def receipt_ref(store, ref: str, *, task_id: str | None = None) -> str:
    """Resolve a run to its receipt. Inside a study this shortcut names only that study's runs."""
    if not str(ref).startswith("run-"):
        return ref
    row = store.db.execute("SELECT artifact_id, task_id FROM runs WHERE id=?", (ref,)).fetchone()
    if task_id is None:
        if row is None or not row["artifact_id"]:
            raise Refusal("run_result", "This run has no result artifact; inspect its study for status and errors")
        return row["artifact_id"]
    if row is None or not row["artifact_id"] or row["task_id"] != task_id:
        raise Refusal("unknown_artifact", f"{ref} is not a completed run of this study; name a backtest by its artifact_id (art-…)")
    return row["artifact_id"]


def select_reference(content, base, selector):
    if isinstance(content, dict) and "pages" in content and selector.startswith("p") and selector[1:].isdigit():
        page = next((p for p in content["pages"] if p["page"] == int(selector[1:])), None)
        if page is None:
            raise Refusal("report_page", selector)
        return {"evidence_ref": f"{base}:{selector}", "source": content["name"], "sha256": content["sha256"], **page}
    sliced = re.fullmatch(r"(.+)\[(\d+):(\d+)\]", selector)
    if sliced and isinstance(content, dict):
        field, start, end = sliced.groups()
        value = section_value(content, field, base)
        if not isinstance(value, list) or int(end) < int(start):
            raise Refusal("evidence_slice", "Use a forward bounded slice of an actual list section")
        return value[int(start) : int(end)]
    return section_value(content, selector, base)


def read(ctx, ref: str):
    if ref.startswith("res-"):
        from raqs.resources import read_ref

        return read_ref(ctx, ref)
    if isinstance(ctx.request, TaskRequest) and ref == ctx.request.dataset:
        return read_dataset(ctx.datasets, ref, ctx.request.protocol.search_end, start=ctx.request.protocol.search_start, symbols=ctx.request.protocol.universe.symbols)
    if ref in ctx.grants.get("source_datasets", {}):
        return read_dataset(ctx.datasets, ref, ctx.grants["source_datasets"][ref])
    if ref == ctx.task_id:
        task = ctx.store.task(ref)
        runs = [dict(row) for row in ctx.store.db.execute("SELECT id, purpose, status, artifact_id, error FROM runs WHERE task_id=? AND split='search' ORDER BY created", (ref,))]
        return {"study_id": ref, "evidence_ref": ref, "state": task["state"], "request": ctx.request.model_dump(mode="json"), "experiments": task["experiments"], "runs": runs, "execution_record": ctx.actions.studies.execution_record(ref)}
    asset = bound_asset(ctx.bound_assets, ref)
    if asset is not None:
        return asset
    base, separator, selector = ref.partition(":")
    if separator:
        return select_reference(read(ctx, base), base, selector)
    if ref.startswith("run-"):
        row = ctx.store.db.execute("SELECT * FROM runs WHERE id=?", (ref,)).fetchone()
        if (
            row is None
            or row["split"] != "search"
            or not row["artifact_id"]
            or (
                row["task_id"] != ctx.task_id
                and row["artifact_id"] not in ctx.grants.get("source_artifacts", [])
            )
        ):
            raise Refusal("run_evidence", "Only this task's completed search runs are readable")
        return read(ctx, row["artifact_id"])
    if ref.startswith("proposal-"):
        proposal = ctx.assets.proposal(ref)
        if proposal["task_id"] != ctx.task_id:
            raise Refusal("proposal_owner", ref)
        return {k: proposal[k] for k in ("id", "asset_id", "parent", "body", "refs", "state")}
    if ref.startswith("factor-"):
        # A factor names what was measured, not the measurement (finding 93).
        raise Refusal("evidence_handle", f"{ref} names a factor, not evidence: cite the run that measured it (run-…), that run's artifact (art-…), or the dataset")
    granted = ref in ctx.grants.get("source_artifacts", [])
    if getattr(ctx.request, "kind", None) == "conversation":
        meta = ctx.store.artifact_meta(ref)
        owner = meta.get("task_id")
        if meta["scope"] not in ("accept", "track") and (
            owner in ctx.request.source_tasks
            or ctx.store.db.execute(
                "SELECT 1 FROM task_links WHERE parent=? AND child=?", (ctx.task_id, owner)
            ).fetchone()
        ):
            granted = True
    content = ctx.store.artifact(ref, task_id=None if granted else ctx.task_id, allow_track=False)
    meta = ctx.store.artifact_meta(ref)
    if meta.get("scope") in ("accept", "track") or (isinstance(content, dict) and str(content.get("split") or "") in ("accept", "track")):
        raise Refusal("sealed_evidence", "Sealed acceptance and tracking artifacts are not readable inside a study")
    if meta.get("kind") in ("cohort_sealed", "published_study_report", "strategy_comparison"):
        raise Refusal(
            "sealed_evidence",
            f"Sealed or published holdout artifact ({meta['kind']}) is not readable inside a study",
        )
    # Explicit allowlist for ungranted task_id=None scope='shared' artifacts inside non-learning studies (W3-RQ4-P0-04 / W3-RQ5-P1-02):
    # blocks experience_transcript, replay, rerun, cohort_selection (which lacks dataset/cutoff fence), and any non-allowlisted shared kind.
    _STUDY_ALLOWED_UNGRANTED_SHARED = frozenset({
        "data_coverage",
        "data_audit",
        "data_membership",
        "report",
        "web_search",
        "custom_method",
        "study_draft",
        "trial",
        "build",
        "analysis",
        "factor_evaluation",
    })
    if (
        meta.get("scope") == "shared"
        and meta.get("task_id") is None
        and not granted
        and getattr(ctx.request, "kind", None) != "learning"
        and meta.get("kind") not in _STUDY_ALLOWED_UNGRANTED_SHARED
    ):
        raise Refusal(
            "sealed_evidence",
            f"Ungranted shared artifact kind ({meta.get('kind')}) is not readable inside a study",
        )
    if meta["kind"] in ("data_coverage", "data_audit") and not (getattr(ctx.request, "kind", None) == "learning" and granted):
        from raqs.universe import dataset_clock_context, observation_exceeds_cutoff

        dataset = content["dataset"]
        cutoff = ctx.request.protocol.search_end if isinstance(ctx.request, TaskRequest) and dataset == ctx.request.dataset else ctx.grants.get("source_datasets", {}).get(dataset)
        proto_reg = getattr(getattr(ctx.request, "protocol", None), "region", None)
        ds_meta = ctx.datasets.metadata(dataset) if getattr(ctx, "datasets", None) is not None else None
        cut_region, cut_clock = dataset_clock_context(ds_meta, region=proto_reg)
        obs_end = content["window"]["end"] if meta["kind"] == "data_audit" else content["coverage"]["end"]
        if not cutoff or observation_exceeds_cutoff(obs_end, cutoff, region=cut_region, clock=cut_clock):
            raise Refusal("coverage_scope", "Coverage must belong to a granted dataset and stay within its observation cutoff")
    if meta["kind"] == "data_membership" and not (getattr(ctx.request, "kind", None) == "learning" and granted):
        from raqs.universe import dataset_clock_context, observation_exceeds_cutoff

        dataset = content.get("dataset")
        cutoff = ctx.request.protocol.search_end if isinstance(ctx.request, TaskRequest) and dataset == ctx.request.dataset else ctx.grants.get("source_datasets", {}).get(dataset)
        proto_reg = getattr(getattr(ctx.request, "protocol", None), "region", None)
        ds_meta = ctx.datasets.metadata(dataset) if dataset and getattr(ctx, "datasets", None) is not None else None
        cut_region, cut_clock = dataset_clock_context(ds_meta, region=proto_reg)
        dates_seen = [
            str(row.get("date") or "").strip()
            for row in (content.get("membership") or ())
            if isinstance(row, dict) and row.get("date")
        ] + [str(d).strip() for d in (content.get("members_by_date") or {}).keys() if str(d).strip()]
        if not cutoff or not dates_seen or any(observation_exceeds_cutoff(obs, cutoff, region=cut_region, clock=cut_clock) for obs in dates_seen):
            raise Refusal("coverage_scope", "Membership evidence must belong to a granted dataset and stay within its observation cutoff")
    if meta["kind"] == "web_search":
        protocol = getattr(ctx.request, "protocol", None)
        search_end = getattr(protocol, "search_end", None)
        if search_end:
            from raqs.resources import _check_web_timestamps

            proto_region = getattr(protocol, "region", "cn") or "cn"
            _check_web_timestamps(ref, content.get("at") if isinstance(content, dict) else None, None, search_end, region=proto_region)
            if isinstance(content, dict):
                for item in content.get("results") or ():
                    if isinstance(item, dict) and item.get("published"):
                        _check_web_timestamps(ref, content.get("at"), item.get("published"), search_end, region=proto_region)
    if meta["kind"] == "memory_backfill":
        raise Refusal("memory_access", "Memory backfill candidate evidence is private to the memory confirmation plane")
    if meta["kind"] == "report":
        if not granted and ref not in getattr(ctx.request, "report_ids", ()):
            raise Refusal("report_grant", "Report not granted to this task")
        protocol = getattr(ctx.request, "protocol", None)
        search_end = getattr(protocol, "search_end", None)
        if search_end:
            from raqs.resources import (
                Resources,
                check_web_report_temporal_fence,
                check_web_resource_temporal_fence,
            )

            proto_region = getattr(protocol, "region", "cn") or "cn"
            resources = Resources(ctx.store)
            rows = ctx.store.db.execute(
                "SELECT resource_id, revision FROM resource_versions WHERE report_id=?", (ref,)
            ).fetchall()
            for row in rows:
                check_web_resource_temporal_fence(resources, row["resource_id"], row["revision"], search_end, region=proto_region)
            if not rows:
                check_web_report_temporal_fence(content, ref, search_end, region=proto_region)
    return content


def require_workspace_artifact(store, ref: str) -> None:
    kind = store._readable(ref, None, False)["kind"]
    if kind == "experience_trace":
        raise Refusal("artifact_scope", "Experience traces are read inside learning studies")
    if kind == "memory_backfill":
        raise Refusal("memory_access", "Memory backfill candidate evidence is private to the memory confirmation plane")


def identity(app, reference: str, study_id: str | None = None) -> dict:
    """Host-only exact identity observation; it grants no content and judges no cited claim.

    Missing canonical records are unknown. Permission, integrity and reader failures remain
    unverifiable, including an existing record that this study cannot read.
    """
    head = reference.partition(":")[0]
    try:
        if head.startswith("art-"):
            app.store.artifact_meta(head)
        elif head.startswith("run-"):
            row = app.store.db.execute("SELECT artifact_id FROM runs WHERE id=?", (head,)).fetchone()
            if row is None:
                return {"reference": reference, "status": "unknown"}
            if not row["artifact_id"]:
                return {"reference": reference, "status": "unverifiable"}
            app.store.artifact_meta(row["artifact_id"])
        elif head.startswith("study-"):
            app.store.task(head)
        elif head.startswith("data-"):
            app.datasets.metadata(head)
        else:
            return {"reference": reference, "status": "unverifiable"}
    except Refusal as error:
        status = "unknown" if error.code in {"unknown_artifact", "unknown_task", "dataset_missing"} else "unverifiable"
        return {"reference": reference, "status": status}
    except Exception:
        return {"reference": reference, "status": "unverifiable"}
    try:
        if study_id:
            # Use this task's existing grants. A host lookup is never a new evidence grant.
            app.studies.context(study_id).evidence(head)
        elif head.startswith("art-"):
            require_workspace_artifact(app.store, head)
        elif head.startswith("run-"):
            app.store._readable(row["artifact_id"], None, False)
    except Exception:
        return {"reference": reference, "status": "unverifiable"}
    return {"reference": reference, "status": "known"}

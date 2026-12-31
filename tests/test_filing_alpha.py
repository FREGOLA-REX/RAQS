"""End-to-end tests for Deterministic Unstructured Filing/Revision Alpha Pipeline (§3.6)."""

from __future__ import annotations

from pathlib import Path

import numpy as np
import pandas as pd
import pytest

from raqs.app import App
from raqs.contracts import Protocol, Refusal, Settings
from raqs.data import ingest_report, simulated_research_market
from raqs.filing_alpha import (
    build_filing_pit_attributes,
    extract_filing_from_resource,
    post_close_rollover,
    run_filing_alpha_three_arm_study,
    validate_temporal_policy,
    verify_verbatim_citation,
)
from raqs.universe import select


def _make_simple_pdf(path: Path, lines: list[str]) -> None:
    """Write a minimal valid single-page text-layer PDF readable by pypdf without external services."""
    escaped = []
    for idx, line in enumerate(lines):
        safe = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
        if idx == 0:
            escaped.append(f"({safe}) Tj")
        else:
            escaped.append(f"0 -16 Td ({safe}) Tj")
    stream_body = "BT /F1 11 Tf 40 740 Td " + " ".join(escaped) + " ET"
    stream_bytes = stream_body.encode("latin-1")
    objs = [
        b"1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n",
        b"2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj\n",
        b"3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >> endobj\n",
        b"4 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj\n",
        f"5 0 obj << /Length {len(stream_bytes)} >> stream\n".encode("ascii") + stream_bytes + b"\nendstream endobj\n",
    ]
    buf = bytearray(b"%PDF-1.4\n")
    offsets = [0]
    for obj in objs:
        offsets.append(len(buf))
        buf.extend(obj)
    xref_pos = len(buf)
    buf.extend(f"xref\n0 {len(objs) + 1}\n0000000000 65535 f \n".encode("ascii"))
    for off in offsets[1:]:
        buf.extend(f"{off:010d} 00000 n \n".encode("ascii"))
    buf.extend(f"trailer << /Size {len(objs) + 1} /Root 1 0 R >>\nstartxref\n{xref_pos}\n%%EOF\n".encode("ascii"))
    path.write_bytes(bytes(buf))


def test_temporal_leakage_redline_blocks_llm_semantic_on_historical_windows():
    """§3.6 Temporal-Leakage Redline: LLM semantic scoring is hard-refused on historical windows."""
    # Missing cutoff -> hard refused.
    with pytest.raises(Refusal) as exc1:
        validate_temporal_policy("llm_semantic", available_timestamps=("2024-04-30T01:00:00+00:00",))
    assert exc1.value.code == "temporal_leakage_redline"

    # Historical filing before or at model knowledge cutoff -> hard refused.
    with pytest.raises(Refusal) as exc2:
        validate_temporal_policy(
            "llm_semantic",
            available_timestamps=("2024-04-30T01:00:00+00:00",),
            model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        )
    assert exc2.value.code == "temporal_leakage_redline"

    # Historical window_end <= cutoff -> hard refused even without filing timestamps.
    with pytest.raises(Refusal) as exc3:
        validate_temporal_policy(
            "llm_semantic",
            window_end="2025-06-30",
            model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        )
    assert exc3.value.code == "temporal_leakage_redline"

    # Deterministic numeric table extraction on historical 2021-2025 windows -> permitted.
    ok_hist = validate_temporal_policy(
        "deterministic_numeric_table",
        available_timestamps=("2022-04-29T01:00:00+00:00",),
        window_end="2024-12-31",
    )
    assert ok_hist["llm_semantic_used"] is False

    # Forward filing strictly AFTER cutoff requires explicit window_start & non-empty available_timestamps!
    # Missing window_start -> hard refused (prevents partial-overlap bypass).
    with pytest.raises(Refusal) as exc_ws:
        validate_temporal_policy(
            "llm_semantic",
            available_timestamps=("2026-04-30T01:00:00+00:00",),
            window_end="2026-06-30",
            model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        )
    assert exc_ws.value.code == "temporal_leakage_redline"

    # Empty available_timestamps -> hard refused.
    with pytest.raises(Refusal) as exc_empty:
        validate_temporal_policy(
            "llm_semantic",
            available_timestamps=(),
            window_start="2026-02-01",
            window_end="2026-06-30",
            model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        )
    assert exc_empty.value.code == "temporal_leakage_redline"

    # Partial-overlap historical window (starts before cutoff, ends after cutoff) -> hard refused!
    with pytest.raises(Refusal) as exc_partial:
        validate_temporal_policy(
            "llm_semantic",
            available_timestamps=("2026-04-30T01:00:00+00:00",),
            window_start="2025-01-01",
            window_end="2026-06-30",
            model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        )
    assert exc_partial.value.code == "temporal_leakage_redline"

    # Region timezone boundary: 2026-01-01 00:00+08:00 (CN) == 2025-12-31 16:00Z <= 2025-12-31 23:59:59Z -> hard refused!
    with pytest.raises(Refusal) as exc_tz:
        validate_temporal_policy(
            "llm_semantic",
            available_timestamps=("2026-04-30T01:00:00+00:00",),
            window_start="2026-01-01",
            window_end="2026-06-30",
            model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
            region="cn",
        )
    assert exc_tz.value.code == "temporal_leakage_redline"

    # Strictly post-cutoff forward window & filings -> permitted for forward tracking.
    ok_fwd = validate_temporal_policy(
        "llm_semantic",
        available_timestamps=("2026-04-30T01:00:00+00:00",),
        window_start="2026-01-02",
        window_end="2026-06-30",
        model_knowledge_cutoff="2025-12-31T23:59:59+00:00",
        region="cn",
    )
    assert ok_fwd["llm_semantic_allowed"] is True
    assert ok_fwd["llm_semantic_used"] is False


def test_post_close_rollover_and_dual_temporal_restatement_pit_replay(tmp_path: Path):
    """Library original + restated Markdown & PDF filings -> verbatim citations -> post-close rollover -> PIT replay."""
    app = App(tmp_path / "raqs-filing-pit", Settings())
    trading_days = ["2024-04-26", "2024-04-29", "2024-04-30", "2024-05-06", "2024-05-07"]

    # 1) Post-close disclosure on 2024-04-29 18:30+08:00 rolls forward to 2024-04-30 09:00+08:00 (01:00Z).
    r_post = post_close_rollover("2024-04-29T18:30:00+08:00", trading_days, region="cn")
    assert r_post["rolled_over"] is True
    assert r_post["rollover_reason"] == "post_close_disclosure"
    assert r_post["effective_trading_day"] == "2024-04-30"
    assert r_post["available_at"] == "2024-04-30T01:00:00.000000+00:00"

    # Pre-close disclosure on 2024-04-29 11:30+08:00 stays same day (visible at 15:00 close, NOT at 09:30 open).
    r_pre = post_close_rollover("2024-04-29T11:30:00+08:00", trading_days, region="cn")
    assert r_pre["rolled_over"] is False
    assert r_pre["effective_trading_day"] == "2024-04-29"

    # Weekend disclosure rolls to next trading day pre-open (2024-05-06).
    r_wknd = post_close_rollover("2024-05-04T14:00:00+08:00", trading_days, region="cn")
    assert r_wknd["rolled_over"] is True
    assert r_wknd["effective_trading_day"] == "2024-05-06"

    # 2) Ingest original Q1 Markdown filing + restated Q1 Markdown filing + PDF annual report into Library.
    orig_md = tmp_path / "sim0000_2024q1_orig.md"
    orig_md.write_text(
        "# SIM0000 2024年第一季度报告（原报）\n\n"
        "单位：亿元 币种：CNY\n\n"
        "| 项目 | 本报告期 |\n"
        "| --- | --- |\n"
        "| 营业收入 | 12.50 |\n"
        "| 归属于上市公司股东的净利润 | 1.00 |\n"
        "| 基本每股收益 | 0.25 |\n\n"
        "公司业绩稳健增长。\n",
        encoding="utf-8",
    )
    restated_md = tmp_path / "sim0000_2024q1_restated.md"
    restated_md.write_text(
        "# SIM0000 2024年第一季度报告更正公告（重述）\n\n"
        "单位：亿元 币种：CNY\n\n"
        "| 项目 | 更正前 | 更正后 |\n"
        "| --- | --- | --- |\n"
        "| 营业收入 | 12.50 | 14.00 |\n"
        "| 归属于上市公司股东的净利润 | 1.00 | 1.35 |\n"
        "| 基本每股收益 | 0.25 | 0.34 |\n\n"
        "本次重述上调归母净利润，超预期。\n",
        encoding="utf-8",
    )
    pdf_fy = tmp_path / "sim0000_2023fy_orig.pdf"
    _make_simple_pdf(
        pdf_fy,
        [
            "SIM0000 2023 Annual Report (Unit: USD million)",
            "Revenue: 500.00 million",
            "Net Income: 80.00 million",
            "Diluted EPS: 1.60",
        ],
    )

    ingest_report(app.store, orig_md, resource_id="res-sim0-q1-orig")
    ingest_report(app.store, restated_md, resource_id="res-sim0-q1-restated")
    ingest_report(app.store, pdf_fy, resource_id="res-sim0-fy23-pdf")

    ext_orig = extract_filing_from_resource(
        app,
        resource_id="res-sim0-q1-orig",
        instrument="SIM0000",
        fiscal_period="2024Q1",
        report_type="original",
        revision_id="rev-q1-1",
        announced_at="2024-04-29T18:30:00+08:00",  # post-close -> rolls to 2024-04-30
        effective_at="2024-03-31T00:00:00+08:00",
        trading_dates=trading_days,
        region="cn",
    )
    assert ext_orig["rolled_over"] is True
    assert ext_orig["metrics"]["filing_net_income"]["value"] == pytest.approx(1.00e8)
    assert ext_orig["metrics"]["filing_revenue"]["value"] == pytest.approx(12.50e8)
    assert ext_orig["metrics"]["filing_eps"]["value"] == pytest.approx(0.25)
    assert ext_orig["metrics"]["filing_net_income"]["citation"].startswith("res-sim0-q1-orig@")

    # Fail-closed citation tamper check: fabricated value MUST raise Refusal("filing_citation_unverified").
    with pytest.raises(Refusal) as exc_cit:
        verify_verbatim_citation(
            app.resources,
            resource_id="res-sim0-q1-orig",
            revision=ext_orig["revision"],
            section="p1",
            raw_value_text="999.99",
            verbatim_quote="999.99",
        )
    assert exc_cit.value.code == "filing_citation_unverified"

    ext_restated = extract_filing_from_resource(
        app,
        resource_id="res-sim0-q1-restated",
        instrument="SIM0000",
        fiscal_period="2024Q1",
        report_type="restatement",
        revision_id="rev-q1-2",
        supersedes="rev-q1-1",
        announced_at="2024-05-06T10:00:00+08:00",  # pre-close on 2024-05-06
        effective_at="2024-03-31T00:00:00+08:00",
        trading_dates=trading_days,
        region="cn",
    )
    assert ext_restated["metrics"]["filing_net_income"]["value"] == pytest.approx(1.35e8)
    assert ext_restated["metrics"]["filing_revenue"]["value"] == pytest.approx(14.00e8)
    assert ext_restated["metrics"]["filing_eps"]["value"] == pytest.approx(0.34)
    assert ext_restated["lexicon"]["positive_hits"] >= 2

    # Annual report 2023FY disclosed on 2024-05-07 (AFTER 2024Q1!) must NOT overwrite newer fiscal_period 2024Q1.
    ext_fy_pdf = extract_filing_from_resource(
        app,
        resource_id="res-sim0-fy23-pdf",
        instrument="SIM0000",
        fiscal_period="2023FY",
        report_type="original",
        revision_id="rev-fy23-1",
        announced_at="2024-05-07T08:00:00+08:00",
        effective_at="2023-12-31T00:00:00+08:00",
        trading_dates=trading_days,
        region="cn",
    )
    assert ext_fy_pdf["metrics"]["filing_net_income"]["value"] == pytest.approx(80.0e6)
    assert ext_fy_pdf["metrics"]["filing_net_income"]["currency"] == "USD"
    assert ext_fy_pdf["metrics"]["filing_eps"]["value"] == pytest.approx(1.60)

    attrs_df, attrs_src = build_filing_pit_attributes([ext_orig, ext_restated, ext_fy_pdf])
    assert attrs_src["field_provenance"]["filing_net_income"]["pit_grade"] == "pit_verified"
    assert attrs_src["field_provenance"]["filing_net_income_revision"]["pit_grade"] == "pit_verified"

    # Build tiny market frame to replay exact PIT visibility across all 5 dates.
    frame = pd.DataFrame(
        [
            {"date": d, "instrument": "SIM0000", "open": 10.0, "high": 10.5, "low": 9.5, "close": 10.0, "volume": 100000.0}
            for d in trading_days
        ]
    )
    meta = app.datasets.register(
        frame,
        {"name": "synthetic-filing-pit", "kind": "simulated", "region": "cn"},
        attributes=attrs_df,
        attributes_source=attrs_src,
    )
    from raqs.contracts import UniverseSpec

    pit = app.datasets.pit_attributes(meta["id"])
    pool = select(frame, pit, UniverseSpec(), "cn", metadata=meta)
    by_day = pool.set_index("date")

    # 2024-04-29 close: post-close 18:30 disclosure MUST NOT leak into 2024-04-29!
    assert pd.isna(by_day.loc["2024-04-29", "filing_net_income"])
    # 2024-04-30 close: original 2024Q1 is visible (`1.00e8`, revision=0.0).
    assert by_day.loc["2024-04-30", "filing_net_income"] == pytest.approx(1.00e8)
    assert by_day.loc["2024-04-30", "filing_net_income_revision"] == pytest.approx(0.0)
    # 2024-05-06 close: restated 2024Q1 supersedes original (`1.35e8`, revision=+0.35).
    assert by_day.loc["2024-05-06", "filing_net_income"] == pytest.approx(1.35e8)
    assert by_day.loc["2024-05-06", "filing_net_income_revision"] == pytest.approx(0.35)
    # 2024-05-07 close: late-disclosed 2023FY (effective 2023-12-31) MUST NOT overwrite newer 2024Q1 (effective 2024-03-31)!
    assert by_day.loc["2024-05-07", "filing_net_income"] == pytest.approx(1.35e8)


def test_filing_alpha_three_arm_incremental_study_with_negative_control(tmp_path: Path):
    """§3.6 3-arm incremental study in shared trial_ledger: Arm 2 beats Arm 1 on planted PIT revision signal;
    Arm 3 (shuffled timestamps + shuffled tickers negative control) collapses without spurious Alpha."""
    app = App(tmp_path / "raqs-filing-3arm", Settings())
    frame, source, base_attrs, base_attrs_src = simulated_research_market(seed=20261227, assets=8, days=160)
    dates = sorted(frame.date.unique())
    instruments = sorted(frame.instrument.unique())

    # Inject clean post-disclosure drift for 2 fiscal periods across all 8 instruments:
    # Half get upward restatement (+0.40) -> positive forward drift after disclosure; half get downward (-0.40) -> negative drift.
    # Drift happens STRICTLY AFTER available_at (zero lookahead!).
    frame = frame.copy()
    extractions = []
    event_windows = [
        ("2022Q1", f"{dates[26]}T00:00:00+08:00", 30, 38, [0.40, 0.30, 0.25, 0.15, -0.15, -0.25, -0.30, -0.40]),
        ("2022Q2", f"{dates[61]}T00:00:00+08:00", 65, 73, [-0.35, -0.25, 0.35, 0.30, 0.25, 0.20, -0.20, -0.30]),
    ]
    for fp, eff_at, orig_idx, rest_idx, revs in event_windows:
        orig_day = dates[orig_idx]
        rest_day = dates[rest_idx]
        for inst, rev_delta in zip(instruments, revs):
            base_ni = 10.0
            new_ni = round(base_ni * (1.0 + rev_delta), 2)
            # Write original & restated filings to disk and ingest via Library Resources!
            p_orig = tmp_path / f"{inst}_{fp}_orig.md"
            p_orig.write_text(
                f"# {inst} {fp} 报告\n单位：亿元 币种：CNY\n| 项目 | 本报告期 |\n| --- | --- |\n| 归母净利润 | {base_ni:.2f} |\n",
                encoding="utf-8",
            )
            p_rest = tmp_path / f"{inst}_{fp}_rest.md"
            tone = "上调 预增 超预期" if rev_delta > 0 else "下调 预减 减值"
            p_rest.write_text(
                f"# {inst} {fp} 更正公告\n单位：亿元 币种：CNY\n| 项目 | 更正前 | 更正后 |\n| --- | --- | --- |\n| 归母净利润 | {base_ni:.2f} | {new_ni:.2f} |\n{tone}\n",
                encoding="utf-8",
            )
            rid_orig = f"res-{inst.lower()}-{fp.lower()}-orig"
            rid_rest = f"res-{inst.lower()}-{fp.lower()}-rest"
            ingest_report(app.store, p_orig, resource_id=rid_orig)
            ingest_report(app.store, p_rest, resource_id=rid_rest)

            extractions.append(
                extract_filing_from_resource(
                    app,
                    resource_id=rid_orig,
                    instrument=inst,
                    fiscal_period=fp,
                    report_type="original",
                    revision_id=f"{inst}-{fp}-r1",
                    announced_at=f"{orig_day}T10:00:00+08:00",
                    effective_at=eff_at,
                    trading_dates=dates,
                    region="cn",
                )
            )
            extractions.append(
                extract_filing_from_resource(
                    app,
                    resource_id=rid_rest,
                    instrument=inst,
                    fiscal_period=fp,
                    report_type="restatement",
                    revision_id=f"{inst}-{fp}-r2",
                    supersedes=f"{inst}-{fp}-r1",
                    announced_at=f"{rest_day}T10:00:00+08:00",
                    effective_at=eff_at,
                    trading_dates=dates,
                    region="cn",
                )
            )
            # Apply causal post-disclosure price drift strictly on days (rest_idx + 1 .. rest_idx + 24).
            drift_per_day = 0.025 * rev_delta
            mask = frame["instrument"] == inst
            inst_rows = frame.loc[mask].sort_values("date")
            mult = np.ones(len(inst_rows), dtype=float)
            cum = 1.0
            for j in range(len(inst_rows)):
                if rest_idx < j <= min(len(inst_rows) - 1, rest_idx + 24):
                    cum *= 1.0 + drift_per_day
                mult[j] = cum
            for col in ("open", "high", "low", "close"):
                frame.loc[inst_rows.index, col] = inst_rows[col].to_numpy(dtype=float) * mult

    protocol = Protocol(
        search_start=dates[25],
        search_end=dates[115],
        accept_start=dates[116],
        accept_end=dates[-1],
        train_end=dates[24],
    )
    report = run_filing_alpha_three_arm_study(
        app,
        base_frame=frame,
        base_source=source,
        base_attributes=base_attrs,
        base_attributes_source=base_attrs_src,
        filing_extractions=extractions,
        protocol=protocol,
        baseline_expression="$close/Ref($close,5)-1",
        filing_expression="0.1 * ($close/Ref($close,5)-1) + $filing_net_income_revision",
        top_k=3,
        rebalance_every=5,
        cost_multipliers=(1.0, 1.5, 2.0),
        seed=20261227,
    )

    assert report["temporal_leakage_policy"] == "deterministic_numeric_table_only_zero_llm"
    assert report["trial_ledger_summary"]["total_raw"] >= 3
    arm1 = report["arms"]["baseline_structured"]
    arm2 = report["arms"]["structured_plus_filing_pit"]
    arm3 = report["arms"]["negative_control_shuffled"]
    assert len(arm2["cost_stress"]) == 3
    assert all(s["numeric_checks_passed"] is True for s in arm2["cost_stress"])
    assert arm2["incremental_vs_baseline"]["mean_incremental_ic"] is not None
    assert arm2["incremental_vs_baseline"]["mean_incremental_ic"] > 0.05
    assert arm2["net_return"] > arm1["net_return"]
    # Negative control (shuffled timestamps + shuffled tickers) MUST NOT reproduce Arm 2's incremental Alpha!
    assert arm3["net_return"] < arm2["net_return"]
    assert (arm3["incremental_vs_baseline"]["mean_incremental_ic"] or 0.0) < arm2["incremental_vs_baseline"]["mean_incremental_ic"]


def test_filing_extraction_edge_cases_unit_scope_negatives_long_section_and_revision_order(tmp_path: Path):
    """Regression coverage for KV leading years, scoped table units, accounting parentheses, >12k pagination,
    same-Monday rollover supersedes chains, and comparable-period growth ordering on late restatements."""
    app = App(tmp_path / "raqs-filing-edges", Settings())
    trading_days = ["2025-04-25", "2025-04-28", "2025-04-29", "2025-05-06", "2025-05-07"]

    # 1) KV line with leading year + scoped table unit (`万元`) ignoring body prose `10亿元` + accounting parenthetical negative!
    edge_md = tmp_path / "edge_filing.md"
    padding = ("公司日常经营情况说明，无新增重大事项。\n" * 650)  # >13,000 chars before bottom section!
    edge_md.write_text(
        "# SIM0001 2025年第一季度报告\n\n"
        "财务报表（单位：万元）\n"
        "| 项目 | 金额 |\n"
        "| --- | --- |\n"
        "| 营业收入 | 12,000 |\n"
        "| 经营活动产生的现金流量净额 | (2.50) |\n\n"
        "注：公司注册资本10亿元。\n\n"
        + padding
        + "2025年第一季度归母净利润：8.40亿元\n"
        "基本每股收益：（0.18）\n",
        encoding="utf-8",
    )
    ingest_report(app.store, edge_md, resource_id="res-edge-q1")
    ext = extract_filing_from_resource(
        app,
        resource_id="res-edge-q1",
        instrument="SIM0001",
        fiscal_period="2025Q1",
        report_type="original",
        revision_id="rev-edge-1",
        announced_at="2025-04-25T18:30:00+08:00",  # Friday post-close -> rolls to Monday 2025-04-28 09:00
        effective_at="2025-03-31T00:00:00+08:00",
        trading_dates=trading_days,
        region="cn",
    )
    # Revenue must use table unit 万元 (1.2e8), NEVER body prose 10亿元 (1.2e12)!
    assert ext["metrics"]["filing_revenue"]["value"] == pytest.approx(1.2e8)
    # Accounting parenthetical negative `(2.50)` in 万元 -> -25,000.0 (NEVER +25,000!)
    assert ext["metrics"]["filing_ocf"]["value"] == pytest.approx(-2.5e4)
    # KV line after >13k padding extracts 8.40亿元 (8.4e8), NEVER leading year 2025!
    assert ext["metrics"]["filing_net_income"]["value"] == pytest.approx(8.4e8)
    # Chinese parenthetical negative EPS `（0.18）` -> -0.18!
    assert ext["metrics"]["filing_eps"]["value"] == pytest.approx(-0.18)

    # Bare numeric citation without label context MUST be refused (blocks cross-table forgery)!
    with pytest.raises(Refusal) as exc_bare:
        verify_verbatim_citation(
            app.resources,
            resource_id="res-edge-q1",
            revision=ext["revision"],
            section="p1",
            raw_value_text="12,000",
            verbatim_quote="12,000",
        )
    assert exc_bare.value.code == "filing_citation_unverified"

    # 2) Same-Monday rollover (`Friday 18:30` original + `Saturday 10:00` restatement both -> Monday 09:00):
    # Derived `filing_net_income_revision` MUST carry `supersedes` so `normalize_attributes` does NOT raise attribute_conflict!
    rest_md = tmp_path / "edge_restated.md"
    rest_md.write_text(
        "# SIM0001 2025Q1 更正\n单位：亿元\n| 项目 | 更正后 |\n| --- | --- |\n| 归母净利润 | 9.24 |\n",
        encoding="utf-8",
    )
    ingest_report(app.store, rest_md, resource_id="res-edge-q1-rest")
    ext_rest = extract_filing_from_resource(
        app,
        resource_id="res-edge-q1-rest",
        instrument="SIM0001",
        fiscal_period="2025Q1",
        report_type="restatement",
        revision_id="rev-edge-2",
        supersedes="rev-edge-1",
        announced_at="2025-04-26T10:00:00+08:00",  # Saturday -> SAME Monday 2025-04-28 09:00 available_at!
        effective_at="2025-03-31T00:00:00+08:00",
        trading_dates=trading_days,
        region="cn",
    )
    assert ext_rest["available_at"] == ext["available_at"]
    same_mon_df, _ = build_filing_pit_attributes([ext, ext_rest])
    rev_rows = same_mon_df[same_mon_df["field"] == "filing_net_income_revision"]
    rest_rev_row = rev_rows[rev_rows["revision_id"] == "rev-edge-2"].iloc[0]
    assert rest_rev_row["supersedes"] == "rev-edge-1"
    assert rest_rev_row["value"] == pytest.approx(0.10)

    # 3) Out-of-order late restatement: 2024Q4=100 -> 2025Q1=120 -> 2024Q4 restatement=90 -> 2025Q2=150!
    # Late 2024Q4 restatement MUST NOT emit bogus -0.25 growth vs 2025Q1 and MUST NOT clobber 2025Q1!
    def _syn_ext(fp: str, rtype: str, rev_id: str, sup: str | None, avail: str, eff: str, ni: float) -> dict:
        return {
            "instrument": "SIM0002",
            "fiscal_period": fp,
            "report_type": rtype,
            "revision_id": rev_id,
            "supersedes": sup,
            "effective_at": eff,
            "announced_at": avail,
            "available_at": avail,
            "metrics": {"filing_net_income": {"field": "filing_net_income", "value": ni, "citation": f"res-{rev_id}@r:p1"}},
        }

    seq_df, _ = build_filing_pit_attributes(
        [
            _syn_ext("2024Q4", "original", "q4-r1", None, "2025-01-20T01:00:00+00:00", "2024-12-31T00:00:00+00:00", 100.0),
            _syn_ext("2025Q1", "original", "q1-r1", None, "2025-04-20T01:00:00+00:00", "2025-03-31T00:00:00+00:00", 120.0),
            _syn_ext("2024Q4", "restatement", "q4-r2", "q4-r1", "2025-04-25T01:00:00+00:00", "2024-12-31T00:00:00+00:00", 90.0),
            _syn_ext("2025Q2", "original", "q2-r1", None, "2025-07-20T01:00:00+00:00", "2025-06-30T00:00:00+00:00", 150.0),
        ]
    )
    growth_rows = seq_df[seq_df["field"] == "filing_net_income_growth"]
    # 2024Q4 restatement has NO earlier quarter -> must NOT emit bogus -0.25 growth against 2025Q1!
    assert not (growth_rows["revision_id"] == "q4-r2").any()
    # 2025Q1 growth vs 2024Q4(100) == +0.20; 2025Q2 growth vs 2025Q1(120) == +0.25 (NOT vs restated 2024Q4=90)!
    assert growth_rows[growth_rows["revision_id"] == "q1-r1"].iloc[0]["value"] == pytest.approx(0.20)
    assert growth_rows[growth_rows["revision_id"] == "q2-r1"].iloc[0]["value"] == pytest.approx(0.25)

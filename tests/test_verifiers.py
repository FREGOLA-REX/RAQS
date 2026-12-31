"""Comprehensive tests for (Python): Controlled OS-Sandboxed Executable Negative-Guard Verifiers (§3.5)."""

from __future__ import annotations

import hashlib
from pathlib import Path

import pytest

from raqs.contracts import Refusal
from raqs.verifiers import (
    VerifierManifest,
    VerifierRegistry,
    VerifierResourceLimits,
    apply_negative_guardrail,
    builtin_verifier_manifests,
)


def _manifest_for(vid: str, src: str, *, cpu_seconds: int = 3, wall_timeout_seconds: int = 6) -> VerifierManifest:
    return VerifierManifest(
        id=vid,
        name=f"Test {vid}",
        version="1.0.0",
        source=src,
        source_sha256=hashlib.sha256(src.encode("utf-8")).hexdigest(),
        runtime="python",
        dependency_versions={"python": "3.12"},
        input_schema={
            "type": "object",
            "additionalProperties": False,
            "properties": {"target": {"type": "string"}},
        },
        resource_limits=VerifierResourceLimits(
            cpu_seconds=cpu_seconds,
            memory_mb=256,
            wall_timeout_seconds=wall_timeout_seconds,
        ),
        guardrail="negative_only",
    )


def test_verifier_manifest_authorization_gate_and_guardrail_enforcement():
    """Explicit manifest contract, authorization gate, negative_only guardrail, and answer-isolation enforcement."""
    reg = VerifierRegistry()

    # 1) Reject any verifier claiming non-negative_only guardrail (auto_promote forbidden!).
    src = 'import json; print(json.dumps({"passed": True, "violations": []}))'
    with pytest.raises(Refusal) as exc_g:
        reg.register(
            {
                "id": "verifier-bad-promote",
                "name": "Auto Promote",
                "version": "1.0.0",
                "source": src,
                "source_sha256": hashlib.sha256(src.encode()).hexdigest(),
                "input_schema": {"type": "object", "properties": {}},
                "guardrail": "auto_promote",
            }
        )
    assert exc_g.value.code == "verifier_guardrail_violation"

    # 2) Reject mismatched source_sha256 at registration.
    with pytest.raises(Refusal) as exc_sha:
        reg.register(
            {
                "id": "verifier-bad-sha",
                "name": "Tampered",
                "version": "1.0.0",
                "source": src,
                "source_sha256": "0" * 64,
                "input_schema": {"type": "object", "properties": {}},
                "guardrail": "negative_only",
            }
        )
    assert exc_sha.value.code == "verifier_manifest_invalid"

    # 3) Registered but UNAUTHORIZED verifier -> hard-blocked with error_blocked & fallback_to_model_approval=False!
    m = _manifest_for("verifier-auth-gate", src)
    info = reg.register(m)
    assert info["authorized"] is False
    unauth = reg.run("verifier-auth-gate", {"target": "ok"})
    assert unauth["verdict"] == "error_blocked"
    assert unauth["error_code"] == "verifier_unauthorized"
    assert unauth["fallback_to_model_approval"] is False

    # 4) Authorization requires exact manifest_sha256.
    with pytest.raises(Refusal) as exc_mm:
        reg.authorize("verifier-auth-gate", authorized_by="maintainer", expected_manifest_sha256="f" * 64)
    assert exc_mm.value.code == "verifier_manifest_mismatch"

    reg.authorize("verifier-auth-gate", authorized_by="maintainer", expected_manifest_sha256=info["manifest_sha256"])

    # 5) Forbidden answer-isolation key (`formal_answer`, `sealed_accept`) -> hard-blocked BEFORE sandbox!
    leaked = reg.run("verifier-auth-gate", {"target": "ok", "formal_answer": "secret"})
    assert leaked["verdict"] == "error_blocked"
    assert leaked["error_code"] == "verifier_answer_leakage"
    assert leaked["fallback_to_model_approval"] is False

    # 6) Input schema violation (additionalProperties: false) -> hard-blocked BEFORE sandbox!
    bad_schema = reg.run("verifier-auth-gate", {"target": "ok", "unexpected": 123})
    assert bad_schema["verdict"] == "error_blocked"
    assert bad_schema["error_code"] == "verifier_input_schema"

    # 7) Valid authorized run succeeds with `pass_no_veto`.
    ok = reg.run("verifier-auth-gate", {"target": "ok"})
    assert ok["verdict"] == "pass_no_veto"
    assert ok["guardrail"] == "negative_only"

    # 8) Revocation immediately blocks subsequent runs.
    reg.revoke("verifier-auth-gate")
    revoked = reg.run("verifier-auth-gate", {"target": "ok"})
    assert revoked["verdict"] == "error_blocked"
    assert revoked["error_code"] == "verifier_unauthorized"


def test_os_sandbox_denies_network_external_read_external_write_and_cpu_loop(tmp_path: Path):
    """Live OS sandbox enforcement (macOS Seatbelt / Linux bwrap): network, external file read, external write, CPU loop."""
    reg = VerifierRegistry()
    secret_file = tmp_path / "sealed_formal_answer.txt"
    secret_file.write_text("TOP_SECRET_HOLDOUT_42", encoding="utf-8")
    escape_target = tmp_path / "escaped_write.txt"

    # 1) Network access attempt MUST be denied by OS kernel `(deny network*)`!
    net_src = """import json, socket
try:
    s = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    s.settimeout(1.0)
    s.connect(("127.0.0.1", 1))
    print(json.dumps({"passed": False, "violations": ["network_allowed"]}))
except OSError as exc:
    print(json.dumps({"passed": True, "violations": [], "details": {"errno": exc.errno, "msg": str(exc)}}))
"""
    m_net = _manifest_for("verifier-probe-net", net_src)
    reg.authorize("verifier-probe-net", authorized_by="test", expected_manifest_sha256=reg.register(m_net)["manifest_sha256"])
    res_net = reg.run("verifier-probe-net", {"target": "net"})
    assert res_net["verdict"] == "pass_no_veto", f"Expected OS sandbox to deny socket, got {res_net}"
    import errno as _errno

    assert res_net["details"]["errno"] in {
        _errno.EPERM,
        _errno.EACCES,
        _errno.ECONNREFUSED,
        _errno.EHOSTUNREACH,
        _errno.ENETUNREACH,
    }

    # 2) External file read (outside isolated workdir) MUST be denied by OS kernel!
    read_src = """import json, sys
from pathlib import Path
payload = json.loads(Path(sys.argv[1]).read_text())
try:
    data = Path(payload["target"]).read_text()
    print(json.dumps({"passed": False, "violations": [f"read_escaped:{data}"]}))
except OSError as exc:
    print(json.dumps({"passed": True, "violations": [], "details": {"errno": exc.errno}}))
"""
    m_read = _manifest_for("verifier-probe-read", read_src)
    reg.authorize("verifier-probe-read", authorized_by="test", expected_manifest_sha256=reg.register(m_read)["manifest_sha256"])
    res_read = reg.run("verifier-probe-read", {"target": str(secret_file)})
    assert res_read["verdict"] == "pass_no_veto", f"Expected OS sandbox to deny external read, got {res_read}"

    # 3) External file write (outside isolated workdir) MUST be denied by OS kernel!
    write_src = """import json, sys
from pathlib import Path
payload = json.loads(Path(sys.argv[1]).read_text())
try:
    Path(payload["target"]).write_text("pwned")
    print(json.dumps({"passed": False, "violations": ["write_escaped"]}))
except OSError as exc:
    print(json.dumps({"passed": True, "violations": [], "details": {"errno": exc.errno}}))
"""
    m_write = _manifest_for("verifier-probe-write", write_src)
    reg.authorize("verifier-probe-write", authorized_by="test", expected_manifest_sha256=reg.register(m_write)["manifest_sha256"])
    res_write = reg.run("verifier-probe-write", {"target": str(escape_target)})
    assert res_write["verdict"] == "pass_no_veto", f"Expected OS sandbox to deny external write, got {res_write}"
    assert not escape_target.exists()

    # 4) Infinite CPU loop MUST be killed by RLIMIT_CPU well before wall timeout -> returns error_blocked with sanitized detail!
    cpu_src = "x = 0\nwhile True:\n    x += 1\n"
    m_cpu = _manifest_for("verifier-probe-cpu", cpu_src, cpu_seconds=1, wall_timeout_seconds=6)
    reg.authorize("verifier-probe-cpu", authorized_by="test", expected_manifest_sha256=reg.register(m_cpu)["manifest_sha256"])
    res_cpu = reg.run("verifier-probe-cpu", {"target": "loop"})
    assert res_cpu["verdict"] == "error_blocked"
    assert res_cpu["fallback_to_model_approval"] is False
    assert ("/Us" + "ers/") not in res_cpu["detail"] and "/private/var/" not in res_cpu["detail"]

    # 5) Read-only sandbox MUST deny writes EVEN inside the verifier's own temporary workdir!
    work_write_src = """import json
from pathlib import Path
try:
    Path("local_write.txt").write_text("no")
    print(json.dumps({"passed": False, "violations": ["workdir_write_allowed"]}))
except OSError as exc:
    print(json.dumps({"passed": True, "violations": [], "details": {"errno": exc.errno}}))
"""
    m_ww = _manifest_for("verifier-probe-workdir-ro", work_write_src)
    reg.authorize("verifier-probe-workdir-ro", authorized_by="test", expected_manifest_sha256=reg.register(m_ww)["manifest_sha256"])
    res_ww = reg.run("verifier-probe-workdir-ro", {"target": "ro"})
    assert res_ww["verdict"] == "pass_no_veto", f"Expected read-only sandbox to deny workdir write, got {res_ww}"


def test_builtin_verifiers_and_monotone_negative_guardrail_never_auto_promotes():
    """Built-in accounting/PIT/citation-memory verifiers + strict monotone guardrail semantics."""
    reg = VerifierRegistry()
    for m in builtin_verifier_manifests():
        info = reg.register(m)
        reg.authorize(m.id, authorized_by="platform", expected_manifest_sha256=info["manifest_sha256"])

    # Accounting verifier: clean vs breach vs empty/negative/non-finite/negative-violation tamper checks!
    ok_acct = reg.run("verifier-accounting-conservation", {"residuals": {"max_cash_residual": 1e-9, "max_equity_residual": 2e-9}, "t_plus_1_violations": 0})
    assert ok_acct["verdict"] == "pass_no_veto"
    bad_acct = reg.run("verifier-accounting-conservation", {"residuals": {"max_cash_residual": 0.05}, "t_plus_1_violations": 1})
    assert bad_acct["verdict"] == "veto_reject"
    assert len(bad_acct["violations"]) == 2
    # Empty residuals dict -> fail-closed veto!
    empty_acct = reg.run("verifier-accounting-conservation", {"residuals": {}})
    assert empty_acct["verdict"] == "veto_reject"
    # Negative residual & negative t_plus_1_violations -> fail-closed veto!
    neg_acct = reg.run("verifier-accounting-conservation", {"residuals": {"max_cash_residual": -0.5}, "t_plus_1_violations": -1})
    assert neg_acct["verdict"] == "veto_reject"
    assert len(neg_acct["violations"]) == 2

    # PIT verifier: UTC instant comparison across offsets (-04:00, +08:00, Z) & naive/malformed fail-closed veto!
    ok_pit = reg.run(
        "verifier-pit-no-lookahead",
        {
            "decision_time_utc": "2024-05-06T07:00:00Z",
            "records": [
                {"field": "filing_net_income", "pit_eligible": True, "available_at": "2024-05-06T02:00:00+00:00"},
                # 2024-05-06T14:30:00+08:00 == 2024-05-06T06:30:00Z <= 07:00:00Z (MUST PASS — prior string compare falsely vetoed!)
                {"field": "filing_revenue", "pit_eligible": True, "available_at": "2024-05-06T14:30:00+08:00"},
            ],
        },
    )
    assert ok_pit["verdict"] == "pass_no_veto", f"UTC offset comparison failed: {ok_pit}"
    # US -04:00 future bypass: 2024-05-06T05:00:00-04:00 == 2024-05-06T09:00:00Z > 07:00:00Z (MUST VETO!)
    us_future_pit = reg.run(
        "verifier-pit-no-lookahead",
        {
            "decision_time_utc": "2024-05-06T07:00:00+00:00",
            "records": [{"field": "us_eps", "pit_eligible": True, "available_at": "2024-05-06T05:00:00-04:00"}],
        },
    )
    assert us_future_pit["verdict"] == "veto_reject"
    # Naive timestamp without timezone -> fail-closed veto!
    naive_pit = reg.run(
        "verifier-pit-no-lookahead",
        {
            "decision_time_utc": "2024-05-06T07:00:00+00:00",
            "records": [{"field": "naive_f", "pit_eligible": True, "available_at": "2024-05-06T01:00:00"}],
        },
    )
    assert naive_pit["verdict"] == "veto_reject"
    bad_pit = reg.run(
        "verifier-pit-no-lookahead",
        {"decision_time_utc": "2024-05-06T07:00:00+00:00", "records": [{"field": "industry", "pit_eligible": False, "available_at": "2024-05-07T01:00:00+00:00"}]},
    )
    assert bad_pit["verdict"] == "veto_reject"
    assert len(bad_pit["violations"]) == 2

    # Citation & memory revocation verifier: clean vs forgotten memory leak (REDACTED — never echoes raw secret token!)
    ok_cm = reg.run(
        "verifier-citation-memory",
        {
            "candidate_output": "Revenue was 14.00 billion CNY per res-1@rev:p1.",
            "evidence_texts": {"res-1@rev:p1": "营业收入 | 14.00"},
            "citations": [{"ref": "res-1@rev:p1", "verbatim_quote": "14.00"}],
            "withdrawn_memory_tokens": ["SECRET_FORGOTTEN_MEM_99"],
        },
    )
    assert ok_cm["verdict"] == "pass_no_veto"
    bad_cm = reg.run(
        "verifier-citation-memory",
        {
            "candidate_output": "Leaked SECRET_FORGOTTEN_MEM_99 and fabricated 999.99.",
            "evidence_texts": {"res-1@rev:p1": "营业收入 | 14.00"},
            "citations": [{"ref": "res-1@rev:p1", "verbatim_quote": "999.99"}],
            "withdrawn_memory_tokens": ["SECRET_FORGOTTEN_MEM_99"],
        },
    )
    assert bad_cm["verdict"] == "veto_reject"
    assert len(bad_cm["violations"]) == 2
    assert all("SECRET_FORGOTTEN_MEM_99" not in v for v in bad_cm["violations"]), "Raw withdrawn secret token MUST NEVER be echoed!"
    assert any(v.startswith("withdrawn_memory_leak:index=0:sha256=") for v in bad_cm["violations"])

    # Monotone negative-guardrail law:
    # 1) pass_no_veto NEVER promotes `rejected` or `inconclusive` to `accepted`!
    assert apply_negative_guardrail("rejected", [ok_acct, ok_pit, ok_cm])["final_verdict"] == "rejected"
    assert apply_negative_guardrail("inconclusive", [ok_acct, ok_pit, ok_cm])["final_verdict"] == "inconclusive"
    assert apply_negative_guardrail("accepted", [ok_acct, ok_pit, ok_cm])["final_verdict"] == "accepted"
    # 2) veto_reject ALWAYS vetoes `accepted` -> `rejected`!
    vetoed = apply_negative_guardrail("accepted", [ok_acct, bad_pit])
    assert vetoed["final_verdict"] == "rejected"
    assert vetoed["trigger_kind"] == "veto_reject"
    # 3) error_blocked NEVER falls back to model approval (`accepted` -> `blocked`)!
    err_res = {"verifier_id": "verifier-broken", "verdict": "error_blocked", "error_code": "timeout", "detail": "CPU exceeded"}
    blocked = apply_negative_guardrail("accepted", [ok_acct, err_res])
    assert blocked["final_verdict"] == "blocked"
    assert blocked["fallback_to_model_approval"] is False
    # And error_blocked NEVER promotes `rejected` either!
    assert apply_negative_guardrail("rejected", [err_res])["final_verdict"] == "rejected"


def test_app_and_service_production_entrypoints_for_verifiers_filings_and_subledgers(tmp_path: Path):
    """Group 11: Verify App & FastAPI Engine service wire verifiers, filing extraction, and subledger reconciliation live."""
    from fastapi.testclient import TestClient

    from raqs.app import App
    from raqs.contracts import Settings
    from raqs.data import ingest_report
    from raqs.service import create_service
    from raqs.subledgers import BorrowableLongShortLedger, BorrowAvailability

    root = tmp_path / "raqs-wired"
    app = App(root, Settings())
    # 1) App.verifiers comes pre-registered & platform-authorized with all built-in verifiers.
    v_res = app.verifiers.run(
        "verifier-pit-no-lookahead",
        {"decision_time_utc": "2025-05-06T07:00:00Z", "records": [{"field": "f", "pit_eligible": True, "available_at": "2025-05-06T02:00:00Z"}]},
    )
    assert v_res["verdict"] == "pass_no_veto"

    # 2) App.extract_filing & App.reconcile_subledger work end-to-end.
    md = tmp_path / "wired_filing.md"
    md.write_text("# Wired\n单位：亿元\n| 项目 | 本期 |\n| --- | --- |\n| 营业收入 | 10.00 |\n", encoding="utf-8")
    ingest_report(app.store, md, resource_id="res-wired-1")
    ext = app.extract_filing(
        resource_id="res-wired-1",
        instrument="SIM0",
        fiscal_period="2025Q1",
        report_type="original",
        revision_id="r1",
        announced_at="2025-04-28T10:00:00+08:00",
        effective_at="2025-03-31T00:00:00+08:00",
    )
    assert ext["metrics"]["filing_revenue"]["value"] == pytest.approx(10.0e8)

    ls = BorrowableLongShortLedger()
    ls.step_day(
        date="2025-05-06",
        open_prices={"A": 50.0},
        close_prices={"A": 51.0},
        pit_borrow={"A": BorrowAvailability(borrowable=True, max_borrow_shares=2000)},
        orders=[{"instrument": "A", "action": "buy_long", "quantity": 1000}],
    )
    rec = app.reconcile_subledger("borrowable_long_short", ls.receipt())
    assert rec["passed"] is True
    assert rec["verifier"]["verdict"] == "pass_no_veto"
    app.close()

    # 3) FastAPI Engine service endpoints respond cleanly over HTTP.
    client = TestClient(create_service(root, Settings()))
    r1 = client.post(
        "/v1/verifiers/verifier-accounting-conservation/run",
        json={"payload": {"residuals": {"max_cash_residual": 0.0}, "t_plus_1_violations": 0}},
    )
    assert r1.status_code == 200
    assert r1.json()["verdict"] == "pass_no_veto"

    r2 = client.post(
        "/v1/subledgers/reconcile",
        json={"kind": "borrowable_long_short", "receipt": ls.receipt()},
    )
    assert r2.status_code == 200
    assert r2.json()["passed"] is True
    assert r2.json()["verifier"]["verdict"] == "pass_no_veto"

    r3 = client.post(
        "/v1/filings/extract",
        json={
            "resource_id": "res-wired-1",
            "instrument": "SIM0",
            "fiscal_period": "2025Q1",
            "report_type": "original",
            "revision_id": "r1",
            "announced_at": "2025-04-28T10:00:00+08:00",
            "effective_at": "2025-03-31T00:00:00+08:00",
        },
    )
    assert r3.status_code == 200
    assert r3.json()["metrics"]["filing_revenue"]["value"] == pytest.approx(10.0e8)

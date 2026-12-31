"""Controlled OS-sandboxed executable negative-guard verifiers.

Hard invariants:
1. Explicit Manifest Contract: every executable verifier declares `id`, `version`, pinned `source` +
   `source_sha256`, `dependency_versions`, strict `input_schema`, and bounded `resource_limits`
   (CPU seconds, memory MB, wall timeout).
2. Explicit Authorization Gate: no script executes without explicit authorization matching its exact
   `manifest_sha256`; unauthorized, unpinned, or tampered scripts are hard-blocked (`verifier_unauthorized`).
3. OS Network-Denied Sandbox: executes strictly inside `raqs.sandbox` (macOS Seatbelt `(deny network*)
   (deny process-fork)(deny file-write*)` + `RLIMIT_CPU` + RSS monitor / Linux `bwrap --unshare-all`)
   inside a fresh temporary workdir containing ONLY `verifier.py` and `input.json`.
4. Strictly Monotone Negative-Guard Only:
   - `pass_no_veto`: leaves upstream verdict untouched (NEVER auto-promotes `rejected`/`inconclusive` -> `accepted`).
   - `veto_reject`: hard-vetoes candidate (`rejected`) even if upstream model judge said `accepted`.
   - `error_blocked` (sandbox failure, timeout, schema error, unauthorized, malformed output): HARD-STOP;
     NEVER falls back to model self-approval (`fallback_to_model_approval: False`).
5. Answer Isolation & Immutability: rejects any payload containing formal answer keys (`formal_answer`,
   `holdout_labels`, `sealed_accept`, `ground_truth_solution`, `oracle_answer`) and never writes to baseline store.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel, ConfigDict, Field, model_validator

from raqs.contracts import Refusal, canonical, digest
from raqs.process import process
from raqs.sandbox import _guard_memory, read_bounded_head, read_bounded_tail, sandboxed_command

_SENSITIVE_PATH_RE = re.compile(r"/(?:Users|home|private/var|var/folders|tmp)/[^\s'\":;,)\]]+")


def _sanitize_verifier_detail(raw: str, error_code: str) -> str:
    """Strip host paths, raw shell invocations, and Seatbelt profile strings from verifier diagnostics."""
    if error_code in {"process_timeout", "runtime_timeout", "verifier_timeout", "process_cpu_limit", "verifier_cpu_limit"}:
        return "Verifier exceeded CPU or wall-time limit inside the OS sandbox."
    if error_code in {"verifier_memory_limit", "sandbox_memory"}:
        return "Verifier exceeded memory limit inside the OS sandbox."
    cleaned = re.sub(r"\(version 1\)[^\n]*", "<sandbox-profile>", str(raw or ""))
    cleaned = re.sub(r"Command failed:[^\n]*", "Sandbox process failed.", cleaned)
    cleaned = _SENSITIVE_PATH_RE.sub("<sandbox-path>", cleaned).strip()
    return (cleaned or "Verifier execution blocked inside the OS sandbox.")[:800]


FORBIDDEN_ANSWER_KEYS = frozenset(
    {
        "formal_answer",
        "holdout_labels",
        "sealed_accept",
        "ground_truth_solution",
        "oracle_answer",
        "expected_formal_answer",
    }
)


class VerifierResourceLimits(BaseModel):
    model_config = ConfigDict(extra="forbid")

    cpu_seconds: int = Field(default=5, ge=1, le=30)
    memory_mb: int = Field(default=256, ge=32, le=512)
    wall_timeout_seconds: int = Field(default=10, ge=2, le=35)


class VerifierManifest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=4, max_length=80)
    name: str = Field(min_length=1, max_length=200)
    version: str = Field(min_length=1, max_length=40)
    source: str = Field(min_length=10, max_length=50000)
    source_sha256: str = Field(min_length=64, max_length=64)
    runtime: Literal["python"] = "python"
    dependency_versions: dict[str, str] = Field(default_factory=dict)
    input_schema: dict[str, Any]
    resource_limits: VerifierResourceLimits = Field(default_factory=VerifierResourceLimits)
    guardrail: Literal["negative_only"] = "negative_only"

    @model_validator(mode="after")
    def _validate_manifest(self) -> VerifierManifest:
        if not re.fullmatch(r"verifier-[a-z0-9][a-z0-9_-]{0,63}", self.id):
            raise ValueError(f"Invalid verifier id '{self.id}': must match verifier-[a-z0-9_-]+")
        actual_sha = hashlib.sha256(self.source.encode("utf-8")).hexdigest()
        if actual_sha != self.source_sha256:
            raise ValueError(f"source_sha256 mismatch: expected {self.source_sha256}, actual {actual_sha}")
        if self.input_schema.get("type") != "object" or not isinstance(self.input_schema.get("properties"), dict):
            raise ValueError("input_schema must be a JSON Schema object with explicit properties")
        if self.resource_limits.wall_timeout_seconds < self.resource_limits.cpu_seconds:
            raise ValueError("wall_timeout_seconds must be >= cpu_seconds")
        return self

    def manifest_sha256(self) -> str:
        return digest(self.model_dump(mode="json"))


def _check_no_forbidden_keys(obj: Any, path: str = "$") -> None:
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in FORBIDDEN_ANSWER_KEYS:
                raise Refusal(
                    "verifier_answer_leakage",
                    f"Forbidden answer-isolation key '{k}' at {path}; verifiers may never inspect formal answers or sealed holdouts",
                )
            _check_no_forbidden_keys(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for idx, item in enumerate(obj):
            _check_no_forbidden_keys(item, f"{path}[{idx}]")


def _validate_json_schema_value(value: Any, schema: dict[str, Any], path: str = "$") -> None:
    expected_type = schema.get("type")
    if expected_type == "object":
        if not isinstance(value, dict):
            raise Refusal("verifier_input_schema", f"{path} must be an object")
        props = schema.get("properties") or {}
        required = schema.get("required") or []
        for req in required:
            if req not in value:
                raise Refusal("verifier_input_schema", f"Missing required field '{req}' at {path}")
        if schema.get("additionalProperties") is False:
            extra = sorted(set(value) - set(props))
            if extra:
                raise Refusal("verifier_input_schema", f"Unexpected fields {extra} at {path}")
        for k, v in value.items():
            if k in props:
                _validate_json_schema_value(v, props[k], f"{path}.{k}")
    elif expected_type == "array":
        if not isinstance(value, list):
            raise Refusal("verifier_input_schema", f"{path} must be an array")
        item_schema = schema.get("items")
        if isinstance(item_schema, dict):
            for idx, item in enumerate(value):
                _validate_json_schema_value(item, item_schema, f"{path}[{idx}]")
    elif expected_type == "string":
        if not isinstance(value, str):
            raise Refusal("verifier_input_schema", f"{path} must be a string")
    elif expected_type == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)):
            raise Refusal("verifier_input_schema", f"{path} must be a number")
    elif expected_type == "integer":
        if isinstance(value, bool) or not isinstance(value, int):
            raise Refusal("verifier_input_schema", f"{path} must be an integer")
    elif expected_type == "boolean":
        if not isinstance(value, bool):
            raise Refusal("verifier_input_schema", f"{path} must be a boolean")


class VerifierRegistry:
    """Explicit registration, authorization, and OS-sandboxed execution gate for negative-guard verifiers."""

    def __init__(self) -> None:
        self._manifests: dict[str, VerifierManifest] = {}
        self._auth: dict[str, dict[str, Any]] = {}

    def register(self, manifest: VerifierManifest | dict[str, Any]) -> dict[str, Any]:
        if isinstance(manifest, dict):
            if manifest.get("guardrail", "negative_only") != "negative_only":
                raise Refusal(
                    "verifier_guardrail_violation",
                    "Executable verifiers are strictly restricted to guardrail='negative_only' (monotone veto only; auto-promotion is forbidden)",
                )
            try:
                parsed = VerifierManifest.model_validate(manifest)
            except Exception as exc:
                raise Refusal("verifier_manifest_invalid", str(exc)) from exc
        else:
            parsed = manifest
        msha = parsed.manifest_sha256()
        self._manifests[parsed.id] = parsed
        # Registering or updating a manifest always resets authorization until explicitly re-authorized!
        self._auth[parsed.id] = {
            "authorized": False,
            "manifest_sha256": msha,
            "authorized_by": None,
            "authorized_at": None,
        }
        return {"id": parsed.id, "manifest_sha256": msha, "authorized": False}

    def authorize(self, verifier_id: str, *, authorized_by: str, expected_manifest_sha256: str) -> dict[str, Any]:
        manifest = self._manifests.get(verifier_id)
        if manifest is None:
            raise Refusal("verifier_unknown", f"Unknown verifier '{verifier_id}'")
        actual_sha = manifest.manifest_sha256()
        if actual_sha != expected_manifest_sha256:
            raise Refusal(
                "verifier_manifest_mismatch",
                f"Authorization hash {expected_manifest_sha256} does not match registered manifest {actual_sha}",
            )
        if not authorized_by.strip():
            raise Refusal("verifier_authorization", "authorized_by must be non-empty")
        rec = {
            "authorized": True,
            "manifest_sha256": actual_sha,
            "authorized_by": authorized_by.strip(),
            "authorized_at": time.time(),
        }
        self._auth[verifier_id] = rec
        return {"id": verifier_id, **rec}

    def revoke(self, verifier_id: str) -> None:
        if verifier_id in self._auth:
            self._auth[verifier_id]["authorized"] = False

    def run(
        self,
        verifier_id: str,
        payload: dict[str, Any],
        *,
        cancelled=lambda: False,
    ) -> dict[str, Any]:
        """Run an explicitly authorized negative-guard verifier inside an OS network-denied sandbox.
        Any authorization, schema, sandbox, timeout, or output failure returns `error_blocked` with
        `fallback_to_model_approval=False` (hard stop; never promotes)."""
        t0 = time.perf_counter()
        manifest = self._manifests.get(verifier_id)
        if manifest is None:
            return {
                "verifier_id": verifier_id,
                "verdict": "error_blocked",
                "guardrail": "negative_only",
                "fallback_to_model_approval": False,
                "error_code": "verifier_unknown",
                "detail": f"Verifier '{verifier_id}' is not registered",
                "violations": [],
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
            }

        auth = self._auth.get(verifier_id) or {}
        actual_source_sha = hashlib.sha256(manifest.source.encode("utf-8")).hexdigest()
        actual_manifest_sha = manifest.manifest_sha256()
        if (
            not auth.get("authorized")
            or auth.get("manifest_sha256") != actual_manifest_sha
            or actual_source_sha != manifest.source_sha256
        ):
            return {
                "verifier_id": verifier_id,
                "verdict": "error_blocked",
                "guardrail": "negative_only",
                "fallback_to_model_approval": False,
                "error_code": "verifier_unauthorized",
                "detail": f"Verifier '{verifier_id}' is not explicitly authorized for its current manifest hash",
                "violations": [],
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
            }

        # Answer isolation & strict input schema validation BEFORE spawning sandbox!
        try:
            _check_no_forbidden_keys(payload)
            _validate_json_schema_value(payload, manifest.input_schema)
        except Refusal as exc:
            return {
                "verifier_id": verifier_id,
                "verdict": "error_blocked",
                "guardrail": "negative_only",
                "fallback_to_model_approval": False,
                "error_code": exc.code,
                "detail": exc.detail,
                "violations": [],
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
            }

        work = Path(tempfile.mkdtemp(prefix=f"raqs-verifier-{verifier_id}-")).resolve()
        try:
            script_path = work / "verifier.py"
            input_path = work / "input.json"
            script_path.write_text(manifest.source, encoding="utf-8")
            input_path.write_text(canonical(payload), encoding="utf-8")
            os.chmod(script_path, 0o444)
            os.chmod(input_path, 0o444)

            max_rss_bytes = int(manifest.resource_limits.memory_mb) * 1024 * 1024

            def _memory_guard(child) -> None:
                _guard_memory(child)
                if sys.platform == "darwin":
                    import psutil

                    try:
                        rss = psutil.Process(child.pid).memory_info().rss
                    except psutil.NoSuchProcess:
                        return
                    if rss > max_rss_bytes:
                        raise Refusal(
                            "verifier_memory_limit",
                            f"Verifier exceeded memory limit ({manifest.resource_limits.memory_mb} MiB)",
                        )

            try:
                args, env, signal_status = sandboxed_command(
                    work,
                    script_path,
                    [str(input_path)],
                    cpu_seconds=manifest.resource_limits.cpu_seconds,
                    memory_mb=manifest.resource_limits.memory_mb,
                    writable=False,
                )
                process(
                    args,
                    "",
                    manifest.resource_limits.wall_timeout_seconds,
                    cancelled,
                    work,
                    work / "stdout.txt",
                    work / "stderr.txt",
                    env=env,
                    signal_status=signal_status,
                    guard=_memory_guard,
                )
            except Refusal as exc:
                stderr_tail = read_bounded_tail(work / "stderr.txt", 32768).strip()[-1000:]
                return {
                    "verifier_id": verifier_id,
                    "manifest_sha256": actual_manifest_sha,
                    "verdict": "error_blocked",
                    "guardrail": "negative_only",
                    "fallback_to_model_approval": False,
                    "sandbox": "macos_seatbelt_readonly_deny_network" if sys.platform == "darwin" else "linux_bwrap_readonly_unshare_all",
                    "error_code": exc.code,
                    "detail": _sanitize_verifier_detail(stderr_tail or exc.detail, exc.code),
                    "violations": [],
                    "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                }

            raw_out, out_truncated = read_bounded_head(work / "stdout.txt", 262144)
            raw_out = raw_out.strip()
            if out_truncated:
                return {
                    "verifier_id": verifier_id,
                    "manifest_sha256": actual_manifest_sha,
                    "verdict": "error_blocked",
                    "guardrail": "negative_only",
                    "fallback_to_model_approval": False,
                    "error_code": "verifier_output_too_large",
                    "detail": "Verifier stdout exceeded 256 KiB bound",
                    "violations": [],
                    "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                }
            try:
                parsed = json.loads(raw_out)
            except ValueError as exc:
                return {
                    "verifier_id": verifier_id,
                    "manifest_sha256": actual_manifest_sha,
                    "verdict": "error_blocked",
                    "guardrail": "negative_only",
                    "fallback_to_model_approval": False,
                    "error_code": "verifier_malformed_output",
                    "detail": f"Verifier stdout must be valid JSON object: {exc}",
                    "violations": [],
                    "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                }

            if not isinstance(parsed, dict) or not isinstance(parsed.get("passed"), bool):
                return {
                    "verifier_id": verifier_id,
                    "manifest_sha256": actual_manifest_sha,
                    "verdict": "error_blocked",
                    "guardrail": "negative_only",
                    "fallback_to_model_approval": False,
                    "error_code": "verifier_contract_invalid",
                    "detail": "Verifier JSON output must contain boolean 'passed'",
                    "violations": [],
                    "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
                }

            violations = parsed.get("violations")
            if violations is None:
                violations = []
            if not isinstance(violations, list):
                violations = [str(violations)]
            passed = bool(parsed["passed"]) and len(violations) == 0

            return {
                "verifier_id": verifier_id,
                "manifest_sha256": actual_manifest_sha,
                "verdict": "pass_no_veto" if passed else "veto_reject",
                "guardrail": "negative_only",
                "fallback_to_model_approval": False,
                "sandbox": "macos_seatbelt_readonly_deny_network" if sys.platform == "darwin" else "linux_bwrap_readonly_unshare_all",
                "violations": violations,
                "details": parsed.get("details") if isinstance(parsed.get("details"), dict) else {},
                "elapsed_ms": round((time.perf_counter() - t0) * 1000.0, 3),
            }
        finally:
            shutil.rmtree(work, ignore_errors=True)


def apply_negative_guardrail(
    upstream_verdict: Literal["accepted", "rejected", "inconclusive"],
    verifier_results: list[dict[str, Any]],
) -> dict[str, Any]:
    """Strictly monotone negative-guardrail combiner:
      - Any `veto_reject` -> `rejected` (hard veto even if upstream model judge accepted).
      - Any `error_blocked` -> NEVER allows `accepted`; downgrades `accepted` -> `blocked` (never falls back to model self-approval).
      - All `pass_no_veto` -> preserves `upstream_verdict` unchanged (NEVER auto-promotes!).
    """
    vetoes = [r for r in verifier_results if r.get("verdict") == "veto_reject"]
    errors = [r for r in verifier_results if r.get("verdict") == "error_blocked"]
    unknown = [r for r in verifier_results if r.get("verdict") not in {"pass_no_veto", "veto_reject", "error_blocked"}]

    if vetoes:
        return {
            "final_verdict": "rejected",
            "upstream_verdict": upstream_verdict,
            "guardrail_triggered": True,
            "trigger_kind": "veto_reject",
            "fallback_to_model_approval": False,
            "reasons": [
                f"Deterministic negative-guardrail veto by {r.get('verifier_id')}: {r.get('violations')}"
                for r in vetoes
            ],
        }
    if errors or unknown:
        # Hard-stop: NEVER fall back to model approval when deterministic verifier errored!
        final = "blocked" if upstream_verdict == "accepted" else upstream_verdict
        return {
            "final_verdict": final,
            "upstream_verdict": upstream_verdict,
            "guardrail_triggered": True,
            "trigger_kind": "error_blocked",
            "fallback_to_model_approval": False,
            "reasons": [
                f"Deterministic verifier error_blocked ({r.get('verifier_id')}: {r.get('error_code')}): {r.get('detail')}"
                for r in (*errors, *unknown)
            ],
        }
    return {
        "final_verdict": upstream_verdict,
        "upstream_verdict": upstream_verdict,
        "guardrail_triggered": False,
        "trigger_kind": None,
        "fallback_to_model_approval": False,
        "reasons": [],
    }


# ---------------------------------------------------------------------------
# Built-in Deterministic Read-Only Negative-Guard Verifiers
# ---------------------------------------------------------------------------

_ACCOUNTING_VERIFIER_SRC = '''import json, math, sys
from pathlib import Path

EXPECTED_KEYS = (
    "max_cash_residual",
    "max_position_residual",
    "max_long_position_residual",
    "max_short_position_residual",
    "max_trading_fee_residual",
    "max_borrow_fee_residual",
    "max_equity_residual",
    "max_equity_cash_residual",
    "max_equity_position_residual",
    "max_futures_cash_residual",
    "max_futures_position_residual",
    "max_mtm_residual",
    "max_fee_residual",
    "max_combined_nav_residual",
    "max_benchmark_weight_sum_err",
)

payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
raw_tol = payload.get("tolerance", 1e-6)
violations = []
if isinstance(raw_tol, bool) or not isinstance(raw_tol, (int, float)) or not math.isfinite(float(raw_tol)) or float(raw_tol) < 0:
    violations.append("invalid_tolerance")
    tol = 0.0
else:
    tol = float(raw_tol)

residuals = payload.get("residuals")
if not isinstance(residuals, dict) or not residuals:
    violations.append("missing_expected_residual_keys")
else:
    present_expected = [k for k in EXPECTED_KEYS if k in residuals]
    if not present_expected:
        violations.append("missing_expected_residual_keys")
    for key, raw_val in sorted(residuals.items()):
        if isinstance(raw_val, bool) or not isinstance(raw_val, (int, float)):
            violations.append(f"{key}:non_numeric")
            continue
        val = float(raw_val)
        if not math.isfinite(val):
            violations.append(f"{key}:non_finite")
            continue
        if val < 0.0:
            violations.append(f"{key}:negative_residual")
            continue
        if abs(val) > tol:
            violations.append(f"{key}={val} exceeds tolerance {tol}")

for cnt_key in ("t_plus_1_violations", "fractional_contract_violations"):
    if cnt_key in payload:
        raw_cnt = payload[cnt_key]
        if isinstance(raw_cnt, bool) or not isinstance(raw_cnt, int):
            violations.append(f"{cnt_key}:invalid_type")
        elif raw_cnt < 0:
            violations.append(f"{cnt_key}:negative_count")
        elif raw_cnt > 0:
            violations.append(f"{cnt_key}={raw_cnt}")

print(json.dumps({"passed": len(violations) == 0, "violations": violations}))
'''

_PIT_VERIFIER_SRC = '''import json, sys
from datetime import datetime, timezone
from pathlib import Path

def parse_utc(raw):
    if not isinstance(raw, str) or not raw.strip():
        return None
    text = raw.strip()
    if text.endswith(("Z", "z")):
        text = text[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(text)
    except ValueError:
        return None
    if dt.tzinfo is None:
        return None
    return dt.astimezone(timezone.utc)

payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
decision_dt = parse_utc(payload.get("decision_time_utc"))
violations = []
if decision_dt is None:
    violations.append("invalid_or_naive_decision_time_utc")

records = payload.get("records")
if not isinstance(records, list):
    violations.append("invalid_records_list")
else:
    for idx, rec in enumerate(records):
        if not isinstance(rec, dict):
            violations.append(f"record[{idx}]:invalid_object")
            continue
        field = rec.get("field")
        if rec.get("pit_eligible") is not True:
            violations.append(f"record[{idx}] field={field} is not pit_eligible")
        avail_dt = parse_utc(rec.get("available_at"))
        if avail_dt is None:
            violations.append(f"record[{idx}] field={field} invalid_or_naive_available_at")
        elif decision_dt is not None and avail_dt > decision_dt:
            violations.append(f"record[{idx}] field={field} available_at_utc>{decision_dt.isoformat()}")

print(json.dumps({"passed": len(violations) == 0, "violations": violations}))
'''

_CITATION_AND_MEMORY_VERIFIER_SRC = '''import hashlib, json, sys
from pathlib import Path

payload = json.loads(Path(sys.argv[1]).read_text(encoding="utf-8"))
output_text = str(payload["candidate_output"])
corpus = payload["evidence_texts"]
violations = []
for cit in payload.get("citations", []):
    ref = str(cit.get("ref", ""))
    quote = str(cit.get("verbatim_quote", ""))
    if ref not in corpus:
        violations.append(f"missing_citation_ref:{ref}")
    elif quote and quote not in str(corpus[ref]):
        violations.append(f"unverified_quote:{ref}")
for idx, token in enumerate(payload.get("withdrawn_memory_tokens", [])):
    tok = str(token)
    if tok and tok in output_text:
        tok_hash = hashlib.sha256(tok.encode("utf-8")).hexdigest()[:8]
        violations.append(f"withdrawn_memory_leak:index={idx}:sha256={tok_hash}")
print(json.dumps({"passed": len(violations) == 0, "violations": violations}))
'''


def _make_manifest(vid: str, name: str, src: str, input_schema: dict[str, Any]) -> VerifierManifest:
    py_ver = f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}"
    return VerifierManifest(
        id=vid,
        name=name,
        version="1.0.0",
        source=src,
        source_sha256=hashlib.sha256(src.encode("utf-8")).hexdigest(),
        runtime="python",
        dependency_versions={"python": py_ver, "stdlib_only": "true"},
        input_schema=input_schema,
        resource_limits=VerifierResourceLimits(cpu_seconds=5, memory_mb=256, wall_timeout_seconds=10),
        guardrail="negative_only",
    )


def builtin_verifier_manifests() -> list[VerifierManifest]:
    return [
        _make_manifest(
            "verifier-accounting-conservation",
            "Deterministic Accounting Conservation Verifier",
            _ACCOUNTING_VERIFIER_SRC,
            {
                "type": "object",
                "required": ["residuals"],
                "additionalProperties": False,
                "properties": {
                    "tolerance": {"type": "number"},
                    "t_plus_1_violations": {"type": "integer"},
                    "fractional_contract_violations": {"type": "integer"},
                    "residuals": {"type": "object"},
                },
            },
        ),
        _make_manifest(
            "verifier-pit-no-lookahead",
            "Deterministic PIT No-Lookahead Verifier",
            _PIT_VERIFIER_SRC,
            {
                "type": "object",
                "required": ["decision_time_utc", "records"],
                "additionalProperties": False,
                "properties": {
                    "decision_time_utc": {"type": "string"},
                    "records": {"type": "array"},
                },
            },
        ),
        _make_manifest(
            "verifier-citation-memory",
            "Deterministic Citation & Memory Revocation Verifier",
            _CITATION_AND_MEMORY_VERIFIER_SRC,
            {
                "type": "object",
                "required": ["candidate_output", "evidence_texts"],
                "additionalProperties": False,
                "properties": {
                    "candidate_output": {"type": "string"},
                    "evidence_texts": {"type": "object"},
                    "citations": {"type": "array"},
                    "withdrawn_memory_tokens": {"type": "array"},
                },
            },
        ),
    ]

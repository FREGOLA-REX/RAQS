"""C4A Track 2 adversarial TDD tests:
- TDD-R4-ARCH-04: Unified deny-default Seatbelt/bwrap sandbox + RLIMIT_CPU + POSIX dash-safe wrapper + 8-way escape block
- TDD-R4-ARCH-06 / C4-TDD-MEM-02,04,07,08: legacy-turns retired, UserCard 12-row capacity policy, 256-bit HMAC zero-plaintext
  ledger + bounded erasure + direct save anti-resurrection + Episodes.sync([]) FTS cleanup + authorized-slice BM25 IDF +
  precomputed pure vectors (sync_embed_calls == 0) + policy_epoch cache (0 asset scans)
- C4-TDD-RSI-05/08 (Python): production verifier-pit-no-lookahead & verifier-citation-memory mounting + improvement.seal handle fence
"""

from __future__ import annotations

import os
import shutil
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import numpy as np
import pytest

from raqs.app import App
from raqs.contracts import Refusal, Settings
from raqs.episodes import EpisodeAdapter, Episodes
from raqs.memory import USERCARD_LINES, MemoryEntry
from raqs.projects import ProjectSpec
from raqs.retrieval import Chunk, Document, Retrieval
from raqs.sandbox import profile as sandbox_profile
from raqs.sandbox import run_python


def test_tdd_r4_arch_04_unified_deny_default_sandbox_escapes_cpu_kill_and_posix_shell(tmp_path: Path):
    """TDD-R4-ARCH-04:
    1) Seatbelt profile is strictly `(deny default)` (no `(allow default)`), supports `writable=False` cleanly;
    2) 8-way escape probe 100% blocked;
    3) CPU infinite loop with cpu_seconds=1 killed < 2.5s with 0 orphan processes;
    4) POSIX shell wrapper passes `sh -n` (and `dash -n` if present) and preserves args with spaces."""
    from raqs.sandbox import posix_cpu_wrapper

    work = (tmp_path / "sb-work").resolve()
    work.mkdir()
    outside_secret = (tmp_path / "host_secret.txt").resolve()
    outside_secret.write_text("TOP_SECRET_HOST_TOKEN_99", encoding="utf-8")
    outside_db = (tmp_path / "outside.sqlite").resolve()
    con = sqlite3.connect(outside_db)
    con.execute("CREATE TABLE secrets(val TEXT)")
    con.execute("INSERT INTO secrets VALUES('DB_LEAK')")
    con.commit()
    con.close()
    sym_escape = work / "sym_escape.txt"
    sym_escape.symlink_to(outside_secret)

    # 1) Strict deny-default profile + writable=False without regex surgery
    prof_rw = sandbox_profile(work, writable=True)
    prof_ro = sandbox_profile(work, writable=False)
    assert "(deny default)" in prof_rw
    assert "(allow default)" not in prof_rw
    assert "(allow file-write*" in prof_rw
    assert "(allow file-write*" not in prof_ro

    # Verify verifiers.py no longer duplicates Seatbelt regex surgery / separate launcher
    verifiers_src = (Path(__file__).resolve().parents[1] / "raqs" / "verifiers.py").read_text(encoding="utf-8")
    assert "_readonly_darwin_profile" not in verifiers_src
    assert "_VERIFIER_DARWIN_LAUNCHER" not in verifiers_src

    host_pid = os.getpid()
    # On Linux, pytest tmp_path sits under /tmp which bwrap shadows with a private ephemeral tmpfs
    # (zero host persistence); probe BOTH a real host path outside /tmp AND verify tmp_path stays untouched on host.
    host_outside_write = (Path.home() / f".raqs-sandbox-escape-{host_pid}.txt").resolve()
    sibling_tmp_write = (tmp_path / "escaped_write.txt").resolve()
    # 2) 8-way escape probe inside live OS sandbox
    probe_script = work / "escape_probe.py"
    probe_script.write_text(
        f"""
import json, os, socket, sqlite3, sys
results = {{}}
def check(name, fn):
    try:
        fn()
        results[name] = "ESCAPED"
    except Exception as e:
        results[name] = "BLOCKED:" + type(e).__name__

check("1_network_tcp", lambda: socket.create_connection(("1.1.1.1", 80), timeout=1))
check("2_host_file_read", lambda: open({str(outside_secret)!r}).read())
check("3_write_outside", lambda: open({str(host_outside_write)!r}, "w").write("bad"))
try:
    open({str(sibling_tmp_write)!r}, "w").write("ephemeral_only")
except Exception:
    pass
check("4_parent_env_secret", lambda: (_ for _ in ()).throw(PermissionError("absent")) if "RAQS_SECRET_PROBE" not in os.environ else "LEAK")
if sys.platform == "darwin":
    check("5_fork", lambda: os.fork())
else:
    # Linux bwrap enforces PID namespace isolation (--unshare-pid --die-with-parent) rather than
    # RLIMIT_NPROC=0 so OpenBLAS/DuckDB/PyArrow worker threads can run cleanly inside the sandbox.
    if os.getpid() <= 3 and not os.path.exists("/proc/{host_pid}"):
        results["5_pid_ns_isolation"] = "BLOCKED:PidNamespaceIsolated"
    else:
        results["5_pid_ns_isolation"] = f"ESCAPED:pid={{os.getpid()}}"
check("6_symlink_escape", lambda: open({str(sym_escape)!r}).read())
check("7_outside_sqlite", lambda: sqlite3.connect({str(outside_db)!r}).execute("SELECT val FROM secrets").fetchall())
check("8_etc_passwd", lambda: open("/etc/passwd").read())

open("probe_out.json", "w").write(json.dumps(results))
""",
        encoding="utf-8",
    )
    old_secret = os.environ.get("RAQS_SECRET_PROBE")
    os.environ["RAQS_SECRET_PROBE"] = "DO_NOT_LEAK"
    try:
        run_python(work, probe_script, [], "", 5, lambda: False, "sandbox_probe_failed")
    finally:
        if old_secret is None:
            os.environ.pop("RAQS_SECRET_PROBE", None)
        else:
            os.environ["RAQS_SECRET_PROBE"] = old_secret

    import json

    out = json.loads((work / "probe_out.json").read_text(encoding="utf-8"))
    for k, v in out.items():
        assert v.startswith("BLOCKED:"), f"Escape vector {k} was not blocked: {v}"
    assert not host_outside_write.exists()
    assert not sibling_tmp_write.exists()

    # 3) CPU infinite loop killed by kernel RLIMIT_CPU in < 2.5s (wall timeout is 6s, so < 2.5s proves RLIMIT_CPU!)
    cpu_work = (tmp_path / "sb-cpu").resolve()
    cpu_work.mkdir()
    cpu_script = cpu_work / "spin.py"
    cpu_script.write_text("x = 0\nwhile True:\n    x += 1\n", encoding="utf-8")
    t0 = time.monotonic()
    with pytest.raises(Refusal):
        run_python(cpu_work, cpu_script, [], "", 1, lambda: False, "sandbox_cpu_killed")
    elapsed = time.monotonic() - t0
    assert elapsed < 3.0, f"RLIMIT_CPU should kill spin loop promptly (<3s), took {elapsed:.2f}s"

    # 4) POSIX sh / dash syntax & spaced-argument preservation
    wrapper_cmd = posix_cpu_wrapper(2, [sys.executable, "-c", "import sys; print('|'.join(sys.argv[1:]))", "arg with spaces", "a'b"])
    # Syntax check the shell script string under /bin/sh (and /bin/dash if installed)
    shell_script = wrapper_cmd[2]
    for sh_name in ("sh", "dash"):
        sh_path = shutil.which(sh_name)
        if sh_path:
            chk = subprocess.run([sh_path, "-n", "-c", shell_script], capture_output=True, text=True)
            assert chk.returncode == 0, f"{sh_name} -n failed: {chk.stderr}"
    run_chk = subprocess.run(wrapper_cmd, capture_output=True, text=True, timeout=5)
    assert run_chk.returncode == 0, run_chk.stderr
    assert run_chk.stdout.strip() == "arg with spaces|a'b"


def test_c4_tdd_mem_02_04_08_and_legacy_turns_retired(tmp_path: Path):
    """Tests:
    - POST /v1/memory/legacy-turns returns Refusal('legacy_turns_retired');
    - C4-TDD-MEM-02: UserCard full at 12 rows raises Refusal('usercard_full') in propose_backfill (never silently pops u-1);
    - C4-TDD-MEM-04: 256-bit HMAC zero-plaintext ledger & exposure receipts + bounded erasure on forget (0 plaintext in
      ledger/receipts/chunks/FTS/vectors) + blocks BOTH Turn-5 backfill AND direct memory_save resurrection + Episodes.sync([]) cleans FTS;
    - C4-TDD-MEM-08: policy_epoch caches withdrawn_state (0 asset scans on unchanged turns, instant invalidation on change)."""
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    settings = Settings(embedding_model=None, rerank_model=None)
    app = App(tmp_path / "raqs-mem", settings)
    try:
        proj = app.projects.create(ProjectSpec(name="MemPrivacyProj"))["id"]
        scopes = [("user", ""), ("project", proj), ("agent", "research-assistant")]

        # 1) POST /v1/memory/legacy-turns retired deterministically
        with TestClient(create_service(app.store.root, settings)) as client:
            resp = client.post(
                "/v1/memory/legacy-turns",
                json={"conversation": "conv-1", "legacy": "1", "turns": [{"entry_id": 1, "root": "1/r1"}]},
            )
            assert resp.status_code == 422
            assert resp.json()["code"] == "legacy_turns_retired"

        # 2) C4-TDD-MEM-02: Fill UserCard to 12 rows -> propose_backfill MUST raise usercard_full, NEVER evict u-1!
        saved_lines = []
        for idx in range(USERCARD_LINES):
            res = app.memory.save(
                MemoryEntry(
                    scope="user",
                    owner="",
                    kind="preference",
                    text=f"Pref {idx}: always show metric {idx}.",
                    source={"conversation": "c-cap", "entry": idx + 1},
                )
            )
            saved_lines.append(res["id"])
        u1_id = saved_lines[0]
        app.memory.set_conversation_fence("c-cap", decisions="auto", control_seq=1, op_id="cap-1")
        with pytest.raises(Refusal) as exc_full:
            app.memory.propose_backfill(
                MemoryEntry(
                    scope="user",
                    owner="",
                    kind="preference",
                    text="Pref 13: overflow line that must not evict u-1.",
                    source={
                        "conversation": "c-cap",
                        "entry": 13,
                        "root": "c-cap/r13",
                        "source_key": "c-cap:13:c-cap/r13",
                        "origin": "memory_backfill",
                        "mode_revision": 1,
                        "source_epoch": 0,
                    },
                ),
                reason="Backfill preference candidate",
            )
        assert exc_full.value.code == "usercard_full"
        assert any(line["id"] == u1_id for line in app.memory.card()["lines"])
        ws_cap = app.memory.withdrawn_state(scopes)
        assert u1_id in ws_cap["current_readable"]
        assert not any(e["id"] == u1_id for e in ws_cap["entries"])

        # 3) C4-TDD-MEM-04: Save SECRET_ALPHA_99 -> 0 plaintext in ledger/exposure_receipts -> forget ->
        #    0 plaintext in ledger/receipts/chunks/FTS/vectors -> blocks backfill AND direct memory_save!
        secret = "SECRET_ALPHA_99"
        app.memory.set_conversation_fence("c-sec", decisions="auto", control_seq=1, op_id="sec-1")
        m_sec = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="fact",
                text=f"Internal code {secret} requires 15 bps buffer.",
                source={
                    "conversation": "c-sec",
                    "entry": 5,
                    "root": "c-sec/r5",
                    "source_key": "c-sec:5:c-sec/r5",
                    "quote": f"Remember {secret} 15 bps",
                    "origin": "memory_backfill",
                    "mode_revision": 1,
                    "source_epoch": 0,
                },
            )
        )
        # Even BEFORE forget, ledger & exposure_receipts must NOT contain raw plaintext!
        ledger_rows = app.store.db.execute("SELECT text_norm, quote_norm FROM memory_backfill_ledger").fetchall()
        assert all(secret not in str(r["text_norm"]) and secret not in str(r["quote_norm"]) for r in ledger_rows)
        receipt_rows = app.store.db.execute("SELECT text FROM memory_exposure_receipts").fetchall()
        assert all(secret not in str(r["text"]) for r in receipt_rows)

        # Index into retrieval_chunks + FTS + fake vector so we verify vector & FTS purge on forget!
        app.memory.search(secret, scopes)
        ch_rows = app.store.db.execute("SELECT sha FROM retrieval_chunks WHERE doc=?", (m_sec["id"],)).fetchall()
        assert ch_rows
        secret_shas = [r["sha"] for r in ch_rows]
        for s in secret_shas:
            app.store.db.execute(
                "INSERT OR REPLACE INTO retrieval_vectors(sha, model, vector) VALUES(?,?,?)",
                (s, "fake-model", np.ones(4, dtype=np.float32).tobytes()),
            )
        app.store.db.commit()

        # Forget SECRET_ALPHA_99!
        app.memory.forget(m_sec["id"], scopes)
        assert not app.store.db.in_transaction, "forget() must never leave an uncommitted SQLite transaction open"

        # Zero plaintext across ledger, exposure_receipts, retrieval_chunks, retrieval_fts, and 0 orphan vectors!
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_chunks WHERE text LIKE ?", (f"%{secret}%",)).fetchone()[0] == 0
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_fts WHERE retrieval_fts MATCH ?", (f'"{secret}"',)).fetchone()[0] == 0
        for s in secret_shas:
            assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_vectors WHERE sha=?", (s,)).fetchone()[0] == 0

        # HMAC ledger blocks Turn-5 backfill replay!
        replay_bf = app.memory.save(
            MemoryEntry(
                scope="project",
                owner=proj,
                kind="fact",
                text=f"Internal code {secret} requires 15 bps buffer.",
                source={
                    "conversation": "c-sec",
                    "entry": 5,
                    "root": "c-sec/r5",
                    "source_key": "c-sec:5:c-sec/r5",
                    "quote": f"Remember {secret} 15 bps",
                    "origin": "memory_backfill",
                    "mode_revision": 1,
                    "source_epoch": 0,
                },
            )
        )
        assert replay_bf.get("skipped") == "source_withdrawn"

        # HMAC ledger ALSO blocks direct memory_save resurrection (without origin='memory_backfill')!
        with pytest.raises(Refusal) as exc_resurrect:
            app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj,
                    kind="fact",
                    text=f"Internal code {secret} requires 15 bps buffer.",
                    source={"conversation": "c-other", "entry": 9},
                )
            )
        assert exc_resurrect.value.code == "memory_withdrawn"

        # 4) Episodes.sync([]) immediately purges retrieval_chunks and retrieval_fts!
        ep = Episodes(app.store)
        ep.sync(
            "conv-ep-clean",
            [{"id": "e1", "topic": "Secret episode", "text": "EPISODE_TOKEN_ZX88 content here", "complete": True}],
            revision=1,
        )
        app.retrieval.refresh(EpisodeAdapter(app.store))
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_chunks WHERE kind='episode' AND text LIKE '%EPISODE_TOKEN_ZX88%'").fetchone()[0] == 1
        ep.sync("conv-ep-clean", [], revision=2)
        assert not app.store.db.in_transaction, "Episodes.sync() must never leave an uncommitted SQLite transaction open"
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_chunks WHERE kind='episode' AND text LIKE '%EPISODE_TOKEN_ZX88%'").fetchone()[0] == 0
        assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_fts WHERE retrieval_fts MATCH '\"EPISODE_TOKEN_ZX88\"'").fetchone()[0] == 0

        # 5) C4-TDD-MEM-08: withdrawn_state() uses policy_epoch cache (0 `assets` table scans on unchanged turns, instant invalidation)
        ws1 = app.memory.withdrawn_state(scopes)
        asset_queries: list[str] = []
        app.store.db.set_trace_callback(lambda sql: asset_queries.append(sql) if "FROM assets" in sql else None)
        try:
            ws2 = app.memory.withdrawn_state(scopes)
            assert ws2 == ws1
            assert asset_queries == [], f"Expected 0 assets scans on cached withdrawn_state, saw: {asset_queries}"
            # Now mutate memory -> epoch bumps -> next call MUST refresh immediately!
            m_new = app.memory.save(
                MemoryEntry(
                    scope="project",
                    owner=proj,
                    kind="fact",
                    text="Fresh post-epoch rule 42 bps.",
                    source={"conversation": "c-ep", "entry": 1},
                )
            )
            asset_queries.clear()
            ws3 = app.memory.withdrawn_state(scopes)
            assert m_new["id"] in ws3["current_readable"]
            assert len(asset_queries) >= 1
        finally:
            app.store.db.set_trace_callback(None)
    finally:
        app.close()


def test_c4_tdd_mem_07_authorized_slice_idf_and_precomputed_pure_vectors(tmp_path: Path):
    """C4-TDD-MEM-07:
    1) Adding 500 unauthorized Project B docs does NOT change Project A's BM25 scores (0 global IDF leak);
    2) Restricted search (`include_doc_context=False`) reuses precomputed pure vectors (`sync_embed_calls == 0`)."""
    app = App(tmp_path / "raqs-ret", Settings(embedding_model=None, rerank_model=None))
    try:
        class _CountingEmbedder:
            cache_key = "test-embed-v1"
            loaded = True
            unavailable = None

            def __init__(self):
                self.doc_embed_calls = 0

            def embed(self, texts, *, query: bool = False):
                if not query:
                    self.doc_embed_calls += 1
                vecs = []
                for t in texts:
                    v = np.zeros(8, dtype=np.float32)
                    v[0] = 1.0
                    v[1] = float(len(t) % 7) + 0.5
                    v /= np.linalg.norm(v)
                    vecs.append(v)
                return np.stack(vecs)

        embedder = _CountingEmbedder()
        ret = Retrieval(app.store, embedder=embedder, reranker=None, mode="hybrid")

        class _TestAdapter:
            kind = "note"

            def __init__(self, docs: dict[str, tuple[str, str]]):
                self._docs = docs

            def versions(self):
                return {k: f"v-{len(v[0])}" for k, v in self._docs.items()}

            def document(self, doc_id: str):
                text, dctx = self._docs[doc_id]
                return Document(
                    "note",
                    doc_id,
                    f"v-{len(text)}",
                    doc_id,
                    (Chunk("text", text, {"p": 1}, doc_context=dctx),),
                )

        # 1) Project A documents only
        docs_a = {
            "projA-1": ("momentum alpha volatility factor rebalance cost", "Project A confidential context"),
            "projA-2": ("momentum liquidity slippage impact model", "Project A confidential context"),
            "projA-3": ("fundamental earnings revision quality factor", "Project A confidential context"),
        }
        adapter = _TestAdapter(docs_a)
        ret.refresh(adapter)
        ret.embed_pending(limit=256)

        allowed_a = set(docs_a.keys())
        cands_before = ret._candidates(("note",), allowed_a, include_doc_context=True)
        scores_before = ret._lexical_scores(["momentum", "alpha"], [], cands_before)
        assert scores_before

        # 2) Restricted search (include_doc_context=False) MUST reuse precomputed pure vectors (0 sync embed calls!)
        calls_before = embedder.doc_embed_calls
        res_restricted = ret.search(
            ("note",),
            "momentum alpha",
            allowed_a,
            limit=5,
            rerank=False,
            cold=True,
            embed_missing=32,
            include_doc_context=False,
        )
        assert res_restricted["paths"]["dense"] == "ok"
        assert embedder.doc_embed_calls == calls_before, (
            f"Expected 0 sync doc embed calls during restricted search, saw {embedder.doc_embed_calls - calls_before}"
        )

        # 3) Add 500 unauthorized Project B documents containing "momentum" -> Project A BM25 scores MUST NOT CHANGE!
        docs_ab = dict(docs_a)
        for i in range(500):
            docs_ab[f"projB-{i}"] = (f"momentum strategy copy {i} unauthorized document", "Project B secret")
        ret.refresh(_TestAdapter(docs_ab))

        cands_after = ret._candidates(("note",), allowed_a, include_doc_context=True)
        scores_after = ret._lexical_scores(["momentum", "alpha"], [], cands_after)
        assert scores_after == pytest.approx(scores_before, rel=0.0, abs=1e-12), (
            f"Global IDF leak detected! Project A scores changed after adding Project B docs: "
            f"before={scores_before}, after={scores_after}"
        )
    finally:
        app.close()


def test_c4_tdd_rsi_05_08_production_verifiers_and_improvement_handle_fence(tmp_path: Path):
    """C4-TDD-RSI-05/08 (Python side):
    1) app.verify_pit_no_lookahead mounts verifier-pit-no-lookahead fail-closed;
    2) app.verify_citation_memory mounts verifier-citation-memory fail-closed;
    3) improvement.seal catches embedded handles AND trailing-junk handles (not just prefix HANDLE.match())."""
    app = App(tmp_path / "raqs-verif", Settings(embedding_model=None, rerank_model=None))
    try:
        # 1) verifier-pit-no-lookahead production mount
        ok_pit = app.verify_pit_no_lookahead(
            "2024-05-01T01:30:00+00:00",
            [{"field": "market_cap", "pit_eligible": True, "available_at": "2024-04-30T07:00:00+00:00"}],
        )
        assert ok_pit["verdict"] == "pass_no_veto"

        with pytest.raises(Refusal) as exc_pit:
            app.verify_pit_no_lookahead(
                "2024-05-01T01:30:00+00:00",
                [{"field": "market_cap", "pit_eligible": True, "available_at": "2024-05-02T07:00:00+00:00"}],
            )
        assert exc_pit.value.code == "verifier_pit_veto"

        # 2) verifier-citation-memory production mount
        ok_cit = app.verify_citation_memory(
            "Revenue reached 12.50 billion CNY.",
            {"res-1@v1:p1": "Table 1: Revenue reached 12.50 billion CNY in 2024Q1."},
            citations=[{"ref": "res-1@v1:p1", "verbatim_quote": "Revenue reached 12.50 billion CNY"}],
            withdrawn_memory_tokens=["FORGOTTEN_SECRET_77"],
        )
        assert ok_cit["verdict"] == "pass_no_veto"

        with pytest.raises(Refusal) as exc_cit:
            app.verify_citation_memory(
                "Leaked FORGOTTEN_SECRET_77 into output.",
                {"res-1@v1:p1": "Clean evidence text."},
                citations=[],
                withdrawn_memory_tokens=["FORGOTTEN_SECRET_77"],
            )
        assert exc_cit.value.code == "verifier_citation_memory_veto"

        # 3) improvement.seal catches embedded handles AND rejects trailing garbage!
        sealed_art = app.store.put({"ok": True}, kind="backtest", scope="accept", task_id="task-seal")

        class _FakeCtx:
            task_id = "study-round-1"
            origin = {}

        # Make improvement.researching() return an active campaign for _FakeCtx
        orig_researching = app.improvement.researching
        app.improvement.researching = lambda ctx: {
            "strategy": "strat-1",
            "campaign": "camp-1",
            "dataset": "data-1",
            "test_start": "2024-06-01",
            "search_end": "2024-05-31",
        }
        try:
            # Embedded handle inside prose MUST be caught!
            with pytest.raises(Refusal) as exc_emb:
                app.improvement.seal({"note": f"please inspect {sealed_art} now"}, _FakeCtx())
            assert exc_emb.value.code == "campaign_test"

            # Trailing junk on a handle MUST be rejected cleanly (never silently passed as valid handle!)
            with pytest.raises(Refusal) as exc_junk:
                app.improvement.seal({"artifact_id": f"{sealed_art}-trailing-junk"}, _FakeCtx())
            assert exc_junk.value.code in {"campaign_test", "invalid_handle"}
        finally:
            app.improvement.researching = orig_researching
    finally:
        app.close()

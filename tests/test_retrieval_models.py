"""Inference identity, complete candidate mapping and truthful score semantics (§84)."""
import hashlib
import sys
from types import SimpleNamespace

import numpy as np
import pytest

from raqs import retrieval
from raqs import retrieval_models as local
from raqs.retrieval import Chunk, Document, Retrieval


def test_joint_scores_preserve_candidate_identity_and_refuse_incomplete_or_nonfinite_results():
    assert local.ordered_scores([{"index": 1, "relevance_score": 0.8}, {"index": 0, "relevance_score": -0.1}], 2) == [-0.1, 0.8]
    for result in [[], [{"index": 0, "relevance_score": 1}],
                   [{"index": 0, "relevance_score": 1}, {"index": 0, "relevance_score": 2}],
                   [{"index": -1, "relevance_score": 1}, {"index": 1, "relevance_score": 2}],
                   [{"index": True, "relevance_score": 1}, {"index": 0, "relevance_score": 2}],
                   [{"index": 0, "relevance_score": float("nan")}, {"index": 1, "relevance_score": 2}],
                   [{"index": 0, "relevance_score": 1}, {"index": 1, "relevance_score": float("inf")}]]:
        with pytest.raises(ValueError):
            local.ordered_scores(result, 2)


def test_vector_versions_share_original_chunks_but_never_mix_cached_embedding_spaces(app):
    class Vectors:
        model = "same-friendly-model"
        cache_key = "artifact-A;task-A;runtime-A"
        unavailable = None

        def embed(self, texts, *, query):
            return np.tile([1.0, 0.0] if self.cache_key.startswith("artifact-A") else [0.0, 1.0, 0.0], (len(texts), 1)).astype(np.float32)

    embedder = Vectors()
    core = Retrieval(app.store, embedder=embedder, mode="hybrid")
    core.index(Document("source", "source-1", "rev-1", "Original", (Chunk("text", "Original alpha source"),)))
    assert core.embed_pending(64) == 1
    embedder.cache_key = "artifact-B;task-A;runtime-B"
    found = core.search(("source",), "alpha")
    assert found["degraded"] and "no usable vectors" in found["paths"]["dense"]
    assert core.embed_pending(64) == 1
    assert core.search(("source",), "alpha")["paths"]["dense"] == "ok"
    assert app.store.db.execute("SELECT count(DISTINCT model) FROM retrieval_vectors").fetchone()[0] == 2
    assert app.store.db.execute("SELECT count(*) FROM retrieval_chunks").fetchone()[0] == 1
    actual = retrieval.Embedder(local.EMBEDDING).cache_key
    assert local.ARTIFACTS[local.EMBEDDING]["revision"] in actual and "dim1024" in actual and "retrieval.query+passage" in actual
    assert retrieval.Embedder("old-model").cache_key == "old-model"


def test_joint_cosine_is_not_a_logit_probability_or_a_tool_routing_cutoff(app):
    reranker = SimpleNamespace(score_kind="listwise_cosine_uncalibrated", unavailable=None, scores=lambda query, texts: [0.7] * len(texts))
    core = Retrieval(app.store, reranker=reranker, mode="hybrid")
    core.index(Document("source", "equity", "1", "Equity", (Chunk("text", "equity momentum"),)))
    found = core.search(("source",), "crypto momentum")
    assert "weak" not in found, "lexical overlap cannot calibrate a semantic score; unknown confidence asserts neither strong nor weak applicability"
    assert "uncalibrated" in found["paths"]["confidence"] and found["matches"][0]["score"] == 0.7
    ranked = retrieval.rank_tools(core, "read source", {"resource_read": "read a source", "work_start": "start independent work"})
    assert ranked["reranked"] is True and ranked["score_kind"] == "listwise_cosine_uncalibrated", "telemetry records actual execution and distinguishes the scale consumed by the router"
    assert all(item["score"] == 0.7 for item in ranked["tools"]), "raw joint scores are not sigmoid-transformed"


def test_a_long_input_failure_degrades_one_call_and_does_not_poison_a_later_short_call():
    class Model:
        def scores(self, query, texts):
            if query == "long":
                raise local.InputLimit("Complete joint prompt has 32769 tokens; local limit is 32768")
            return [0.2] * len(texts)

    reranker = retrieval.Reranker(local.RERANKER)
    reranker._loaded = Model()
    try:
        assert reranker.scores("long", ["source"]) is None
        assert "32769" in reranker.unavailable
        assert reranker.scores("short", ["source"]) == [0.2]
        assert reranker.unavailable is None
    finally:
        if reranker._timer:
            reranker._timer.cancel()


def test_the_vendor_weight_map_is_pinned_and_checked_before_a_model_can_load_it(tmp_path, monkeypatch):
    assert "model.safetensors.index.json" in local.ARTIFACTS[local.RERANKER]["files"]
    index = tmp_path / "model.safetensors.index.json"
    index.write_text('{"weight_map":{"weight":"model.safetensors"}}')
    expected = hashlib.sha256(index.read_bytes()).hexdigest()
    monkeypatch.setitem(local.ARTIFACTS, local.RERANKER, {"revision": "sealed-fixture", "files": {index.name: expected}})
    monkeypatch.setitem(sys.modules, "huggingface_hub", SimpleNamespace(snapshot_download=lambda **kwargs: str(tmp_path)))
    monkeypatch.setattr(local.importlib.metadata, "version", lambda name: local.RUNTIME[name])
    assert local._artifact(local.RERANKER, str(tmp_path)) == tmp_path
    index.write_text('{"weight_map":{"weight":"an-unreviewed-file.safetensors"}}')
    with pytest.raises(RuntimeError, match="Pinned Jina artifact changed.*index.json"):
        local._artifact(local.RERANKER, str(tmp_path))


def test_an_owned_model_cache_changes_location_without_mixing_vector_identities(tmp_path, monkeypatch):
    class OfflineEmbedding(retrieval.Embedder):
        def _load(self):
            raise RuntimeError("This configuration fixture must never load a real model")

    class OfflineReranker(retrieval.Reranker):
        def _load(self):
            raise RuntimeError("This configuration fixture must never load a real model")

    monkeypatch.setattr(retrieval, "Embedder", OfflineEmbedding)
    monkeypatch.setattr(retrieval, "Reranker", OfflineReranker)
    monkeypatch.setattr(retrieval.PROCESS, "embedder", None)
    monkeypatch.setattr(retrieval.PROCESS, "reranker", None)
    monkeypatch.setenv("RAQS_MODEL_CACHE_DIR", str(tmp_path / "owned-cache"))
    retrieval.configure(local.EMBEDDING, local.RERANKER)
    first = retrieval.PROCESS.embedder
    assert first.cache_dir == str(tmp_path / "owned-cache")
    assert retrieval.PROCESS.reranker.cache_dir == first.cache_dir
    monkeypatch.setenv("RAQS_MODEL_CACHE_DIR", str(tmp_path / "other-owned-cache"))
    retrieval.configure(local.EMBEDDING, local.RERANKER)
    assert retrieval.PROCESS.embedder.cache_key == first.cache_key
    assert retrieval.PROCESS.embedder.cache_dir != first.cache_dir


def test_one_unsupported_full_input_does_not_block_other_chunks_or_delete_its_original(app):
    class Bounded:
        model = cache_key = "bounded-independent-fixture"
        loaded = True
        unavailable = None

        def embed(self, texts, *, query):
            if any(len(text) > 1000 for text in texts):
                raise local.InputLimit("Complete input exceeds the fixture's admitted model window")
            self.unavailable = None
            return np.tile([1.0, 0.0], (len(texts), 1)).astype(np.float32)

    core = Retrieval(app.store, embedder=Bounded(), mode="hybrid")
    original = "Full original context. " * 100
    for identity, text in [("long", original), ("alpha", "alpha source"), ("beta", "beta source")]:
        core.index(Document("source", identity, "1", identity, (Chunk("text", text),)))
    assert core.embed_pending(64) == 2, "an independent unsupported input cannot stop the rest of the index batch"
    assert core.embed_pending(64) == 0
    assert app.store.db.execute("SELECT count(*) FROM retrieval_vectors").fetchone()[0] == 2
    assert app.store.db.execute("SELECT text FROM retrieval_chunks WHERE doc='long'").fetchone()[0] == original
    found = core.search(("source",), "alpha")
    assert found["degraded"] is True and "1 unsupported" in found["paths"]["dense"]
    assert app.store.db.execute("SELECT count(*) FROM retrieval_unsupported").fetchone()[0] == 1


def test_a_full_unsupported_prefix_does_not_starve_later_inputs_and_exact_keys_can_become_eligible(app):
    class Bounded:
        model = "bounded-fixture"
        cache_key = "bounded-window-A"
        loaded = True
        unavailable = None
        maximum = 4

        def embed(self, texts, *, query):
            if any(len(text) > self.maximum for text in texts):
                raise local.InputLimit("Complete input exceeds this fixture's fixed window")
            return np.tile([1.0, 0.0], (len(texts), 1)).astype(np.float32)

    model = Bounded()
    core = Retrieval(app.store, embedder=model, mode="hybrid")
    for index in range(64):
        core.index(Document("source", f"long-{index:02}", "1", "Long source", (Chunk("text", f"complete original source {index}"),)))
    core.index(Document("source", "short", "1", "Short source", (Chunk("text", "ok"),)))
    assert core.embed_pending(64) == 1
    assert model.unavailable is None and app.store.db.execute("SELECT count(*) FROM retrieval_unsupported").fetchone()[0] == 64
    assert core.embed_pending(64) == 0
    core.index(Document("source", "long-00", "2", "Updated source", (Chunk("text", "new"),)))
    assert core.embed_pending(64) == 1, "changed exact input is not excluded by an older text hash"
    model.cache_key, model.maximum = "bounded-window-B", 1000
    assert core.embed_pending(64) == 64 and core.embed_pending(64) == 1, "a different model/window key retries every original"
    assert app.store.db.execute("SELECT count(*) FROM retrieval_vectors WHERE model=?", (model.cache_key,)).fetchone()[0] == 65
    assert app.store.db.execute("SELECT count(*) FROM retrieval_unsupported WHERE model=?", (model.cache_key,)).fetchone()[0] == 0


def test_transient_model_failures_and_query_limits_do_not_become_permanent_passage_exclusions(app):
    class Model:
        loaded = True
        model = cache_key = "temporary-fixture"
        unavailable = "temporary unavailable"
        failing = True

        def embed(self, texts, *, query):
            if query and len(texts[0]) > 100:
                raise local.InputLimit("The complete query exceeds its window")
            if self.failing:
                return None
            self.unavailable = None
            return np.tile([1.0, 0.0], (len(texts), 1)).astype(np.float32)

    model = Model()
    core = Retrieval(app.store, embedder=model, mode="hybrid")
    core.index(Document("source", "one", "1", "One", (Chunk("text", "alpha"),)))
    assert core.embed_pending(64) == 0
    assert app.store.db.execute("SELECT count(*) FROM retrieval_unsupported").fetchone()[0] == 0
    model.failing = False
    assert core.embed_pending(64) == 1
    found = core.search(("source",), "alpha " * 40)
    assert found["degraded"] and "complete query" in found["paths"]["dense"]
    assert app.store.db.execute("SELECT count(*) FROM retrieval_unsupported").fetchone()[0] == 0
    assert core.search(("source",), "alpha")["paths"]["dense"] == "ok"


def test_idle_release_does_not_turn_a_loaded_models_temporary_call_failure_into_a_failed_load():
    class Model:
        failing = True

        def query_embed(self, texts, **kwargs):
            if self.failing:
                raise RuntimeError("Controlled temporary inference failure")
            return [np.ones(2, dtype=np.float32) for text in texts]

    model = Model()
    holder = retrieval.Embedder(local.EMBEDDING)
    holder._load = lambda: model
    try:
        assert holder.embed(["first query"], query=True) is None and holder.loaded
        holder._release()
        model.failing = False
        assert holder.embed(["later query"], query=True).shape == (1, 2)
        assert holder.unavailable is None
    finally:
        if holder._timer:
            holder._timer.cancel()

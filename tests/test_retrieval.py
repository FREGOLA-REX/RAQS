"""The retrieval core under find and lookup (platform design §69), on the constructed library of simulated Chinese
reports with English section summaries (tests/fixtures/retrieval): scope before recall, lexical ranking over titles,
summaries and text, a dense path that fuses when configured and is named when not, and the Library's miss inventory."""

import json
import os
from hashlib import blake2s
from pathlib import Path

import numpy as np
import pytest

from raqs import retrieval
from raqs.contracts import Settings
from raqs.data import ingest_report
from raqs.retrieval import Chunk, Document, Retrieval

FIXTURES = Path(__file__).parent / "fixtures" / "retrieval"


def library():
    docs = []
    for name in ("reports_a.json", "reports_b.json", "english.json"):
        docs += json.loads((FIXTURES / name).read_text(encoding="utf-8"))
    return docs, json.loads((FIXTURES / "queries.json").read_text(encoding="utf-8"))


def documents(with_summaries=True):
    docs, _ = library()
    for doc in docs:
        chunks = [Chunk("title", doc["title"], {"section": 0})]
        for index, section in enumerate(doc["sections"]):
            chunks.append(Chunk("text", f"{section['title']}\n{section['text']}", {"section": index}))
            if with_summaries:
                chunks.append(Chunk("summary", section["summary"], {"section": index}))
        yield Document("source", doc["id"], "1", doc["title"], tuple(chunks))


def recall(core, k=5):
    _, queries = library()
    positive = [query for query in queries if query["relevant"]]
    hits = 0
    for query in positive:
        found = core.search(("source",), query["q"], limit=k)["matches"]
        keys = [f"{match['doc']}:{match['locator']['section']}" for match in found]
        hits += any(key in query["relevant"] for key in keys)
    return hits / len(positive)


class Hashing:
    """A deterministic stand-in for an embedding model: characters hashed into a fixed space, so similar words land
    near each other without any download."""

    model = "test-hashing"
    cache_key = model
    unavailable = None

    def embed(self, texts, *, query):
        dimensions = 4096
        out = np.zeros((len(texts), dimensions), dtype=np.float32)
        for row, text in enumerate(texts):
            for index in range(len(text) - 1):
                bigram = text[index : index + 2].encode("utf-8")
                bucket = int.from_bytes(blake2s(bigram, digest_size=2).digest(), "big") % dimensions
                out[row, bucket] += 1
        norms = np.linalg.norm(out, axis=1, keepdims=True)
        return out / np.where(norms == 0, 1, norms)


def test_lexical_ranking_finds_sections_by_their_summaries_and_bodies(app):
    core = Retrieval(app.store, mode="lexical")
    for document in documents():
        core.index(document)
    assert recall(core) >= 0.9, "titles, summaries and text together find the labelled sections"
    # Without summaries an English question about a Chinese body has no words in common: what dense retrieval is for.
    for document in documents(with_summaries=False):
        core.remove("source", document.id)
        core.index(document)
    assert recall(core) < 0.7


def test_scope_is_applied_before_recall_and_a_document_indexes_once_per_version(app):
    core = Retrieval(app.store, mode="lexical")
    for document in documents():
        core.index(document)
    everywhere = core.search(("source",), "post-earnings announcement drift")["matches"]
    assert everywhere and everywhere[0]["doc"] == "sue"
    narrowed = core.search(("source",), "post-earnings announcement drift", allowed={"mom", "rev"})["matches"]
    assert all(match["doc"] in {"mom", "rev"} for match in narrowed), "what the caller may not read never ranks"
    before = app.store.db.execute("SELECT COUNT(*) FROM retrieval_chunks").fetchone()[0]
    core.index(next(documents()))
    assert app.store.db.execute("SELECT COUNT(*) FROM retrieval_chunks").fetchone()[0] == before, "the same version writes nothing"
    core.remove("source", "mom")
    assert not core.search(("source",), "60-day momentum", allowed={"mom"})["matches"]


def test_fts_shortlist_is_built_inside_the_readable_scope(app):
    core = Retrieval(app.store, mode="lexical")
    repeated = tuple(Chunk("text", f"settlement settlement settlement {index}", {"section": index}) for index in range(401))
    core.index(Document("source", "outside", "1", "Outside", repeated))
    core.index(Document("source", "within", "1", "Within", (Chunk("text", "The report describes settlement costs and timing.", {"section": 0}),)))

    assert core.search(("source",), "settlement")["matches"][0]["doc"] == "outside"
    assert [item["doc"] for item in core.search(("source",), "settlement", allowed={"within"})["matches"]] == ["within"]


def test_hybrid_fuses_a_configured_model_and_names_one_that_is_missing(app):
    core = Retrieval(app.store, embedder=Hashing(), mode="hybrid")
    for document in documents(with_summaries=False):
        core.index(document)
    waiting = core.search(("source",), "低波动股票在牛市中表现如何")
    assert waiting["degraded"] is True
    assert waiting["paths"]["dense"].startswith("no usable vectors"), "a chunk without a vector is still matched lexically"
    while core.embed_pending():
        pass
    found = core.search(("source",), "低波动股票在牛市中表现如何")
    assert found["paths"] == {"lexical": "ok", "dense": "ok"} and found["matches"][0]["doc"] == "lowvol"
    assert found["degraded"] is False

    class Missing:
        model = "missing-model"
        cache_key = model
        unavailable = "ModuleNotFoundError: fastembed"

        def embed(self, texts, *, query):
            return None

    degraded = Retrieval(app.store, embedder=Missing(), mode="hybrid").search(("source",), "低波动股票在牛市中表现如何")
    assert degraded["paths"]["dense"] == "unavailable (ModuleNotFoundError: fastembed)" and degraded["matches"], "lexical still answers"
    assert degraded["degraded"] is True
    shadow = Retrieval(app.store, embedder=Missing(), mode="shadow").search(("source",), "低波动股票在牛市中表现如何")
    assert shadow["degraded"] is False, "an unavailable shadow experiment does not degrade the actual lexical answer"
    assert core.prune_vectors(("another-model",)) > 0 and not app.store.db.execute("SELECT COUNT(*) FROM retrieval_vectors").fetchone()[0], "a model no longer configured leaves no vectors"


def test_asset_recall_keeps_health_without_exposing_source_chunks(app):
    from raqs.contracts import AssetContent

    app.assets.seed("skill-cusip9", AssetContent(kind="skill", name="CUSIP9", scope="CUSIP9 checksum validation", content={"instructions": "Check the checksum before importing an identifier."}))

    class Unavailable:
        def ranked(self, *args, **kwargs):
            return [], {"mode": "hybrid", "degraded": True, "paths": {"dense": "unavailable"}, "matches": [{"text": "not a public lookup projection"}]}

    health = {}
    assert app.assets.recall("CUSIP9", ("skill",), retrieval=Unavailable(), diagnostics=health) == []
    assert health == {"mode": "hybrid", "degraded": True, "paths": {"dense": "unavailable"}}


def test_the_library_finds_a_chinese_source_by_its_english_summary_and_lists_the_sources_on_a_miss(app, tmp_path):
    """AB1a r40 d1-3: "broker report in my library" found nothing in a one-source Library with a Chinese body."""
    report = tmp_path / "sim-broker-report.md"
    report.write_text("# 多因子合成中的 IC 加权\n本文比较等权、IC 加权与 IC_IR 加权。\n## 结论\nIC_IR 加权样本外表现最好。\n", encoding="utf-8")
    ingest_report(app.store, report, simulated=True)
    [source] = app.resources.list()
    first = next(item for item in app.resources.pending_summaries())
    app.resources.store_summaries([{"text_sha": first["text_sha"], "summary": "A simulated broker report on IC weighting in multi-factor synthesis."}], "test-model")
    bound = [{"resource_id": source["id"], "revision": source["revision"], "sections": []}]
    found = app.resources.search("broker report in my library", bound)
    assert found["matches"] and found["matches"][0]["matched"] in {"summary", "title"} and found["matches"][0]["selection_aid"].startswith("a section's title or summary")
    missed = app.resources.search("convertible bond arbitrage", bound)
    assert missed["matches"] == [] and [item["title"] for item in missed["sources"]] == ["sim-broker-report.md"] and "resource_outline" in missed["note"]


def mrr(core, k=10):
    _, queries = library()
    positive = [query for query in queries if query["relevant"]]
    total = 0.0
    for query in positive:
        keys = [f"{match['doc']}:{match['locator']['section']}" for match in core.search(("source",), query["q"], limit=k)["matches"]]
        total += next((1 / rank for rank, key in enumerate(keys, 1) if key in query["relevant"]), 0)
    return total / len(positive)


@pytest.mark.skipif(not os.environ.get("RAQS_RETRIEVAL_MEASURE"), reason="the measurement with the profile's real models (§69.7a): set RAQS_RETRIEVAL_MEASURE=1")
def test_the_profiles_models_keep_the_measured_floor(app):
    """§69.7a, kept as the regression set: the profile's embedder and reranker, both regimes."""
    profile = Settings.model_validate_json((Path(__file__).parents[1] / "profiles" / "local.json").read_text())
    destination = Path(os.environ["RAQS_RETRIEVAL_MEASURE_OUT"]).resolve() if os.environ.get("RAQS_RETRIEVAL_MEASURE_OUT") else None
    if destination:
        assert ".raqs-dev" in destination.parts and not destination.exists(), "retain previous measurement artifacts"
    measurement = {"embedding_model": profile.embedding_model, "rerank_model": profile.rerank_model,
                   "fixtures": str(FIXTURES), "complete": False, "regimes": []}

    def record():
        if destination:
            destination.parent.mkdir(parents=True, exist_ok=True)
            destination.write_text(json.dumps(measurement, indent=2))

    record()
    retrieval.configure(profile.embedding_model, profile.rerank_model)
    try:
        for summaries, floor in ((True, (0.95, 0.9)), (False, (0.9, 0.8))):
            core = Retrieval(app.store, mode="hybrid")
            for document in documents(with_summaries=summaries):
                core.remove("source", document.id)
                core.index(document)
            while core.embed_pending():
                pass
            found = core.search(("source",), "低波动股票在牛市中表现如何")
            assert found["paths"].get("lexical") == "ok" and found["paths"].get("dense") == "ok" and found["paths"].get("rerank") == "ok", found["paths"]
            actual = (recall(core), mrr(core))
            measurement["regimes"].append({"summaries": summaries, "recall_at_5": actual[0], "mrr_at_10": actual[1], "floors": list(floor)})
            record()
            assert actual[0] >= floor[0] and actual[1] >= floor[1], f"summaries={summaries}: recall {actual[0]:.3f}, MRR {actual[1]:.3f}"
        # Step 2: an English output found by a Chinese question, through the finder (§69.8), and a quick recall too.
        from raqs.outputs import OutputSpec

        app.outputs.sync("7", None, [OutputSpec(key="unit:u1", title="SSE 50 momentum: 60-day beats 20-day after costs", summary="The 60-day rule led by 1.8 points a year net of costs.", at=1.0), OutputSpec(key="unit:u2", title="Broker report on IC weighting", summary="IC_IR weighting did best out of sample.", at=2.0)])
        asked = "上次那份上证50动量报告的结论是什么"
        assert [item["title"] for item in app.outputs.list(query=asked)["outputs"]][0].startswith("SSE 50 momentum")
        assert app.outputs.list(query=asked, thorough=False)["outputs"], "a quick recall with the model in memory"
        measurement["complete"] = True
        record()
    finally:
        retrieval.configure(None, None)


def test_workspace_files_are_found_by_what_they_say_and_an_edit_is_caught_by_the_next_search(app):
    """§69 step 4: notes are found by their text, with the line their passage starts on; the index follows the files."""
    from raqs.workspace_index import search_files

    notes = app.store.root / "workspace" / "notes"
    notes.mkdir(parents=True)
    (notes / "momentum.md").write_text("# Momentum notes\n\nThe 60-day rule led after costs.\n\n## Costs\nStamp duty halved in August 2023.\n", encoding="utf-8")
    (notes / "prices.csv.bak").write_text("not a note", encoding="utf-8")
    found = search_files(app, "stamp duty")
    assert [(match["path"], match["line"]) for match in found["matches"]] == [("notes/momentum.md", 1)] and "Stamp duty" in found["matches"][0]["excerpt"]
    (notes / "momentum.md").write_text("# Momentum notes\n\nNothing about taxes now.\n", encoding="utf-8")
    assert search_files(app, "stamp duty")["matches"] == [], "the edit made outside the platform is indexed by the next search"
    (notes / "momentum.md").unlink()
    assert search_files(app, "momentum notes")["matches"] == [], "a deleted file leaves the index"


def test_workspace_index_cannot_read_outside_or_private_files_through_visible_aliases(app):
    from raqs.workspace_index import FileAdapter, search_files

    root = app.store.root / "workspace"
    notes = root / "notes"
    notes.mkdir(parents=True)
    (notes / "public.md").write_text("Visible provenance: PUBLIC_SENTINEL", encoding="utf-8")
    outside = app.store.root / "outside.md"
    outside.write_text("Hidden provenance: OUTSIDE_SENTINEL", encoding="utf-8")
    private = root / ".raqs-work" / "peer"
    private.mkdir(parents=True)
    (private / "private.md").write_text("Hidden provenance: PRIVATE_SENTINEL", encoding="utf-8")
    (notes / "outside.md").symlink_to(outside)
    (notes / "peer.md").symlink_to(private / "private.md")
    (notes / "peer-folder").symlink_to(private, target_is_directory=True)
    adapter = FileAdapter(app.store.root)
    assert set(adapter.versions()) == {"notes/public.md"}
    assert search_files(app, "OUTSIDE_SENTINEL")["matches"] == []
    assert search_files(app, "PRIVATE_SENTINEL")["matches"] == []
    assert search_files(app, "PUBLIC_SENTINEL")["matches"][0]["path"] == "notes/public.md"


@pytest.mark.parametrize("target", ["../outside.md", "absolute", ".raqs-work/peer/private.md", "notes/alias.md"])
def test_workspace_document_reader_checks_its_boundary_even_without_a_prior_listing(app, target):
    from raqs.contracts import Refusal
    from raqs.workspace_index import FileAdapter

    root = app.store.root / "workspace"
    (root / "notes").mkdir(parents=True)
    private = root / ".raqs-work" / "peer"
    private.mkdir(parents=True)
    (private / "private.md").write_text("PRIVATE_SENTINEL", encoding="utf-8")
    outside = app.store.root / "outside.md"
    outside.write_text("OUTSIDE_SENTINEL", encoding="utf-8")
    (root / "notes" / "alias.md").symlink_to(private / "private.md")
    with pytest.raises(Refusal, match="file_scope"):
        FileAdapter(app.store.root).document(str(outside.resolve()) if target == "absolute" else target)


def test_a_weak_best_match_is_said_so_and_a_section_shows_once(app):
    """§69.5 step 7 (R1 on r56, finding 147): "crypto momentum" matched a momentum report on one word, and the search went
    on nine times. Finding 149: a section matched by its title and its summary showed twice."""
    core = Retrieval(app.store, mode="lexical")
    for document in documents():
        core.index(document)
    thin = core.search(("source",), "crypto momentum")
    assert thin["matches"] and thin.get("weak") is True
    full = core.search(("source",), "post-earnings announcement drift")
    assert "weak" not in full
    places = [(match["doc"], match["locator"]["section"], match["field"] == "text") for match in full["matches"] if match["field"] != "text"]
    assert len(places) == len(set(places)), "one chunk of a section's title or summary"


def test_the_embedder_embeds_a_query_as_a_query_and_a_passage_as_a_passage():
    # jina-embeddings-v3 sets its retrieval task in query_embed and passage_embed; plain embed embeds a query as a
    # passage (94, 10-25). The family's prefixes still go before the text.
    calls = []

    class Model:
        def query_embed(self, items, **_options):
            calls.append(("query", list(items)))
            return [np.ones(4, dtype=np.float32)]

        def passage_embed(self, items, **_options):
            calls.append(("passage", list(items)))
            return [np.ones(4, dtype=np.float32)]

        def embed(self, items):
            raise AssertionError("plain embed loses the retrieval task")

    embedder = retrieval.Embedder("intfloat/multilingual-e5-large", query_prefix="query: ", passage_prefix="passage: ")
    embedder._get = lambda: Model()
    embedder.embed(["低波动"], query=True)
    embedder.embed(["低波动股票"], query=False)
    assert calls == [("query", ["query: 低波动"]), ("passage", ["passage: 低波动股票"])]


def test_reranking_keeps_full_inputs_and_score_order_without_allocating_a_shortlists_padded_batch():
    texts = ["short", "Original long source. " * 400, "last"]
    batches = []

    class Model:
        def rerank(self, query, documents, batch_size=64):
            assert query == "Read the source limits"
            for start in range(0, len(documents), batch_size):
                batch = documents[start:start + batch_size]
                batches.append(batch)
                yield from (float(len(text)) for text in batch)

    reranker = retrieval.Reranker("bounded-control")
    reranker._get = lambda: Model()
    assert reranker.scores("Read the source limits", texts) == [float(len(text)) for text in texts]
    assert [text for batch in batches for text in batch] == texts, "no original or candidate is dropped or shortened"
    padded_attention = max(len(batch) * max(len(text) for text in batch) ** 2 for batch in batches)
    assert padded_attention <= max(len(text) for text in texts) ** 2, "cross-encoder allocation is bounded by one full input, rather than the mixed-length shortlist"


def test_a_long_page_becomes_bounded_passages_with_every_word_at_its_exact_offset():
    """§69.15: a web page kept as one 33,000-character passage took tens of minutes in the cross-encoder."""
    english = "\n\n".join(f"Paragraph {index} says the momentum premium decays over {index} sessions. " * 6 for index in range(160))
    chinese = "".join(f"第{index}段说明动量因子在短期内出现反转，收益率为1.25%。" for index in range(1600))
    for page in (english, chinese):
        pieces = retrieval.passages(page)
        assert len(page) > 30_000 and len(pieces) > 1
        assert "".join(piece for _, piece in pieces) == page, "nothing dropped, nothing repeated"
        assert all(page[at : at + len(piece)] == piece for at, piece in pieces), "each offset is exact"
        assert all(len(retrieval._TOKEN.findall(piece)) <= retrieval.PASSAGE_TOKENS for _, piece in pieces)
    assert all(piece.endswith(("。", "\n\n")) or at == retrieval.passages(chinese)[-1][0] for at, piece in retrieval.passages(chinese)), "cut at a sentence end"
    assert retrieval.passages("A short section.") == [(0, "A short section.")]
    assert [chunk.locator for chunk in retrieval.passage_chunks("One passage.", {"section": "s1", "offset": 40})] == [{"section": "s1", "offset": 40}]


def test_an_answer_deep_inside_a_long_page_is_found_and_read_back_at_its_offset(app, tmp_path):
    """The labelled long-page case the fixed grid cannot test: its longest section is 2,818 characters."""
    filler = "Quarterly commentary on sector rotation and index rebalancing across the market. " * 12
    answer = "The carry anomaly in lithium futures vanished after the exchange widened its tick size."
    page = "# Market notes\n\n" + "\n\n".join(filler for _ in range(40)) + f"\n\n{answer}\n\n" + "\n\n".join(filler for _ in range(40))
    report = tmp_path / "long-page.md"
    report.write_text(page, encoding="utf-8")
    ingest_report(app.store, report, simulated=True)
    [source] = app.resources.list()
    bound = [{"resource_id": source["id"], "revision": source["revision"], "sections": []}]
    [match, *_] = app.resources.search("lithium futures carry anomaly tick size", bound)["matches"]
    assert match["matched"] == "text" and "lithium futures" in match["snippet"].lower()
    assert match["offset"] > 15_000, "deep inside the page"
    read = app.resources.read(source["id"], source["revision"], match["section"], max(0, match["offset"] - 200), 1000)
    assert "lithium futures" in read["text"].lower(), "the offset reads back at the words"


def test_one_long_page_does_not_fill_the_shortlist_and_shows_once(app):
    core = Retrieval(app.store, mode="lexical")
    filler = "momentum reversal horizons in the market. " * 1000
    core.index(Document("source", "long", "1", "Long page", tuple(retrieval.passage_chunks(filler, {"section": "s1"}))))
    core.index(Document("source", "short", "1", "Short note", (Chunk("text", "momentum reversal horizons", {"section": "s1", "offset": 0}),)))
    rows = core._rows(core._fuse([core._lexical(*retrieval.terms("momentum reversal horizons"), core._candidates(("source",), None))]))
    assert sum(row["doc"] == "long" for row in core._shortlist(rows)) == retrieval.PER_PLACE
    found = core.search(("source",), "momentum reversal horizons")["matches"]
    assert sorted(match["doc"] for match in found) == ["long", "short"], "a section's passages show once"


def test_a_search_stops_reranking_at_its_deadline_and_keeps_the_fused_order(app, monkeypatch):
    """§69.15: an ONNX run cannot be interrupted, so the deadline falls between passages and says what it reached."""
    class Slow:
        calls = []

        def rerank(self, query, documents, batch_size=64):
            assert len(documents) == 1, "one passage at a time"
            self.calls.append(documents[0])
            if len(self.calls) == 2:
                monkeypatch.setattr(retrieval, "RERANK_SECONDS", -1.0)
                clock.update(now=clock["now"] + 1000)
            yield float(len(self.calls))

    clock = {"now": 100.0}
    monkeypatch.setattr(retrieval.time, "monotonic", lambda: clock["now"])
    reranker = retrieval.Reranker("bounded-control")
    reranker._get = lambda: Slow()
    assert reranker.scores("q", ["first", "second", "third"]) == [1.0, 2.0]
    assert reranker._scoring.acquire(blocking=False), "the turn is given back"
    reranker._scoring.release()

    class Partial:
        unavailable = None
        score_kind = "logit"

        def scores(self, query, texts):
            return [1.0, 2.0][: len(texts)]

    core = Retrieval(app.store, reranker=Partial(), mode="hybrid")
    for name in ("alpha", "beta", "gamma"):
        core.index(Document("source", name, "1", name, (Chunk("text", f"{name} momentum reversal", {"section": "s1", "offset": 0}),)))
    found = core.search(("source",), "momentum reversal")
    assert found["paths"]["rerank"].startswith("partial (2 of 3") and found["degraded"] is False
    assert len(found["matches"]) == 3 and found["matches"][0]["score"] == 2.0, "what was scored leads, and nothing is dropped"


@pytest.mark.parametrize("query", [False, True])
def test_embedding_bounds_padded_attention_without_losing_text_task_or_order(query):
    from types import SimpleNamespace

    texts = [f"Synthetic full source {i}: " + "long unmodified evidence " * (2000 if i == 17 else 2) for i in range(64)]
    seen = []

    class Port:
        model = SimpleNamespace(tokenizer=SimpleNamespace(truncation={"max_length": 8194}))

        def run(self, task, items, batch_size=256):
            effective = min(len(items), batch_size)
            # A single model-native long input is unavoidable; padding many such slots is the port's allocation.
            assert effective == 1 or effective * 8194**2 <= 64 * 512**2, "oversized padded-attention batch"
            seen.append((task, list(items), batch_size))
            return [np.array([i + 1, 1], dtype=np.float32) for i in range(len(items))]

        def query_embed(self, items, **kwargs):
            return self.run("query", items, **kwargs)

        def passage_embed(self, items, **kwargs):
            return self.run("passage", items, **kwargs)

    embedder = retrieval.Embedder("synthetic-boundary", query_prefix="query: ", passage_prefix="passage: ")
    embedder._get = lambda: Port()
    vectors = embedder.embed(texts, query=query)
    prefix = "query: " if query else "passage: "
    assert seen == [("query" if query else "passage", [prefix + text for text in texts], 1)]
    assert vectors.shape == (len(texts), 2)
    assert np.allclose(np.linalg.norm(vectors, axis=1), 1)
    assert np.all(np.diff(vectors[:, 0]) > 0), "normalization preserves the ordered fixture outputs"


@pytest.mark.parametrize("window", [128, 512])
def test_short_window_embedding_keeps_the_existing_64_item_matrix_batch(window):
    from types import SimpleNamespace

    seen = []

    class Port:
        model = SimpleNamespace(tokenizer=SimpleNamespace(truncation={"max_length": window}))

        def passage_embed(self, items, batch_size=256):
            seen.append(min(len(items), batch_size))
            return [np.array([1, 1], dtype=np.float32) for _ in items]

    embedder = retrieval.Embedder("synthetic-short-window")
    embedder._get = lambda: Port()
    assert embedder.embed(["synthetic unchanged source"] * 64, query=False).shape == (64, 2)
    assert seen == [64], "the completed matrix's actual short-window batch shape is retained"


def test_an_adopted_work_files_version_view_is_found_through_its_output_and_a_changed_view_is_not(app):
    """§203.1: an Output whose body is a read-only Work file version is searched by its text, which the file index does not
    walk; bytes that no longer match the version's sha are not read."""
    import hashlib

    from raqs.outputs import OutputAdapter, OutputSpec

    text = "# Cost check\n\nStamp duty was 5 bps on sells until August 2023 and 2.5 bps after it.\n"
    sha = hashlib.sha256(text.encode()).hexdigest()
    body = f".raqs-versions/{'a' * 64}/{sha}/cost-check.md"
    view = app.store.root / "workspace" / body
    view.parent.mkdir(parents=True)
    view.write_text(text, encoding="utf-8")
    app.outputs.sync("11", None, [OutputSpec(key="file:" + body, title="Cost check", summary="", body=body, body_digest=sha, at=100.0)])
    adapter = OutputAdapter(app.store)
    app.retrieval.refresh(adapter)
    found = app.retrieval.search(("output",), "stamp duty sells", limit=5)["matches"]
    assert found and found[0]["field"] == "text" and found[0]["locator"]["line"] == 1
    view.write_text(text.replace("2.5", "0.5"), encoding="utf-8")
    output = found[0]["locator"]["output"]
    assert [chunk.field for chunk in adapter.document(output).chunks] == ["title", "summary"], "changed bytes are not indexed"


def test_chunk_filter_filters_candidates_before_lexical_dense_rerank_and_per_document_cap(app):
    """Pre-ranking chunk_filter removes unauthorized sections before lexical, dense, fusion, rerank, weak and PER_DOCUMENT."""
    chunks = [Chunk("title", "quantum alpha settlement title", {"section": "s1"})]
    for index in range(1, 9):
        chunks.append(Chunk("summary", f"Section {index}: " + "quantum alpha settlement " * 8, {"section": f"s{index}"}))
        chunks.append(Chunk("text", f"Unauthorized s{index}: " + "quantum alpha settlement " * 25, {"section": f"s{index}", "offset": index * 1000}))
    chunks.append(Chunk("summary", "Section 9 brief note.", {"section": "s9"}))
    chunks.append(Chunk("text", "Authorized s9 mentions quantum alpha settlement once in detail.", {"section": "s9", "offset": 9000}))
    doc = Document("source", "doc-1", "1", "quantum alpha settlement title", tuple(chunks))

    lexical = Retrieval(app.store, mode="lexical")
    lexical.index(doc)
    unfiltered = lexical.search(("source",), "quantum alpha settlement", allowed={"doc-1"}, limit=3)
    assert all(m["locator"]["section"] != "s9" for m in unfiltered["matches"]), "without chunk_filter, s1-s8 crowd out s9"

    def only_s9(d, field, loc, _len):
        return loc.get("section") == "s9"
    lex_filtered = lexical.search(("source",), "quantum alpha settlement", allowed={"doc-1"}, limit=3, chunk_filter=only_s9)
    assert lex_filtered["matches"] and lex_filtered["matches"][0]["locator"]["section"] == "s9"
    assert all(m["locator"]["section"] == "s9" for m in lex_filtered["matches"])
    assert lex_filtered["candidates"] == 2

    seen_by_reranker: list[str] = []

    class RecordingReranker:
        unavailable = None
        score_kind = "logit"

        def scores(self, query, texts):
            seen_by_reranker.extend(texts)
            return [2.0 - 0.1 * i for i in range(len(texts))]

    hybrid = Retrieval(app.store, embedder=Hashing(), reranker=RecordingReranker(), mode="hybrid")
    while hybrid.embed_pending():
        pass
    hyb_filtered = hybrid.search(("source",), "quantum alpha settlement", allowed={"doc-1"}, limit=3, chunk_filter=only_s9)
    assert hyb_filtered["paths"] == {"lexical": "ok", "dense": "ok", "rerank": "ok"}
    assert hyb_filtered["matches"] and hyb_filtered["matches"][0]["locator"]["section"] == "s9"
    assert all(m["locator"]["section"] == "s9" for m in hyb_filtered["matches"])
    assert hyb_filtered["candidates"] == 2
    assert seen_by_reranker and all("Unauthorized" not in text and "title" not in text for text in seen_by_reranker)


def test_resource_search_min_offset_searches_unread_tail_without_prefix_crowding(app, tmp_path):
    """Long single-page filings mention the topic in the prefix; min_offset keeps unread tail passages reachable."""
    prefix = (
        "Table of Contents and MD&A overview: Part II Item 2 share repurchase table remaining authorization Footnote 1 May 2025. " * 25
        + "General filing context and accounting notes. " * 1450
    )
    tail_hit_1 = "\n\nPart II Item 2 share repurchase table: 108,120 thousand shares purchased, $40,779 million remaining authorization.\n\n"
    tail_spacer = "Additional legal proceedings and risk factor commentary. " * 80
    tail_hit_2 = "\n\nFootnote (1) repurchase authorization: $110 billion program, $69.2 billion utilized, additional $100 billion announced May 1, 2025.\n"
    full_text = prefix + tail_hit_1 + tail_spacer + tail_hit_2
    assert len(prefix) > 60_000
    report = tmp_path / "filing-10q.txt"
    report.write_text(full_text, encoding="utf-8")
    ingest_report(app.store, report, simulated=True)
    [saved] = app.resources.list()
    bound = [{"resource_id": saved["id"], "revision": saved["revision"], "sections": []}]

    unfiltered = app.resources.search(
        "Part II Item 2 share repurchase table remaining authorization Footnote 1 May 2025",
        bound,
        limit=6,
    )
    assert len(unfiltered["matches"]) == 1, "default single-section dedup returns one passage"
    assert unfiltered["matches"][0]["offset"] < 60_000, "prefix mention wins without min_offset"

    tail = app.resources.search(
        "Part II Item 2 share repurchase table remaining authorization Footnote 1 May 2025",
        bound,
        limit=6,
        min_offset=58_000,
    )
    assert len(tail["matches"]) >= 2, "min_offset on a single resource returns multiple distinct unread tail passages"
    assert all(m["offset"] >= 58_000 for m in tail["matches"])
    assert any("40,779" in m["snippet"] or "108,120" in m["snippet"] or "110 billion" in m["snippet"] for m in tail["matches"])


def test_outline_parses_sec_and_cn_filing_headings_skips_toc_running_headers_and_nbsp_footnotes(app, tmp_path):
    """Deterministic filing outline: rejects NBSP `#` footnotes, drops repeated running headers and TOC prefix,
    anchors exact body offsets, and works for both SEC 10-Q/10-K and Chinese statutory reports."""
    sec_text = (
        "UNITED STATES\nSECURITIES AND EXCHANGE COMMISSION\nFORM 10-Q\n"
        "For the quarterly period ended September 30, 2026\n"
        "Commission File Number: 001-99999\n"
        "EXAMPLE TECH CORP.\n(Exact name of registrant as specified in its charter)\n\n"
        "Table of Contents\n"
        "Part I. Financial Information\n"
        "Part II. Other Information\n\n"
        "PART I\nItem 1\n"
        "Part I. Financial Information\n"
        "Item 1. Financial Statements\n"
        "Balance sheet details.\n"
        "PART I\nItem 1\n"
        "PART I\nItem 1\n"
        "Item 2. Management's Discussion and Analysis\n"
        "Revenue grew 15%.\n"
        "Part II. Other Information\n"
        "Item 2. Unregistered Sales of Equity Securities and Use of Proceeds\n"
        "Issuer Purchases of Equity Securities\nNone.\n"
        "Item 5. Other Information\n"
        "Rule 10b5-1 trading plan adopted.\n"
        "#\xa0In accordance with Item 601(b)(32)(ii) of Regulation S-K, this certification is furnished.\n"
    )
    sec_file = tmp_path / "10-Q.txt"
    sec_file.write_text(sec_text, encoding="utf-8")
    ingest_report(app.store, sec_file)
    sec_res = next(item for item in app.resources.list() if item["title"] == "10-Q.txt")
    outline = app.resources.outline(sec_res["id"])
    assert outline["resource"]["outline"]["source"] == "filing_headings"
    titles = [node["title"] for node in outline["nodes"]]
    assert titles == [
        "Front matter",
        "Part I. Financial Information",
        "Item 1. Financial Statements",
        "Item 2. Management's Discussion and Analysis",
        "Part II. Other Information",
        "Item 2. Unregistered Sales of Equity Securities and Use of Proceeds",
        "Item 5. Other Information",
    ]
    # Body anchoring must point to the body Part I (after Table of Contents), never the TOC stub.
    part1 = next(node for node in outline["nodes"] if node["title"] == "Part I. Financial Information")
    part1_text = app.resources.read(sec_res["id"], sec_res["revision"], part1["id"])["text"]
    assert "Table of Contents" not in part1_text and "Balance sheet details." in part1_text
    # Document label enriches generic title with statutory registrant and period.
    doc = app.resources.retrieval_document(sec_res["id"], sec_res["revision"])
    assert "EXAMPLE TECH CORP." in doc.title and "FORM 10-Q" in doc.title and "September 30, 2026" in doc.title

    cn_text = (
        "示例股份有限公司2025年年度报告\n"
        "第一节 重要提示\n目录页占位。\n第二节 公司简介\n目录页占位。\n\n"
        "第一节 重要提示\n本公司董事会保证本报告内容真实准确完整。\n"
        "第二节 公司简介\n股票简称：示例科技。\n"
        "第三节 管理层讨论与分析\n报告期内公司营业收入增长20%。\n"
    )
    cn_file = tmp_path / "annual.txt"
    cn_file.write_text(cn_text, encoding="utf-8")
    ingest_report(app.store, cn_file)
    cn_res = next(item for item in app.resources.list() if item["title"] == "annual.txt")
    cn_outline = app.resources.outline(cn_res["id"])
    assert cn_outline["resource"]["outline"]["source"] == "filing_headings"
    assert [node["title"] for node in cn_outline["nodes"]] == ["Front matter", "第一节 重要提示", "第二节 公司简介", "第三节 管理层讨论与分析"]
    sec1 = next(node for node in cn_outline["nodes"] if node["title"] == "第一节 重要提示")
    assert "真实准确完整" in app.resources.read(cn_res["id"], cn_res["revision"], sec1["id"])["text"]


def test_semantic_text_compacts_sparse_tables_preserves_verbatim_offsets_and_gates_doc_context(app, tmp_path):
    """Semantic input compacts noisy HTML table whitespace and adds non-redundant context without mutating
    Chunk.text or citation offsets; restricted section search hides doc_context from the reranker."""
    sparse_table = (
        "ITEM 2. UNREGISTERED SALES OF EQUITY SECURITIES\n\n"
        "Period\n\n\t\n\n\xa0\n\n\t\n\n\xa0\n\nShares\n\n\t\n\n\xa0\n\nPrice\n\n\t\n\n\xa0\n\n"
        "July 2026\n\n\t\n\n\xa0\n\n2,921,818\n\n\t\n\n\xa0\n\n$393.77\n"
    )
    compacted = retrieval.semantic_text(
        sparse_table,
        context="ITEM 2. UNREGISTERED SALES OF EQUITY SECURITIES",
        doc_context="MICROSOFT CORPORATION — FORM 10-Q",
    )
    assert compacted.startswith("[MICROSOFT CORPORATION — FORM 10-Q]\nITEM 2. UNREGISTERED SALES OF EQUITY SECURITIES\n")
    assert compacted.count("ITEM 2. UNREGISTERED SALES OF EQUITY SECURITIES") == 1, "passage #1 heading is not duplicated"
    assert "\xa0" not in compacted and "\t" not in compacted and "\n\n" not in compacted

    seen_rerank: list[str] = []

    class RecordingReranker:
        unavailable = None
        score_kind = "logit"

        def scores(self, query, texts):
            seen_rerank.extend(texts)
            return [1.5 - 0.1 * i for i in range(len(texts))]

    doc = tmp_path / "confidential-entity-report.md"
    doc.write_text("# Alpha Section\nIntro.\n# Beta Section\nTarget fact inside authorized beta.\n", encoding="utf-8")
    ingest_report(app.store, doc)
    [saved] = app.resources.list()
    core = Retrieval(app.store, embedder=Hashing(), reranker=RecordingReranker(), mode="hybrid")

    # Unrestricted search passes doc_context to reranker and embeds missing candidates on demand (no 15s cold blind spot!).
    whole = app.resources.search(
        "target fact authorized beta",
        [{"resource_id": saved["id"], "revision": saved["revision"], "sections": []}],
        retrieval=core,
    )
    assert "dense ok" in whole["index"] and "rerank ok" in whole["index"], whole["index"]
    assert any("confidential-entity-report.md" in item for item in seen_rerank)

    # Restricted section search must strip doc_context from reranker inputs.
    seen_rerank.clear()
    restricted = app.resources.search(
        "target fact authorized beta",
        [{"resource_id": saved["id"], "revision": saved["revision"], "sections": ["n2"]}],
        retrieval=core,
    )
    assert restricted["matches"] and restricted["matches"][0]["section"] == "n2"
    assert seen_rerank and all("confidential-entity-report.md" not in item for item in seen_rerank)
    # Stored verbatim text in retrieval_chunks remains untouched.
    raw_row = app.store.db.execute("SELECT text FROM retrieval_chunks WHERE field='text' AND text LIKE '%Target fact%'").fetchone()
    assert raw_row is not None and raw_row["text"].startswith("Beta Section\nTarget fact inside authorized beta.")


def test_on_demand_embedding_respects_limit_compute_slots_and_raw_search_default(app):
    """embed_missing eliminates cold-vector blind spots for bounded fresh snapshots, yields to active numerical
    compute slots (§112), skips oversized pending sets, and never changes raw Retrieval.search default (embed_missing=0)."""
    from raqs import process as processes

    core = Retrieval(app.store, embedder=Hashing(), mode="hybrid")
    core.index(Document("source", "fresh-1", "1", "Fresh", (Chunk("text", "alpha beta gamma", {"section": "s1", "offset": 0}),)))

    # Default embed_missing=0 keeps §84 explicit degraded behavior.
    raw = core.search(("source",), "alpha beta")
    assert raw["degraded"] and "no usable vectors" in raw["paths"]["dense"]

    # Active numerical compute slot blocks synchronous on-demand embedding (§112).
    with processes.compute_slot(lambda: False):
        yielded = core.search(("source",), "alpha beta", embed_missing=16)
        assert yielded["degraded"] and "no usable vectors" in yielded["paths"]["dense"]

    # Exceeding limit skips synchronous embedding instead of stalling.
    core.index(Document("source", "fresh-2", "1", "Fresh 2", (Chunk("text", "alpha delta epsilon", {"section": "s1", "offset": 0}),)))
    skipped = core.search(("source",), "alpha", embed_missing=1)
    assert skipped["degraded"] and "no usable vectors" in skipped["paths"]["dense"]

    # Within limit and idle compute slots: embeds synchronously and returns dense ok on the very first call.
    ready = core.search(("source",), "alpha beta", embed_missing=16)
    assert not ready["degraded"] and ready["paths"]["dense"] == "ok"


def test_restricted_search_isolates_cover_page_doc_context_from_dense_vectors_and_rerank(app, tmp_path):
    """Counterexample for restricted dense+rerank isolation: cover-page derived doc_context (outside authorized
    sections) must never enter dense embedding inputs, dense vectors/ranking, or reranker inputs under restricted
    section bindings, while remaining active for unrestricted search; ensure_tables also backfills legacy pure_sha."""
    body = (
        "Part I. Financial Information\n"
        "Item 1. Financial Statements\n"
        "Condensed balance sheet figures.\n"
        "Item 2. Management's Discussion and Analysis\n"
        "Operating cash flow rose steadily due to cloud subscriptions.\n"
        "Part II. Other Information\n"
        "Item 5. Other Information\n"
        "No Rule 10b5-1 trading arrangements were adopted during the quarter.\n"
    )
    cover_a = (
        "UNITED STATES SECURITIES AND EXCHANGE COMMISSION\n"
        "FORM 10-Q\n"
        "For the quarterly period ended September 30, 2026\n"
        "COVER_SECRET_ENTITY_XYZ CORP.\n"
        "(Exact name of registrant as specified in its charter)\n\n"
    )
    cover_b = (
        "UNITED STATES SECURITIES AND EXCHANGE COMMISSION\n"
        "FORM 10-Q\n"
        "For the quarterly period ended September 30, 2026\n"
        "ALT_UNRELATED_ISSUER_999 INC.\n"
        "(Exact name of registrant as specified in its charter)\n\n"
    )
    file_a = tmp_path / "10-Q-secret-a.txt"
    file_b = tmp_path / "10-Q-alt-b.txt"
    file_a.write_text(cover_a + body, encoding="utf-8")
    file_b.write_text(cover_b + body, encoding="utf-8")
    ingest_report(app.store, file_a)
    ingest_report(app.store, file_b)
    res_a = next(item for item in app.resources.list() if item["title"] == "10-Q-secret-a.txt")
    res_b = next(item for item in app.resources.list() if item["title"] == "10-Q-alt-b.txt")

    outline_a = app.resources.outline(res_a["id"])
    outline_b = app.resources.outline(res_b["id"])
    item2_a = next(n["id"] for n in outline_a["nodes"] if n["title"].startswith("Item 2."))
    item5_a = next(n["id"] for n in outline_a["nodes"] if n["title"].startswith("Item 5."))
    item2_b = next(n["id"] for n in outline_b["nodes"] if n["title"].startswith("Item 2."))
    item5_b = next(n["id"] for n in outline_b["nodes"] if n["title"].startswith("Item 5."))

    class RecordingEmbedder(Hashing):
        def __init__(self):
            super().__init__()
            self.passage_inputs: list[str] = []

        def embed(self, texts, *, query: bool):
            if not query:
                self.passage_inputs.extend(texts)
            return super().embed(texts, query=query)

    seen_rerank: list[str] = []

    class RecordingReranker:
        unavailable = None
        score_kind = "logit"

        def scores(self, query, texts):
            seen_rerank.extend(texts)
            return [1.0 - 0.01 * i for i in range(len(texts))]

    embedder = RecordingEmbedder()
    reranker = RecordingReranker()
    core = Retrieval(app.store, embedder=embedder, reranker=reranker, mode="hybrid")

    # 1. Unrestricted search: doc_context IS active and distinguishes COVER_SECRET_ENTITY_XYZ.
    unrestricted = app.resources.search(
        "COVER_SECRET_ENTITY_XYZ cloud subscriptions",
        [
            {"resource_id": res_a["id"], "revision": res_a["revision"], "sections": []},
            {"resource_id": res_b["id"], "revision": res_b["revision"], "sections": []},
        ],
        retrieval=core,
    )
    assert "dense ok" in unrestricted["index"] and "rerank ok" in unrestricted["index"]
    assert any("COVER_SECRET_ENTITY_XYZ" in text for text in embedder.passage_inputs)
    assert any("COVER_SECRET_ENTITY_XYZ" in text for text in seen_rerank)

    # Body chunks must store distinct sha (with doc_context) and identical pure_sha (without doc_context) across A and B.
    pair_rows = app.store.db.execute(
        "SELECT doc, sha, pure_sha FROM retrieval_chunks WHERE field='text' AND text LIKE '%Operating cash flow rose steadily%'"
    ).fetchall()
    assert len(pair_rows) == 2
    assert pair_rows[0]["sha"] != pair_rows[1]["sha"], "unrestricted sha reflects each doc's cover-page doc_context"
    assert pair_rows[0]["pure_sha"] == pair_rows[1]["pure_sha"], "restricted pure_sha must be cover-page invariant"
    assert pair_rows[0]["sha"] != pair_rows[0]["pure_sha"]

    # 2. Restricted section search (Item 2 + Item 5 only; cover page n1 unauthorized):
    #    neither dense embedding inputs nor reranker inputs may see cover-page sentinel or filename.
    embedder.passage_inputs.clear()
    seen_rerank.clear()
    restricted_a = app.resources.search(
        "COVER_SECRET_ENTITY_XYZ cloud subscriptions",
        [{"resource_id": res_a["id"], "revision": res_a["revision"], "sections": [item2_a, item5_a]}],
        retrieval=core,
    )
    assert "dense ok" in restricted_a["index"] and "rerank ok" in restricted_a["index"]
    assert embedder.passage_inputs, "restricted search must embed pure_sha vectors on demand"
    for forbidden in ("COVER_SECRET_ENTITY_XYZ", "ALT_UNRELATED_ISSUER_999", "10-Q-secret-a.txt", "10-Q-alt-b.txt"):
        assert all(forbidden not in item for item in embedder.passage_inputs), f"dense leaked {forbidden}"
        assert all(forbidden not in item for item in seen_rerank), f"rerank leaked {forbidden}"

    # 3. Direct dense-only check (no reranker): mutating cover page produces bit-for-bit identical dense order & scores.
    dense_only = Retrieval(app.store, embedder=embedder, reranker=None, mode="hybrid")
    r_a = app.resources.search(
        "COVER_SECRET_ENTITY_XYZ",
        [{"resource_id": res_a["id"], "revision": res_a["revision"], "sections": [item2_a, item5_a]}],
        retrieval=dense_only,
    )
    r_b = app.resources.search(
        "COVER_SECRET_ENTITY_XYZ",
        [{"resource_id": res_b["id"], "revision": res_b["revision"], "sections": [item2_b, item5_b]}],
        retrieval=dense_only,
    )
    assert [(m["section"], m["score"], m["snippet"]) for m in r_a["matches"]] == [
        (m["section"], m["score"], m["snippet"]) for m in r_b["matches"]
    ], "cover-page mutation must have zero effect on restricted dense retrieval"

    # 4. Online migration backfill: clearing pure_sha and calling ensure_tables restores exact pure_sha for every row.
    expected_pure = {
        row["rowid"]: row["pure_sha"]
        for row in app.store.db.execute("SELECT rowid, pure_sha FROM retrieval_chunks")
    }
    app.store.db.execute("UPDATE retrieval_chunks SET pure_sha=''")
    app.store.db.commit()
    retrieval.ensure_tables(app.store.db)
    restored = {
        row["rowid"]: row["pure_sha"]
        for row in app.store.db.execute("SELECT rowid, pure_sha FROM retrieval_chunks")
    }
    assert restored == expected_pure


def test_p0_raqs_05_listwise_reranker_unknown_confidence_and_cjk_fts5_trigrams_without_full_scan(app):
    """P0-RAQS-05 + §84 truthful score semantics:
    1. Uncalibrated listwise cosine rerankers surface explicit top-level `confidence == "unknown"` alongside
       `paths["confidence"]` while intentionally omitting `weak` (lexical overlap cannot calibrate a semantic score),
       and non-reranked lexical searches still flag `weak: True` on partial term overlap.
    2. 3+ character CJK queries use SQLite's native FTS5 trigram index directly without executing a Python full-table
       chunk scan, while 2-char CJK and short Latin queries keep exact lexical recall."""

    class CosineReranker:
        model = "test-cosine-listwise"
        score_kind = "listwise_cosine_uncalibrated"
        unavailable = None

        def scores(self, _query, texts):
            return [0.95 for _ in texts]

    core = Retrieval(app.store, embedder=Hashing(), reranker=CosineReranker(), mode="hybrid")
    for document in documents():
        core.index(document)
    while core.embed_pending():
        pass

    # 1. Uncalibrated listwise cosine reranker emits explicit top-level `confidence: "unknown"` and omits `weak` (§84).
    off_topic = core.search(("source",), "crypto momentum")
    assert "confidence" in off_topic["paths"] and off_topic.get("confidence") == "unknown"
    assert off_topic["matches"] and "weak" not in off_topic

    # Lexical-only / non-reranked path still flags `weak: True` when top match covers <= 50% of query terms.
    lex = Retrieval(app.store, mode="lexical")
    off_topic_lex = lex.search(("source",), "crypto momentum")
    assert off_topic_lex["matches"] and off_topic_lex.get("weak") is True and "confidence" not in off_topic_lex
    on_topic_lex = lex.search(("source",), "post-earnings announcement drift")
    assert on_topic_lex["matches"] and "weak" not in on_topic_lex

    # 2. Trace SQL executed during a 3+ char CJK query: FTS5 trigram MATCH must handle it with ZERO Python chunk scan!
    executed_sql: list[str] = []
    app.store.db.set_trace_callback(executed_sql.append)
    try:
        cjk_result = core.search(("source",), "低波动股票在牛市中表现如何")
    finally:
        app.store.db.set_trace_callback(None)
    assert cjk_result["matches"] and cjk_result["matches"][0]["doc"] == "lowvol"
    assert any("retrieval_fts MATCH" in sql for sql in executed_sql), "3+ char CJK query must hit native FTS5 trigram index"
    assert not any("SELECT rowid, field, text FROM retrieval_chunks WHERE rowid IN" in sql for sql in executed_sql), (
        "3+ char CJK query with FTS5 hits must NOT execute full-table Python chunk scan"
    )

    # 3. 2-char CJK run and short Latin word (<3 chars) still match cleanly via indexed bigrams / short-token query.
    short_res = core.search(("source",), "动量")
    assert short_res["matches"], "2-char CJK query still returns relevant matches"


def test_ra_v3_04_cjk_compound_and_mixed_queries_indexed_bigrams_without_full_scan(app):
    """RA-V3-04: compound CJK ('动量风险') and mixed CJK+Latin ('动量风险 Alpha') recall cleanly via indexed
    retrieval_cjk_bigrams + RRF even when FTS5 hits distractors, with zero full-table Python chunk scan and clean backfill."""
    core = Retrieval(app.store, mode="lexical")
    core.index(
        Document(
            "source",
            "risk",
            "1",
            "动量风险管理",
            (Chunk("text", "动量策略的风险管理与交易费用调整", {"section": 0}),),
        )
    )
    core.index(
        Document(
            "source",
            "eng",
            "1",
            "Alpha",
            (Chunk("text", "Alpha report", {"section": 0}),),
        )
    )
    before = [m["doc"] for m in core.search(("source",), "动量风险")["matches"]]
    assert "risk" in before

    # Add a trigram distractor ("能量风险") that matches FTS5 trigram "量风险" while NOT containing "动量"!
    core.index(
        Document(
            "source",
            "noise",
            "1",
            "能量风险框架",
            (Chunk("text", "能量风险控制框架，与动量无关", {"section": 0}),),
        )
    )
    executed_sql: list[str] = []
    app.store.db.set_trace_callback(executed_sql.append)
    try:
        after = [m["doc"] for m in core.search(("source",), "动量风险")["matches"]]
        mixed = [m["doc"] for m in core.search(("source",), "动量风险 Alpha")["matches"]]
        two_char = [m["doc"] for m in core.search(("source",), "动量")["matches"]]
    finally:
        app.store.db.set_trace_callback(None)

    assert "risk" in after, f"compound CJK query must recall 'risk' despite distractor: {after}"
    assert "risk" in mixed, f"mixed CJK+Latin query must recall 'risk' despite FTS5 Latin hit: {mixed}"
    assert "risk" in two_char, f"2-char CJK query must recall 'risk': {two_char}"
    assert any("retrieval_cjk_bigrams" in sql for sql in executed_sql), "must query indexed retrieval_cjk_bigrams"
    assert not any("SELECT rowid, field, text FROM retrieval_chunks WHERE rowid IN" in sql for sql in executed_sql), (
        "indexed CJK bigram lookup must NEVER fall back to Python full-table chunk scan"
    )

    # Migration backfill verification: wipe retrieval_cjk_bigrams + meta marker and re-run ensure_tables()
    with app.store.transaction():
        app.store.db.execute("DELETE FROM retrieval_cjk_bigrams")
        app.store.db.execute("DELETE FROM retrieval_meta WHERE key='cjk_bigrams_v1'")
    retrieval.ensure_tables(app.store.db)
    backfilled = [m["doc"] for m in core.search(("source",), "动量风险")["matches"]]
    assert "risk" in backfilled, f"backfill must restore retrieval_cjk_bigrams recall: {backfilled}"


def test_cx_ra_17_short_term_boundary_consistency_matrix(app, tmp_path):
    """CX-RA-17: single authoritative word-boundary match helper across _lexical, search weak-check, and
    resources.search — eliminates price/IC and open/PE false positives while preserving alphanumeric boundaries,
    NFKC fullwidth, underscores, min_offset, section authorization, and uncalibrated reranker confidence:unknown."""
    from raqs.retrieval import match_query_terms

    # 1. Core 12-case matrix (IC vs price, PE vs open)
    for word, distractor in (("IC", "price"), ("PE", "open")):
        cases = [
            ("risk neutral", word, 0, None, []),
            ("risk neutral", f"risk {word}", 1, True, ["risk"]),
            (f"risk {distractor}", word, 0, None, []),
            (f"risk {distractor}", f"risk {word}", 1, True, ["risk"]),
            (f"risk {word}", word, 1, None, [word.lower()]),
            (f"risk {word}", f"risk {word}", 1, None, ["risk", word.lower()]),
        ]
        for idx, (body, query, exp_matches, exp_weak, exp_terms) in enumerate(cases):
            doc_dir = tmp_path / f"case-{word.lower()}-{idx}"
            doc_dir.mkdir(exist_ok=True)
            doc_path = doc_dir / "doc.md"
            doc_path.write_text(f"# Study\n{body}\n", encoding="utf-8")
            ingest_report(app.store, doc_path, simulated=True)
            source = next(s for s in app.resources.list() if s["title"] == "doc.md")
            bound = [{"resource_id": source["id"], "revision": source["revision"], "sections": []}]
            found = app.resources.search(query, bound)
            assert len(found["matches"]) == exp_matches, (body, query, found)
            assert found.get("weak") is exp_weak, (body, query, found)
            if exp_matches:
                assert found["matches"][0]["terms"] == exp_terms, (body, query, found)
                if exp_weak:
                    assert "weak" in (found.get("note") or "").lower()
            else:
                assert "resource_outline" in (found.get("note") or "")

    # 2. Alphanumeric boundaries, NFKC fullwidth, underscores, and min_offset inside "price"
    assert match_query_terms("risk ic2 2ic pe5 5pe price open", ["ic", "pe"], []) == []
    assert [t for t, _ in match_query_terms("risk ＩＣ and ＰＥ", ["ic", "pe"], [])] == ["ic", "pe"]
    assert [t for t, _ in match_query_terms("rank_ic and pe_ratio", ["ic", "pe"], [])] == ["ic", "pe"]
    # min_offset pointing to 'i' inside "price" (floor=2) MUST NOT hallucinate a word boundary!
    assert match_query_terms("price", ["ic"], [], floor=2) == []
    assert [t for t, _ in match_query_terms("price then IC", ["ic"], [], floor=2)] == ["ic"]

    # 3. Uncalibrated listwise reranker still emits confidence='unknown' and omits weak
    class ListwiseCosine:
        score_kind = "cosine"
        unavailable = None

        def scores(self, query, texts):
            return [0.2 for _ in texts]

    core = Retrieval(app.store, embedder=Hashing(), reranker=ListwiseCosine(), mode="hybrid")
    core.index(Document("source", "cx17-rerank", "1", "Rerank", (Chunk("text", "risk price only", {"section": 0}),)))
    while core.embed_pending():
        pass
    res = core.search(("source",), "risk IC", allowed={"cx17-rerank"})
    assert res.get("confidence") == "unknown"
    assert "weak" not in res


def test_raqs_search_0757_unicode_offset_and_min_offset_pagination(app, tmp_path):
    """Exact raw character coordinates and non-rehitting min_offset pagination across Unicode NFKC/casefold changes."""
    from raqs.data import ingest_report

    cases = [
        ("季度Ⅲ 指数 ", "IC"),
        ("PDF ﬁlter ﬂow ", "IC"),
        ("面积 100㎡ 指标 ", "IC"),
        ("cafe\u0301 金融股 ", "IC"),
        ("ｅ\u0301 金融股 ", "IC"),
        ("金融股Ⅲ " * 70, "IC"),
        ("季度Ⅲ 指数 ", "手续费"),
    ]
    for idx, (prefix, needle) in enumerate(cases):
        doc_dir = tmp_path / f"u0757-{idx}"
        doc_dir.mkdir(exist_ok=True)
        fname = f"u0757-case-{idx}.md"
        doc_path = doc_dir / fname
        doc_path.write_text(f"{prefix}{needle} 尾部说明\n", encoding="utf-8")
        ingest_report(app.store, doc_path, simulated=True)
        source = next(s for s in app.resources.list() if s["title"] == fname)
        bound = [{"resource_id": source["id"], "revision": source["revision"], "sections": []}]
        found = app.resources.search(needle, bound)
        assert len(found["matches"]) == 1, (prefix, needle, found)
        hit = found["matches"][0]
        assert needle in hit["snippet"], (prefix, needle, hit)
        section = app.resources.read(source["id"], source["revision"], section=hit["section"], offset=0, limit=2000)["text"]
        at = hit["offset"]
        assert section[at : at + len(needle)] == needle, (prefix, needle, at, section[max(0, at - 5) : at + 10])
        # Pagination strictly past the unique match MUST NOT re-hit the same chunk
        after = app.resources.search(needle, bound, min_offset=at + len(needle))
        assert after["matches"] == [], (prefix, needle, at, after)


def test_mca_rb2_01_nfkc_contraction_offset_and_pagination(app, tmp_path):
    """NFKC contractions (halfwidth katakana voicing marks etc.) keep exact monotone coordinates and pagination."""
    from raqs.data import ingest_report
    from raqs.retrieval import match_query_terms, normalise_with_map

    sample = "ｶﾞﾊﾟIC テスト"
    folded, f2r, r2f = normalise_with_map(sample)
    assert len(f2r) == len(folded) + 1 and f2r[-1] == len(sample)
    assert len(r2f) == len(sample) + 1 and r2f[-1] == len(folded)
    assert all(0 <= f2r[i] <= f2r[i + 1] <= len(sample) for i in range(len(folded)))
    assert all(0 <= r2f[i] <= r2f[i + 1] <= len(folded) for i in range(len(sample)))
    assert match_query_terms(sample, ["ic"], [], floor=0) == [("ic", 4)]
    assert match_query_terms(sample, ["ic"], [], floor=4) == [("ic", 4)]
    assert match_query_terms(sample, ["ic"], [], floor=5) == []

    # End-to-end resources.search + min_offset pagination across dense halfwidth katakana contractions
    dense = "ｶﾞｷﾞｸﾞｹﾞｺﾞﾊﾟﾋﾟﾌﾟﾍﾟﾎﾟ IC テスト ｶﾞﾊﾟ IC 終了"
    doc_dir = tmp_path / "mca-rb2-01"
    doc_dir.mkdir(exist_ok=True)
    doc_path = doc_dir / "katakana.md"
    doc_path.write_text(dense + "\n", encoding="utf-8")
    ingest_report(app.store, doc_path, simulated=True)
    source = next(s for s in app.resources.list() if s["title"] == "katakana.md")
    bound = [{"resource_id": source["id"], "revision": source["revision"], "sections": []}]
    first = app.resources.search("IC", bound)
    assert len(first["matches"]) == 1
    at1 = first["matches"][0]["offset"]
    sec = app.resources.read(source["id"], source["revision"], section=first["matches"][0]["section"], offset=0, limit=2000)["text"]
    assert sec[at1 : at1 + 2] == "IC"
    second = app.resources.search("IC", bound, min_offset=at1 + 2)
    assert len(second["matches"]) == 1
    at2 = second["matches"][0]["offset"]
    assert at2 > at1 and sec[at2 : at2 + 2] == "IC"
    third = app.resources.search("IC", bound, min_offset=at2 + 2)
    assert third["matches"] == []

"""The resource library: a deterministic section tree over extracted pages, page-exact citations across sections,
search that finds two-character terms, and summaries that only help choose what to read."""

import pytest
from conftest import admit

from raqs.context import WorkspaceContext
from raqs.contracts import Refusal, ResourceSelection
from raqs.data import ingest_report


def call(app, name, arguments):
    return app.registry.call(name, arguments, WorkspaceContext(app.store, app.datasets, app.assets, app.registry, app))


def write_pdf(path):
    """A small report: a contents page with dot leaders and indentation, sections over pages, two captions."""
    import matplotlib

    matplotlib.use("Agg")
    matplotlib.rcParams["pdf.fonttype"] = 42
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages

    pages = [
        [(0.1, 0.9, 16, "Factor Combination Notes"), (0.1, 0.8, 14, "Contents"),
         (0.1, 0.74, 10, "Methods " + "." * 40 + " 2"), (0.15, 0.70, 10, "Equal weight " + "." * 34 + " 2"),
         (0.15, 0.66, 10, "IC weighting " + "." * 34 + " 3"), (0.1, 0.62, 10, "Results " + "." * 40 + " 4")],
        [(0.1, 0.9, 16, "Methods"), (0.1, 0.84, 10, "We combine signals."), (0.1, 0.78, 13, "Equal weight"),
         (0.1, 0.72, 10, "Each factor gets the same weight."), (0.1, 0.6, 10, "Figure 1: Weights by method")],
        [(0.1, 0.9, 13, "IC weighting"), (0.1, 0.84, 10, "Weights follow trailing IC over 12 months.")],
        [(0.1, 0.9, 16, "Results"), (0.1, 0.84, 10, "Momentum IC is 0.03 on average."), (0.1, 0.7, 10, "Table 2: Rank IC by universe")],
    ]
    with PdfPages(path) as pdf:
        for items in pages:
            figure = plt.figure(figsize=(8.27, 11.69))
            for x, y, size, text in items:
                figure.text(x, y, text, fontsize=size)
            pdf.savefig(figure)
            plt.close(figure)
    return path


@pytest.fixture
def report(app, tmp_path):
    ingest_report(app.store, write_pdf(tmp_path / "notes.pdf"))
    return app.resources.list()[0]


def test_a_contents_page_becomes_a_section_tree_with_page_spans_and_a_figure_index(app, report):
    outline = call(app, "resource.outline", {"resource_id": report["id"]})
    assert report["outline"]["source"] == "contents"
    tree = [(node["id"], node["title"], node["level"], node["parent"], node["pages"]) for node in outline["nodes"]]
    assert tree == [
        ("n1", "Front matter", 1, None, [1, 2]),
        ("n2", "Methods", 1, None, [2, 4]),
        ("n3", "Equal weight", 2, "n2", [2, 3]),
        ("n4", "IC weighting", 2, "n2", [3, 4]),
        ("n5", "Results", 1, None, [4, 4]),
    ]
    assert [(figure["title"], figure["page"]) for figure in outline["figures"]] == [
        ("Figure 1: Weights by method", 2),
        # The kerned capital pypdf splits off ("T able") is shown whole (§75).
        ("Table 2: Rank IC by universe", 4),
    ]
    assert all(node["summary"] is None for node in outline["nodes"])


def test_a_section_across_pages_reads_and_cites_each_page_range(app, report):
    methods = call(app, "resource.read", {"resource_id": report["id"], "section": "n2"})
    assert methods["text"].startswith("Methods") and "Weights follow trailing IC" in methods["text"]
    assert "Results" not in methods["text"]
    cited = methods["evidence_ref"].split(":", 1)[1].split("+")
    assert [part.split("[")[0] for part in cited] == ["p2", "p3"]
    table = call(app, "resource.read", {"resource_id": report["id"], "section": "f2"})
    assert table["text"].startswith("T able 2") and table["pages"] == [4, 4]
    with pytest.raises(Refusal, match="resource_section"):
        call(app, "resource.read", {"resource_id": report["id"], "section": "n99"})
    # A garbled version is refused with the versions there are (C1 r52, finding 132).
    current = app.resources.describe(report["id"])["revision"]
    with pytest.raises(Refusal, match=rf"has no version 0000; its versions are {current} \(current\)\. Leave the version out"):
        app.resources.describe(report["id"], "0000")


def test_a_study_bound_to_one_section_cites_inside_it_only(app, report, research_request):
    request = research_request.model_copy(
        update={"resources": (ResourceSelection(resource_id=report["id"], revision=report["revision"], sections=("n3",)),)}
    )
    study = admit(app, request)
    context = study.context()
    inside = app.resources.read(report["id"], report["revision"], "n3")["evidence_ref"]
    assert "Each factor gets the same weight." in context.evidence(inside)["text"]
    outside = app.resources.read(report["id"], report["revision"], "n5")["evidence_ref"]
    with pytest.raises(Refusal, match="resource_grant"):
        context.evidence(outside)
    with pytest.raises(Refusal, match="resource_grant"):
        context.evidence(f"{report['ref']}:p2[0:9]+p4[0:7]")


def test_search_finds_two_character_terms_and_names_their_section(app, tmp_path, report):
    notes = tmp_path / "动量笔记.md"
    notes.write_text("# 动量因子\n过去二十日收益率越高，未来越可能延续。\n## 反转\n短期一周的反转效应在小盘股更强。\n", encoding="utf-8")
    ingest_report(app.store, notes)
    found = call(app, "resource.search", {"query": "动量"})
    assert found["matches"] and found["matches"][0]["section_title"] == "动量因子"
    reversal = call(app, "resource.search", {"query": "反转效应"})
    assert reversal["matches"][0]["section_title"] == "反转"
    ic = call(app, "resource.search", {"query": "IC"})
    assert {match["section_title"] for match in ic["matches"]} >= {"IC weighting", "Results"}
    with pytest.raises(Refusal, match="resource_query"):
        call(app, "resource.search", {"query": "动"})


def test_summaries_stay_pending_until_stored_and_survive_an_index_rebuild(app, report):
    pending = app.resources.pending_summaries()
    assert [item["section"] for item in pending] == ["n1", "n2", "n3", "n4", "n5"]
    methods = next(item for item in pending if item["section"] == "n2")
    assert "Subsections: Equal weight; IC weighting" in methods["text"]
    stored = app.resources.store_summaries(
        [{"text_sha": methods["text_sha"], "summary": "How signals are combined."}, {"text_sha": "0" * 64, "summary": "x"}],
        "test-model",
    )
    assert stored == {"stored": 1}
    app.store.db.execute("DELETE FROM resource_index")
    assert app.resources.upgrade() == 1
    outline = app.resources.outline(report["id"])
    assert next(node for node in outline["nodes"] if node["id"] == "n2")["summary"] == "How signals are combined."
    assert len(app.resources.pending_summaries()) == 4


def test_the_library_catalog_lists_the_newest_sources_with_their_first_summary(app, tmp_path, report):
    """Browsing comes before search (platform design §69): every source in reach, newest first, with the summary of its
    first section once one is written, and how many there are."""
    notes = tmp_path / "低波动笔记.md"
    notes.write_text("# 低波动异象\n过去六十日波动率最低的股票风险调整后收益更高。\n## 风险\n牛市中跑输。\n", encoding="utf-8")
    ingest_report(app.store, notes, simulated=True)
    listed = app.resources.catalog()
    assert listed["total"] == 2 and [item["title"] for item in listed["items"]] == ["低波动笔记.md", app.resources.describe(report["id"])["title"]], "newest first"
    newest = listed["items"][0]
    assert newest["simulated"] and newest["sections"] == 2 and "summary" not in newest, "no summary until one is written"
    first = next(item for item in app.resources.pending_summaries() if item["resource_id"] == newest["id"])
    app.resources.store_summaries([{"text_sha": first["text_sha"], "summary": "A simulated note on the low-volatility anomaly."}], "test-model")
    assert app.resources.catalog()["items"][0]["summary"] == "A simulated note on the low-volatility anomaly."
    assert app.resources.catalog(limit=1) == {"items": app.resources.catalog()["items"][:1], "total": 2}


def test_excluded_summary_inputs_do_not_take_the_bounded_pending_slots(app, report):
    pending = app.resources.pending_summaries()
    excluded = [item["text_sha"] for item in pending[:-1]]
    selected = app.resources.pending_summaries(1, exclude=excluded)
    assert [item["text_sha"] for item in selected] == [pending[-1]["text_sha"]]
    assert app.resources.pending_summaries() == pending, "exclusion is attempt state, not source deletion or completion"


def test_private_pending_lists_use_one_structured_request_contract(app, tmp_path, report):
    from fastapi.testclient import TestClient

    from raqs.service import create_service

    pending = app.resources.pending_summaries()
    with TestClient(create_service(tmp_path, app.settings)) as client:
        response = client.post("/v1/resources/summaries/pending", json={"limit": 1, "exclude": [x["text_sha"] for x in pending[:-1]]})
        assert response.status_code == 200
        assert response.json()["items"][0]["text_sha"] == pending[-1]["text_sha"]
        assert client.get("/v1/resources/summaries/pending").status_code == 405
        notes = client.post("/v1/resources/notes/pending", json={"limit": 4, "exclude": []})
        assert notes.status_code == 200


def test_summary_input_coverage_follows_catalog_outline_search_and_original_tail(app, tmp_path):
    text = "# Long source\n\n" + ("token😀 " * 1000) + "\nThe retained tail qualification remains in the original.\n"
    path = tmp_path / "long-navigation.md"
    path.write_text(text)
    ingest_report(app.store, path)
    resource = app.resources.catalog()["items"][0]
    pending = next(x for x in app.resources.pending_summaries() if x["resource_id"] == resource["id"])
    original = app.resources.read(resource["id"], resource["revision"], pending["section"], limit=12000)
    assert pending["total_chars"] == original["total_chars"] > len(pending["text"]) == 6000
    coverage = {"offset": 0, "provided_chars": 6000, "total_chars": pending["total_chars"], "truncated": True, "basis": "section_introduction_and_headings"}
    base = {"text_sha": pending["text_sha"], "summary": "A unique navigation marker."}
    app.resources.store_summaries([base], "controlled")
    legacy = app.resources.retrieval_version(resource["id"], resource["revision"])
    app.resources.store_summaries([{**base, "coverage": coverage}], "controlled")
    assert app.resources.retrieval_version(resource["id"], resource["revision"]) != legacy
    node = app.resources.outline(resource["id"])["nodes"][0]
    assert node["summary_coverage"] == coverage
    assert app.resources.catalog()["items"][0]["summary_coverage"] == coverage
    document = app.resources.retrieval_document(resource["id"], resource["revision"])
    assert next(x for x in document.chunks if x.field == "summary").locator["summary_coverage"] == coverage
    found = app.resources.search("unique navigation marker", [{"resource_id": resource["id"], "revision": resource["revision"], "sections": []}])
    assert any(x.get("summary_coverage") == coverage for x in found["matches"] if x["matched"] == "summary")
    assert "tail qualification" in original["text"]
    before = app.resources.outline(resource["id"])["nodes"][0]
    with pytest.raises(Refusal, match="summary_coverage"):
        app.resources.store_summaries([{**base, "coverage": {**coverage, "truncated": False}}], "controlled")
    assert app.resources.outline(resource["id"])["nodes"][0] == before


def test_replacement_navigation_text_invalidates_retrieval_without_changing_source(app, report):
    pending = app.resources.pending_summaries()[0]
    row = {"text_sha": pending["text_sha"], "summary": "First navigation marker."}
    app.resources.store_summaries([row], "controlled")
    first = app.resources.retrieval_version(report["id"], report["revision"])
    app.resources.store_summaries([{**row, "summary": "Replacement navigation marker."}], "controlled")
    assert app.resources.retrieval_version(report["id"], report["revision"]) != first
    note = app.resources.pending_notes()[0]
    app.resources.store_notes([{"note_key": note["note_key"], "note": "First figure note."}], "controlled")
    first_note = app.resources.retrieval_version(report["id"], report["revision"])
    app.resources.store_notes([{"note_key": note["note_key"], "note": "Replacement figure note."}], "controlled")
    assert app.resources.retrieval_version(report["id"], report["revision"]) != first_note


def test_old_summary_rows_keep_their_text_and_unknown_input_coverage(tmp_path):
    from raqs.resources import Resources
    from raqs.store import Store

    store = Store(tmp_path / "legacy")
    store.db.execute("CREATE TABLE resource_summaries(text_sha TEXT PRIMARY KEY,summary TEXT NOT NULL,model TEXT NOT NULL,created REAL NOT NULL)")
    store.db.execute("INSERT INTO resource_summaries VALUES(?,?,?,?)", ("a" * 64, "Retained legacy navigation.", "old", 1.0))
    store.db.commit()
    Resources(store)
    row = store.db.execute("SELECT * FROM resource_summaries").fetchone()
    assert row["summary"] == "Retained legacy navigation."
    assert row["coverage"] is None
    store.db.close()


def test_restricted_section_search_prevents_crowding_and_leaks_under_lexical_and_hybrid(app, tmp_path):
    """T1-04: high-frequency unauthorized sections (s1-s8) + matching title/summaries/figure-notes must not crowd out
    a low-frequency authorized section (s9) or leak into results, reranker inputs, or miss/weak section listings."""
    from test_retrieval import Hashing

    from raqs.retrieval import Retrieval

    parts = []
    for index in range(1, 9):
        parts.append(f"# Section {index}\n" + ("quantum alpha slippage " * 25) + f"in unauthorized section {index}.\n")
    parts.append("# Section 9\nCalm authorized analysis mentioning quantum alpha slippage once. Figure 2: authorized chart.\n")
    path = tmp_path / "quantum-alpha-slippage.md"
    path.write_text("\n".join(parts), encoding="utf-8")
    ingest_report(app.store, path)
    source = app.resources.list()[0]
    res_id, rev = source["id"], source["revision"]

    # Add summaries on all 9 sections (n1-n8 repeat the query heavily; n9 mentions another phrase).
    pending = app.resources.pending_summaries(limit=20)
    assert [item["section"] for item in pending] == [f"n{i}" for i in range(1, 10)]
    app.resources.store_summaries(
        [
            {
                "text_sha": item["text_sha"],
                "summary": (
                    "quantum alpha slippage repeated summary " * 5
                    if item["section"] != "n9"
                    else "Authorized closing section summary."
                ),
            }
            for item in pending
        ],
        "test-model",
    )

    # Add two figure rows + notes: f1 inside n1 (unauthorized), f2 inside n9 (authorized).
    n1_row = app.resources._section(res_id, rev, "n1")
    n9_row = app.resources._section(res_id, rev, "n9")
    app.store.db.execute(
        "INSERT OR REPLACE INTO resource_sections VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (res_id, rev, "f1", "figure", "Figure 1: unauthorized chart", 0, None, n1_row["page"], n1_row["start"] + 5, n1_row["page"], n1_row["start"] + 25, None),
    )
    app.store.db.execute(
        "INSERT OR REPLACE INTO resource_sections VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (res_id, rev, "f2", "figure", "Figure 2: authorized chart", 0, None, n9_row["page"], n9_row["start"] + 5, n9_row["page"], n9_row["start"] + 25, None),
    )
    app.store.db.execute("INSERT OR REPLACE INTO resource_note_targets VALUES(?,?,?,?)", (res_id, rev, "f1", "note-f1"))
    app.store.db.execute("INSERT OR REPLACE INTO resource_note_targets VALUES(?,?,?,?)", (res_id, rev, "f2", "note-f2"))
    app.store.db.commit()
    app.resources.store_notes(
        [
            {"note_key": "note-f1", "note": "quantum alpha slippage plotted-only-marker in unauthorized section 1"},
            {"note_key": "note-f2", "note": "plotted-only-marker inside authorized section 9"},
        ],
        "test-model",
    )

    whole_binding = [{"resource_id": res_id, "revision": rev, "sections": []}]
    s9_binding = [{"resource_id": res_id, "revision": rev, "sections": ["n9"]}]

    # Baseline check: without restriction, n1-n8 + title completely crowd out n9 from top 5.
    whole_lex = app.resources.search("quantum alpha slippage", whole_binding, limit=5, retrieval=Retrieval(app.store, mode="lexical"))
    assert whole_lex["matches"] and all(m["section"] != "n9" for m in whole_lex["matches"])

    # Lexical mode with n9 restriction: n9 ranks #1, zero leaks from n1-n8/title/f1.
    lex_core = Retrieval(app.store, mode="lexical")
    lex_s9 = app.resources.search("quantum alpha slippage", s9_binding, limit=5, retrieval=lex_core)
    assert lex_s9["matches"] and lex_s9["matches"][0]["section"] == "n9"
    assert all(m["section"] in {"n9", "f2"} and m["matched"] != "title" for m in lex_s9["matches"])

    # Hybrid mode (embedder + recording reranker) with n9 restriction: n9 ranks #1 and reranker sees zero unauthorized text.
    seen_texts: list[str] = []

    class RecordingReranker:
        unavailable = None
        score_kind = "logit"

        def scores(self, query, texts):
            seen_texts.extend(texts)
            return [2.5 - 0.1 * i for i in range(len(texts))]

    hyb_core = Retrieval(app.store, embedder=Hashing(), reranker=RecordingReranker(), mode="hybrid")
    app.resources.refresh_retrieval(hyb_core)
    while hyb_core.embed_pending():
        pass
    hyb_s9 = app.resources.search("quantum alpha slippage", s9_binding, limit=5, retrieval=hyb_core)
    assert hyb_s9["matches"] and hyb_s9["matches"][0]["section"] == "n9"
    assert all(m["section"] in {"n9", "f2"} and m["matched"] != "title" for m in hyb_s9["matches"])
    assert seen_texts and all("unauthorized" not in text.lower() and "quantum-alpha-slippage.md" not in text for text in seen_texts)

    # Figure note inside n9 passes while figure note inside n1 is excluded.
    fig_s9 = app.resources.search("plotted-only-marker", s9_binding, limit=5, retrieval=lex_core)
    assert [m["section"] for m in fig_s9["matches"]] == ["f2"] and fig_s9["matches"][0]["matched"] == "note"

    # Miss and weak match filter `sources[0]["sections"]` to authorized section count (1), keeping whole-doc count (9).
    miss_s9 = app.resources.search("nonexistent-xylophone-term", s9_binding, retrieval=lex_core)
    assert miss_s9["matches"] == [] and miss_s9["sources"][0]["sections"] == 1
    weak_s9 = app.resources.search("quantum xylophone", s9_binding, retrieval=lex_core)
    assert weak_s9.get("weak") is True and weak_s9["sources"][0]["sections"] == 1
    miss_whole = app.resources.search("nonexistent-xylophone-term", whole_binding, retrieval=lex_core)
    assert miss_whole["matches"] == [] and miss_whole["sources"][0]["sections"] == 9


def test_frozen_study_bindings_honor_ranges_multi_binding_union_and_read_ref_consistency(app, report, research_request, tmp_path):
    """T1-05: frozen Study resource_bindings with ranges -> search -> every match is readable by resource.read & read_ref;
    trailing boundary empty spans never leak; later index widening cannot widen frozen ranges; multi-binding union works."""
    from raqs.resources import bindings as study_bindings

    # 1. Single restricted section binding (n3 covers page 2 after Equal weight, with trailing p3[0:0] before n4).
    req = research_request.model_copy(
        update={"resources": (ResourceSelection(resource_id=report["id"], revision=report["revision"], sections=("n3",)),)}
    )
    study = admit(app, req)
    ctx = study.context()
    frozen = study_bindings(ctx)
    assert frozen and frozen[0].get("ranges"), "Study admission freezes exact page ranges"

    # Trailing empty boundary p3[0:0] on n3 must NOT leak n4 ("IC weighting") starting at p3 offset 0.
    leaked_n4 = app.resources.search("IC weighting", frozen)
    assert leaked_n4["matches"] == [] and leaked_n4["sources"][0]["sections"] == 1

    # Every search match in authorized n3 is readable by both resource.read and read_ref (via section and evidence_ref).
    found = app.resources.search("same weight", frozen)
    assert found["matches"] and all(m["section"] in {"n3", "f1"} for m in found["matches"])
    for match in found["matches"]:
        read = app.resources.read(match["resource_id"], match["revision"], match["section"])
        assert ctx.evidence(read["evidence_ref"])["text"] == read["text"].rstrip("\n")
        assert ctx.evidence(f"{match['resource_id']}@{match['revision']}:{match['section']}")["text"] == read["text"]

    # Unauthorized citations remain refused.
    for denied in ("n1", "n2", "n4", "n5", "f2"):
        with pytest.raises(Refusal, match="resource_grant"):
            ctx.evidence(f"{report['ref']}:{denied}")

    # 2. Multi-binding union for the same (resource_id, revision): n3 + n5.
    union_req = research_request.model_copy(
        update={
            "resources": (
                ResourceSelection(resource_id=report["id"], revision=report["revision"], sections=("n3",)),
                ResourceSelection(resource_id=report["id"], revision=report["revision"], sections=("n5",)),
            )
        }
    )
    union_study = admit(app, union_req)
    union_ctx = union_study.context()
    union_bindings = study_bindings(union_ctx)
    assert app.resources.search("same weight", union_bindings)["matches"][0]["section"] == "n3"
    assert app.resources.search("Momentum IC", union_bindings)["matches"][0]["section"] == "n5"
    assert app.resources.search("trailing", union_bindings)["matches"] == []
    assert "Each factor gets the same weight." in union_ctx.evidence(f"{report['ref']}:n3")["text"]
    assert "Momentum IC is 0.03" in union_ctx.evidence(f"{report['ref']}:n5")["text"]
    with pytest.raises(Refusal, match="resource_grant"):
        union_ctx.evidence(f"{report['ref']}:n4")
    union_miss = app.resources.search("nonexistent-term-xyz", union_bindings)
    assert len(union_miss["sources"]) == 1 and union_miss["sources"][0]["sections"] == 2

    # Merging a restricted binding with an empty-sections binding for the same (id, rev) authorizes whole-doc search.
    mixed = [frozen[0], {"resource_id": report["id"], "revision": report["revision"], "sections": []}]
    assert app.resources.search("Momentum IC", mixed)["matches"][0]["section"] == "n5"
    assert app.resources.search("nonexistent-term-xyz", mixed)["sources"][0]["sections"] == 5

    # 3. Frozen ranges resist later index widening on the same revision (both new pages and same-page tail overflow).
    orig_n3 = next(s for s in frozen[0]["ranges"] if s["start"] < s["end"])
    app.store.db.execute(
        "UPDATE resource_sections SET end_page=4, end=100 WHERE resource_id=? AND revision=? AND id='n3'",
        (report["id"], report["revision"]),
    )
    app.store.db.execute(
        "INSERT INTO resource_passages VALUES(?,?,?,?,?,?)",
        (report["id"], report["revision"], "n3", 4, 0, "widened-post-admission-secret"),
    )
    app.store.db.execute(
        "INSERT INTO resource_passages VALUES(?,?,?,?,?,?)",
        (report["id"], report["revision"], "n3", orig_n3["page"], orig_n3["start"], "x" * (orig_n3["end"] - orig_n3["start"]) + " overflow-tail-secret-marker"),
    )
    app.store.db.commit()
    app.retrieval.remove("source", report["ref"])
    assert app.resources.search("widened-post-admission-secret", frozen, retrieval=app.retrieval)["matches"] == []
    assert app.resources.search("overflow-tail-secret-marker", frozen, retrieval=app.retrieval)["matches"] == []
    with pytest.raises(Refusal, match="resource_grant"):
        ctx.evidence(f"{report['ref']}:n3")
    # Exact frozen page range inside original n3 still resolves cleanly.
    assert "same weight" in ctx.evidence(f"{report['ref']}:p{orig_n3['page']}[{orig_n3['start']}:{orig_n3['end']}]")["text"]

    # 4. Authorized empty-span section (start == end) permits its own summary without leaking another section, and a
    # frozen older revision stays searchable after a newer revision becomes active.
    note_v1 = tmp_path / "versioned.md"
    note_v1.write_text("# Alpha\nOriginal v1 alpha text.\n# Beta\nOriginal v1 beta text.\n", encoding="utf-8")
    ingest_report(app.store, note_v1, resource_id="res-versioned-test")
    v1 = app.resources.describe("res-versioned-test")
    app.store.db.execute(
        "INSERT INTO resource_sections VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (v1["id"], v1["revision"], "n_empty", "section", "Empty heading marker", 1, None, 1, 0, 1, 0, "e" * 64),
    )
    app.store.db.execute("INSERT OR REPLACE INTO resource_summaries VALUES(?,?,?,?,?)", ("e" * 64, "zero-span-summary-token", "test-model", 1.0, None))
    app.store.db.commit()
    empty_found = app.resources.search("zero-span-summary-token", [{"resource_id": v1["id"], "revision": v1["revision"], "sections": ["n_empty"]}])
    assert [m["section"] for m in empty_found["matches"]] == ["n_empty"]
    assert app.resources.search("Original v1 alpha", [{"resource_id": v1["id"], "revision": v1["revision"], "sections": ["n_empty"]}])["matches"] == []

    note_v2 = tmp_path / "versioned-v2.md"
    note_v2.write_text("# Alpha\nUpdated v2 replacement text.\n", encoding="utf-8")
    ingest_report(app.store, note_v2, resource_id="res-versioned-test")
    assert app.resources.describe("res-versioned-test")["revision"] != v1["revision"]
    v1_search = app.resources.search("Original v1 beta", [{"resource_id": v1["id"], "revision": v1["revision"], "sections": ["n2"]}])
    assert v1_search["matches"] and v1_search["matches"][0]["revision"] == v1["revision"] and v1_search["matches"][0]["section"] == "n2"

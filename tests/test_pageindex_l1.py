"""Deterministic L3 financial/regulatory filing tree decomposition, cross-reference extraction,
and strictly authorized L1 navigation_tree tests (roadmap §3.2 L1)."""

from __future__ import annotations

import pytest
from conftest import admit
from fastapi.testclient import TestClient

from raqs.contracts import Refusal, ResourceSelection
from raqs.data import ingest_report
from raqs.outline import INDEX_VERSION, build, extract_refs
from raqs.service import create_service


def _sample_10q_text() -> str:
    pad = "Detailed footnote schedule and accounting disclosure narrative. " * 45
    return "\n".join([
        "UNITED STATES",
        "SECURITIES AND EXCHANGE COMMISSION",
        "FORM 10-Q",
        "For the quarterly period ended September 30, 2026",
        "ACME QUANT CORPORATION",
        "(Exact name of registrant as specified in its charter)",
        "",
        "PART I. FINANCIAL INFORMATION",
        "ITEM 1. FINANCIAL STATEMENTS",
        "",
        "INCOME STATEMENTS",
        "Revenue\t10,000\t9,200",
        "Net income\t2,400\t2,100",
        pad,
        "BALANCE SHEETS",
        "Cash and equivalents\t18,500",
        "Stockholders' equity:",
        "Common stock\t5,000",
        pad,
        "CASH FLOWS STATEMENTS",
        "Operating cash flow\t3,100. See Note 3 for share repurchase settlements.",
        pad,
        "STOCKHOLDERS' EQUITY STATEMENTS",
        "Total equity\t24,000",
        pad,
        "NOTE 1 — ACCOUNTING POLICIES",
        "Condensed Consolidated Statements of Income include stock-based compensation expense.",
        pad,
        "4Note 2 — DEBT AND BORROWINGS",
        "Senior notes outstanding total $4,200 million. See Note 3 for equity covenants.",
        pad,
        "NOTE 3 — STOCKHOLDERS' EQUITY",
        "During Q1 FY27 the company repurchased $6,500 million of common stock and declared $4,100 million of dividends.",
        pad,
        "ITEM 2. MANAGEMENT'S DISCUSSION AND ANALYSIS OF FINANCIAL CONDITION AND RESULTS OF OPERATIONS",
        "",
        "OVERVIEW",
        "Strong quarter across cloud and analytics segments. See Part II, Item 1A for risk factors.",
        pad,
        "LIQUIDITY AND CAPITAL RESOURCES",
        "Cash and marketable securities remained strong.",
        pad,
        "Share Repurchases",
        "For details of our share repurchase program, refer to Note 3 of Part I, Item 1.",
        pad,
        "PART II. OTHER INFORMATION",
        "ITEM 1A. RISK FACTORS",
        "Supply chain and geopolitical export control risks remain elevated.",
        pad,
        "ITEM 2. UNREGISTERED SALES OF EQUITY SECURITIES AND USE OF PROCEEDS",
        "Monthly issuer share repurchase table: 12.5 million shares at average price $520.",
    ])


def test_l3_filing_tree_decomposition_glued_note_anchors_and_cross_refs():
    text = _sample_10q_text()
    tree = build([{"page": 1, "text": text}])
    assert tree["version"] == INDEX_VERSION == 8
    assert tree["source"] == "filing_headings"
    nodes = tree["nodes"]
    by_id = {node["id"]: node for node in nodes}
    titles = [node["title"] for node in nodes]

    # Primary statements + monotonic Notes (including glued `4Note 2`) + MD&A sub-sections are all present.
    assert "INCOME STATEMENTS" in titles
    assert "BALANCE SHEETS" in titles
    assert "CASH FLOWS STATEMENTS" in titles
    assert "STOCKHOLDERS' EQUITY STATEMENTS" in titles
    assert "NOTE 1 — ACCOUNTING POLICIES" in titles
    assert "Note 2 — DEBT AND BORROWINGS" in titles
    assert "NOTE 3 — STOCKHOLDERS' EQUITY" in titles
    assert "OVERVIEW" in titles
    assert "LIQUIDITY AND CAPITAL RESOURCES" in titles
    assert "Share Repurchases" in titles

    # Guardrails: table row `Stockholders' equity:` and body sentence `Condensed Consolidated Statements of Income include...` must NOT become nodes.
    assert all(not t.lower().startswith("stockholders' equity:") for t in titles)
    assert all("include stock-based compensation" not in t.lower() for t in titles)

    # Exact byte-immutable offsets & parent containment.
    for node in nodes:
        assert 0 <= node["start"] <= node["end"] <= len(text)
        if node["parent"]:
            par = by_id[node["parent"]]
            assert par["start"] <= node["start"] and node["end"] <= par["end"]
        if node["title"].startswith("Note 2"):
            assert text[node["start"] : node["start"] + 6] == "Note 2"

    # Cross-reference extraction excludes self-ref and extracts Note / Part+Item cleanly.
    repurchase = next(node for node in nodes if node["title"] == "Share Repurchases")
    refs = extract_refs(text[repurchase["start"] : repurchase["end"]], repurchase["title"])
    assert "Note 3" in refs
    assert "Part I, Item 1" in refs

    note3 = next(node for node in nodes if node["title"].startswith("NOTE 3"))
    assert "Note 3" not in extract_refs(text[note3["start"] : note3["end"]], note3["title"])


def test_chinese_statutory_filing_l3_subheadings_and_refs():
    pad = "本报告期内公司核心量化业务与投研平台保持稳健增长，各项合规与风控指标均符合监管要求。" * 60
    text = "\n".join([
        "公司2026年第三季度报告",
        "",
        "第一节 重要提示",
        "本公司董事会保证本报告内容真实准确。",
        "",
        "第二节 公司基本情况与主要财务数据",
        "一、主要会计数据和财务指标",
        "营业收入同比增长18.4%，详见附注十四说明。",
        pad,
        "二、非经常性损益项目和金额",
        "政府补助与公允价值变动损益列示如下，参见第三节披露。",
        pad,
        "附注十四、股份回购与股利分配",
        "报告期内累计回购股份金额为12.6亿元。",
        pad,
        "第三节 管理层讨论与分析",
        "详见第二节主要会计数据。",
    ])
    tree = build([{"page": 1, "text": text}])
    titles = [node["title"] for node in tree["nodes"]]
    assert "一、主要会计数据和财务指标" in titles
    assert "二、非经常性损益项目和金额" in titles
    assert "附注十四、股份回购与股利分配" in titles
    sec_one = next(node for node in tree["nodes"] if node["title"] == "一、主要会计数据和财务指标")
    refs = extract_refs(text[sec_one["start"] : sec_one["end"]], sec_one["title"])
    assert "附注十四" in refs


def test_navigation_tree_strict_study_authorization_and_http_endpoint(app, research_request, tmp_path):
    filing = tmp_path / "acme-10q.txt"
    filing.write_text(_sample_10q_text(), encoding="utf-8")
    ingest_report(app.store, filing, resource_id="res-acme-10q")
    source = app.resources.describe("res-acme-10q")
    res_id, rev = source["id"], source["revision"]

    full_outline = app.resources.outline(res_id, rev, limit=100)
    note3 = next(node for node in full_outline["nodes"] if node["title"].startswith("NOTE 3"))
    repurchase = next(node for node in full_outline["nodes"] if node["title"] == "Share Repurchases")
    assert note3["chars"] > 100
    assert "Note 3" in (repurchase.get("refs") or [])

    # Breadcrumb context in retrieval_document includes parent + L3 Note title.
    doc = app.resources.retrieval_document(res_id, rev)
    assert any("ITEM 1. FINANCIAL STATEMENTS > NOTE 3 — STOCKHOLDERS' EQUITY" in c.context for c in doc.chunks)

    # Unrestricted workspace navigation_tree exposes enriched SEC doc_label and all nodes.
    ws_bindings = [{"resource_id": res_id, "revision": rev, "sections": []}]
    ws_tree = app.resources.navigation_tree(ws_bindings)
    assert ws_tree["total_documents"] == 1
    assert "ACME QUANT CORPORATION" in ws_tree["documents"][0]["doc_label"]
    assert ws_tree["documents"][0]["restricted"] is False

    # Restricted Study granted ONLY Note 3: navigation_tree & outline MUST hide all other sections AND cover-page metadata!
    req = research_request.model_copy(
        update={"resources": (ResourceSelection(resource_id=res_id, revision=rev, sections=(note3["id"],)),)}
    )
    study = admit(app, req)
    service = create_service(app.store.root, app.settings)
    client = TestClient(service)

    resp = client.post("/v1/resources/tree", json={"study_id": study.id})
    assert resp.status_code == 200
    body = resp.json()
    assert body["total_documents"] == 1
    sdoc = body["documents"][0]
    assert sdoc["restricted"] is True
    # Cover-page registrant ("ACME QUANT CORPORATION") must NOT leak into restricted doc_label!
    assert "ACME QUANT CORPORATION" not in sdoc["doc_label"]
    assert [node["id"] for node in sdoc["nodes"]] == [note3["id"]]
    assert sdoc["nodes"][0]["parent"] is None
    assert all("INCOME STATEMENTS" not in node["title"] and "DEBT" not in node["title"] for node in sdoc["nodes"])

    # Unauthorized resource_id is cleanly refused.
    other = tmp_path / "other.md"
    other.write_text("# Secret\nNot bound to study.\n", encoding="utf-8")
    ingest_report(app.store, other, resource_id="res-other-secret")
    refused = client.post("/v1/resources/tree", json={"study_id": study.id, "resource_ids": ["res-other-secret"]})
    assert refused.status_code == 422
    assert refused.json()["code"] == "resource_unavailable"

    # Also verify Python-level outline(bindings=...) enforces the same grant.
    admitted = next(e["body"] for e in reversed(app.store.events(study.id, ("admitted",))))
    restricted_outline = app.resources.outline(res_id, rev, limit=100, bindings=admitted["resource_bindings"])
    assert [node["id"] for node in restricted_outline["nodes"]] == [note3["id"]]
    assert restricted_outline["nodes"][0]["parent"] is None
    with pytest.raises(Refusal, match="resource_grant"):
        app.resources.outline("res-other-secret", bindings=admitted["resource_bindings"])


def test_restricted_search_isolates_unauthorized_ancestor_headings_across_lexical_dense_rerank_and_snippets(app, research_request, tmp_path):
    """Counterexample for restricted Study ancestor-title leakage (navigation off):
    granting ONLY a child subsection must prevent unauthorized parent/grandparent titles from entering lexical FTS,
    dense embeddings/ranking, reranker inputs, or returned snippets, while allowing authorized ancestors when the
    caller scope includes them."""
    from test_retrieval import Hashing

    from raqs.retrieval import Retrieval

    def _build_nested_doc(grandparent: str, parent: str, child: str) -> str:
        return (
            f"# {grandparent}\n"
            f"Grandparent intro text that is not granted.\n\n"
            f"## {parent}\n"
            f"Parent intro text with confidential parent notes.\n\n"
            f"### {child}\n"
            f"Authorized subsection body: cloud margin improved by 240 bps due to datacenter utilization.\n"
        )

    doc_a_path = tmp_path / "memo-alpha-secret.md"
    doc_b_path = tmp_path / "memo-beta-plain.md"
    doc_a_path.write_text(
        _build_nested_doc("祖父绝密章节 GRANDPARENT_SECRET_999", "父节敏感标题 ALPHA_MERGER_SECRET", "已授权子节：云业务毛利分析"),
        encoding="utf-8",
    )
    doc_b_path.write_text(
        _build_nested_doc("祖父常规章节 GRANDPARENT_PLAIN_111", "父节常规标题 ROUTINE_NOTES_000", "已授权子节：云业务毛利分析"),
        encoding="utf-8",
    )
    ingest_report(app.store, doc_a_path, resource_id="res-nested-a")
    ingest_report(app.store, doc_b_path, resource_id="res-nested-b")
    src_a = app.resources.describe("res-nested-a")
    src_b = app.resources.describe("res-nested-b")

    outline_a = app.resources.outline(src_a["id"], src_a["revision"], limit=50)
    outline_b = app.resources.outline(src_b["id"], src_b["revision"], limit=50)
    parent_a = next(n for n in outline_a["nodes"] if "父节敏感标题" in n["title"])
    child_a = next(n for n in outline_a["nodes"] if "已授权子节" in n["title"])
    child_b = next(n for n in outline_b["nodes"] if "已授权子节" in n["title"])
    assert child_a["parent"] == parent_a["id"]

    # Add a summary on child_a so summary chunks are tested too.
    pending = app.resources.pending_summaries(limit=20)
    child_a_pending = next(item for item in pending if item["resource_id"] == src_a["id"] and item["section"] == child_a["id"])
    app.resources.store_summaries([{"text_sha": child_a_pending["text_sha"], "summary": "Cloud gross margin expansion drivers."}], "test-model")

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
            return [2.0 - 0.1 * i for i in range(len(texts))]

    embedder = RecordingEmbedder()
    reranker = RecordingReranker()
    core = Retrieval(app.store, embedder=embedder, reranker=reranker, mode="hybrid")

    # 1. Unrestricted search: global index populates full breadcrumbs ("祖父 > 父节 > 子节") and embeds them.
    ws_bindings = [
        {"resource_id": src_a["id"], "revision": src_a["revision"], "sections": []},
        {"resource_id": src_b["id"], "revision": src_b["revision"], "sections": []},
    ]
    unrestricted = app.resources.search("ALPHA_MERGER_SECRET 云业务毛利", ws_bindings, retrieval=core)
    assert unrestricted["matches"]
    assert any("父节敏感标题" in item for item in embedder.passage_inputs)
    assert any("父节敏感标题" in item for item in seen_rerank)

    # 2. Restricted Study granted ONLY child_a (unauthorized parent & grandparent).
    req_child = research_request.model_copy(
        update={"resources": (ResourceSelection(resource_id=src_a["id"], revision=src_a["revision"], sections=(child_a["id"],)),)}
    )
    study_child = admit(app, req_child)
    admitted_child = next(e["body"] for e in reversed(app.store.events(study_child.id, ("admitted",))))
    child_a_bindings = admitted_child["resource_bindings"]
    child_b_bindings = [{"resource_id": src_b["id"], "revision": src_b["revision"], "sections": [child_b["id"]]}]

    # 2a. Restricted navigation tree exposes only child_a with parent=None.
    tree = app.resources.navigation_tree(child_a_bindings)
    assert [n["id"] for n in tree["documents"][0]["nodes"]] == [child_a["id"]]
    assert tree["documents"][0]["nodes"][0]["parent"] is None

    # 2b. Restricted lexical search for unauthorized parent/grandparent titles returns 0 matches!
    lex_core = Retrieval(app.store, mode="lexical")
    for secret_q in ("父节敏感标题", "ALPHA_MERGER_SECRET", "祖父绝密章节", "GRANDPARENT_SECRET_999"):
        miss = app.resources.search(secret_q, child_a_bindings, retrieval=lex_core)
        assert miss["matches"] == [], f"restricted lexical search leaked on {secret_q!r}: {miss['matches']}"

    # 2c. Restricted lexical search for authorized child's title/content must NEVER show "父节敏感标题 > 已授权子节" in snippet!
    lex_hit = app.resources.search("已授权子节 云业务毛利", child_a_bindings, retrieval=lex_core)
    assert lex_hit["matches"] and all(m["section"] == child_a["id"] for m in lex_hit["matches"])
    for m in lex_hit["matches"]:
        assert "父节敏感标题" not in m["snippet"]
        assert "ALPHA_MERGER_SECRET" not in m["snippet"]
        assert "祖父绝密章节" not in m["snippet"]
        assert " > " not in m["snippet"]
        assert m["section_title"] == "已授权子节：云业务毛利分析"

    # 2d. Restricted hybrid search (dense + rerank) even AFTER global embeddings exist:
    #     neither embedder inputs, reranker inputs, nor returned snippets may contain unauthorized parent/grandparent/filename!
    embedder.passage_inputs.clear()
    seen_rerank.clear()
    hyb_hit = app.resources.search("ALPHA_MERGER_SECRET cloud margin datacenter", child_a_bindings, retrieval=core)
    assert "dense ok" in hyb_hit["index"] and "rerank ok" in hyb_hit["index"]
    assert hyb_hit["matches"] and all(m["section"] == child_a["id"] for m in hyb_hit["matches"])
    assert embedder.passage_inputs, "restricted search must embed scope-projected chunks independently of global tainted SHA"
    forbidden = (
        "父节敏感标题",
        "ALPHA_MERGER_SECRET",
        "祖父绝密章节",
        "GRANDPARENT_SECRET_999",
        "memo-alpha-secret.md",
    )
    for token in forbidden:
        assert all(token not in item for item in embedder.passage_inputs), f"dense embedder leaked {token!r}"
        assert all(token not in item for item in seen_rerank), f"reranker leaked {token!r}"
        assert all(token not in m["snippet"] for m in hyb_hit["matches"]), f"snippet leaked {token!r}"

    # 2e. Dense-only invariance: mutating unauthorized parent & grandparent titles produces bit-for-bit identical dense results!
    dense_only = Retrieval(app.store, embedder=embedder, reranker=None, mode="hybrid")
    dense_a = app.resources.search("ALPHA_MERGER_SECRET cloud margin", child_a_bindings, retrieval=dense_only)
    dense_b = app.resources.search("ALPHA_MERGER_SECRET cloud margin", child_b_bindings, retrieval=dense_only)
    assert [(m["section_title"], m["score"], m["snippet"]) for m in dense_a["matches"]] == [
        (m["section_title"], m["score"], m["snippet"]) for m in dense_b["matches"]
    ], "unauthorized ancestor title mutation must have zero effect on restricted dense retrieval"

    # 3. Caller scope granting parent_a (authorizes parent_a + child_a, still excludes grandparent):
    #    parent_a's title IS authorized to participate as breadcrumb, while grandparent remains strictly excluded!
    embedder.passage_inputs.clear()
    seen_rerank.clear()
    parent_bindings = [{"resource_id": src_a["id"], "revision": src_a["revision"], "sections": [parent_a["id"]]}]
    parent_hit = app.resources.search("ALPHA_MERGER_SECRET 已授权子节", parent_bindings, retrieval=core)
    assert parent_hit["matches"]
    assert any("父节敏感标题 ALPHA_MERGER_SECRET > 已授权子节：云业务毛利分析" in item for item in seen_rerank)
    for gp_token in ("祖父绝密章节", "GRANDPARENT_SECRET_999", "memo-alpha-secret.md"):
        assert all(gp_token not in item for item in embedder.passage_inputs)
        assert all(gp_token not in item for item in seen_rerank)
        assert all(gp_token not in m["snippet"] for m in parent_hit["matches"])


def test_restricted_p2_search_falls_back_to_authorized_page_location_without_leaking_p1_section_title(app, research_request, tmp_path):
    """Counterexample for result-assembly metadata under frozen Study `p2` admission:
    when a section begins on unauthorized page 1 and continues onto authorized page 2, restricted search hitting
    page 2 body text must fall back to readable page-level location (`p2` / 'Page 2', or None for sub-page range)
    and NEVER return page 1's unauthorized section_title."""
    import matplotlib

    matplotlib.use("Agg")
    matplotlib.rcParams["pdf.fonttype"] = 42
    import matplotlib.pyplot as plt
    from matplotlib.backends.backend_pdf import PdfPages
    from test_retrieval import Hashing

    from raqs.resources import bindings as study_bindings
    from raqs.retrieval import Retrieval

    pdf_path = tmp_path / "two-page-spanning-section.pdf"
    pages = [
        [
            (0.1, 0.9, 16, "Confidential Page One Merger Strategy SECRET_P1_TITLE"),
            (0.1, 0.82, 10, "Opening page one restricted discussion about merger valuation."),
        ],
        [
            (0.1, 0.9, 10, "Authorized page two cloud capacity grew 38% year over year with strong utilization."),
            (0.1, 0.84, 10, "Datacenter power efficiency improved across regional clusters."),
            (0.1, 0.72, 16, "Page Two Appendix"),
            (0.1, 0.66, 10, "Closing appendix paragraph on page two."),
        ],
    ]
    with PdfPages(pdf_path) as pdf:
        for items in pages:
            figure = plt.figure(figsize=(8.27, 11.69))
            for x, y, size, text in items:
                figure.text(x, y, text, fontsize=size)
            pdf.savefig(figure)
            plt.close(figure)

    ingest_report(app.store, pdf_path, resource_id="res-p2-span")
    src = app.resources.describe("res-p2-span")
    res_id, rev = src["id"], src["revision"]

    # Confirm the enclosing section starts on page 1 and spans onto page 2 so page 2's resource_search row belongs to it.
    full_outline = app.resources.outline(res_id, rev, limit=20)
    p1_sec = next(n for n in full_outline["nodes"] if "SECRET_P1_TITLE" in n["title"])
    assert p1_sec["pages"] == [1, 2]
    p2_search_rows = app.store.db.execute(
        "SELECT section_id FROM resource_passages WHERE resource_id=? AND revision=? AND page=2",
        (res_id, rev),
    ).fetchall()
    assert p2_search_rows and any(r["section_id"] == p1_sec["id"] for r in p2_search_rows)

    # Real Study admission granting ONLY `p2`.
    req = research_request.model_copy(
        update={"resources": (ResourceSelection(resource_id=res_id, revision=rev, sections=("p2",)),)}
    )
    study = admit(app, req)
    ctx = study.context()
    frozen_p2 = study_bindings(ctx)
    assert frozen_p2 and frozen_p2[0].get("ranges")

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
            return [2.0 - 0.1 * i for i in range(len(texts))]

    embedder = RecordingEmbedder()
    reranker = RecordingReranker()
    hyb_core = Retrieval(app.store, embedder=embedder, reranker=reranker, mode="hybrid")
    lex_core = Retrieval(app.store, mode="lexical")

    # 1. Restricted lexical search: page 2 hits cleanly, falls back to readable `p2` / 'Page 2', zero page-1 title!
    lex_hit = app.resources.search("cloud capacity grew utilization", frozen_p2, retrieval=lex_core)
    assert lex_hit["matches"], "page 2 authorized text must match"
    for m in lex_hit["matches"]:
        assert m["page"] == 2
        assert m["section"] == "p2"
        assert m["section_title"] == "p. 2"
        assert "SECRET_P1_TITLE" not in (m["section_title"] or "")
        assert "Merger Strategy" not in (m["section_title"] or "")
        assert "SECRET_P1_TITLE" not in m["snippet"]
        # Returned section id must be genuinely readable under the Study's frozen grant!
        read_via_study = ctx.evidence(f"{m['resource_id']}@{m['revision']}:{m['section']}")
        assert "cloud capacity grew" in read_via_study["text"]

    # Unauthorized page-1 title must not match under restricted lexical search.
    assert app.resources.search("SECRET_P1_TITLE Merger Strategy", frozen_p2, retrieval=lex_core)["matches"] == []

    # 2. Restricted hybrid search (dense + rerank): same guarantee across embedder inputs, reranker inputs, and result metadata.
    hyb_hit = app.resources.search("cloud capacity grew utilization", frozen_p2, retrieval=hyb_core)
    assert "dense ok" in hyb_hit["index"] and "rerank ok" in hyb_hit["index"]
    assert hyb_hit["matches"]
    p2_cont_matches = [m for m in hyb_hit["matches"] if "cloud capacity grew" in m["snippet"]]
    assert p2_cont_matches and all(m["section"] == "p2" and m["section_title"] == "p. 2" for m in p2_cont_matches)
    for m in hyb_hit["matches"]:
        assert m["page"] == 2
        assert m["section"] != p1_sec["id"]
        assert "SECRET_P1_TITLE" not in (m["section_title"] or "")
        assert "Merger Strategy" not in (m["section_title"] or "")
        assert ctx.evidence(f"{m['resource_id']}@{m['revision']}:{m['section']}")["text"]
    for forbidden in ("SECRET_P1_TITLE", "Merger Strategy", "two-page-spanning-section.pdf"):
        assert all(forbidden not in item for item in embedder.passage_inputs)
        assert all(forbidden not in item for item in seen_rerank)

    # 3. Sub-page range grant on page 2 covering only the continuation slice (where neither p1_sec nor full p2 is authorized):
    #    falls back cleanly to section=None, section_title=None, page=2 with zero page-1 title leakage.
    p2_cont_row = app.store.db.execute(
        "SELECT start, length(text) AS len FROM resource_passages WHERE resource_id=? AND revision=? AND page=2 AND section_id=?",
        (res_id, rev, p1_sec["id"]),
    ).fetchone()
    assert p2_cont_row is not None
    sub_bindings = [
        {
            "resource_id": res_id,
            "revision": rev,
            "sections": [],
            "ranges": [{"page": 2, "start": p2_cont_row["start"], "end": p2_cont_row["start"] + p2_cont_row["len"]}],
        }
    ]
    sub_hit = app.resources.search("cloud capacity grew", sub_bindings, retrieval=lex_core)
    assert sub_hit["matches"]
    assert sub_hit["matches"][0]["page"] == 2
    assert sub_hit["matches"][0]["section"] is None
    assert sub_hit["matches"][0]["section_title"] is None
    assert "SECRET_P1_TITLE" not in sub_hit["matches"][0]["snippet"]

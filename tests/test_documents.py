"""Documents with tables, scanned pages, Word and slides (platform design §75). Every file is made here, so no report is
checked in: a PDF with a ruled table, a page that is only an image, a Word document and a slide deck. OCR runs on the
models RapidOCR ships in its wheel, so nothing downloads."""

import sys

import pytest

from raqs.data import ingest_report


def _resource(app, report_id):
    row = app.store.db.execute("SELECT resource_id FROM resource_versions WHERE report_id=?", (report_id,)).fetchone()
    return row["resource_id"]


@pytest.fixture
def table_pdf(tmp_path):
    import matplotlib

    matplotlib.use("Agg")
    import matplotlib.pyplot as plt

    figure, axes = plt.subplots(figsize=(8.27, 11.69))
    axes.axis("off")
    axes.text(0.05, 0.95, "Table 2: Results of 20-day and 60-day momentum after costs", fontsize=12, transform=axes.transAxes)
    axes.text(0.05, 0.9, "The 60-day rule turned over less and kept more of its return after costs.", fontsize=10, transform=axes.transAxes)
    axes.table(cellText=[["20-day", "6.1%", "11.2x"], ["60-day", "7.9%", "4.7x"]], colLabels=["Rule", "Annual return", "Turnover"], loc="upper center", bbox=[0.05, 0.6, 0.9, 0.2])
    path = tmp_path / "momentum-table.pdf"
    figure.savefig(path)
    plt.close(figure)
    return path


@pytest.fixture
def scanned_pdf(tmp_path):
    from PIL import Image, ImageDraw, ImageFont

    image = Image.new("RGB", (1654, 2339), "white")
    draw = ImageDraw.Draw(image)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 48)
    except OSError:
        font = ImageFont.load_default(size=48)
    draw.text((150, 300), "Momentum decays within a month after costs.", fill="black", font=font)
    draw.text((150, 400), "Turnover of the 20-day rule is 11.2 times a year.", fill="black", font=font)
    path = tmp_path / "scanned.pdf"
    image.save(path, "PDF", resolution=200)
    return path


def test_a_pdf_table_is_a_table_node_read_by_its_rows_cited_by_its_id_and_found_by_search(app, table_pdf):
    resource = _resource(app, ingest_report(app.store, table_pdf))
    outline = app.resources.outline(resource)
    assert outline["tables"] and outline["tables"][0]["page"] == 1, outline.get("tables")
    table = outline["tables"][0]
    assert table["title"].startswith("Table 2"), "the page's caption names it"
    read = app.resources.read(resource, outline["resource"]["revision"], table["id"])
    assert read["kind"] == "table" and read["evidence_ref"].endswith(f":{table['id']}")
    assert "| 60-day | 7.9% | 4.7x |" in read["text"], read["text"]
    assert "text layer" in read["representation"]
    # Search finds the table's own words, and names the table.
    found = app.resources.search("60-day turnover 4.7x", [{"resource_id": resource, "revision": outline["resource"]["revision"], "sections": []}])
    assert any(match["section"] == table["id"] for match in found["matches"]), found["matches"]


def test_a_scanned_page_is_read_by_ocr_and_said_to_be_ocr(app, scanned_pdf):
    resource = _resource(app, ingest_report(app.store, scanned_pdf))
    read = app.resources.read(resource, app.resources.describe(resource)["revision"], "p1")
    assert "11.2 times a year" in read["text"], read["text"]
    assert read["representation"].startswith("OCR text read from a scanned page"), read["representation"]


def test_a_word_document_keeps_its_headings_and_tables_in_order(tmp_path):
    import docx

    from raqs.documents import read_pages

    document = docx.Document()
    document.add_heading("Costs and capacity", level=1)
    document.add_paragraph("Stamp duty was halved on 28 August 2023.")
    table = document.add_table(rows=2, cols=2)
    table.cell(0, 0).text, table.cell(0, 1).text = "Side", "bps"
    table.cell(1, 0).text, table.cell(1, 1).text = "Sell", "5"
    path = tmp_path / "costs.docx"
    document.save(path)
    pages = read_pages(path)
    text = pages[0]["text"]
    assert text.index("# Costs and capacity") < text.index("Stamp duty") < text.index("| Sell | 5 |"), text


def test_slides_are_a_page_each_with_their_tables_and_notes(tmp_path):
    from pptx import Presentation
    from pptx.util import Inches

    from raqs.documents import read_pages

    deck = Presentation()
    first = deck.slides.add_slide(deck.slide_layouts[5])
    first.shapes.title.text = "Momentum after costs"
    rows = first.shapes.add_table(2, 2, Inches(1), Inches(2), Inches(6), Inches(1)).table
    rows.cell(0, 0).text, rows.cell(0, 1).text = "Rule", "Net"
    rows.cell(1, 0).text, rows.cell(1, 1).text = "60-day", "7.9%"
    first.notes_slide.notes_text_frame.text = "Before costs the gap is 0.7 points."
    second = deck.slides.add_slide(deck.slide_layouts[5])
    second.shapes.title.text = "Risks"
    path = tmp_path / "deck.pptx"
    deck.save(path)
    pages = read_pages(path)
    assert [page["page"] for page in pages] == [1, 2]
    assert "# Momentum after costs" in pages[0]["text"] and "| 60-day | 7.9% |" in pages[0]["text"]
    assert "Speaker notes: Before costs the gap is 0.7 points." in pages[0]["text"]
    assert pages[1]["text"] == "# Risks"


def test_the_engine_reads_plain_text_without_any_optional_reader_loaded(tmp_path):
    import subprocess
    from pathlib import Path

    note = tmp_path / "note.md"
    note.write_text("# A note\n\nPlain text.", encoding="utf-8")
    probe = (
        "import sys; from pathlib import Path; from raqs.documents import read_pages; "
        f"pages = read_pages(Path({str(note)!r})); "
        "print(pages[0]['text'].startswith('# A note'), any(name in sys.modules for name in ('rapidocr_onnxruntime', 'pypdfium2', 'pdfplumber', 'docx', 'pptx')))"
    )
    out = subprocess.run([sys.executable, "-c", probe], cwd=Path(__file__).parents[1], capture_output=True, text=True, check=True).stdout.split()
    assert out == ["True", "False"], "plain text reads with no optional reader imported"


def test_a_table_gets_one_note_which_finds_its_source_and_is_labelled_a_note(app, table_pdf):
    resource = _resource(app, ingest_report(app.store, table_pdf))
    pending = app.resources.pending_notes(8)
    assert [item["kind"] for item in pending] == ["table"], "its caption is not noted again as a figure"
    item = pending[0]
    assert item["mime"] == "image/png" and len(item["image"]) > 1000
    assert app.resources.store_notes([{"note_key": item["note_key"], "note": "A comparison of two momentum lookbacks by return and zygomorphic turnover."}], "test/model") == {"stored": 1}
    assert app.resources.pending_notes(8) == [], "a note is written once"
    outline = app.resources.outline(resource)
    assert outline["tables"][0]["note"].startswith("A comparison of two momentum lookbacks")
    found = app.resources.search("zygomorphic", [{"resource_id": resource, "revision": outline["resource"]["revision"], "sections": []}])
    noted = [match for match in found["matches"] if match["matched"] == "note"]
    assert noted and noted[0]["section"] == outline["tables"][0]["id"], found["matches"]
    assert "read the table by its id" in noted[0]["selection_aid"]


def test_plot_grid_is_not_a_table_and_true_columns_remain_readable(tmp_path, table_pdf):
    import matplotlib.pyplot as plt

    from raqs.documents import pdf_tables

    figure = plt.figure(figsize=(8.5, 11))
    axes = figure.add_axes([.16, .28, .69, .48])
    axes.bar(["Jan", "Feb", "Mar"], [25, 40, 30], width=.58)
    axes.set_ylim(0, 50)
    axes.spines[["top", "right"]].set_visible(False)
    axes.grid(axis="y", alpha=.18)
    axes.set_axisbelow(True)
    for i, value in enumerate([25, 40, 30]):
        axes.text(i, value + 1, str(value), ha="center")
    chart = tmp_path / "sampled-chart.pdf"
    figure.savefig(chart)
    plt.close(figure)
    assert not pdf_tables(chart), "grid intersections with isolated plot labels are not tabular columns"
    real = pdf_tables(table_pdf)
    assert "| 60-day | 7.9% | 4.7x |" in real[1][0]["markdown"]


def test_reindex_removes_obsolete_note_bindings_and_retains_originals_and_cached_notes(app, table_pdf):
    import hashlib

    from raqs.contracts import canonical

    resource = _resource(app, ingest_report(app.store, table_pdf))
    revision = app.resources.describe(resource)["revision"]
    original = canonical(app.resources.describe(resource))
    page = app.resources.read(resource, revision, "p1")
    target = app.resources.pending_notes()[0]
    orphan = hashlib.sha256(b"retained obsolete projection").hexdigest()
    app.store.db.execute("INSERT INTO resource_note_targets VALUES(?,?,?,?)", (resource, revision, "removed-section", orphan))
    app.store.db.commit()
    app.resources.store_notes([{"note_key": orphan, "note": "A retained historical navigation note."}], "controlled")
    app.resources.reindex(resource, revision)
    bindings = list(app.store.db.execute("SELECT section,note_key FROM resource_note_targets WHERE resource_id=? AND revision=?", (resource, revision)))
    assert all(row["section"] != "removed-section" for row in bindings)
    assert any(row["note_key"] == target["note_key"] for row in bindings), "valid source bindings remain"
    assert app.store.db.execute("SELECT note FROM resource_notes WHERE note_key=?", (orphan,)).fetchone()[0] == "A retained historical navigation note."
    assert canonical(app.resources.describe(resource)) == original
    assert app.resources.read(resource, revision, "p1") == page


def test_rejecting_a_plot_does_not_reassign_an_adjacent_real_table_reference(app, tmp_path):
    import matplotlib.pyplot as plt

    from raqs.contracts import Refusal
    from raqs.documents import pdf_tables

    figure = plt.figure(figsize=(8.5, 11))
    axes = figure.add_axes([.16, .52, .69, .30])
    axes.bar(["Jan", "Feb", "Mar"], [25, 40, 30], width=.58)
    axes.set_ylim(0, 50)
    axes.spines[["top", "right"]].set_visible(False)
    axes.grid(axis="y", alpha=.18)
    axes.set_axisbelow(True)
    for i, value in enumerate([25, 40, 30]):
        axes.text(i, value + 1, str(value), ha="center")
    figure.text(.1, .44, "Table 1: Gross returns and fees", fontsize=12)
    table = figure.add_axes([.1, .17, .8, .22])
    table.axis("off")
    table.table(cellText=[["A", "3.2", "7"], ["B", "-1.4", "11"]], colLabels=["Sample", "Gross (%)", "Fee (bp)"], loc="center", bbox=[0, 0, 1, 1])
    path = tmp_path / "adjacent-chart-table.pdf"
    figure.savefig(path)
    plt.close(figure)
    actual = [item for item in pdf_tables(path)[1] if "Gross" in item["markdown"]]
    assert len(actual) == 1
    assert actual[0]["index"] == 2, "the rejected plot's old structural slot cannot be reused for another body"
    resource = _resource(app, ingest_report(app.store, path))
    revision = app.resources.describe(resource)["revision"]
    assert "| B | -1.4 | 11 |" in app.resources.read(resource, revision, "t1-2")["text"]
    with pytest.raises(Refusal, match="original page p1"):
        app.resources.read(resource, revision, "t1-1")


def test_excluded_image_keys_do_not_take_pending_slots_or_delete_the_original(app, tmp_path, table_pdf):
    import matplotlib.pyplot as plt

    first = _resource(app, ingest_report(app.store, table_pdf))
    figure, axes = plt.subplots(figsize=(8.27, 11.69))
    axes.axis("off")
    axes.text(.05, .95, "Table 1: A separate controlled source", transform=axes.transAxes)
    axes.table(cellText=[["A", "2"], ["B", "4"]], colLabels=["Item", "Value"], bbox=[.05, .6, .9, .2])
    path = tmp_path / "second-table.pdf"
    figure.savefig(path)
    plt.close(figure)
    second = _resource(app, ingest_report(app.store, path))
    pending = app.resources.pending_notes(4)
    assert len(pending) == 2
    selected = app.resources.pending_notes(1, exclude=[pending[0]["note_key"]])
    assert [x["note_key"] for x in selected] == [pending[1]["note_key"]]
    assert len(app.resources.pending_notes(4)) == 2
    assert app.resources.describe(first)["original"]["kept"] and app.resources.describe(second)["original"]["kept"]


def test_a_source_s_original_is_served_as_its_own_type_and_refused_when_not_kept(app, tmp_path, table_pdf):
    """§161: an uploaded PDF's original comes back byte for byte, as application/pdf shown inline, its format named by
    the file it came from; a source that kept only its extracted text is refused saying so."""
    from fastapi.testclient import TestClient

    from raqs.data import ingest_report
    from raqs.service import create_service

    resource = _resource(app, ingest_report(app.store, table_pdf))
    described = app.resources.describe(resource)
    assert described["original"] == {"format": "pdf", "kept": True} and described["metadata"]["file_name"] == table_pdf.name
    note = tmp_path / "broker note.md"
    note.write_text("# A note\n\nMargins widen in the second half.\n")
    plain = _resource(app, ingest_report(app.store, note))
    assert app.resources.describe(plain)["original"] == {"format": "markdown", "kept": True}
    with app.store.transaction():
        app.store.db.execute("UPDATE resource_versions SET original_sha256=NULL WHERE resource_id=?", (plain,))
    with TestClient(create_service(app.store.root, app.settings)) as client:
        served = client.get(f"/v1/resources/{resource}/original")
        assert served.status_code == 200 and served.headers["content-type"] == "application/pdf"
        assert served.headers["content-disposition"].startswith("inline")
        assert served.content == table_pdf.read_bytes()
        missing = client.get(f"/v1/resources/{plain}/original")
        assert missing.status_code == 422 and missing.json()["code"] == "resource_original_missing"
        assert client.get("/v1/resources/res-nobody/original").status_code == 422

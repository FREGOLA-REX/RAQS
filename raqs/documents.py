"""Reading a document into pages (platform design §75): PDFs by their text layer, with the tables the layer holds and
OCR for pages it leaves empty; Word documents and slides by their own structure. What is read here is the citable text:
deterministic, from the original. Each optional reader is imported only when used, so the engine starts and reads plain
text without any of them, and a missing one leaves its layer out with the reason instead of failing the document.
"""

from __future__ import annotations

import io
import logging
from pathlib import Path

log = logging.getLogger(__name__)

# A page whose text layer holds less than this is treated as scanned and read by OCR.
SCANNED_BELOW = 20
# A Word document has no pages: its text is cut into pages of about this many characters, at a paragraph.
WORD_PAGE = 3000
# OCR renders at this scale (72 dpi times it); about 216 dpi reads small print in broker reports.
OCR_SCALE = 3.0


def markdown_table(rows: list[list[str | None]]) -> str:
    """A table's rows as a Markdown table; the first row is the header. Cells keep their text on one line."""
    clean = [[" ".join((cell or "").split()) for cell in row] for row in rows if any((cell or "").strip() for cell in row)]
    if not clean:
        return ""
    width = max(len(row) for row in clean)
    clean = [row + [""] * (width - len(row)) for row in clean]
    lines = ["| " + " | ".join(clean[0]) + " |", "|" + " --- |" * width]
    lines += ["| " + " | ".join(row) + " |" for row in clean[1:]]
    return "\n".join(lines)


def pdf_tables(path: Path) -> dict[int, list[dict]]:
    """The tables the PDF's text layer holds, per page: their rows, position and Markdown. Empty without pdfplumber."""
    try:
        import pdfplumber
    except ImportError:
        return {}
    found: dict[int, list[dict]] = {}
    try:
        with pdfplumber.open(str(path)) as pdf:
            for number, page in enumerate(pdf.pages, start=1):
                slot = 0
                for table in page.find_tables():
                    rows = table.extract()
                    text = markdown_table(rows)
                    # A "table" of one row or one column is a layout box, not a table a reader asks about.
                    if not text or len(rows) < 2 or max(len(row) for row in rows) < 2:
                        continue
                    # Reserve a stable structural slot before classification, so removing a plot cannot rename later tables.
                    slot += 1
                    # Grid intersections alone can come from a plot. A tabular projection needs text across columns.
                    if not any(sum(bool(str(cell or "").strip()) for cell in row) >= 2 for row in rows):
                        continue
                    found.setdefault(number, []).append({"index": slot, "bbox": [round(v, 1) for v in table.bbox], "rows": len(rows), "markdown": text})
    except Exception as error:  # noqa: BLE001 - tables refine a page; the page text alone still stands
        log.warning("tables not read: %s", error)
        return {}
    return found


def render_page(path: Path, number: int, scale: float = OCR_SCALE, bbox: list[float] | None = None) -> bytes | None:
    """A page, or a region of it in PDF points (x0, top, x1, bottom), as PNG bytes; None without pypdfium2."""
    try:
        import pypdfium2 as pdfium
    except ImportError:
        return None
    document = pdfium.PdfDocument(str(path))
    try:
        page = document[number - 1]
        crop = (0, 0, 0, 0)
        if bbox:
            width, height = page.get_size()
            x0, top, x1, bottom = bbox
            crop = (max(0.0, x0 - 6), max(0.0, height - bottom - 6), max(0.0, width - x1 - 6), max(0.0, top - 6))
        image = page.render(scale=scale, crop=crop).to_pil()
        buffer = io.BytesIO()
        image.save(buffer, format="PNG")
        return buffer.getvalue()
    finally:
        document.close()


_OCR = None


def _ocr_engine():
    """RapidOCR on onnxruntime, made once per process: its models ship in its wheel, so nothing downloads. None when it
    is not installed or cannot load."""
    global _OCR
    if _OCR is None:
        try:
            from rapidocr_onnxruntime import RapidOCR

            _OCR = RapidOCR()
        except Exception as error:  # noqa: BLE001 - OCR is a layer; without it scanned pages stay empty, said so
            log.warning("OCR unavailable: %s", error)
            _OCR = False
    return _OCR or None


def ocr_png(png: bytes) -> tuple[str, float] | None:
    """The text of an image, its lines in reading order, and the mean confidence; None when OCR is unavailable."""
    engine = _ocr_engine()
    if engine is None:
        return None
    result, _ = engine(png)
    if not result:
        return "", 0.0
    # Each item is (box, text, score); boxes give top-left first. Lines read top to bottom, then left to right.
    items = sorted(result, key=lambda item: (round(item[0][0][1] / 12), item[0][0][0]))
    lines: list[str] = []
    last_row = None
    for box, text, _score in items:
        row = round(box[0][1] / 12)
        if last_row is not None and row == last_row:
            lines[-1] += " " + text
        else:
            lines.append(text)
        last_row = row
    return "\n".join(lines), round(sum(float(item[2]) for item in items) / len(items), 3)


def read_pdf(path: Path) -> list[dict]:
    """A PDF's pages: the text layer, and OCR text, labelled, for pages the layer leaves (nearly) empty."""
    from pypdf import PdfReader

    pages = [{"page": index + 1, "text": page.extract_text() or ""} for index, page in enumerate(PdfReader(str(path)).pages)]
    for page in pages:
        if len(page["text"].strip()) >= SCANNED_BELOW:
            continue
        png = render_page(path, page["page"])
        read = ocr_png(png) if png else None
        if read is None:
            page["ocr"] = {"engine": None, "reason": "OCR is not installed" if png is not None else "pages cannot be rendered"}
            continue
        text, confidence = read
        if text.strip():
            page["text"] = text
            page["ocr"] = {"engine": "rapidocr", "confidence": confidence}
    return pages


def read_docx(path: Path) -> list[dict]:
    """A Word document's paragraphs and tables in order, headings as Markdown headings, cut into pages at its page
    breaks or about every WORD_PAGE characters, at a paragraph."""
    import docx
    from docx.oxml.ns import qn

    document = docx.Document(str(path))
    blocks: list[str] = []
    breaks: list[int] = []
    for child in document.element.body.iterchildren():
        if child.tag == qn("w:p"):
            from docx.text.paragraph import Paragraph

            paragraph = Paragraph(child, document)
            if any(run.element.xpath(".//w:br[@w:type='page']") for run in paragraph.runs):
                breaks.append(len(blocks))
            text = paragraph.text.strip()
            if not text:
                continue
            style = (paragraph.style.name or "") if paragraph.style is not None else ""
            level = int(style.split()[-1]) if style.startswith("Heading") and style.split()[-1].isdigit() else 0
            blocks.append(("#" * level + " " if level else "") + text)
        elif child.tag == qn("w:tbl"):
            from docx.table import Table

            table = Table(child, document)
            text = markdown_table([[cell.text for cell in row.cells] for row in table.rows])
            if text:
                blocks.append(text)
    return _paged(blocks, set(breaks))


def read_pptx(path: Path) -> list[dict]:
    """One page per slide: its title, text boxes, tables and speaker notes."""
    from pptx import Presentation

    pages = []
    for number, slide in enumerate(Presentation(str(path)).slides, start=1):
        parts: list[str] = []
        title = slide.shapes.title.text.strip() if slide.shapes.title is not None and slide.shapes.title.has_text_frame else ""
        if title:
            parts.append(f"# {title}")
        for shape in slide.shapes:
            if shape == slide.shapes.title:
                continue
            if getattr(shape, "has_table", False) and shape.has_table:
                text = markdown_table([[cell.text for cell in row.cells] for row in shape.table.rows])
                if text:
                    parts.append(text)
            elif shape.has_text_frame and shape.text_frame.text.strip():
                parts.append(shape.text_frame.text.strip())
        if slide.has_notes_slide and slide.notes_slide.notes_text_frame is not None:
            notes = slide.notes_slide.notes_text_frame.text.strip()
            if notes:
                parts.append(f"Speaker notes: {notes}")
        pages.append({"page": number, "text": "\n\n".join(parts)})
    return pages


def _paged(blocks: list[str], breaks: set[int]) -> list[dict]:
    pages: list[list[str]] = [[]]
    size = 0
    for index, block in enumerate(blocks):
        if pages[-1] and (index in breaks or size + len(block) > WORD_PAGE):
            pages.append([])
            size = 0
        pages[-1].append(block)
        size += len(block) + 2
    return [{"page": number, "text": "\n\n".join(page)} for number, page in enumerate(pages, start=1) if page]


def read_pages(path: Path) -> list[dict]:
    """A document's pages by its kind: PDF, Word, slides, or text."""
    suffix = Path(path).suffix.lower()
    if suffix == ".pdf":
        return read_pdf(Path(path))
    if suffix == ".docx":
        return read_docx(Path(path))
    if suffix == ".pptx":
        return read_pptx(Path(path))
    return [{"page": 1, "text": Path(path).read_bytes().decode("utf-8")}]

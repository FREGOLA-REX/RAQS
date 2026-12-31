"""Deterministic document structure: a section tree and a figure index over extracted pages.

Sources, in order of trust: PDF bookmarks, a printed contents page (dot leaders, indentation for depth, printed page
numbers calibrated against the text), heading type sizes, markdown headings, structured filing headings (SEC PART/ITEM
and Chinese chapter/section headings), and finally pages alone. Nodes may span pages; every node is anchored to exact
offsets in the extracted page text, which stays the only citable text.
"""

from __future__ import annotations

import re
from collections import Counter
from dataclasses import dataclass

# 4 (§75): tables found in a PDF's text layer are indexed as table nodes.
# 6: CommonMark ATX markdown heading check, deterministic SEC/CN filing headings, and single-page front matter.
# 7: Deterministic L3 financial-statement, numbered Note, MD&A and Chinese filing sub-sections + cross-reference extraction.
# 8: Accurate `node_chars` accounting and refreshed outline indexes (W3-RQ-P2-01).
INDEX_VERSION = 8
LEADER = re.compile(r"^(?P<title>.*?\S)\s*[.．·…‥・]{4,}\s*(?P<page>\d{1,4})\s*$")
LEADER_TAIL = re.compile(r"^\s*[.．·…‥・]{4,}\s*(?P<page>\d{1,4})\s*$")
# Caption words; extraction often splits a kerned capital from the rest ("T able"), so one space may follow it.
CAPTION = r"(?:图表|图|表|F ?igure|F ?ig\.|T ?able|E ?xhibit)"
FIGURE = re.compile(rf"^\s*(?P<word>{CAPTION})\s*(?P<number>\d+)\s*[：:．.、\s]", re.IGNORECASE)
# CommonMark ATX headings require an ASCII space or tab after `#`, not NBSP footnote markers (`#\xa0...`).
MARKDOWN = re.compile(r"(?m)^[ \t]*(#{1,6})[ \t]+(.+?)[ \t]*#*[ \t]*$")
SEC_PART = re.compile(r"(?i)^[ \t\xa0]*(PART\s+[IVX]+)\s*(?:[.．:：\-—–]\s*|\s+)(.+?)[ \t\xa0]*$")
SEC_ITEM = re.compile(r"(?i)^[ \t\xa0]*(ITEM\s+\d+[A-Z]?)\s*(?:[.．:：\-—–]\s*|\s+)(.+?)[ \t\xa0]*$")
CN_CHAPTER = re.compile(r"^[ \t\xa0]*(第[一二三四五六七八九十百]+[章节部分篇])\s*[：:．.、\s]+(.+?)[ \t\xa0]*$")
CN_SUBHEAD = re.compile(r"^[ \t\xa0]*(?:([一二三四五六七八九十]+、|附注\s*[一二三四五六七八九十\d]+[、.．:：\s]+))(.+?)[ \t\xa0]*$")
FIN_STMT = re.compile(
    r"(?i)^(?:(?:CONDENSED\s+)?CONSOLIDATED\s+(?:STATEMENTS?\s+OF\s+[A-Za-z][A-Za-z\s,'’()\-&]+|BALANCE\s+SHEETS?)"
    r"|(?:INCOME|BALANCE|CASH\s+FLOWS?|(?:STOCKHOLDERS|SHAREHOLDERS)['’]?\s+EQUITY)\s+(?:STATEMENTS?|SHEETS?)"
    r"|STATEMENTS?\s+OF\s+(?:INCOME|OPERATIONS|COMPREHENSIVE\s+INCOME|CASH\s+FLOWS?|(?:STOCKHOLDERS|SHAREHOLDERS)['’]?\s+EQUITY))"
    r"(?:\s*\(Unaudited\))?$"
)
# Allow short numeric/page-number/table-tail glue before `Note N` (seen in HTML/PDF extractions like `4Note 6 - ...`)
# while anchoring the section start offset strictly at `Note`.
FIN_NOTE = re.compile(r"(?i)^(?:[+\-\d.,\s\xa0]{0,10})?(Note\s+(\d{1,2})\s*(?:[—–\-.:：]+|\s+)(.+))$")
FIN_STMT_VERB = re.compile(r"\b(?:include|includes|included|reflect|reflects|represent|represents|are|were|was|is|have|has|for the)\b")
MDA_HEADINGS = frozenset({
    "overview", "executive overview", "executive summary", "financial highlights", "summary of results",
    "business overview", "quarterly highlights", "results of operations", "financial results",
    "segment overview", "segment operating performance", "segment results", "segment information",
    "segment reporting", "segment profitability", "product and services performance",
    "gross margin", "operating expenses", "research and development", "other income (expense), net",
    "income taxes", "provision for income taxes", "financial condition",
    "liquidity and capital resources", "liquidity and material cash requirements", "capital resources",
    "cash flows", "debt", "share repurchases", "share repurchase program", "dividends",
    "contractual obligations", "purchase commitments and other contractual obligations",
    "off-balance sheet arrangements", "critical accounting policies and estimates",
    "critical accounting estimates", "recent accounting pronouncements", "recent accounting guidance",
    "non-gaap financial measures", "seasonality", "foreign currency", "forward-looking statements",
    "key metrics",
})
CROSS_REF = re.compile(
    r"(?i)\b(?:Part\s+([IVX]+)\s*,\s*Item\s+(\d+[A-Z]?)|Note\s+(\d{1,2})\b|Item\s+(\d+[A-Z]?)\b)"
    r"|(?:附注\s*([一二三四五六七八九十\d]+))|(?:第([一二三四五六七八九十]+[章节]))"
)
FILING_SUBHEAD_MIN_CHARS = 6000
MARKDOWN_LINK = re.compile(r"\]\(https?://")
CONTENTS = re.compile(r"(正文目录|目\s*录|contents)", re.IGNORECASE)
MAX_TITLE = 80


@dataclass(frozen=True)
class Line:
    """One laid-out text line of a PDF page: its text, dominant type size and left edge."""

    page: int
    text: str
    size: float
    x: float


def pdf_layout(path) -> tuple[list[Line], list[tuple[int, str, int]]]:
    """Lines with type size and left edge, and bookmarks as (depth, title, page), read with pypdf."""
    from pypdf import PdfReader

    reader = PdfReader(path)
    lines: list[Line] = []
    for number, page in enumerate(reader.pages, start=1):
        pieces: list[tuple[float, float, float, str]] = []

        def visit(text, cm, tm, font, size, pieces=pieces):
            if text.strip():
                scale = abs(tm[0]) or 1
                pieces.append((round(tm[5] * (cm[3] or 1) + cm[5], 1), tm[4] * (cm[0] or 1) + cm[4], size * scale, text))

        page.extract_text(visitor_text=visit)
        for baseline, group in _rows(pieces):
            text = "".join(piece[3] for piece in group).strip()
            if text:
                sizes = Counter()
                for piece in group:
                    sizes[round(piece[2], 1)] += len(piece[3].strip())
                lines.append(Line(number, text, sizes.most_common(1)[0][0], min(piece[1] for piece in group)))
    bookmarks: list[tuple[int, str, int]] = []

    def walk(items, depth):
        for item in items:
            if isinstance(item, list):
                walk(item, depth + 1)
            else:
                try:
                    bookmarks.append((depth, str(item.title).strip(), reader.get_destination_page_number(item) + 1))
                except Exception:
                    continue

    walk(reader.outline, 1)
    return lines, [mark for mark in bookmarks if mark[1]]


def _rows(pieces):
    """Group text pieces into rows by baseline, in reading order."""
    rows: dict[float, list] = {}
    for piece in pieces:
        key = next((existing for existing in rows if abs(existing - piece[0]) <= 1.5), piece[0])
        rows.setdefault(key, []).append(piece)
    return sorted(((baseline, sorted(group, key=lambda piece: piece[1])) for baseline, group in rows.items()), key=lambda row: -row[0])


def build(pages: list[dict], lines: list[Line] | None = None, bookmarks: list[tuple[int, str, int]] | None = None) -> dict:
    """The section tree and figure index of a document; `pages` holds `{"page", "text"}` in order."""
    texts = {page["page"]: page["text"] for page in pages}
    entries, figures, source = [], [], "pages"
    contents = _contents(pages, lines)
    if bookmarks:
        entries, source = [(depth, title, page) for depth, title, page in bookmarks if page in texts], "bookmarks"
    elif contents["sections"]:
        entries, source = contents["sections"], "contents"
    elif lines:
        entries = _type_headings(lines, len(pages))
        source = "type_sizes" if entries else source
    if not entries:
        entries = _markdown_headings(pages)
        source = "markdown" if entries else source
    skip = set(contents["pages"])
    nodes = _anchor(entries, texts, skip)
    if not nodes:
        filing = _filing_headings(pages, skip)
        if filing:
            source = "filing_headings"
            nodes = [{"title": title[: MAX_TITLE * 2], "level": depth, "page": page, "start": offset} for depth, title, page, offset in filing]
    first = pages[0]
    if nodes and (nodes[0]["page"], nodes[0]["start"]) > (first["page"], 0) and (
        any(page["text"].strip() for page in pages if page["page"] < nodes[0]["page"])
        or (nodes[0]["page"] == first["page"] and bool(re.sub(r"[\s#*_=\-–—]+", "", first["text"][: nodes[0]["start"]])))
    ):
        # Summaries, disclaimers and contents before the first heading stay reachable as their own node.
        nodes.insert(0, {"title": "Front matter", "level": 1, "page": first["page"], "start": 0, "kind": "front"})
    figures = _figures(pages, skip) or _anchor_figures(contents["figures"], texts, skip)
    return {"version": INDEX_VERSION, "source": source, "nodes": _spans(nodes, pages), "figures": _figure_spans(figures, nodes, pages)}


def _markdown_headings(pages) -> list[tuple[int, str, int]]:
    entries: list[tuple[int, str, int]] = []
    for page in pages:
        for match in MARKDOWN.finditer(page["text"]):
            title = match[2].strip()
            if not title or len(title) > MAX_TITLE * 2:
                continue
            if len(title) > MAX_TITLE and re.search(r"[.。]$", title):
                continue
            entries.append((len(match[1]), title, page["page"]))
    return entries


def _filing_headings(pages, skip: set[int]) -> list[tuple[int, str, int, int]]:
    """Structured regulatory filing headings (SEC PART/ITEM, Chinese chapter/section) with TOC and running-header removal."""
    raw: list[tuple[int, str, int, int]] = []
    for page in pages:
        if page["page"] in skip:
            continue
        for match in re.finditer(r"(?m)^[^\n]+$", page["text"]):
            line = match.group(0)
            if MARKDOWN_LINK.search(line) or len(line) > 140:
                continue
            for pattern, depth, require_latin in ((SEC_PART, 1, True), (SEC_ITEM, 2, True), (CN_CHAPTER, 1, False)):
                hit = pattern.match(line)
                if not hit:
                    continue
                tail = re.sub(r"[\s\xa0]+", " ", hit.group(2)).strip()
                if len(tail) < 3 or len(tail) > 110 or re.search(r"[。；;，,]$", tail) or re.search(r"\.\s+[A-Z]", tail):
                    break
                if require_latin and not re.search(r"[A-Za-z]{4,}", tail):
                    break
                title = re.sub(r"[\s\xa0]+", " ", hit.group(0)).strip()
                raw.append((depth, title, page["page"], match.start()))
                break
    if len(raw) < 2:
        return []
    # Drop repeated running page headers (same heading appearing 3+ times across pages).
    keys = [_squash(title).casefold() for _, title, _, _ in raw]
    counts = Counter(keys)
    filtered = [(depth, title, page, offset, key) for (depth, title, page, offset), key in zip(raw, keys) if counts[key] < 3]
    if len(filtered) < 2:
        return []
    # Drop a front-matter TOC prefix when its first heading repeats later and every prefix heading reappears in the body.
    fkeys = [item[4] for item in filtered]
    for index in range(1, len(fkeys)):
        if fkeys[index] == fkeys[0] and set(fkeys[:index]) <= set(fkeys[index:]):
            filtered = filtered[index:]
            break
    headings = [(depth, title, page, offset) for depth, title, page, offset, _ in filtered]
    return _filing_subheadings(pages, headings)


def _filing_subheadings(pages, headings: list[tuple[int, str, int, int]]) -> list[tuple[int, str, int, int]]:
    """Decompose large leaf regulatory filing sections (e.g. 10-Q Item 1 Financial Statements, Item 2 MD&A, or
    Chinese statutory chapters) into deterministic L3 sub-sections with exact byte-immutable offsets."""
    if not headings:
        return headings
    page_order = [page["page"] for page in pages]
    texts = {page["page"]: page["text"] for page in pages}
    last_page = page_order[-1]
    last_end = len(texts[last_page])
    expanded: list[tuple[int, str, int, int]] = []
    for idx, (depth, title, page, offset) in enumerate(headings):
        expanded.append((depth, title, page, offset))
        nxt = headings[idx + 1] if idx + 1 < len(headings) else None
        # Only decompose leaf filing spans (a PART heading immediately followed by an ITEM child is not a leaf).
        if nxt is not None and nxt[0] > depth:
            continue
        end_page, end_offset = (nxt[2], nxt[3]) if nxt is not None else (last_page, last_end)
        slices: list[tuple[int, int, str]] = []
        total_chars = 0
        for num in page_order:
            if num < page or num > end_page:
                continue
            full = texts[num]
            s = offset if num == page else 0
            e = end_offset if num == end_page else len(full)
            if e > s:
                seg = full[s:e]
                slices.append((num, s, seg))
                total_chars += len(seg)
        if total_chars < FILING_SUBHEAD_MIN_CHARS:
            continue
        expanded.extend(_extract_filing_children(slices, title, depth))
    return expanded


def _extract_filing_children(slices: list[tuple[int, int, str]], parent_title: str, parent_level: int) -> list[tuple[int, str, int, int]]:
    lower = parent_title.lower()
    is_fin = ("item 1." in lower or "item 1 " in lower or "item 8" in lower) and "financial statements" in lower
    is_mda = ("item 2" in lower or "item 7" in lower) and ("discussion" in lower or "analysis" in lower or "management" in lower)
    is_cn = bool(CN_CHAPTER.match(parent_title))
    if not (is_fin or is_mda or is_cn):
        return []
    child_level = min(parent_level + 1, 4)
    found: list[tuple[int, str, int, int]] = []
    seen_stmt: set[str] = set()
    seen_mda: set[str] = set()
    last_note = 0
    for page_num, base_offset, seg in slices:
        for match in re.finditer(r"(?m)^[^\n]+$", seg):
            raw = match.group(0)
            if "\t" in raw or "|" in raw or "$" in raw or MARKDOWN_LINK.search(raw):
                continue
            clean = re.sub(r"[\s\xa0]+", " ", raw).strip()
            if not clean or len(clean) > 110 or re.search(r"[。.;,:：]$", clean):
                continue
            if is_fin:
                nm = FIN_NOTE.match(raw)
                if nm:
                    note_text = re.sub(r"[\s\xa0]+", " ", nm.group(1)).strip()
                    num = int(nm.group(2))
                    tail = re.sub(r"[\s\xa0]+", " ", nm.group(3)).strip()
                    if (
                        3 <= len(tail) <= 95
                        and re.search(r"[A-Za-z]{3,}", tail)
                        and not re.search(r"\.\s+[A-Z]", tail)
                        and not re.search(r"\d{2,}", tail)
                        and not re.search(r"[.;,:]$", tail)
                        and ((last_note == 0 and num == 1) or (last_note > 0 and 0 < num - last_note <= 5))
                    ):
                        last_note = num
                        found.append((child_level, note_text[: MAX_TITLE * 2], page_num, base_offset + match.start() + nm.start(1)))
                    continue
                if last_note == 0 and FIN_STMT.match(clean) and not FIN_STMT_VERB.search(clean) and not re.search(r"\d", clean):
                    key = re.sub(r"\(unaudited\)", "", clean, flags=re.IGNORECASE)
                    key = re.sub(r"[^a-z]+", "", key.lower())
                    if key not in seen_stmt:
                        seen_stmt.add(key)
                        found.append((child_level, clean[: MAX_TITLE * 2], page_num, base_offset + match.start()))
            elif is_mda:
                key = clean.lower()
                if key in MDA_HEADINGS and key not in seen_mda:
                    seen_mda.add(key)
                    found.append((child_level, clean[: MAX_TITLE * 2], page_num, base_offset + match.start()))
            elif is_cn:
                cm = CN_SUBHEAD.match(raw)
                if cm and len(clean) <= 80 and not re.search(r"[。；;，,：:]$", clean):
                    tail = re.sub(r"[\s\xa0]+", " ", cm.group(2)).strip()
                    if len(tail) >= 2:
                        found.append((child_level, clean[: MAX_TITLE * 2], page_num, base_offset + match.start()))
    if is_cn and len(found) < 2:
        return []
    return found


def extract_refs(text: str, own_title: str = "", limit: int = 12) -> list[str]:
    """Deterministic internal cross-references mentioned in a section (e.g. Note 14, Item 1A, Part II Item 1, 附注十四)."""
    own_keys: set[str] = set()
    if own_title:
        for hit in CROSS_REF.finditer(own_title):
            own_keys.add(_format_ref(hit).casefold())
    refs: list[str] = []
    seen: set[str] = set()
    for hit in CROSS_REF.finditer(text):
        label = _format_ref(hit)
        key = label.casefold()
        if not label or key in own_keys or key in seen:
            continue
        seen.add(key)
        refs.append(label)
        if len(refs) >= limit:
            break
    return refs


def _format_ref(hit: re.Match[str]) -> str:
    if hit.group(1) and hit.group(2):
        return f"Part {hit.group(1).upper()}, Item {hit.group(2).upper()}"
    if hit.group(3):
        return f"Note {int(hit.group(3))}"
    if hit.group(4):
        return f"Item {hit.group(4).upper()}"
    if hit.group(5):
        return f"附注{hit.group(5)}"
    if hit.group(6):
        return f"第{hit.group(6)}"
    return ""


def _contents(pages, lines):
    """Entries of printed contents pages: (depth, title, printed page), split into sections and figures."""
    by_page = {}
    if lines:
        for line in lines:
            by_page.setdefault(line.page, []).append(line)
    sections, figures, found = [], [], []
    for page in pages[: min(len(pages), 10)]:
        rows = by_page.get(page["page"]) or [Line(page["page"], text, 0.0, 0.0) for text in page["text"].splitlines()]
        parsed, pending = [], None
        for row in rows:
            text = row.text.strip()
            match = LEADER.match(text)
            if match:
                parsed.append((row.x, ((pending.text.strip() + " ") if pending else "") + match["title"], int(match["page"])))
                pending = None
            elif LEADER_TAIL.match(text) and pending is not None:
                parsed.append((pending.x, pending.text.strip(), int(LEADER_TAIL.match(text)["page"])))
                pending = None
            elif text and not CONTENTS.fullmatch(text) and len(text) <= MAX_TITLE * 2:
                pending = row
            else:
                pending = None
        if len(parsed) < 3:
            continue
        found.append(page["page"])
        levels = sorted({round(x) for x, _, _ in parsed})
        for x, title, printed in parsed:
            depth = levels.index(round(x)) + 1 if lines else _numbered_depth(title)
            (figures if FIGURE.match(title) else sections).append((min(depth, 4), title.strip(), printed))
    offset = _page_offset(sections + figures, pages, set(found))

    def shift(entries):
        return [(depth, title, printed + offset) for depth, title, printed in entries if 1 <= printed + offset <= len(pages)]

    return {"sections": shift(sections), "figures": shift(figures), "pages": found}


def _numbered_depth(title):
    if re.match(r"^\d+(\.\d+)+", title):
        return title.split()[0].count(".") + 1
    if re.match(r"^[（(][一二三四五六七八九十]+[)）]", title):
        return 2
    return 1


def _page_offset(entries, pages, skip):
    """The shift from printed page numbers to page order, voted by where titles actually appear."""
    votes = Counter()
    numbers = [page["page"] for page in pages]
    for _, title, printed in entries[:40]:
        key = _squash(title)[:24]
        if len(key) < 2:
            continue
        for page in pages:
            if page["page"] in skip or abs(page["page"] - printed) > 4:
                continue
            if key in _squash(page["text"]):
                votes[page["page"] - printed] += 1
                break
    return votes.most_common(1)[0][0] if votes and numbers else 0


def _type_headings(lines, page_count):
    """Short lines set clearly larger than body text, excluding running heads repeated across pages."""
    sizes = Counter()
    for line in lines:
        sizes[line.size] += len(line.text)
    if not sizes:
        return []
    body = sizes.most_common(1)[0][0]
    repeated = Counter(_furniture_key(line.text) for line in lines)
    threshold = max(2, page_count * 0.3)
    candidates = []
    for index, line in enumerate(lines):
        if not (
            line.size >= body + 1.5
            and 2 <= len(line.text) <= MAX_TITLE
            and repeated[_furniture_key(line.text)] < threshold
            and not FIGURE.match(line.text)
            and not re.search(r"[。；;，,]$", line.text)
            and not re.fullmatch(r"[\d\s.%-]+", line.text)
        ):
            continue
        previous = candidates[-1] if candidates else None
        if previous and previous[0] == index - 1 and previous[1].page == line.page and previous[1].size == line.size:
            # A heading wrapped onto the next line at the same size is one heading.
            candidates[-1] = (index, Line(line.page, f"{previous[1].text} {line.text}", line.size, previous[1].x))
        else:
            candidates.append((index, line))
    candidates = [line for _, line in candidates]
    ladder = sorted({line.size for line in candidates}, reverse=True)
    return [(min(ladder.index(line.size) + 1, 3), line.text, line.page) for line in candidates]


def _furniture_key(text):
    return re.sub(r"\d+", "#", re.sub(r"\s+", "", text))


def _squash(text):
    return re.sub(r"\s+", "", text)


def _locate(text, title, after=0):
    """Offset of `title` in `text` ignoring whitespace, at or after `after`; None when absent."""
    key = _squash(title)
    if not key:
        return None
    positions = [index for index, char in enumerate(text) if not char.isspace()]
    squashed = "".join(text[index] for index in positions)
    first = next((index for index, position in enumerate(positions) if position >= after), len(positions))
    found = squashed.find(key, first)
    if found < 0 and len(key) > 12:
        found = squashed.find(key[:12], first)
    return positions[found] if found >= 0 else None


def _anchor(entries, texts, skip):
    """Place each entry at its title's offset on its page (or the next pages), keeping document order."""
    nodes, cursor = [], (0, 0)
    for depth, title, page in entries:
        title = title.strip()[:MAX_TITLE * 2]
        placed = None
        for candidate in range(max(page, cursor[0]), min(page + 3, max(texts) + 1)):
            if candidate in skip or candidate not in texts:
                continue
            offset = _locate(texts[candidate], title, cursor[1] if candidate == cursor[0] else 0)
            if offset is not None:
                placed = (candidate, offset)
                break
        if placed is None:
            target = max(page, cursor[0])
            placed = (target, cursor[1] if target == cursor[0] else 0)
        cursor = placed
        nodes.append({"title": title, "level": depth, "page": placed[0], "start": placed[1]})
    return nodes


def _spans(nodes, pages):
    """Close each node where the next node of the same or a higher level begins; assign ids and parents."""
    last = pages[-1]
    result, stack = [], []
    for index, node in enumerate(nodes):
        following = next((later for later in nodes[index + 1 :] if later["level"] <= node["level"]), None)
        end_page, end = (following["page"], following["start"]) if following else (last["page"], len(last["text"]))
        if (end_page, end) <= (node["page"], node["start"]):
            end_page, end = node["page"], len(next(page["text"] for page in pages if page["page"] == node["page"]))
        while stack and stack[-1]["level"] >= node["level"]:
            stack.pop()
        item = {"kind": "section", **node, "id": f"n{index + 1}", "parent": stack[-1]["id"] if stack else None, "end_page": end_page, "end": end}
        result.append(item)
        stack.append(item)
    return result


def _figures(pages, skip):
    """Figure and table captions found in body text: (number, caption, page, offset)."""
    found = {}
    for page in pages:
        if page["page"] in skip:
            continue
        for match in re.finditer(rf"(?m)^[ \t]*({CAPTION}\s*\d+\s*[：:．.][^\n]{{0,240}})", page["text"]):
            # Side-by-side figures share a caption line: each caption starts its own entry.
            line, base = match[1], match.start(1)
            starts = [0] + [hit.start() for hit in re.finditer(rf"{CAPTION}\s*\d+\s*[：:]", line)][1:]
            for begin, finish in zip(starts, starts[1:] + [len(line)]):
                caption = line[begin:finish].strip()
                number = FIGURE.match(caption)
                key = (number["word"].replace(" ", "").lower(), number["number"]) if number else caption
                # The caption word is shown whole ("T able 2" reads "Table 2"); its offset still anchors the original.
                shown = re.sub(r"^(F) ?(ig)|^(T) ?(able)|^(E) ?(xhibit)", lambda hit: "".join(part for part in hit.groups() if part), caption)
                found.setdefault(key, (shown[:MAX_TITLE * 2], page["page"], base + begin))
    return [(caption, page, offset) for caption, page, offset in found.values()]


def _anchor_figures(entries, texts, skip):
    placed = []
    for _, title, page in entries:
        offset = _locate(texts.get(page, ""), title) if page not in skip else None
        placed.append((title, page, offset or 0))
    return placed


def _figure_spans(figures, nodes, pages):
    """A figure runs from its caption to the next caption or section start on the same page."""
    texts = {page["page"]: page["text"] for page in pages}
    starts = sorted([(page, offset) for _, page, offset in figures] + [(node["page"], node["start"]) for node in nodes])
    result = []
    for index, (caption, page, offset) in enumerate(sorted(figures, key=lambda item: (item[1], item[2]))):
        end = next((start for start_page, start in starts if start_page == page and start > offset), len(texts[page]))
        result.append({"id": f"f{index + 1}", "title": caption[:MAX_TITLE * 2], "page": page, "start": offset, "end": end})
    return result

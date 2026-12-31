"""One retrieval core under find and lookup (platform design §69).

Each kind an agent searches (a Library source, an output, a study, a factor, a skill, an agent, a memory entry, a file,
a tool) has an adapter that writes its documents here: chunks of text with the field each is (a title, a summary, or
text that is cited) and a locator for where it sits. The core filters by what the caller may read before any recall,
ranks lexically (BM25 over a trigram index, with two-character Chinese terms matched directly) and by meaning (a local
multilingual embedding, when one is configured), fuses the two by reciprocal rank, reranks when a cross-encoder is
configured, keeps at most three chunks of a document, and says how it ranked and what was unavailable.

Title and summary chunks are selection aids: a reader reads the original before citing. Only text chunks carry a
locator that may be cited. A path that fails or has no model returns nothing and is named; lexical always answers.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import math
import os
import re
import sqlite3
import threading
import time
import unicodedata
from bisect import bisect_right
from contextlib import closing
from dataclasses import dataclass, field
from typing import Callable, Protocol

import numpy as np

from raqs import retrieval_models

# Field weights for lexical scores: a title or summary that holds the words speaks for the whole section.
WEIGHTS = {"title": 3.0, "summary": 2.0, "text": 1.0}
PER_PATH = 20
RRF_K = 60
PER_DOCUMENT = 3
# At most this many passages of one place reach the shortlist, so one long page cannot fill it (§69.15).
PER_PLACE = 3
# The longest passage indexed and reranked, in estimated tokens: a cross-encoder's cost grows with the square of its
# input, so a long page is read as passages, every word kept, and not as one input (§69.15).
PASSAGE_TOKENS = 800
# How long one search reranks. An ONNX run cannot be interrupted, so this is checked between passages; bounded passages
# keep each run short, and what was not reached keeps its fused order.
RERANK_SECONDS = 30.0
# Below this reranker score (a logit) the best match is weak (§69.5 step 7): on the constructed library every true
# negative's best scored -1.76 or less, and nine positives in ten 0.98 or more with summaries, -0.88 without (§69.7a).
WEAK_LOGIT = -1.5
# Function words that say nothing about what is wanted (the union of the asset recall's and the tool ranking's lists).
STOPWORDS = frozenset(
    "the and for with what which when where how does this that these those its are was were from into onto than then they "
    "them their there have has had can could should would will your you our about before after much more most some any "
    "all in my of a an to on at by is it be as or not do did me we us i".split()
)
CJK = re.compile(r"[㐀-鿿]+")
LATIN = re.compile(r"[a-z0-9_]+(?:[.%][0-9a-z_]+)*%?")


def normalise(text: str) -> str:
    return unicodedata.normalize("NFKC", text).casefold()


def normalise_with_map(text: str) -> tuple[str, list[int], list[int]]:
    """Return `(folded, folded_to_raw, raw_to_folded)` matching `normalise(text)` exactly.

    - `folded_to_raw[f]` is the exact starting character offset in `text` whose Unicode cluster
      produced `folded[f]` (with sentinel `folded_to_raw[len(folded)] = len(text)`).
    - `raw_to_folded[r]` is the earliest offset in `folded` whose mapped raw start is `>= r`
      (with sentinel `raw_to_folded[len(text)] = len(folded)`), so searching `folded` from
      `pos=raw_to_folded[floor]` never returns a hit starting before raw `floor` and never
      splits combining diacritics, Roman numerals (`Ⅲ`), ligatures (`ﬁ`/`ﬂ`), or units (`㎡`).
    """
    n = len(text)
    if text.isascii():
        folded = text.lower()
        identity = list(range(n + 1))
        return folded, identity, identity
    folded_parts: list[str] = []
    folded_to_raw: list[int] = []
    i = 0
    while i < n:
        start = i
        i += 1
        while i < n:
            ch = text[i]
            cp = ord(ch)
            # Group combining marks, Hangul Jamo medial/final, and NFKC contraction continuations
            # (e.g. halfwidth katakana voicing marks \uff9e/\uff9f whose NFKD starts with a combining mark,
            # MCA-RB2-01) with their base character so piecewise NFKC equals whole-string NFKC.
            if unicodedata.combining(ch) != 0 or 0x1160 <= cp <= 0x11FF:
                i += 1
            else:
                decomposed = unicodedata.normalize("NFKD", ch)
                if decomposed and unicodedata.combining(decomposed[0]) != 0:
                    i += 1
                else:
                    break
        piece = normalise(text[start:i])
        folded_parts.append(piece)
        folded_to_raw.extend([start] * len(piece))
    folded = "".join(folded_parts)
    exact = normalise(text)
    if folded != exact:
        # Rare multi-character NFKC contractions not covered by cluster grouping: align monotonically via
        # SequenceMatcher so suffix coordinates stay exact and raw_to_folded stays strictly non-decreasing.
        aligned: list[int] = []
        matcher = difflib.SequenceMatcher(None, folded, exact, autojunk=False)
        for tag, i1, i2, j1, j2 in matcher.get_opcodes():
            if tag == "equal":
                aligned.extend(folded_to_raw[i1:i2])
            elif j2 > j1:
                if i1 < len(folded_to_raw):
                    anchor = folded_to_raw[i1]
                elif aligned:
                    anchor = aligned[-1]
                else:
                    anchor = n
                aligned.extend([anchor] * (j2 - j1))
        # Enforce monotone non-decreasing raw positions within [0, n].
        last_raw = 0
        for idx, pos in enumerate(aligned):
            clamped = max(last_raw, min(n, pos))
            aligned[idx] = clamped
            last_raw = clamped
        folded = exact
        folded_to_raw = aligned
    folded_to_raw.append(n)
    # Derive raw_to_folded directly from the final monotone folded_to_raw so every index is guaranteed
    # non-decreasing and within [0, len(folded)] (MCA-RB2-01).
    f_end = len(folded)
    raw_to_folded: list[int] = [f_end] * (n + 1)
    f_idx = 0
    for r in range(n + 1):
        while f_idx < f_end and folded_to_raw[f_idx] < r:
            f_idx += 1
        raw_to_folded[r] = f_idx
    return folded, folded_to_raw, raw_to_folded


def terms(query: str) -> tuple[list[str], list[str]]:
    """The query's Latin words (two characters or more, such as IC or PE, or any number) and its Chinese runs,
    stopwords dropped."""
    text = normalise(query)
    latin = [word for word in LATIN.findall(text) if word not in STOPWORDS and (len(word) >= 2 or any(ch.isdigit() for ch in word))]
    return list(dict.fromkeys(latin)), list(dict.fromkeys(CJK.findall(text)))


def latin_term_pattern(word: str) -> re.Pattern[str]:
    """Single authoritative boundary matcher for Latin query terms (CX-RA-17).

    Short Latin tokens (< 3 chars, e.g. `ic`, `pe`, `v2`) enforce alphanumeric boundaries
    `(?<![a-z0-9])...(?![a-z0-9])` matching `_lexical`, so `ic` matches `IC`, `ＩＣ` (NFKC), and
    `rank_ic`/`ic_ir`, while rejecting `price`, `ic2`, and `2ic`. Longer tokens (>= 3 chars) keep
    substring matching consistent with FTS5 trigram indexing.
    """
    escaped = re.escape(word)
    if len(word) < 3:
        return re.compile(rf"(?<![a-z0-9]){escaped}(?![a-z0-9])")
    return re.compile(escaped)


def match_query_terms(
    text: str,
    latin: list[str],
    cjk: list[str],
    *,
    floor: int = 0,
) -> list[tuple[str, int]]:
    """Return `(term, raw_offset)` pairs for every query term matching `text` at or after raw character
    `floor`, using the single authoritative `latin_term_pattern` + NFKC coordinate map (CX-RA-17 / raqs-search-0757).

    Searching `folded` with `pos=raw_to_folded[floor]` preserves the true character preceding `floor`
    (so `min_offset` never creates a false boundary inside a longer word) while mapping matched
    offsets cleanly back to exact raw character coordinates in `text`.
    """
    folded, folded_to_raw, raw_to_folded = normalise_with_map(text)
    raw_floor = max(0, min(floor, len(text)))
    start = raw_to_folded[raw_floor]
    matched: list[tuple[str, int]] = []
    for word in latin:
        found_match = latin_term_pattern(word).search(folded, start)
        if found_match is not None:
            matched.append((word, folded_to_raw[found_match.start()]))
    for run in cjk:
        pos = folded.find(run, start)
        if pos != -1:
            matched.append((run, folded_to_raw[pos]))
    return matched


@dataclass(frozen=True)
class Chunk:
    """A piece of a document that is matched: its field and where it sits. `locator` is the kind's own address (a
    source's section, page and offset; an output's heading), returned as it was written. Optional `context` (section
    heading) and `doc_context` (document identity for unrestricted multi-document search) enrich semantic embedding and
    reranking without mutating verbatim `text` or shifting citation offsets."""

    field: str
    text: str
    locator: dict = field(default_factory=dict)
    context: str = ""
    doc_context: str = ""


_BLANK_LINES = re.compile(r"\n(?:[ \t\r\xa0]*\n)+")
_INLINE_SPACE = re.compile(r"[ \t\xa0]{2,}")


def _fold_prefix(value: str) -> str:
    return re.sub(r"\s+", "", value).casefold()


def semantic_text(text: str, context: str = "", doc_context: str = "") -> str:
    """Compact noisy extraction whitespace (e.g. sparse HTML table cells) and prepend non-redundant structural/document
    context for semantic models only; stored verbatim chunk text and exact citation offsets remain untouched."""
    cleaned = text.replace("\r\n", "\n").replace("\r", "\n").replace("\xa0", " ")
    cleaned = _BLANK_LINES.sub("\n", cleaned)
    cleaned = _INLINE_SPACE.sub(" ", cleaned).strip()
    parts: list[str] = []
    doc_clean = _INLINE_SPACE.sub(" ", doc_context.replace("\xa0", " ")).strip()
    sec_clean = _INLINE_SPACE.sub(" ", context.replace("\xa0", " ")).strip()
    folded_body = _fold_prefix(cleaned[: max(len(sec_clean) * 2 + 64, 160)])
    if doc_clean and _fold_prefix(doc_clean) not in folded_body:
        parts.append(doc_clean)
    if sec_clean and not folded_body.startswith(_fold_prefix(sec_clean)):
        parts.append(sec_clean)
    if not parts:
        return cleaned
    return f"[{' | '.join(parts)}]\n{cleaned}"


@dataclass(frozen=True)
class Document:
    kind: str
    id: str
    version: str
    title: str
    chunks: tuple[Chunk, ...]
    created: float = 0.0


_TOKEN = re.compile(r"[㐀-鿿豈-﫿]|[A-Za-z0-9]{1,24}|\S")
# Where a passage may end, the best first; each ends after its separator, so the passages rebuild the text exactly.
_BOUNDARIES = (
    re.compile(r"\n\s*\n"),
    re.compile(r"\n"),
    re.compile(r"[.!?;][\"'”’)）\]]*\s+|[。！？；][\"'”’)）\]]*\s*"),
    re.compile(r"\s+"),
)


def passages(text: str, limit: int = PASSAGE_TOKENS) -> list[tuple[int, str]]:
    """A text as (offset, passage) pairs of at most `limit` estimated tokens, cut at a paragraph, line, sentence or word
    boundary in the later half of what fits. Nothing is dropped and nothing overlaps: the passages join into the text.
    Characters would not bound cost: 1,442 characters of Chinese ran to 881 tokens and 1,918 of English to 489 (§69.15).
    A CJK character counts one token and a word about one per six letters, which errs long, so no model is needed."""
    ends: list[int] = []
    used: list[int] = []
    total = 0
    for match in _TOKEN.finditer(text):
        total += 1 + len(match.group()) // 6
        ends.append(match.end())
        used.append(total)
    if total <= limit:
        return [(0, text)]
    pieces: list[tuple[int, str]] = []
    start, spent = 0, 0
    while start < len(text):
        reach = bisect_right(used, spent + limit)
        if reach >= len(ends):
            pieces.append((start, text[start:]))
            break
        end = ends[reach - 1]
        cut = end
        for boundary in _BOUNDARIES:
            found = [match.end() for match in boundary.finditer(text, start + (end - start) // 2, end)]
            if found:
                cut = found[-1]
                break
        pieces.append((start, text[start:cut]))
        start = cut
        spent = used[bisect_right(ends, cut) - 1]
    return pieces


def passage_chunks(text: str, locator: dict, limit: int = PASSAGE_TOKENS, *, context: str = "", doc_context: str = "") -> list[Chunk]:
    """A long text's chunks, each located at its own exact offset; a short text stays one chunk."""
    start = locator.get("offset") or 0
    return [Chunk("text", piece, {**locator, "offset": start + at}, context=context, doc_context=doc_context) for at, piece in passages(text, limit)]


class _Held:
    """A local model loaded on first use and let go after an idle stretch, so an engine that is not searching holds
    none (§69.6). A missing runtime or model leaves it unavailable, named, never failing a search."""

    def __init__(self, model: str, *, idle_seconds: float = 600, cache_dir: str | None = None):
        self.model, self.idle_seconds, self.cache_dir = model, idle_seconds, cache_dir
        self.cache_key = retrieval_models.cache_key(model)
        self._loaded = None
        self._lock = threading.Lock()
        self._timer: threading.Timer | None = None
        self.unavailable: str | None = None

    def _load(self):
        raise NotImplementedError

    def _get(self):
        with self._lock:
            if self._loaded is None and self.unavailable is None:
                try:
                    self._loaded = self._load()
                except Exception as error:  # noqa: BLE001 - any failure leaves the path unavailable, named
                    self.unavailable = f"{type(error).__name__}: {str(error)[:200]}"
            if self._timer:
                self._timer.cancel()
            if self._loaded is not None:
                self._timer = threading.Timer(self.idle_seconds, self._release)
                self._timer.daemon = True
                self._timer.start()
            return self._loaded

    def _release(self):
        with self._lock:
            if self._loaded is not None:
                self.unavailable = None
            self._loaded = None

    @property
    def loaded(self) -> bool:
        """Whether the model is in memory now: a quick search uses it only then, never waiting on a load."""
        return self._loaded is not None

    def _options(self) -> dict:
        return {"cache_dir": self.cache_dir} if self.cache_dir else {}


def embedding_batch_size(model) -> int:
    """Bound padded attention by the loaded tokenizer window, preserving whole items and the library's task route.

    The existing indexer hands over64 chunks. Short windows keep that effective batch; a long or unknown window
    uses a smaller inference batch, down to one full source. A single long item still has its model-native cost.
    """
    implementation = getattr(model, "model", None)
    if implementation is None:
        implementation = model
    truncation = getattr(getattr(implementation, "tokenizer", None), "truncation", None)
    window = truncation.get("max_length") if isinstance(truncation, dict) else None
    if type(window) is not int or window <= 0:
        return 1
    return min(256, max(1, (64 * 512**2) // window**2))


class Embedder(_Held):
    """A multilingual embedding model, with the prefixes its family asks for on queries and passages."""

    def __init__(self, model: str, *, query_prefix: str = "", passage_prefix: str = "", idle_seconds: float = 600, cache_dir: str | None = None):
        super().__init__(model, idle_seconds=idle_seconds, cache_dir=cache_dir)
        self.query_prefix, self.passage_prefix = query_prefix, passage_prefix

    def _load(self):
        if self.model == retrieval_models.EMBEDDING:
            if self.query_prefix or self.passage_prefix:
                raise ValueError("The local Jina model owns its retrieval prefixes")
            return retrieval_models.LocalEmbedding(self.cache_dir)
        from fastembed import TextEmbedding

        return TextEmbedding(self.model, **self._options())

    def embed(self, texts: list[str], *, query: bool) -> np.ndarray | None:
        model = self._get()
        if model is None:
            return None
        prefix = self.query_prefix if query else self.passage_prefix
        items = [prefix + text for text in texts]
        # A model with retrieval tasks (jina-embeddings-v3) sets the query or passage task here; plain `embed` would embed
        # every query as a passage (94, 10-25). For the others these add nothing, so the family's prefixes still apply.
        batch = embedding_batch_size(model)
        try:
            vectors = np.asarray(list(model.query_embed(items, batch_size=batch) if query else model.passage_embed(items, batch_size=batch)), dtype=np.float32)
        except Exception as error:
            if isinstance(error, retrieval_models.InputLimit):
                raise
            if self.model != retrieval_models.EMBEDDING:
                raise
            self.unavailable = f"{type(error).__name__}: local Jina inference unavailable"
            return None
        self.unavailable = None
        norms = np.linalg.norm(vectors, axis=1, keepdims=True)
        return vectors / np.where(norms == 0, 1, norms)


class Reranker(_Held):
    """A multilingual cross-encoder for the fused shortlist."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._scoring = threading.Lock()

    def _load(self):
        if self.model == retrieval_models.RERANKER:
            return retrieval_models.LocalReranker(self.cache_dir)
        from fastembed.rerank.cross_encoder import TextCrossEncoder

        return TextCrossEncoder(self.model, **self._options())

    def scores(self, query: str, texts: list[str]) -> list[float] | None:
        model = self._get()
        if self.model == retrieval_models.RERANKER and model is not None:
            try:
                result = model.scores(query, texts)
                self.unavailable = None
                return result
            except Exception as error:
                self.unavailable = str(error) if isinstance(error, retrieval_models.InputLimit) else f"{type(error).__name__}: local Jina inference unavailable"
                return None
        if model is None:
            return None
        # One passage at a time: the library's default batch of 64 pads the whole shortlist to its longest input. Searches
        # take turns, since two running together each go slower (§69.15). What the deadline does not reach is left out.
        scored: list[float] = []
        deadline = time.monotonic() + RERANK_SECONDS
        for text in texts:
            left = deadline - time.monotonic()
            if left <= 0 or not self._scoring.acquire(timeout=left):
                break
            try:
                scored.extend(float(score) for score in model.rerank(query, [text], batch_size=1))
            finally:
                self._scoring.release()
        return scored

    @property
    def score_kind(self) -> str:
        return "listwise_cosine_uncalibrated" if self.model == retrieval_models.RERANKER else "logit"


@dataclass
class Configured:
    """How this engine process ranks: one per process, since the service keeps an App per worker thread and a model
    loaded per thread would hold several copies (§69.6). Set by the Studio's switch `retrieval` when it opens."""

    mode: str = "hybrid"
    embedder: Embedder | None = None
    reranker: Reranker | None = None


PROCESS = Configured()

# Models download once into the user's cache, shared by every workspace and copy on this machine (not a temp directory,
# which the system clears).
MODEL_CACHE = "~/.cache/raqs/fastembed"
# What some models expect before a query or a passage, as their cards say.
PREFIXES = {
    "intfloat/multilingual-e5-large": ("query: ", "passage: "),
    "Qwen/Qwen3-Embedding-0.6B-Q": ("Instruct: Given a question, retrieve passages of research material that answer it\nQuery: ", ""),
    "Qwen/Qwen3-Embedding-0.6B": ("Instruct: Given a question, retrieve passages of research material that answer it\nQuery: ", ""),
}


def configure(embedding_model: str | None, rerank_model: str | None) -> None:
    """Set the process's models from the engine's settings; they load when first used."""
    from pathlib import Path

    cache = str(Path(os.environ.get("RAQS_MODEL_CACHE_DIR") or MODEL_CACHE).expanduser())
    query, passage = PREFIXES.get(embedding_model or "", ("", ""))
    PROCESS.embedder = Embedder(embedding_model, query_prefix=query, passage_prefix=passage, cache_dir=cache) if embedding_model else None
    PROCESS.reranker = Reranker(rerank_model, cache_dir=cache) if rerank_model else None


def adapters(app) -> list[Adapter]:
    """Every kind the core indexes, kept current in the background (§69.8), so a turn's quick recall finds vectors made:
    Library sources, outputs, studies, factors, active assets, memory entries and workspace files. A recall also indexes
    the versions it offers that are not active (a unit's pinned ones, a replay's candidate)."""
    from raqs.assets import AssetAdapter
    from raqs.factor_library import FactorAdapter
    from raqs.memory import MemoryAdapter
    from raqs.outputs import OutputAdapter
    from raqs.resources import SourceAdapter
    from raqs.studies import StudyAdapter
    from raqs.workspace_index import FileAdapter

    return [SourceAdapter(app.resources), OutputAdapter(app.store), StudyAdapter(app.studies), FactorAdapter(app.store), AssetAdapter(app.assets, []), MemoryAdapter(app.memory), FileAdapter(app.store.root)]


def start_indexer(open_app, *, interval: float = 15.0, batch: int = 64) -> threading.Thread:
    """One background worker per process: keeps every kind's entries current and embeds what has no vector yet, a
    small batch at a time, and gives way to live numerical work holding or waiting for this process's compute slots,
    so a first pass over a large
    library never competes with it (§69.3). It prunes vectors of models no longer configured once."""
    import logging

    from raqs.process import computing

    log = logging.getLogger("raqs.retrieval")

    def loop():
        app, pruned = None, False
        while True:
            time.sleep(interval)
            try:
                if PROCESS.mode == "lexical" or PROCESS.embedder is None or (PROCESS.embedder.unavailable and not PROCESS.embedder.loaded):
                    continue
                app = app or open_app()
                if not pruned:
                    with app.store.transaction():
                        app.retrieval.prune_vectors((PROCESS.embedder.cache_key,))
                    pruned = True
                if computing():
                    continue
                for adapter in adapters(app):
                    app.retrieval.refresh(adapter)
                app.retrieval.embed_pending(batch)
            except Exception as error:  # noqa: BLE001 - the indexer is best-effort; search never waits on it
                log.warning("retrieval indexer: %s", error)

    worker = threading.Thread(target=loop, daemon=True, name="retrieval-indexer")
    worker.start()
    return worker


def text_sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _cjk_bigrams(text: str) -> set[str]:
    """Unique overlapping CJK 2-grams from normalized text for indexed lexical recall without Python chunk scans."""
    return {run[i : i + 2] for run in CJK.findall(text) if len(run) >= 2 for i in range(len(run) - 1)}


def ensure_tables(db: sqlite3.Connection) -> None:
    db.executescript(
        """
        CREATE TABLE IF NOT EXISTS retrieval_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS retrieval_docs(kind TEXT NOT NULL, id TEXT NOT NULL, version TEXT NOT NULL, title TEXT NOT NULL,
          created REAL NOT NULL, PRIMARY KEY(kind, id));
        CREATE TABLE IF NOT EXISTS retrieval_chunks(rowid INTEGER PRIMARY KEY, kind TEXT NOT NULL, doc TEXT NOT NULL, field TEXT NOT NULL,
          text TEXT NOT NULL, sha TEXT NOT NULL, pure_sha TEXT NOT NULL DEFAULT '', locator TEXT NOT NULL, context TEXT NOT NULL DEFAULT '', doc_context TEXT NOT NULL DEFAULT '');
        CREATE INDEX IF NOT EXISTS retrieval_chunks_by_doc ON retrieval_chunks(kind, doc);
        CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_fts USING fts5(text, content='retrieval_chunks', content_rowid='rowid', tokenize='trigram');
        CREATE TABLE IF NOT EXISTS retrieval_cjk_bigrams(bigram TEXT NOT NULL, rowid INTEGER NOT NULL, PRIMARY KEY(bigram, rowid)) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS retrieval_cjk_bigrams_rowid ON retrieval_cjk_bigrams(rowid);
        CREATE TABLE IF NOT EXISTS retrieval_vectors(sha TEXT NOT NULL, model TEXT NOT NULL, vector BLOB NOT NULL, PRIMARY KEY(sha, model));
        CREATE TABLE IF NOT EXISTS retrieval_unsupported(sha TEXT NOT NULL, model TEXT NOT NULL, reason TEXT NOT NULL, PRIMARY KEY(sha, model));
        """
    )
    cols = {row[1] for row in db.execute("PRAGMA table_info(retrieval_chunks)")}
    if cols and "pure_sha" not in cols:
        db.execute("ALTER TABLE retrieval_chunks ADD COLUMN pure_sha TEXT NOT NULL DEFAULT ''")
    if cols and "context" not in cols:
        db.execute("ALTER TABLE retrieval_chunks ADD COLUMN context TEXT NOT NULL DEFAULT ''")
    if cols and "doc_context" not in cols:
        db.execute("ALTER TABLE retrieval_chunks ADD COLUMN doc_context TEXT NOT NULL DEFAULT ''")
    if db.execute("SELECT 1 FROM retrieval_chunks WHERE pure_sha='' LIMIT 1").fetchone():
        db.execute("UPDATE retrieval_chunks SET pure_sha=sha WHERE pure_sha='' AND doc_context=''")
        dirty = db.execute("SELECT rowid, text, context FROM retrieval_chunks WHERE pure_sha=''").fetchall()
        if dirty:
            db.executemany(
                "UPDATE retrieval_chunks SET pure_sha=? WHERE rowid=?",
                [(text_sha(semantic_text(row[1], row[2], "")), row[0]) for row in dirty],
            )
    if not db.execute("SELECT 1 FROM retrieval_meta WHERE key='cjk_bigrams_v1'").fetchone():
        batch: list[tuple[str, int]] = []
        for row in db.execute("SELECT rowid, text FROM retrieval_chunks"):
            for pair in _cjk_bigrams(normalise(row[1])):
                batch.append((pair, row[0]))
            if len(batch) >= 5000:
                db.executemany("INSERT OR IGNORE INTO retrieval_cjk_bigrams(bigram, rowid) VALUES(?,?)", batch)
                batch.clear()
        if batch:
            db.executemany("INSERT OR IGNORE INTO retrieval_cjk_bigrams(bigram, rowid) VALUES(?,?)", batch)
        db.execute("INSERT OR REPLACE INTO retrieval_meta(key, value) VALUES('cjk_bigrams_v1', '1')")
    db.commit()


class Adapter(Protocol):
    """One kind's documents as they are now (§69.3): each current document's version, and a document by its id. The
    index is reconciled with it before a search of the kind and in the background, so no write path can leave it
    behind."""

    kind: str

    def versions(self) -> dict[str, str]: ...

    def document(self, document_id: str) -> Document: ...


class Retrieval:
    """The index and the ranking. `embedder` and `reranker` are optional; without them the core ranks lexically, and
    its results say so."""

    def __init__(self, store, *, embedder: Embedder | None = None, reranker: Reranker | None = None, mode: str | None = None, _index: sqlite3.Connection | None = None):
        # What is given here holds for this instance (tests, a measurement); otherwise the process's configuration.
        self.store, self._embedder, self._reranker, self._mode = store, embedder, reranker, mode
        self.db = _index if _index is not None else store.db
        self._transaction = (lambda: self.db) if _index is not None else store.transaction
        self._ephemeral_vectors: dict[tuple[str, str], np.ndarray] = {}
        self._ephemeral_unsupported: set[tuple[str, str]] = set()
        if _index is not None or not getattr(store, "_retrieval_tables_ready", False):
            ensure_tables(self.db)
            if _index is None:
                store._retrieval_tables_ready = True

    @property
    def mode(self) -> str:
        return self._mode or PROCESS.mode

    @property
    def embedder(self):
        return self._embedder if self._embedder is not None else PROCESS.embedder

    @property
    def reranker(self):
        return self._reranker if self._reranker is not None else PROCESS.reranker

    # Writing.

    def index(self, document: Document) -> None:
        """Put a document's chunks in the index as they are now; an unchanged version writes nothing."""
        db = self.db
        row = db.execute("SELECT version FROM retrieval_docs WHERE kind=? AND id=?", (document.kind, document.id)).fetchone()
        if row is not None and row["version"] == document.version:
            return
        with self._transaction():
            self._write(document)

    def _write(self, document: Document) -> None:
        db = self.db
        self._drop(document.kind, document.id)
        db.execute(
            "INSERT INTO retrieval_docs(kind, id, version, title, created) VALUES(?,?,?,?,?)",
            (document.kind, document.id, document.version, document.title, document.created or time.time()),
        )
        for chunk in document.chunks:
            text = normalise(chunk.text)
            if not text.strip():
                continue
            semantic = semantic_text(chunk.text, chunk.context, chunk.doc_context)
            pure = semantic_text(chunk.text, chunk.context, "") if chunk.doc_context else semantic
            cursor = db.execute(
                "INSERT INTO retrieval_chunks(kind, doc, field, text, sha, pure_sha, locator, context, doc_context) VALUES(?,?,?,?,?,?,?,?,?)",
                (document.kind, document.id, chunk.field, chunk.text, text_sha(semantic), text_sha(pure), json.dumps(chunk.locator, sort_keys=True), chunk.context, chunk.doc_context),
            )
            db.execute("INSERT INTO retrieval_fts(rowid, text) VALUES(?,?)", (cursor.lastrowid, text))
            cjk_pairs = _cjk_bigrams(text)
            if cjk_pairs:
                db.executemany(
                    "INSERT OR IGNORE INTO retrieval_cjk_bigrams(bigram, rowid) VALUES(?,?)",
                    [(pair, cursor.lastrowid) for pair in cjk_pairs],
                )

    def remove(self, kind: str, document_id: str) -> None:
        with self._transaction():
            self._drop(kind, document_id)

    def _drop(self, kind: str, document_id: str) -> None:
        db = self.db
        rows = db.execute("SELECT rowid, text, sha, pure_sha FROM retrieval_chunks WHERE kind=? AND doc=?", (kind, document_id)).fetchall()
        for row in rows:
            db.execute("INSERT INTO retrieval_fts(retrieval_fts, rowid, text) VALUES('delete', ?, ?)", (row["rowid"], normalise(row["text"])))
        if rows:
            db.executemany("DELETE FROM retrieval_cjk_bigrams WHERE rowid=?", [(row["rowid"],) for row in rows])
        db.execute("DELETE FROM retrieval_chunks WHERE kind=? AND doc=?", (kind, document_id))
        db.execute("DELETE FROM retrieval_docs WHERE kind=? AND id=?", (kind, document_id))
        # Bounded orphan vector purge: drop vectors/unsupported markers whose content hash is no longer referenced.
        dropped_shas = {s for row in rows for s in (row["sha"], row["pure_sha"]) if s}
        if dropped_shas and db is self.store.db:
            for sha in dropped_shas:
                still_used = db.execute(
                    "SELECT 1 FROM retrieval_chunks WHERE sha=? OR pure_sha=? LIMIT 1", (sha, sha)
                ).fetchone()
                if still_used is None:
                    db.execute("DELETE FROM retrieval_vectors WHERE sha=?", (sha,))
                    db.execute("DELETE FROM retrieval_unsupported WHERE sha=?", (sha,))

    def rebuild_fts(self) -> None:
        """Compact FTS5 shadow b-trees so erased text leaves zero plaintext remnants on disk."""
        with self._transaction():
            self.db.execute("INSERT INTO retrieval_fts(retrieval_fts) VALUES('rebuild')")

    def _embed_rows(self, embedder, key: str, rows, *, include_doc_context: bool = True) -> tuple[int, int]:
        """Embed a batch of (sha, text, context, doc_context) rows using semantic_text, persisting vectors and InputLimit markers."""
        inputs = [semantic_text(row["text"], row["context"], row["doc_context"] if include_doc_context else "") for row in rows]
        limited = None
        try:
            vectors = embedder.embed(inputs, query=False)
        except retrieval_models.InputLimit as error:
            vectors, limited = None, error
        embedded = [] if vectors is None else list(zip(rows, vectors))
        unsupported = []
        if limited is not None and len(rows) == 1:
            unsupported.append((rows[0]["sha"], key, str(limited)))
        elif vectors is None and len(rows) > 1 and (limited is not None or getattr(embedder, "loaded", False)):
            # Only embeddings have independent inputs. A listwise reranker group must never be split.
            for row, item in zip(rows, inputs):
                try:
                    one = embedder.embed([item], query=False)
                except retrieval_models.InputLimit as error:
                    unsupported.append((row["sha"], key, str(error)))
                    continue
                if one is not None:
                    embedded.append((row, one[0]))
        if not embedded and not unsupported:
            return 0, 0
        written = 0
        marked = 0
        is_ephemeral = self.db is not self.store.db
        with self.store.transaction():
            for row, vector in embedded:
                still_live = self.store.db.execute(
                    "SELECT 1 FROM retrieval_chunks WHERE sha=? OR pure_sha=? LIMIT 1",
                    (row["sha"], row["sha"]),
                ).fetchone()
                vec32 = vector.astype(np.float32)
                if still_live is None:
                    if is_ephemeral:
                        self._ephemeral_vectors[(key, row["sha"])] = vec32
                        written += 1
                    continue
                self.store.db.execute(
                    "INSERT OR REPLACE INTO retrieval_vectors(sha,model,vector) VALUES(?,?,?)",
                    (row["sha"], key, vec32.tobytes()),
                )
                written += 1
            for sha, model_key, reason in unsupported:
                still_live = self.store.db.execute(
                    "SELECT 1 FROM retrieval_chunks WHERE sha=? OR pure_sha=? LIMIT 1",
                    (sha, sha),
                ).fetchone()
                if still_live is None:
                    if is_ephemeral:
                        self._ephemeral_unsupported.add((model_key, sha))
                        marked += 1
                    continue
                self.store.db.execute(
                    "INSERT OR REPLACE INTO retrieval_unsupported(sha,model,reason) VALUES(?,?,?)",
                    (sha, model_key, reason),
                )
                marked += 1
        return written, marked

    def embed_pending(self, limit: int = 256) -> int:
        """Embed chunks whose semantic text (full context AND pure context for restricted searches) has no vector
        under the configured model yet, a batch at a time; how many were embedded."""
        embedder = self.embedder
        if embedder is None or self.mode == "lexical":
            return 0
        key = embedder.cache_key
        total_written = 0
        # 1) Full-context vectors (`sha`)
        while True:
            rows = self.store.db.execute(
                "SELECT c.sha, MIN(c.text) AS text, MIN(c.context) AS context, MIN(c.doc_context) AS doc_context FROM retrieval_chunks c "
                "LEFT JOIN retrieval_vectors v ON v.sha=c.sha AND v.model=? "
                "LEFT JOIN retrieval_unsupported u ON u.sha=c.sha AND u.model=? "
                "WHERE v.sha IS NULL AND u.sha IS NULL GROUP BY c.sha ORDER BY MIN(c.rowid) LIMIT ?",
                (key, key, limit),
            ).fetchall()
            if not rows:
                break
            written, marked = self._embed_rows(embedder, key, rows, include_doc_context=True)
            total_written += written
            if not written and not marked:
                break
            if written:
                break
        # 2) Precomputed pure vectors (`pure_sha` where `pure_sha != sha`) so restricted searches incur 0 sync embed calls!
        rem = max(0, limit - total_written) if total_written else limit
        while rem > 0:
            pure_rows = self.store.db.execute(
                "SELECT c.pure_sha AS sha, MIN(c.text) AS text, MIN(c.context) AS context, '' AS doc_context FROM retrieval_chunks c "
                "LEFT JOIN retrieval_vectors v ON v.sha=c.pure_sha AND v.model=? "
                "LEFT JOIN retrieval_unsupported u ON u.sha=c.pure_sha AND u.model=? "
                "WHERE c.pure_sha != '' AND c.pure_sha != c.sha AND v.sha IS NULL AND u.sha IS NULL "
                "GROUP BY c.pure_sha ORDER BY MIN(c.rowid) LIMIT ?",
                (key, key, rem),
            ).fetchall()
            if not pure_rows:
                break
            written, marked = self._embed_rows(embedder, key, pure_rows, include_doc_context=False)
            total_written += written
            if not written and not marked:
                break
            if written:
                break
        return total_written

    def _embed_missing(self, candidates: dict[int, str], *, limit: int, include_doc_context: bool = True) -> int:
        """Synchronously embed missing candidate chunks when the pending set fits `limit` and no numerical work holds
        compute slots (§112), eliminating the 15s cold-vector blind spot on freshly fetched web snapshots and uploads."""
        embedder = self.embedder
        if embedder is None or self.mode != "hybrid" or limit <= 0 or not candidates:
            return 0
        if embedder.unavailable and not getattr(embedder, "loaded", False):
            return 0
        from raqs.process import computing

        if computing():
            return 0
        key = embedder.cache_key
        unique_shas = sorted(set(candidates.values()))
        hashes = json.dumps(unique_shas)
        present = {
            row["sha"]
            for row in self.store.db.execute(
                "SELECT sha FROM retrieval_vectors WHERE model=? AND sha IN (SELECT value FROM json_each(?)) "
                "UNION SELECT sha FROM retrieval_unsupported WHERE model=? AND sha IN (SELECT value FROM json_each(?))",
                (key, hashes, key, hashes),
            )
        }
        for sha in unique_shas:
            if (key, sha) in self._ephemeral_vectors or (key, sha) in self._ephemeral_unsupported:
                present.add(sha)
        missing = [sha for sha in unique_shas if sha not in present]
        if not missing or len(missing) > limit:
            return 0
        rowids_by_sha: dict[str, int] = {}
        for rowid, sha in candidates.items():
            if sha not in present and sha not in rowids_by_sha:
                rowids_by_sha[sha] = rowid
        picked = list(rowids_by_sha.values())
        sha_col = "sha" if include_doc_context else "pure_sha"
        rows = self.db.execute(
            f"SELECT {sha_col} AS sha, text, context, doc_context FROM retrieval_chunks WHERE rowid IN ({','.join(str(r) for r in picked)}) ORDER BY rowid"
        ).fetchall()
        written, _ = self._embed_rows(embedder, key, rows, include_doc_context=include_doc_context)
        return written

    def prune_vectors(self, keep: tuple[str, ...]) -> int:
        """Vectors of models that are neither configured nor kept as a shadow arm go (§69.3)."""
        if not keep:
            return 0
        marks = ",".join("?" * len(keep))
        self.store.db.execute(f"DELETE FROM retrieval_unsupported WHERE model NOT IN ({marks})", keep)
        return self.store.db.execute(f"DELETE FROM retrieval_vectors WHERE model NOT IN ({marks})", keep).rowcount

    def refresh(self, adapter: Adapter) -> int:
        """Index each of the kind's documents whose version changed since it was indexed, and drop those gone; how many
        changed."""
        current = adapter.versions()
        indexed = {row["id"]: row["version"] for row in self.db.execute("SELECT id, version FROM retrieval_docs WHERE kind=?", (adapter.kind,))}
        changed = 0
        with self._transaction():
            for key in set(indexed) - set(current):
                self._drop(adapter.kind, key)
                changed += 1
            for key, version in current.items():
                if indexed.get(key) != version:
                    self._write(adapter.document(key))
                    changed += 1
        return changed

    def ranked(self, adapter: Adapter, query: str, allowed: set[str] | None = None, *, thorough: bool = True, limit: int = 30) -> tuple[list[str], dict]:
        """A finder's order (§69.3 readers): the documents of the adapter's kind that match `query`, best first, with what
        each path did. A quick search (`thorough` false, as a turn's recall) neither reranks nor waits on a model load."""
        self.refresh(adapter)
        found = self.search((adapter.kind,), query, allowed, limit=limit, rerank=thorough, cold=thorough)
        return list(dict.fromkeys(match["doc"] for match in found["matches"])), found

    def ranked_snapshot(self, adapter: Adapter, query: str, *, thorough: bool = True, limit: int = 30) -> tuple[list[str], dict]:
        """Rank a snapshot's corpus in a private FTS index, sharing only content-addressed vectors."""
        with closing(sqlite3.connect(":memory:")) as index:
            index.row_factory = sqlite3.Row
            snapshot = Retrieval(self.store, embedder=self.embedder, reranker=self.reranker, mode=self.mode, _index=index)
            return snapshot.ranked(adapter, query, thorough=thorough, limit=limit)

    # Reading.

    def search(
        self,
        kinds: tuple[str, ...],
        query: str,
        allowed: set[str] | None = None,
        *,
        limit: int = 8,
        rerank: bool = True,
        cold: bool = True,
        chunk_filter: Callable[[str, str, dict, int], bool] | None = None,
        per_place: int = 1,
        embed_missing: int = 0,
        include_doc_context: bool = True,
    ) -> dict:
        """The chunks of `kinds` best matching `query`, among the documents in `allowed` (every one of the kinds when
        None) and passing `chunk_filter` when given: each with its document, field, locator and score, best first, at
        most three of a document."""
        latin, cjk = terms(query)
        if not latin and not cjk:
            return {"matches": [], "paths": {"lexical": "no terms"}, "mode": self.mode, "degraded": False}
        candidates = self._candidates(kinds, allowed, chunk_filter, include_doc_context=include_doc_context)
        if not candidates:
            return {"matches": [], "paths": {"lexical": "nothing in reach"}, "mode": self.mode, "degraded": False}
        lexical = self._lexical(latin, cjk, candidates)
        paths: dict[str, str] = {"lexical": "ok"}
        dense: list[int] = []
        degraded = False
        if self.mode != "lexical":
            if self.mode == "hybrid" and cold and embed_missing > 0:
                self._embed_missing(candidates, limit=embed_missing, include_doc_context=include_doc_context)
            dense, paths["dense"], unavailable = self._dense(query, candidates) if cold or getattr(self.embedder, "loaded", True) else ([], "skipped (model not in memory)", False)
            degraded = self.mode == "hybrid" and unavailable
        fused = self._fuse([lexical, dense] if self.mode == "hybrid" else [lexical])
        if self.mode == "shadow":
            paths["shadow_hybrid"] = json.dumps(self._fuse([lexical, dense])[:limit])
        place_cap = max(1, per_place)
        rows = self._shortlist(self._rows(fused[: PER_PATH * 8]), cap=max(PER_PLACE, place_cap))[: PER_PATH * 2]
        if rerank and self.reranker is not None and self.mode == "hybrid" and rows:
            shortlist = rows[:PER_PATH]
            scores = self.reranker.scores(
                query,
                [semantic_text(row["text"], row["_context"], row["_doc_context"] if include_doc_context else "") for row in shortlist],
            )
            if scores is None:
                paths["rerank"] = f"unavailable ({self.reranker.unavailable})"
                degraded = True
            else:
                scored = shortlist[: len(scores)]
                for row, score in zip(scored, scores):
                    row["score"] = score
                scored.sort(key=lambda row: -row["score"])
                rows = scored + shortlist[len(scores) :] + rows[PER_PATH:]
                paths["rerank"] = "ok" if len(scores) == len(shortlist) else f"partial ({len(scores)} of {len(shortlist)} within {RERANK_SECONDS:.0f}s)"
                if getattr(self.reranker, "score_kind", "logit") != "logit":
                    paths["confidence"] = "unknown: uncalibrated listwise cosine; read originals to assess applicability"
        # Weak-match verdict (§84 truthful score semantics):
        # - Calibrated logit reranker: compare top logit against WEAK_LOGIT.
        # - No reranker / degraded reranker: fall back to lexical query-term coverage.
        # - Uncalibrated listwise cosine reranker (`"confidence" in paths`): omit `weak` intentionally
        #   (lexical overlap cannot calibrate a semantic score) and emit top-level `confidence: "unknown"`
        #   so callers never mistake uncalibrated scores for a verified strong match.
        weak = False
        confidence_unknown = "confidence" in paths
        if rows and not confidence_unknown:
            if paths.get("rerank") == "ok":
                weak = rows[0]["score"] < WEAK_LOGIT
            else:
                best = normalise(rows[0]["text"])
                cjk_pairs = [
                    pair
                    for run in cjk
                    for pair in (run[index : index + 2] for index in range(len(run) - 1))
                ]
                asked_count = len(latin) + len(cjk_pairs)
                matched_count = sum(bool(latin_term_pattern(word).search(best)) for word in latin) + sum(
                    pair in best for pair in cjk_pairs
                )
                weak = asked_count > 1 and matched_count <= asked_count / 2
        # By default one chunk of each place in a document: a section matched by its title and its summary shows once (finding 149).
        # When per_place > 1 (single-doc unread tail localization), keep distinct text offsets rather than summary+text duplicates.
        unique, places, place_offsets = [], {}, set()
        for row in rows:
            place = self._place(row)
            seen = places.get(place, 0)
            if seen >= place_cap:
                continue
            if place_cap > 1:
                spot = (place, row["locator"].get("page"), row["locator"].get("offset"))
                if spot in place_offsets:
                    continue
                place_offsets.add(spot)
            places[place] = seen + 1
            unique.append(row)
        rows = unique
        # At most three chunks of a document first, so a many-source question shows its sources; the rest fill the
        # remaining places in order, so one source's own matches are not dropped.
        matches, per, spare = [], {}, []
        for row in rows:
            if per.get(row["doc"], 0) >= PER_DOCUMENT:
                spare.append(row)
                continue
            per[row["doc"]] = per.get(row["doc"], 0) + 1
            matches.append(row)
        matches = [{key: value for key, value in row.items() if key not in ("_context", "_doc_context")} for row in (matches + spare)[:limit]]
        return {
            "matches": matches,
            "paths": paths,
            "mode": self.mode,
            "degraded": degraded,
            "candidates": len(candidates),
            **({"weak": True} if weak else {}),
            **({"confidence": "unknown"} if confidence_unknown else {}),
        }

    @staticmethod
    def _place(row: dict) -> tuple[str, str]:
        """A chunk's place in its document: its section or line, whichever passage of it this is."""
        return row["doc"], json.dumps({key: value for key, value in row["locator"].items() if key not in ("offset", "page", "summary_coverage")}, sort_keys=True)

    def _shortlist(self, rows: list[dict], cap: int = PER_PLACE) -> list[dict]:
        """The rows in order, without a long page's later passages crowding out other places."""
        kept, per = [], {}
        for row in rows:
            place = self._place(row)
            if row["field"] == "text":
                per[place] = per.get(place, 0) + 1
                if per[place] > cap:
                    continue
            kept.append(row)
        return kept

    def _candidates(
        self,
        kinds: tuple[str, ...],
        allowed: set[str] | None,
        chunk_filter: Callable[[str, str, dict, int], bool] | None = None,
        *,
        include_doc_context: bool = True,
    ) -> dict[int, str]:
        sha_col = "sha" if include_doc_context else "pure_sha"
        marks = ",".join("?" * len(kinds))
        if chunk_filter is None:
            rows = self.db.execute(f"SELECT rowid, doc, {sha_col} AS sha FROM retrieval_chunks WHERE kind IN ({marks})", kinds)
            return {row["rowid"]: row["sha"] for row in rows if allowed is None or row["doc"] in allowed}
        rows = self.db.execute(f"SELECT rowid, doc, field, {sha_col} AS sha, locator, length(text) AS text_len FROM retrieval_chunks WHERE kind IN ({marks})", kinds)
        return {
            row["rowid"]: row["sha"]
            for row in rows
            if (allowed is None or row["doc"] in allowed)
            and chunk_filter(row["doc"], row["field"], json.loads(row["locator"]), row["text_len"])
        }

    def _lexical_scores(self, latin: list[str], cjk: list[str], candidates: dict[int, str]) -> dict[int, float]:
        """Compute exact Okapi BM25 scores strictly over the caller's authorized `candidates` slice (zero global IDF leak).
        Uses `retrieval_fts` solely as an indexed recall filter so 0 full-table Python scans ever occur."""
        if not candidates:
            return {}
        db = self.db
        cjk_trigrams = list(
            dict.fromkeys(
                run[index : index + 3]
                for run in cjk
                if len(run) >= 3
                for index in range(len(run) - 2)
            )
        )[:64]
        latin_long = [word for word in latin if len(word) >= 3]
        long = [*latin_long, *cjk_trigrams]
        if not long:
            return {}
        candidates_json = json.dumps(list(candidates))
        match = " OR ".join('"' + term.replace('"', '""') + '"' for term in long)
        matched_rows = db.execute(
            "SELECT c.rowid AS rowid, c.field AS field, c.text AS text "
            "FROM retrieval_fts f JOIN retrieval_chunks c ON c.rowid=f.rowid "
            "WHERE retrieval_fts MATCH ? AND c.rowid IN (SELECT value FROM json_each(?))",
            (match, candidates_json),
        ).fetchall()
        if not matched_rows:
            return {}
        n_docs = len(candidates)
        avgdl_row = db.execute(
            "SELECT AVG(length(text)) AS avgdl FROM retrieval_chunks WHERE rowid IN (SELECT value FROM json_each(?))",
            (candidates_json,),
        ).fetchone()
        avgdl = max(1.0, float(avgdl_row["avgdl"] or 1.0)) if avgdl_row else 1.0
        latin_patterns = {
            term: re.compile(rf"(?<![a-z0-9]){re.escape(term)}(?![a-z0-9])")
            for term in latin_long
        }
        norm_texts = [(row["rowid"], row["field"], normalise(row["text"])) for row in matched_rows]
        df: dict[str, int] = {term: 0 for term in long}
        tf_by_row: list[tuple[int, str, float, dict[str, int]]] = []
        for rowid, chunk_field, norm_t in norm_texts:
            dl = max(1.0, float(len(norm_t)))
            counts: dict[str, int] = {}
            for term in long:
                pat = latin_patterns.get(term)
                cnt = len(pat.findall(norm_t)) if pat is not None else norm_t.count(term)
                if cnt > 0:
                    counts[term] = cnt
                    df[term] += 1
            tf_by_row.append((rowid, chunk_field, dl, counts))
        k1, b = 1.2, 0.75
        scores: dict[int, float] = {}
        for rowid, chunk_field, dl, counts in tf_by_row:
            if not counts:
                continue
            bm25_val = 0.0
            for term, tf in counts.items():
                n_t = df[term]
                idf = math.log((n_docs - n_t + 0.5) / (n_t + 0.5) + 1.0)
                bm25_val += idf * (tf * (k1 + 1.0)) / (tf + k1 * (1.0 - b + b * dl / avgdl))
            scores[rowid] = WEIGHTS.get(chunk_field, 1.0) * bm25_val
        return scores

    def _lexical(self, latin: list[str], cjk: list[str], candidates: dict[int, str]) -> list[int]:
        if not candidates:
            return []
        db = self.db
        candidates_json = json.dumps(list(candidates))
        component_lists: list[list[int]] = []

        # 1. FTS5 trigram index recall + strictly authorized-slice BM25 IDF.
        fts_scores = self._lexical_scores(latin, cjk, candidates)
        if fts_scores:
            component_lists.append([rowid for rowid, _ in sorted(fts_scores.items(), key=lambda item: (-item[1], item[0]))][:PER_PATH])

        # 2. Indexed SQLite CJK 2-gram inverted table: serves 2-char queries, compound CJK queries ("动量风险"),
        # and mixed Latin+CJK queries ("动量风险 Alpha") without ever scanning retrieval_chunks in Python (RA-V3-04).
        cjk_bigrams = list(
            dict.fromkeys(
                run[index : index + 2]
                for run in cjk
                if len(run) >= 2
                for index in range(len(run) - 1)
            )
        )[:64]
        if cjk_bigrams:
            bigram_scores: dict[int, float] = {}
            marks = ",".join("?" * len(cjk_bigrams))
            for row in db.execute(
                f"SELECT b.rowid AS rowid, c.field AS field, COUNT(*) AS hits "
                f"FROM retrieval_cjk_bigrams b JOIN retrieval_chunks c ON c.rowid=b.rowid "
                f"WHERE b.bigram IN ({marks}) AND b.rowid IN (SELECT value FROM json_each(?)) "
                f"GROUP BY b.rowid "
                f"ORDER BY COUNT(*) * (CASE c.field WHEN 'title' THEN 3.0 WHEN 'summary' THEN 2.0 ELSE 1.0 END) DESC, b.rowid ASC "
                f"LIMIT 400",
                (*cjk_bigrams, candidates_json),
            ):
                bigram_scores[row["rowid"]] = WEIGHTS.get(row["field"], 1.0) * row["hits"] / len(cjk_bigrams)
            if bigram_scores:
                component_lists.append([rowid for rowid, _ in sorted(bigram_scores.items(), key=lambda item: (-item[1], item[0]))][:PER_PATH])

        # 3. Short Latin words (<3 chars, e.g. IC, PE) require exact alphanumeric boundaries outside FTS5 trigrams.
        short = [latin_term_pattern(word) for word in latin if len(word) < 3]
        if short:
            short_scores: dict[int, float] = {}
            for row in db.execute(f"SELECT rowid, field, text FROM retrieval_chunks WHERE rowid IN ({','.join(str(key) for key in candidates)})"):
                text = normalise(row["text"])
                hits = sum(bool(pattern.search(text)) for pattern in short)
                if hits:
                    short_scores[row["rowid"]] = WEIGHTS.get(row["field"], 1.0) * hits / len(short)
            if short_scores:
                component_lists.append([rowid for rowid, _ in sorted(short_scores.items(), key=lambda item: (-item[1], item[0]))][:PER_PATH])

        if not component_lists:
            return []
        if len(component_lists) == 1:
            return component_lists[0][:PER_PATH]
        return self._fuse(component_lists)[:PER_PATH]

    def _dense(self, query: str, candidates: dict[int, str]) -> tuple[list[int], str, bool]:
        embedder = self.embedder
        if embedder is None:
            return [], "not configured", False
        key = embedder.cache_key
        try:
            vector = embedder.embed([query], query=True)
        except retrieval_models.InputLimit as error:
            return [], f"unavailable ({error})", True
        if vector is None:
            return [], f"unavailable ({embedder.unavailable})", True
        hashes = json.dumps(sorted(set(candidates.values())))
        vectors = {
            row["sha"]: np.frombuffer(row["vector"], dtype=np.float32)
            for row in self.store.db.execute("SELECT sha, vector FROM retrieval_vectors WHERE model=? AND sha IN (SELECT value FROM json_each(?))", (key, hashes))
        }
        unavailable = {
            row["sha"] for row in self.store.db.execute("SELECT sha FROM retrieval_unsupported WHERE model=? AND sha IN (SELECT value FROM json_each(?))", (key, hashes))
        }
        if self._ephemeral_vectors or self._ephemeral_unsupported:
            for sha in set(candidates.values()):
                if sha not in vectors and (key, sha) in self._ephemeral_vectors:
                    vectors[sha] = self._ephemeral_vectors[(key, sha)]
                if (key, sha) in self._ephemeral_unsupported:
                    unavailable.add(sha)
        rows = [(rowid, vectors[sha]) for rowid, sha in candidates.items() if sha in vectors]
        unsupported = sum(sha in unavailable and sha not in vectors for sha in candidates.values())
        pending = len(candidates) - len(rows) - unsupported
        if not rows:
            return [], f"no usable vectors ({unsupported} unsupported; {pending} pending chunks)", True
        matrix = np.stack([embedding for _, embedding in rows])
        similarity = matrix @ vector[0]
        order = np.argsort(-similarity)[:PER_PATH]
        missing = unsupported + pending
        return [rows[index][0] for index in order], "ok" if not missing else f"ok ({unsupported} unsupported; {pending} pending chunks)", bool(missing)

    @staticmethod
    def _fuse(lists: list[list[int]]) -> list[int]:
        scores: dict[int, float] = {}
        for ranked in lists:
            for rank, rowid in enumerate(ranked[:PER_PATH]):
                scores[rowid] = scores.get(rowid, 0.0) + 1 / (RRF_K + rank + 1)
        return [rowid for rowid, _ in sorted(scores.items(), key=lambda item: -item[1])]

    def _rows(self, rowids: list[int]) -> list[dict]:
        if not rowids:
            return []
        found = {
            row["rowid"]: row
            for row in self.db.execute(f"SELECT * FROM retrieval_chunks WHERE rowid IN ({','.join(str(key) for key in rowids)})")
        }
        return [
            {
                "kind": found[rowid]["kind"],
                "doc": found[rowid]["doc"],
                "field": found[rowid]["field"],
                "text": found[rowid]["text"],
                "locator": json.loads(found[rowid]["locator"]),
                "score": 1.0 / (index + 1),
                "_context": found[rowid]["context"],
                "_doc_context": found[rowid]["doc_context"],
            }
            for index, rowid in enumerate(rowids)
            if rowid in found
        ]


class ToolAdapter:
    """The Studio's tools for the retrieval core (§69 step 4): each by its name, versioned by a digest of its
    description. Every tool a find has offered stays registered for the process, so finds over different agents' tools
    never drop each other's entries; a changed description is indexed again."""

    kind = "tool"
    registry: dict[str, str] = {}

    def __init__(self, documents: dict[str, str]):
        ToolAdapter.registry.update(documents)

    def versions(self):
        return {name: text_sha(text)[:16] for name, text in ToolAdapter.registry.items()}

    def document(self, document_id):
        text = ToolAdapter.registry[document_id]
        # The name says what it is for, as a title; the opening of the description, as a reader deciding reads it.
        return Document("tool", document_id, text_sha(text)[:16], document_id, (Chunk("title", document_id.replace("_", " "), {"tool": document_id}), Chunk("text", text[:600], {"tool": document_id})))


def rank_tools(retrieval: "Retrieval", query: str, documents: dict[str, str]) -> dict:
    """Offered tools, each once, with truthful execution and score-scale metadata.

    Only explicit probability scores may enter the existing tool-routing floor. A listwise cosine is an
    uncalibrated within-list score; the caller retains its BM25 choice. Without reranking these are fused ranks.
    """
    retrieval.refresh(ToolAdapter(documents))
    found = retrieval.search(("tool",), query, set(documents), limit=PER_PATH)
    reranked = found.get("paths", {}).get("rerank") == "ok"
    probability = reranked and "confidence" not in found.get("paths", {})
    seen, tools = set(), []
    for match in found["matches"]:
        if match["doc"] not in seen:
            seen.add(match["doc"])
            tools.append({"name": match["doc"], "score": 1 / (1 + math.exp(-match["score"])) if probability else match["score"]})
    return {"tools": tools, "reranked": reranked, "score_kind": "probability" if probability else "listwise_cosine_uncalibrated" if reranked else "rank", "paths": found.get("paths", {}), "degraded": found["degraded"]}

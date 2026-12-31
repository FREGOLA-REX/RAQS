"""The workspace's files for the retrieval core (platform design §69 step 4): notes and drafts are found by what they
say, not only by their names. The Studio owns the files and writes them; the engine reads its root's `workspace`
folder, where the Studio keeps them, and indexes each text file by its size and modification time, so an edit made
outside the platform is caught by the next search."""

from __future__ import annotations

import hashlib
import os
from pathlib import Path

from raqs.contracts import Refusal
from raqs.retrieval import Chunk, Document

# What reads as text a researcher wrote or kept, and how much of one: larger files are data, not notes.
TEXT = {".md", ".markdown", ".txt", ".csv", ".tsv", ".json", ".py", ".yaml", ".yml"}
MAX_BYTES = 512_000
MAX_FILES = 5_000
CHUNK = 1_200


class FileAdapter:
    kind = "file"

    def __init__(self, root: Path):
        self.root = (Path(root) / "workspace").resolve()

    def _path(self, document_id: str) -> Path:
        relative = Path(document_id)
        if relative.is_absolute() or not relative.parts or any(part.startswith(".") for part in relative.parts):
            raise Refusal("file_scope", "Use a visible, canonical workspace file, not a private path or traversal")
        path = self.root / relative
        if path.resolve() != path or not path.is_file():
            raise Refusal("file_scope", "Workspace indexing does not follow aliases or read files outside its visible root")
        if path.suffix.lower() not in TEXT or path.stat().st_size > MAX_BYTES:
            raise Refusal("file_scope", "This file is not an indexed text document; use its authorized original reader")
        return path

    def _files(self):
        if not self.root.is_dir():
            return
        count = 0
        for folder, folders, names in os.walk(self.root):
            # Hidden folders are the platform's or a tool's, not the user's notes.
            folders[:] = sorted(name for name in folders if not name.startswith(".") and not (Path(folder) / name).is_symlink())
            for name in sorted(names):
                path = Path(folder) / name
                if name.startswith(".") or path.suffix.lower() not in TEXT or path.is_symlink() or not path.is_file():
                    continue
                stat = path.stat()
                if stat.st_size > MAX_BYTES:
                    continue
                count += 1
                if count > MAX_FILES:
                    return
                yield path.relative_to(self.root).as_posix(), stat

    def versions(self):
        return {key: _file_version(stat) for key, stat in self._files()}

    def document(self, document_id):
        path = self._path(document_id)
        stat = path.stat()
        raw = path.read_bytes()
        text = raw.decode("utf-8", errors="replace")
        heading = next((line.lstrip("# ").strip() for line in text.splitlines() if line.strip()), "")
        locator = {"path": document_id, "sha256": hashlib.sha256(raw).hexdigest()}
        chunks = [Chunk("title", f"{document_id} {heading}".strip(), {**locator, "line": 1}), *text_chunks(text, locator)]
        return Document("file", document_id, _file_version(stat), document_id, tuple(chunks), stat.st_mtime)


def _file_version(stat):
    # Earlier index rows did not carry the digest of the bytes from which each passage was made.
    return f"2:{stat.st_size}:{stat.st_mtime_ns}"


def text_chunks(text: str, locator: dict) -> list[Chunk]:
    """Pieces of about CHUNK characters, starting at a heading or a blank line where one falls, each with its line."""
    chunks, start, size, piece = [], 1, 0, []
    for number, line in enumerate(text.splitlines(), 1):
        if piece and (size + len(line) > CHUNK or (line.startswith("#") and size > CHUNK // 3)):
            chunks.append(Chunk("text", "\n".join(piece), {**locator, "line": start}))
            start, size, piece = number, 0, []
        piece.append(line)
        size += len(line) + 1
    if piece:
        chunks.append(Chunk("text", "\n".join(piece), {**locator, "line": start}))
    return chunks


def version_view_text(root: Path, path: str) -> str | None:
    """The text of a read-only file version the Studio materialized for an adopted Output (platform design §203.1):
    `.raqs-versions/<origin>/<sha256>/<name>`, read only when its bytes still hash to the name's sha and it is a text
    file of indexable size. Anything else is not read."""
    parts = Path(path).parts
    if len(parts) != 4 or parts[0] != ".raqs-versions" or len(parts[2]) != 64 or Path(parts[3]).suffix.lower() not in TEXT:
        return None
    base = (Path(root) / "workspace").resolve()
    file = base / path
    if file.is_symlink() or not file.is_file() or file.resolve() != file or file.stat().st_size > MAX_BYTES:
        return None
    raw = file.read_bytes()
    if hashlib.sha256(raw).hexdigest() != parts[2]:
        return None
    return raw.decode("utf-8", errors="replace")


def search_files(app, query: str, limit: int = 12) -> dict:
    """Workspace files that say what `query` asks, best first: each with its path, the line its best passage starts on
    and that passage's opening, as the retrieval core ranks them."""
    adapter = FileAdapter(app.store.root)
    app.retrieval.refresh(adapter)
    found = app.retrieval.search(("file",), query, limit=limit * 3)
    matches, seen = [], set()
    for match in found["matches"]:
        path = match["locator"]["path"]
        if path in seen:
            continue
        seen.add(path)
        matches.append({"path": path, "sha256": match["locator"].get("sha256"), "line": match["locator"]["line"], "matched": match["field"], "excerpt": match["text"][:280]})
        if len(matches) >= limit:
            break
    return {"matches": matches, "index": f"retrieval core, {found['mode']}: " + "; ".join(f"{path} {state}" for path, state in found.get("paths", {}).items() if path != "shadow_hybrid")}

"""Pinned local Jina inference behind the existing retrieval ports (platform design §84).

No source selection, index, permission, chunking or confidence threshold lives here.
Vendor code is reviewed and content-pinned alongside its tokenizer and supplied full-precision weights.
"""
from __future__ import annotations

import hashlib
import importlib.metadata
import importlib.util
import json
import sys
import threading
from pathlib import Path

import numpy as np

EMBEDDING = "jinaai/jina-embeddings-v5-text-small-retrieval-mlx"
RERANKER = "jinaai/jina-reranker-v3.5-mlx"
MAX_TOKENS = 32768
FREE_CACHE_BYTES = 256 * 1024**2
RUNTIME = {"mlx": "0.32.4", "mlx-lm": "0.32.2", "tokenizers": "0.23.3", "numpy": "2.5.4"}
ARTIFACTS = {'jinaai/jina-embeddings-v5-text-small-retrieval-mlx': {'revision': '781222631dc5a740773506791637e47a65f3157c',
                                                        'files': {'config.json': '90710e6be40956c280d9c7ebdfec68ae91415c5a5ee74cd85b7095371b49cae9',
                                                                  'model.py': '798cb2e591e41d2453cb537a183a3bb8059e9ec86a7dee4f11f7f334e2e43ad3',
                                                                  'model.safetensors': 'eb0638a5ecbc0277d4d96d3baf609770dc78bf5fd2c5b69587d24bb7c6c9fdd1',
                                                                  'tokenizer.json': 'aeb13307a71acd8fe81861d94ad54ab689df773318809eed3cbe794b4492dae4'}},
 'jinaai/jina-reranker-v3.5-mlx': {'revision': '3dd4ac901ccdcac85abe3815df0a0aaaf44e4a21',
                                   'files': {'config.json': '3e8362dcce1b8430cded32557693fbb2592a86f1b01c6ae5590635985d0f7ad9',
                                             'modeling.py': 'c231d403c8a2d116a86e2326d2c70582c83358efb45397b7c88600f1a646d18d',
                                             'rerank.py': '1482505569fc4c65a065ba7fe43d44775c75f5aa8d3feed52395e2585e4a84ba',
                                             'model.safetensors': 'e85a0c28ef5061f301ef3a80bd681436c62511c012e0c3f21df3b8d6d9f34724',
                                             'model.safetensors.index.json': '90681e31419773af1b89d8597c1f4f5153f092fec6e55d09ac268e62462a008e',
                                             'projector.safetensors': 'b14c3d97315ca33490e630218c821640f183180fd971c5c3242f5b81aadcedf9',
                                             'tokenizer.json': '4e95945ab0cef486709f760b81efcc7a6e75747f9165d13ead29159737455803'}}}
GPU = threading.RLock()


class InputLimit(ValueError):
    """A complete input does not fit the measured local implementation; never silently clip it."""


def cache_key(model: str) -> str:
    if model != EMBEDDING:
        return model
    return f"{model}@{ARTIFACTS[model]['revision']};retrieval.query+passage;dim1024;max{MAX_TOKENS};mlx-v1;free-cache{FREE_CACHE_BYTES // 1024**2}MiB;" + ";".join(f"{name}={version}" for name, version in RUNTIME.items())


def _artifact(model: str, cache_dir: str | None) -> Path:
    from huggingface_hub import snapshot_download

    for name, expected in RUNTIME.items():
        if importlib.metadata.version(name) != expected:
            raise RuntimeError(f"The admitted local Jina runtime requires {name}=={expected}")
    spec = ARTIFACTS[model]
    root = Path(snapshot_download(repo_id=model, revision=spec["revision"], token=False,
                                 local_dir=Path(cache_dir).expanduser() / "jina" / model.split("/")[-1] / spec["revision"] if cache_dir else None,
                                 allow_patterns=[*spec["files"], "README.md", "LICENSE*"]))
    for name, expected in spec["files"].items():
        with (root / name).open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        if actual != expected:
            raise RuntimeError(f"Pinned Jina artifact changed: {model}/{name}")
    return root


def _module(path: Path, name: str):
    if name in sys.modules:
        return sys.modules[name]
    spec = importlib.util.spec_from_file_location(name, path)
    loaded = importlib.util.module_from_spec(spec)
    sys.modules[name] = loaded  # dataclasses resolve their owning module while the file executes.
    try:
        spec.loader.exec_module(loaded)
    except BaseException:
        sys.modules.pop(name, None)
        raise
    return loaded


def _metal():
    import mlx.core as mx

    if not mx.metal.is_available():
        raise RuntimeError("The admitted local Jina implementation requires Apple-Silicon Metal")
    # Bound unused allocations across variable-length searches, without limiting active inference or shortening input.
    # MLX otherwise defaults this cache to 1.5x the device's recommended working set, exceeding this host's RAM.
    mx.set_cache_limit(FREE_CACHE_BYTES)
    return mx


class LocalEmbedding:
    def __init__(self, cache_dir: str | None):
        with GPU:
            mx = _metal()
            root = _artifact(EMBEDDING, cache_dir)
            vendor = _module(root / "model.py", "_raqs_jina_text_" + ARTIFACTS[EMBEDDING]["revision"])
            from tokenizers import Tokenizer

            self.model = vendor.JinaEmbeddingModel(json.loads((root / "config.json").read_text()))
            self.model.load_weights(list(mx.load(str(root / "model.safetensors")).items()))
            self.model.eval()
            mx.eval(self.model.parameters())
            self.tokenizer = Tokenizer.from_file(str(root / "tokenizer.json"))
            self.tokenizer.no_truncation()
            self.tokenizer.no_padding()

    def _embed(self, texts, task):
        with GPU:
            mx = _metal()
            texts = list(texts)
            prefix = "Query: " if task == "retrieval.query" else "Document: "
            for text in texts:
                length = len(self.tokenizer.encode(prefix + text).ids)
                if length > MAX_TOKENS:
                    raise InputLimit(f"Complete embedding input has {length} tokens; local limit is {MAX_TOKENS}")
            vectors = []
            for text in texts:
                value = self.model.encode([text], self.tokenizer, task_type=task, max_length=MAX_TOKENS)
                mx.eval(value)
                value = np.array(value.astype(mx.float32))
                if value.shape != (1, 1024) or not np.isfinite(value).all() or not np.isclose(np.linalg.norm(value[0]), 1, atol=0.02):
                    raise RuntimeError("The local Jina embedding returned an invalid normalized vector")
                vectors.append(value[0])
            return vectors

    def query_embed(self, texts, *, batch_size=1):
        return self._embed(texts, "retrieval.query")

    def passage_embed(self, texts, *, batch_size=1):
        return self._embed(texts, "retrieval.passage")


def ordered_scores(result, count: int) -> list[float]:
    """Map indexed joint results back to the exact candidate order, refusing incomplete/invalid results."""
    if len(result) != count:
        raise ValueError("The joint reranker did not return every candidate")
    scores = [None] * count
    for item in result:
        index, score = item["index"], item["relevance_score"]
        if type(index) is not int or not 0 <= index < count or scores[index] is not None or not np.isfinite(score):
            raise ValueError("The joint reranker returned an invalid candidate index or score")
        scores[index] = float(score)
    return scores


class LocalReranker:
    def __init__(self, cache_dir: str | None):
        with GPU:
            _metal()
            root = _artifact(RERANKER, cache_dir)
            namespace = "_raqs_jina_reranker_" + ARTIFACTS[RERANKER]["revision"]
            modeling = _module(root / "modeling.py", namespace + "_modeling")
            # This pinned upstream file uses an absolute sibling import. Resolve it only while executing the file;
            # never leave its generic name or model directory on the application's import path.
            previous = sys.modules.get("modeling")
            sys.modules["modeling"] = modeling
            try:
                vendor = _module(root / "rerank.py", namespace)
            finally:
                if previous is None:
                    sys.modules.pop("modeling", None)
                else:
                    sys.modules["modeling"] = previous

            class Joint(vendor.MLXReranker):
                def _make_blocks(self, query, documents):
                    tokens = len(self._tokenize_prompt(vendor._format_prompt(query, documents)))
                    if tokens > MAX_TOKENS:
                        raise InputLimit(f"Complete joint reranker prompt has {tokens} tokens; local limit is {MAX_TOKENS}")
                    return query, documents, [documents]

            self.model = Joint(model_path=str(root))

    def scores(self, query: str, texts: list[str]) -> list[float]:
        with GPU:
            if not texts:
                return []
            return ordered_scores(self.model.rerank(query, texts), len(texts))

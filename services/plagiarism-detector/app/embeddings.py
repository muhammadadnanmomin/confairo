"""
Pluggable Embedding Backend for Semantic Plagiarism Detection.

Supported backends (via EMBEDDING_BACKEND env var or auto-detection):
  - "local":  sentence-transformers (all-MiniLM-L6-v2) — best for Docker/Python 3.12
  - "gemini": gemini-embedding-001 (768-dim REST API) — zero heavy ML wheels required
  - "tfidf":  pure-Python word + char n-gram cosine — offline deterministic fallback
"""
from __future__ import annotations

import math
import os
import re
from collections import Counter
from typing import Optional

import httpx

_WORD_RE = re.compile(r"[a-z0-9]+")
_EMBED_DIM = 768
_GEMINI_MODEL = "gemini-embedding-001"


def cosine_similarity(vec_a: list[float], vec_b: list[float]) -> float:
    dot = 0.0
    norm_a = 0.0
    norm_b = 0.0
    for a, b in zip(vec_a, vec_b):
        dot += a * b
        norm_a += a * a
        norm_b += b * b
    denom = math.sqrt(norm_a) * math.sqrt(norm_b)
    if denom == 0.0:
        return 0.0
    return max(0.0, min(1.0, dot / denom))


def _tfidf_sparse_cosine(text_a: str, text_b: str) -> float:
    """Fast pure-Python fallback using word + character 4-gram cosine similarity."""
    def features(text: str) -> Counter[str]:
        low = text.lower()
        words = _WORD_RE.findall(low)
        counts: Counter[str] = Counter(f"w:{w}" for w in words if len(w) > 2)
        compact = " ".join(words)
        for i in range(max(0, len(compact) - 3)):
            counts[f"c:{compact[i : i + 4]}"] += 1
        return counts

    fa = features(text_a)
    fb = features(text_b)
    if not fa or not fb:
        return 0.0
    dot = sum(val * fb.get(k, 0) for k, val in fa.items())
    na = math.sqrt(sum(v * v for v in fa.values()))
    nb = math.sqrt(sum(v * v for v in fb.values()))
    denom = na * nb
    return max(0.0, min(1.0, dot / denom)) if denom else 0.0


class EmbeddingService:
    def __init__(self, preferred: Optional[str] = None) -> None:
        self.preferred = (preferred or os.getenv("EMBEDDING_BACKEND") or "auto").lower()
        self.gemini_key = os.getenv("GEMINI_API_KEY", "").strip()
        self._local_model = None
        self.backend = self._resolve_backend()

    def _resolve_backend(self) -> str:
        if self.preferred == "tfidf":
            return "tfidf"
        if self.preferred in ("local", "auto"):
            try:
                from sentence_transformers import SentenceTransformer  # type: ignore

                self._local_model = SentenceTransformer("all-MiniLM-L6-v2")
                return "local:all-MiniLM-L6-v2"
            except Exception:
                if self.preferred == "local":
                    return "tfidf"
        if self.preferred in ("gemini", "auto") and len(self.gemini_key) >= 20:
            return f"gemini:{_GEMINI_MODEL}"
        return "tfidf"

    def embed_texts(self, texts: list[str]) -> Optional[list[list[float]]]:
        if not texts or self.backend == "tfidf":
            return None

        if self._local_model is not None:
            vectors = self._local_model.encode(texts, normalize_embeddings=True)
            return [v.tolist() for v in vectors]

        if self.backend.startswith("gemini:"):
            url = (
                f"https://generativelanguage.googleapis.com/v1beta/models/"
                f"{_GEMINI_MODEL}:embedContent?key={self.gemini_key}"
            )
            vectors: list[list[float]] = []
            with httpx.Client(timeout=15.0) as client:
                for text in texts:
                    resp = client.post(
                        url,
                        json={
                            "model": f"models/{_GEMINI_MODEL}",
                            "content": {"parts": [{"text": text[:6000]}]},
                            "outputDimensionality": _EMBED_DIM,
                        },
                    )
                    resp.raise_for_status()
                    data = resp.json()
                    values = data.get("embedding", {}).get("values")
                    if not values or len(values) != _EMBED_DIM:
                        return None
                    vectors.append(values)
            return vectors

        return None

    def pairwise_similarities(
        self,
        query_chunks: list[str],
        source_chunks: list[str],
        query_vecs: Optional[list[list[float]]] = None,
        source_vecs: Optional[list[list[float]]] = None,
    ) -> list[list[float]]:
        """Returns a matrix of shape [len(query_chunks)][len(source_chunks)]."""
        if query_vecs is not None and source_vecs is not None:
            return [
                [cosine_similarity(qv, sv) for sv in source_vecs]
                for qv in query_vecs
            ]
        return [
            [_tfidf_sparse_cosine(qc, sc) for sc in source_chunks]
            for qc in query_chunks
        ]

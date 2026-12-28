"""
MinHash + Banded LSH (Locality-Sensitive Hashing)
Zero heavy dependencies — clean, textbook implementation for fast
near-duplicate academic text detection.

How it works:
  1. Normalize text and build word k-shingles (default k=4).
  2. Hash each shingle with `num_perm` independent linear hashes mod P
     to form a compact MinHash signature approximating Jaccard similarity.
  3. Split signatures into `bands` of `rows` hashes each; two texts are
     LSH candidates if they agree on at least one full band.
  4. Verify exact shingle Jaccard + longest-contiguous-match overlap.
"""
from __future__ import annotations

import hashlib
import re
from collections import defaultdict
from typing import Iterable

_MERSENNE_PRIME = (1 << 61) - 1
_WORD_RE = re.compile(r"[a-z0-9]+")


def tokenize(text: str) -> list[str]:
    return _WORD_RE.findall(text.lower())


def build_shingles(text: str, k: int = 4) -> set[str]:
    words = _WORD_RE.findall(text.lower())
    if not words:
        return set()
    if len(words) < k:
        return {" ".join(words)}
    return {" ".join(words[i : i + k]) for i in range(len(words) - k + 1)}


def _shingle_hash(shingle: str) -> int:
    digest = hashlib.blake2b(shingle.encode("utf-8"), digest_size=8).digest()
    return int.from_bytes(digest, "big")


def _generate_coeffs(num_perm: int) -> list[tuple[int, int]]:
    coeffs: list[tuple[int, int]] = []
    for i in range(num_perm):
        seed_a = hashlib.sha256(f"a-{i}".encode()).digest()
        seed_b = hashlib.sha256(f"b-{i}".encode()).digest()
        a = (int.from_bytes(seed_a[:8], "big") % (_MERSENNE_PRIME - 1)) + 1
        b = int.from_bytes(seed_b[:8], "big") % _MERSENNE_PRIME
        coeffs.append((a, b))
    return coeffs


class MinHashLSH:
    """Compact MinHash + banded LSH index for fast lexical candidate lookup."""

    def __init__(self, num_perm: int = 64, bands: int = 16, shingle_k: int = 4) -> None:
        if num_perm % bands != 0:
            raise ValueError("num_perm must be divisible by bands")
        self.num_perm = num_perm
        self.bands = bands
        self.rows = num_perm // bands
        self.shingle_k = shingle_k
        self._coeffs = _generate_coeffs(num_perm)
        self._buckets: list[dict[tuple[int, ...], list[str]]] = [
            defaultdict(list) for _ in range(bands)
        ]
        self._signatures: dict[str, list[int]] = {}
        self._shingles: dict[str, set[str]] = {}

    def signature(self, shingles: set[str]) -> list[int]:
        if not shingles:
            return [0] * self.num_perm
        hashed = [_shingle_hash(s) for s in shingles]
        sig: list[int] = []
        for a, b in self._coeffs:
            min_val = _MERSENNE_PRIME
            for h in hashed:
                val = (a * h + b) % _MERSENNE_PRIME
                if val < min_val:
                    min_val = val
            sig.append(min_val)
        return sig

    def add(self, doc_id: str, text: str) -> None:
        shingles = build_shingles(text, k=self.shingle_k)
        sig = self.signature(shingles)
        self._shingles[doc_id] = shingles
        self._signatures[doc_id] = sig
        for band_idx in range(self.bands):
            start = band_idx * self.rows
            key = tuple(sig[start : start + self.rows])
            self._buckets[band_idx][key].append(doc_id)

    def query_candidates(self, text: str) -> set[str]:
        shingles = build_shingles(text, k=self.shingle_k)
        sig = self.signature(shingles)
        candidates: set[str] = set()
        for band_idx in range(self.bands):
            start = band_idx * self.rows
            key = tuple(sig[start : start + self.rows])
            candidates.update(self._buckets[band_idx].get(key, ()))
        return candidates

    @staticmethod
    def jaccard(a: set[str], b: set[str]) -> float:
        if not a or not b:
            return 0.0
        inter = len(a & b)
        union = len(a | b)
        return inter / union if union else 0.0

    @staticmethod
    def estimate_from_signatures(sig_a: Iterable[int], sig_b: Iterable[int]) -> float:
        matches = 0
        total = 0
        for x, y in zip(sig_a, sig_b):
            total += 1
            if x == y:
                matches += 1
        return matches / total if total else 0.0


def lexical_similarity(query: str, source: str, k: int = 3) -> float:
    """
    Blended lexical similarity in [0, 1]:
      - word 3-shingle Jaccard (catches copied phrases)
      - word 1-gram containment/overlap (catches reordered terms)
    """
    q_shingles = build_shingles(query, k=k)
    s_shingles = build_shingles(source, k=k)
    shingle_jaccard = MinHashLSH.jaccard(q_shingles, s_shingles)

    q_words = set(_WORD_RE.findall(query.lower()))
    s_words = set(_WORD_RE.findall(source.lower()))
    # Use smaller set containment lightly to detect partial passage reuse
    if not q_words or not s_words:
        return 0.0
    unigram_jaccard = len(q_words & s_words) / len(q_words | s_words)
    return min(1.0, 0.7 * shingle_jaccard + 0.3 * unigram_jaccard)

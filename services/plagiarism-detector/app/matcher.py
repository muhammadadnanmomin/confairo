"""
Core Hybrid Plagiarism & Stylometric Matcher.
Combines:
  - Lexical matching (MinHash LSH candidate check + n-gram Jaccard)
  - Semantic chunk embeddings (local MiniLM / Gemini 768-dim / TF-IDF fallback)
  - Sentence/chunk span pair highlighting with source URLs
  - Lightweight stylometric AI-likeness signals
"""
from __future__ import annotations

import math
import re
import time
from collections import Counter
from typing import Literal, Optional

from .embeddings import EmbeddingService
from .external_sources import ExternalPaper, search_external_papers
from .minhash_lsh import MinHashLSH, lexical_similarity
from .schemas import (
    CheckRequest,
    CheckResponse,
    MatchedSpan,
    StylometricSignals,
)

_SENTENCE_SPLIT_RE = re.compile(r"(?<=[.!?])\s+")
_WORD_RE = re.compile(r"[a-z0-9]+")

# Tunable thresholds (calibrated against eval/dataset.json score distributions)
LEXICAL_WEIGHT = 0.40
SEMANTIC_WEIGHT = 0.60
MIN_COMBINED_REPORT = 0.46  # Filters out unrelated/same-domain background noise
FLAG_THRESHOLD = 58         # Midpoint between hardest negative (54) and softest paraphrase (62)


def chunk_sentences(text: str, max_words: int = 65, overlap_sentences: int = 1) -> list[str]:
    """Groups sentences into overlapping chunks for crisp span highlighting."""
    cleaned = " ".join(text.split())
    sentences = [s.strip() for s in _SENTENCE_SPLIT_RE.split(cleaned) if len(s.strip()) >= 25]
    if not sentences:
        return [cleaned[:500]] if len(cleaned) >= 25 else []

    chunks: list[str] = []
    i = 0
    while i < len(sentences):
        cur: list[str] = []
        word_count = 0
        j = i
        while j < len(sentences) and (word_count == 0 or word_count + len(sentences[j].split()) <= max_words):
            cur.append(sentences[j])
            word_count += len(sentences[j].split())
            j += 1
        chunks.append(" ".join(cur))
        if j >= len(sentences):
            break
        i = max(j - overlap_sentences, i + 1)
    return chunks


def compute_stylometrics(text: str) -> StylometricSignals:
    words = _WORD_RE.findall(text.lower())
    if not words:
        return StylometricSignals(
            repetition_ratio=0.0,
            vocabulary_diversity=0.0,
            sentence_length_variance=0.0,
            ai_risk_score=0,
        )

    # 3-gram repetition ratio
    trigrams = [" ".join(words[i : i + 3]) for i in range(max(0, len(words) - 2))]
    tri_counts = Counter(trigrams)
    repeated = sum(c - 1 for c in tri_counts.values() if c > 1)
    rep_ratio = repeated / max(1, len(trigrams))

    vocab_div = len(set(words)) / len(words)

    sent_lengths = [len(s.split()) for s in _SENTENCE_SPLIT_RE.split(text) if s.strip()]
    if len(sent_lengths) >= 2:
        mean = sum(sent_lengths) / len(sent_lengths)
        variance = sum((x - mean) ** 2 for x in sent_lengths) / len(sent_lengths)
        sent_std = math.sqrt(variance)
    else:
        sent_std = 0.0

    # Heuristic AI-likeness: very uniform sentence lengths + high repetition + low TTR
    uniformity_risk = max(0.0, min(1.0, (10.0 - sent_std) / 10.0)) if sent_lengths else 0.0
    rep_risk = min(1.0, rep_ratio * 6.0)
    div_risk = max(0.0, min(1.0, (0.55 - vocab_div) / 0.35))
    ai_risk = int(round((0.45 * uniformity_risk + 0.35 * rep_risk + 0.20 * div_risk) * 100))

    return StylometricSignals(
        repetition_ratio=round(rep_ratio, 4),
        vocabulary_diversity=round(vocab_div, 4),
        sentence_length_variance=round(sent_std, 2),
        ai_risk_score=max(0, min(100, ai_risk)),
    )


def _classify_match(lex: float, sem: float) -> Literal["exact_copy", "paraphrase", "shared_terminology"]:
    if lex >= 0.50:
        return "exact_copy"
    if sem >= 0.80 and lex < 0.50:
        return "paraphrase"
    return "shared_terminology"


def _combine_scores(lex: float, sem: float, mode: str) -> float:
    if mode == "lexical":
        return lex
    if mode == "semantic":
        return sem
    return LEXICAL_WEIGHT * lex + SEMANTIC_WEIGHT * sem


def _risk_level(score: int) -> Literal["Low", "Medium", "High"]:
    if score >= 70:
        return "High"
    if score >= 40:
        return "Medium"
    return "Low"


def analyze_submission(
    req: CheckRequest,
    embedder: Optional[EmbeddingService] = None,
) -> CheckResponse:
    started = time.perf_counter()
    embed_svc = embedder or EmbeddingService()

    # Gather internal + optional external candidate sources
    sources: list[ExternalPaper] = [
        ExternalPaper(
            id=doc.id,
            title=doc.title,
            text=doc.text,
            url=doc.url,
            source_type="internal_corpus",
        )
        for doc in req.corpus
        if doc.id != req.submission_id
    ]

    if req.check_external_apis:
        sources.extend(
            search_external_papers(
                title=req.title,
                text=req.text,
                max_total=req.max_external_results,
            )
        )

    query_chunks = chunk_sentences(req.text)[:24]
    stylometrics = compute_stylometrics(req.text)

    if not query_chunks or not sources:
        latency_ms = int((time.perf_counter() - started) * 1000)
        return CheckResponse(
            submission_id=req.submission_id,
            risk_score=0,
            risk_level="Low",
            is_flagged=False,
            mode=req.mode,
            embedding_backend=embed_svc.backend,
            sources_checked=len(sources),
            matched_spans=[],
            stylometrics=stylometrics,
            latency_ms=latency_ms,
        )

    # Index source chunks with MinHash LSH for fast lexical candidate awareness
    lsh = MinHashLSH(num_perm=64, bands=16, shingle_k=4)
    all_source_chunks: list[tuple[str, ExternalPaper, str]] = []
    for src in sources:
        for idx, sc in enumerate(chunk_sentences(src.text)[:12]):
            chunk_key = f"{src.id}::c{idx}"
            lsh.add(chunk_key, sc)
            all_source_chunks.append((chunk_key, src, sc))

    # Batch embed only when semantic or hybrid mode is enabled and backend supports vectors
    query_vecs = None
    source_vecs = None
    source_texts = [sc for _, _, sc in all_source_chunks]
    if req.mode in ("semantic", "hybrid") and embed_svc.backend != "tfidf":
        try:
            query_vecs = embed_svc.embed_texts(query_chunks)
            if len(source_texts) <= 40:
                source_vecs = embed_svc.embed_texts(source_texts)
        except Exception:
            query_vecs = None
            source_vecs = None

    sim_matrix = embed_svc.pairwise_similarities(
        query_chunks,
        source_texts,
        query_vecs=query_vecs,
        source_vecs=source_vecs,
    )

    best_matches: list[MatchedSpan] = []

    for qi, q_chunk in enumerate(query_chunks):
        lsh_hits = lsh.query_candidates(q_chunk)
        best_for_q: Optional[MatchedSpan] = None

        for si, (chunk_key, src, s_chunk) in enumerate(all_source_chunks):
            lex = lexical_similarity(q_chunk, s_chunk, k=3)
            # Boost exact LSH bucket collisions slightly if Jaccard confirmed overlap
            if chunk_key in lsh_hits and lex > 0.2:
                lex = min(1.0, lex + 0.08)
            sem = sim_matrix[qi][si]
            combined = _combine_scores(lex, sem, req.mode)

            if combined >= MIN_COMBINED_REPORT:
                if best_for_q is None or combined > best_for_q.combined_score:
                    best_for_q = MatchedSpan(
                        query_span=q_chunk[:280],
                        source_span=s_chunk[:280],
                        source_id=src.id,
                        source_title=src.title,
                        source_url=src.url,
                        source_type=src.source_type,
                        lexical_score=round(lex, 4),
                        semantic_score=round(sem, 4),
                        combined_score=round(combined, 4),
                        match_type=_classify_match(lex, sem),
                    )

        if best_for_q is not None:
            best_matches.append(best_for_q)

    best_matches.sort(key=lambda m: m.combined_score, reverse=True)
    top_matches = best_matches[:10]

    # Document risk score: emphasizes peak match + proportion of matched chunks
    if top_matches:
        peak = top_matches[0].combined_score
        top3_avg = sum(m.combined_score for m in top_matches[:3]) / min(3, len(top_matches))
        coverage = len(best_matches) / max(1, len(query_chunks))
        raw_score = (0.55 * peak + 0.30 * top3_avg + 0.15 * coverage) * 100
        risk_score = int(round(max(0.0, min(100.0, raw_score))))
    else:
        risk_score = 0

    latency_ms = int((time.perf_counter() - started) * 1000)

    return CheckResponse(
        submission_id=req.submission_id,
        risk_score=risk_score,
        risk_level=_risk_level(risk_score),
        is_flagged=risk_score >= FLAG_THRESHOLD,
        mode=req.mode,
        embedding_backend=embed_svc.backend if query_vecs is not None else "tfidf-ngram-cosine",
        sources_checked=len(sources),
        matched_spans=top_matches,
        stylometrics=stylometrics,
        latency_ms=latency_ms,
    )

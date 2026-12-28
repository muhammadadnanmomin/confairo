from __future__ import annotations

from typing import Literal, Optional
from pydantic import BaseModel, Field


class CorpusDocument(BaseModel):
    """A previously submitted internal paper to compare against."""

    id: str
    title: str
    text: str = Field(..., min_length=20)
    url: Optional[str] = None


class CheckRequest(BaseModel):
    submission_id: str = Field(..., min_length=1)
    title: str = ""
    text: str = Field(..., min_length=50, max_length=200_000)
    corpus: list[CorpusDocument] = Field(default_factory=list)
    check_external_apis: bool = True
    max_external_results: int = Field(default=6, ge=1, le=20)
    mode: Literal["hybrid", "lexical", "semantic"] = "hybrid"


class MatchedSpan(BaseModel):
    query_span: str
    source_span: str
    source_id: str
    source_title: str
    source_url: Optional[str] = None
    source_type: Literal["internal_corpus", "arxiv", "openalex", "semantic_scholar", "crossref"]
    lexical_score: float = Field(..., ge=0.0, le=1.0)
    semantic_score: float = Field(..., ge=0.0, le=1.0)
    combined_score: float = Field(..., ge=0.0, le=1.0)
    match_type: Literal["exact_copy", "paraphrase", "shared_terminology"]


class StylometricSignals(BaseModel):
    repetition_ratio: float
    vocabulary_diversity: float
    sentence_length_variance: float
    ai_risk_score: int = Field(..., ge=0, le=100)


class CheckResponse(BaseModel):
    submission_id: str
    risk_score: int = Field(..., ge=0, le=100)
    risk_level: Literal["Low", "Medium", "High"]
    is_flagged: bool
    mode: str
    embedding_backend: str
    sources_checked: int
    matched_spans: list[MatchedSpan]
    stylometrics: StylometricSignals
    latency_ms: int

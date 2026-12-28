"""
Confairo Semantic Plagiarism Detection Microservice (FastAPI)

Endpoints:
  GET  /health    — service & embedding backend status
  POST /v1/check  — hybrid lexical (MinHash/LSH) + semantic chunk matcher
"""
from __future__ import annotations

from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI

from .embeddings import EmbeddingService
from .matcher import analyze_submission
from .schemas import CheckRequest, CheckResponse

_SERVICE_ROOT = Path(__file__).resolve().parent.parent
# Load root Confairo .env.local first (if running inside the monorepo), then local .env
load_dotenv(_SERVICE_ROOT.parent.parent / ".env.local")
load_dotenv(_SERVICE_ROOT / ".env")

app = FastAPI(
    title="Confairo Semantic Plagiarism Service",
    version="1.0.0",
    description=(
        "Hybrid plagiarism and similarity detection combining MinHash/LSH "
        "lexical matching, dense chunk embeddings, and arXiv/Crossref/Semantic Scholar lookup."
    ),
)

_embedder = EmbeddingService()


@app.get("/")
def root() -> dict[str, object]:
    return {
        "service": "confairo-plagiarism-detector",
        "status": "ok",
        "embedding_backend": _embedder.backend,
        "endpoints": {
            "health": "/health",
            "check": "POST /v1/check",
            "docs": "/docs",
        },
    }


@app.get("/health")
def health() -> dict[str, str]:
    return {
        "status": "ok",
        "service": "confairo-plagiarism-detector",
        "embedding_backend": _embedder.backend,
    }


@app.post("/v1/check", response_model=CheckResponse)
def check_plagiarism(req: CheckRequest) -> CheckResponse:
    return analyze_submission(req, embedder=_embedder)

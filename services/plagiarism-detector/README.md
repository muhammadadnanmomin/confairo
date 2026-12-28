# Confairo Semantic Plagiarism Service (FastAPI)

Standalone Python microservice upgrading Confairo's `/api/plagiarism-check` endpoint from a single risk number into a **hybrid lexical + semantic plagiarism and similarity detector** with exact span pair highlighting and external academic API lookup.

## Architecture

1. **Chunking:** Splits the submitted paper into overlapping sentence-based chunks (`max_words=65`, `overlap=1`).
2. **Lexical Layer (`app/minhash_lsh.py`):** 64-permutation MinHash signatures + 16-band LSH index over word k-shingles + blended n-gram Jaccard similarity.
3. **Semantic Layer (`app/embeddings.py`):** Pluggable embedding backend:
   - `local`: `sentence-transformers` (`all-MiniLM-L6-v2`) — recommended on Python 3.11/3.12 Docker
   - `gemini`: `gemini-embedding-001` (`768`-dim REST API)
   - `tfidf`: pure-Python word + char 4-gram cosine fallback for offline tests/CI
4. **External Sources (`app/external_sources.py`):** Free, keyless connectors for **arXiv**, **Semantic Scholar**, and **Crossref**.
5. **Stylometrics (`app/matcher.py`):** Computes 3-gram repetition ratio, vocabulary diversity, sentence-length standard deviation, and a heuristic AI-likeness score.
6. **Exact Span Pairs:** Returns `query_span`, `source_span`, `source_title`, `source_url`, `source_type`, `lexical_score`, `semantic_score`, `combined_score`, and `match_type` (`exact_copy` | `paraphrase` | `shared_terminology`).

## Run Locally

```bash
cd services/plagiarism-detector
pip install -r requirements.txt
uvicorn app.main:app --reload --port 8001
```

Health check: `GET http://localhost:8001/health`  
Interactive docs: `http://localhost:8001/docs`

## Run Evaluation

```bash
python eval/evaluate.py
```

Outputs Precision, Recall, F1, False Positive Rate, and per-category accuracy (`exact_copy`, `paraphrase`, `clean`) to `eval/latest_report.md`.

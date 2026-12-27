# Confairo RAG Evaluation Report

- **Date:** 2026-12-27
- **Database Host:** `edvlkxsxnfnhrtswfjdz.supabase.co`
- **Embedding Model:** `gemini-embedding-001` (`768` dims)
- **Dataset:** 32 cases (28 answerable, 4 unanswerable)

## Retrieval Benchmark (Top-5)

| Strategy | Hit@1 | Hit@3 | Hit@5 | MRR | Avg Latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dense-Only (pgvector) | 100.0% | 100.0% | 100.0% | 1.000 | 294 ms |
| Hybrid RRF (pgvector + FTS) | 100.0% | 100.0% | 100.0% | 1.000 | 258 ms |

## Hit@1 Breakdown by Query Category

| Category | Cases | Dense Hit@1 | Hybrid RRF Hit@1 |
| --- | ---: | ---: | ---: |
| `exact_acronym` | 10 | 100.0% | 100.0% |
| `keyword_location` | 3 | 100.0% | 100.0% |
| `keyword_topic` | 2 | 100.0% | 100.0% |
| `semantic_paraphrase` | 5 | 100.0% | 100.0% |
| `workflow_faq` | 5 | 100.0% | 100.0% |
| `role_guide` | 3 | 100.0% | 100.0% |

## Generation & Hallucination Guard (Hybrid RRF + Gemini)

| Metric | Score |
| --- | ---: |
| Inline Citation Rate | 96.4% (27/28) |
| Expected Fact Recall | 74.1% |
| Abstention Accuracy (unanswerable traps) | 100.0% (4/4) |

# Confairo RAG Evaluation Report

- **Date:** 2026-12-28
- **Database Host:** `edvlkxsxnfnhrtswfjdz.supabase.co`
- **Embedding Model:** `gemini-embedding-001` (`768` dims)
- **Dataset:** 32 cases (28 answerable, 4 unanswerable)
- **Overall Gate Status:** **PASS**

## Retrieval Benchmark (Top-5)

| Strategy | Hit@1 | Hit@3 | Hit@5 | MRR | Avg Latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| Dense-Only (pgvector) | 100.0% | 100.0% | 100.0% | 1.000 | 415 ms |
| Hybrid RRF (pgvector + FTS) | 100.0% | 100.0% | 100.0% | 1.000 | 301 ms |

## Top-1 Flip Analysis (Hybrid RRF vs. Dense-Only)

| Metric | Value |
| --- | ---: |
| Top-1 Flip Rate | 32.1% (9/28) |
| Hybrid Wins (fixed Dense miss) | 0 |
| Hybrid Losses (regressed Dense hit) | 0 |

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
| False Abstentions (answerable) | 0/28 |
| Expected Fact Recall | 77.6% |
| Abstention Accuracy (unanswerable traps) | 100.0% (4/4) |

## Gate Summary

| Gate | Threshold | Actual | Status |
| --- | --- | --- | --- |
| Empty Retrieval (answerable) | `0 empty` | `0 empty` | PASS |
| Hybrid RRF Hit@1 (answerable) | `>= 90.0%` | `100.0%` | PASS |
| False Abstentions (answerable) | `0 abstained` | `0 abstained` | PASS |
| Inline Citation Rate (answerable) | `>= 85.0%` | `96.4%` | PASS |
| Abstention Accuracy (unanswerable traps) | `>= 100.0%` | `100.0% (4/4)` | PASS |

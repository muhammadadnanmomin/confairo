# Plagiarism Detector Evaluation Report

- **Embedding Backend:** `gemini:gemini-embedding-001`
- **Corpus Size:** 4 source papers
- **Test Set:** 14 cases (4 exact copy, 4 paraphrased, 6 clean)

## Mode Comparison

| Mode | Precision | Recall | F1 | False Positive Rate | Avg Latency |
| --- | ---: | ---: | ---: | ---: | ---: |
| `lexical` | 100.0% | 50.0% | 66.7% | 0.0% | 5.4 ms |
| `semantic` | 57.1% | 100.0% | 72.7% | 100.0% | 2895.1 ms |
| `hybrid` | 100.0% | 100.0% | 100.0% | 0.0% | 1545.4 ms |

## Accuracy by Category (Correct / Total)

| Mode | Exact Copy | Paraphrase | Clean |
| --- | ---: | ---: | ---: |
| `lexical` | 4/4 | 0/4 | 6/6 |
| `semantic` | 4/4 | 4/4 | 0/6 |
| `hybrid` | 4/4 | 4/4 | 6/6 |
